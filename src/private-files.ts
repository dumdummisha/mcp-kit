import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { type FileHandle, link, lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { errorMessage, hasErrorCode, ToolError } from './errors.js'
import { renameReplacing } from './windows-files.js'

export const PRIVATE_DIRECTORY_MODE = 0o700
export const PRIVATE_FILE_MODE = 0o600

// Permission bits that give the group or other accounts any access.
const SHARED_PERMISSIONS = 0o077

// 8 random bytes name a temporary file no other writer picks by chance.
const TEMPORARY_NAME_BYTES = 8

// On Windows nothing reads a file's owner, permissions or access list: the kit does not guard there against other
// accounts on the same PC; state stays under the user's profile folder, which Windows closes to other standard
// accounts by default. The kind checks (a link or another kind of object in place of a private file) hold everywhere.
const isWindows = process.platform === 'win32'

// The object a refusal is about: the file itself, or the folder that holds it.
export interface IRefusedObject {
  path: string
  kind: 'directory' | 'file'
}

export interface IPrivateFileOptions {
  // Stops the access list check's child process, which then fails as ABORTED.
  signal: AbortSignal
  // Appended to a refusal of an unsafe file or folder: what the user does about the refused object, such as what to
  // delete and which command recreates it.
  recovery?: (refused: IRefusedObject) => string
}

// A server keeps its state and credentials in ~/.<server name>/, readable by the user only.
export const stateDirectory = (serverName: string): string => join(homedir(), `.${serverName}`)

// A file or folder this module will not use: not what it should be (a link, a FIFO), another account's, or open to
// other accounts through its mode or an access control list. Its content may already be exposed, so it is refused
// rather than repaired.
export class UnsafePrivateFileError extends Error {
  constructor(
    public readonly refused: IRefusedObject,
    public readonly problem: string,
    recovery: IPrivateFileOptions['recovery']
  ) {
    const refusal = `${refused.path} ${problem}.`
    super(recovery === undefined ? refusal : `${refusal} ${recovery(refused)}`)
    this.name = 'UnsafePrivateFileError'
  }
}

// The content of a private file, or null when it or its folder does not exist yet. A file or folder that is not
// private is refused with UnsafePrivateFileError; an ordinary filesystem failure names the step that failed.
export const readPrivateFile = async (path: string, options: IPrivateFileOptions): Promise<string | null> => {
  const directory = dirname(path)

  const stats = await lstat(directory).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT')) {
      return null
    }

    throw failedStep(`Reading the folder ${directory}`, error)
  })

  if (stats === null) {
    return null
  }

  assertPrivate(stats, { path: directory, kind: 'directory' }, options.recovery)
  await assertNoAccessList({ path: directory, kind: 'directory' }, options)

  return readFileIn(path, options)
}

// Replaces the file whole: the content goes to a private temporary file first and is renamed over the name, so a
// reader sees the old content or the new, never part of it. The folder is created private when missing. An unsafe file
// in its place is replaced too, which is the repair, and returned as the refusal reading it would have met, so the
// caller can say that what it held may already be exposed; null when there was no file or it was private.
export const writePrivateFile = async (
  path: string,
  content: string,
  options: IPrivateFileOptions
): Promise<UnsafePrivateFileError | null> => {
  const temporary = await writeTemporary(path, content, options)

  try {
    const replaced = await unsafeExisting(path, options)
    await step(`Replacing the file ${path}`, () => replaceByRename(temporary, path))

    return replaced
  } catch (error) {
    await step(`Removing the temporary file ${temporary}`, () => unlink(temporary))
    throw error
  }
}

// Creates the file only when it does not exist yet and returns the content it holds then: `content` when this call
// created it, the existing content otherwise. The temporary file is published with link(), which fails instead of
// overwriting, so when two processes create it at once both return the winner's content.
export const createPrivateFile = async (
  path: string,
  content: string,
  options: IPrivateFileOptions
): Promise<string> => {
  const existing = await ensureDirectoryThen(path, options, () => readFileIn(path, options))

  if (existing !== null) {
    return existing
  }

  const temporary = await writeTemporary(path, content, options)

  // The exclusive open made the temporary file this call's own, so it is removed however publishing ends.
  try {
    const isPublished = await link(temporary, path).then(
      () => true,
      (error: unknown) => {
        if (hasErrorCode(error, 'EEXIST')) {
          return false
        }

        throw failedStep(`Publishing the file ${path}`, error)
      }
    )

    if (isPublished) {
      return content
    }
  } finally {
    await step(`Removing the temporary file ${temporary}`, () => unlink(temporary))
  }

  const winner = await readFileIn(path, options)

  if (winner === null) {
    throw new Error(`The file ${path} disappeared while it was being created.`)
  }

  return winner
}

// Creates the folder private when it is missing, and refuses an existing one that is not private with
// UnsafePrivateFileError, as the readers refuse the folder of a file: for files the kit does not write itself, such as a
// SQLite database, which is opened by path.
export const ensurePrivateDirectory = async (directory: string, options: IPrivateFileOptions): Promise<void> => {
  // A recursive mkdir fails with EEXIST only when something other than a folder holds the name; the check below
  // refuses it as the readers do.
  await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE }).catch((error: unknown) => {
    if (!hasErrorCode(error, 'EEXIST')) {
      throw failedStep(`Creating the folder ${directory}`, error)
    }
  })

  assertPrivate(
    await step(`Reading the folder ${directory}`, () => lstat(directory)),
    { path: directory, kind: 'directory' },
    options.recovery
  )

  await assertNoAccessList({ path: directory, kind: 'directory' }, options)
}

// Refuses the file at `path` when it exists and is not private, judged without opening it, so a file another handle of
// this process holds locked (a SQLite database) keeps its locks: a link, another kind, another account's, open to other
// accounts through its mode or an access control list, or with a second name (a hard link another folder may expose).
export const assertPrivateIfPresent = async (path: string, options: IPrivateFileOptions): Promise<void> => {
  const refused: IRefusedObject = { path, kind: 'file' }

  const stats = await lstat(path).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT')) {
      return null
    }

    throw failedStep(`Reading the file ${path}`, error)
  })

  if (stats === null) {
    return
  }

  if (stats.isSymbolicLink()) {
    throw new UnsafePrivateFileError(refused, 'is a symbolic link', options.recovery)
  }

  assertPrivate(stats, refused, options.recovery)

  if (stats.nlink !== 1) {
    throw new UnsafePrivateFileError(refused, 'has another name (a hard link)', options.recovery)
  }

  try {
    await assertNoAccessList(refused, options)
  } catch (error) {
    // SQLite creates and deletes a journal on its own, so one can go between the two looks: a file gone is absent.
    const isGone = await lstat(path).then(
      () => false,
      (missing: unknown) => hasErrorCode(missing, 'ENOENT')
    )

    if (!isGone) {
      throw error
    }
  }
}

const ensureDirectoryThen = async <T>(
  path: string,
  options: IPrivateFileOptions,
  run: () => Promise<T>
): Promise<T> => {
  await ensurePrivateDirectory(dirname(path), options)

  return run()
}

// A private temporary file beside `path`, holding `content` in full, in a folder made private when missing.
const writeTemporary = (path: string, content: string, options: IPrivateFileOptions): Promise<string> =>
  ensureDirectoryThen(path, options, async () => {
    const temporary = join(dirname(path), `${basename(path)}.${randomBytes(TEMPORARY_NAME_BYTES).toString('hex')}.tmp`)

    const file = await step(`Creating a temporary file in ${dirname(path)}`, () =>
      open(temporary, 'wx', PRIVATE_FILE_MODE)
    )

    try {
      await step(`Writing ${temporary}`, () => file.writeFile(content).finally(() => file.close()))
    } catch (error) {
      await step(`Removing the temporary file ${temporary}`, () => unlink(temporary))
      throw error
    }

    return temporary
  })

// Renames `from` over `to`, as rename(2): on Windows with POSIX semantics, so a reader in another process holding the
// replaced file open does not make the write fail (windows-files.ts).
const replaceByRename = (from: string, to: string): Promise<void> =>
  isWindows ? Promise.resolve().then(() => renameReplacing(from, to)) : rename(from, to)

const readFileIn = async (path: string, options: IPrivateFileOptions): Promise<string | null> => {
  let handle

  try {
    handle = await openUnlinked(path, options)
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) {
      return null
    }

    if (error instanceof UnsafePrivateFileError) {
      throw error
    }

    if (hasErrorCode(error, 'ELOOP')) {
      throw new UnsafePrivateFileError({ path, kind: 'file' }, 'is a symbolic link', options.recovery)
    }

    throw failedStep(`Opening the file ${path}`, error)
  }

  try {
    assertPrivate(await step(`Reading the file ${path}`, () => handle.stat()), { path, kind: 'file' }, options.recovery)
    await assertNoAccessList({ path, kind: 'file' }, options)

    return await step(`Reading the file ${path}`, () => handle.readFile('utf8'))
  } finally {
    await handle.close()
  }
}

// Opens the file for reading, refusing a symbolic link in place of it. POSIX: O_NOFOLLOW refuses the link at the open,
// and O_NONBLOCK keeps a FIFO from blocking it, so it reaches the regular-file check. Windows has neither flag (Node
// drops them silently), so the name is looked at first: Node reports a symbolic link and a junction alike as a link.
const openUnlinked = async (path: string, options: IPrivateFileOptions): Promise<FileHandle> => {
  if (!isWindows) {
    return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  }

  if ((await lstat(path)).isSymbolicLink()) {
    throw new UnsafePrivateFileError({ path, kind: 'file' }, 'is a symbolic link', options.recovery)
  }

  return open(path, 'r')
}

// What is unsafe about the file at `path`, judged without following or opening it, or null when it is missing or private.
const unsafeExisting = async (path: string, options: IPrivateFileOptions): Promise<UnsafePrivateFileError | null> => {
  const refused: IRefusedObject = { path, kind: 'file' }

  const stats = await lstat(path).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT')) {
      return null
    }

    throw failedStep(`Reading the file ${path}`, error)
  })

  if (stats === null) {
    return null
  }

  if (stats.isSymbolicLink()) {
    return new UnsafePrivateFileError(refused, 'is a symbolic link', options.recovery)
  }

  try {
    assertPrivate(stats, refused, options.recovery)
    await assertNoAccessList(refused, options)

    return null
  } catch (error) {
    if (error instanceof UnsafePrivateFileError) {
      return error
    }

    throw error
  }
}

const assertPrivate = (
  stats: { isFile(): boolean; isDirectory(): boolean; uid: number; mode: number },
  refused: IRefusedObject,
  recovery: IPrivateFileOptions['recovery']
): void => {
  const isExpectedKind = refused.kind === 'file' ? stats.isFile() : stats.isDirectory()

  if (!isExpectedKind) {
    throw new UnsafePrivateFileError(refused, `is not a regular ${refused.kind}`, recovery)
  }

  if (isWindows) {
    return
  }

  if (stats.uid !== process.getuid?.()) {
    throw new UnsafePrivateFileError(refused, 'belongs to another account', recovery)
  }

  // Tightening the mode now would not take back what another account may already have read.
  if ((stats.mode & SHARED_PERMISSIONS) !== 0) {
    throw new UnsafePrivateFileError(
      refused,
      'is readable by other accounts, so what it holds may be exposed',
      recovery
    )
  }
}

// Mode bits do not tell the whole story: an access control list can grant another account access to a file whose mode
// is 0600. `ls -lde` (macOS) prints each ACL entry on its own line; an entry that allows anything is refused. Deny
// entries, such as the "group:everyone deny delete" macOS puts on home folders, grant nothing. On Linux `ls -ld` marks a
// file with an ACL by a "+" after the mode, and any ACL there is refused.
const assertNoAccessList = async (
  refused: IRefusedObject,
  { signal, recovery }: IPrivateFileOptions
): Promise<void> => {
  if (isWindows) {
    return
  }

  const { path } = refused
  const isMac = process.platform === 'darwin'
  const listing = `Listing the access control list of ${path} with /bin/ls`

  // An abort is the caller's cancellation, not a filesystem failure the user corrects, so it keeps its own code.
  const { stdout } = await promisify(execFile)('/bin/ls', [isMac ? '-lde' : '-ld', path], { signal }).catch(
    (error: unknown) => {
      if (signal.aborted && error instanceof Error && error.name === 'AbortError') {
        throw new ToolError(`${listing} was aborted.`, 'ABORTED', { cause: error })
      }

      throw failedStep(listing, error)
    }
  )

  const [modeLine = '', ...entries] = stdout.trimEnd().split('\n')
  const grantsAccess = isMac ? entries.some((entry) => / allow /.test(entry)) : /^\S+\+/.test(modeLine)

  if (grantsAccess) {
    throw new UnsafePrivateFileError(
      refused,
      'has an access control list that can give other accounts access',
      recovery
    )
  }
}

// An ordinary filesystem failure names the step that failed, so the user knows what to correct. The original error is
// the cause, so its errno code stays readable.
const failedStep = (description: string, error: unknown): Error =>
  new Error(`${description} failed: ${errorMessage(error)}`, { cause: error })

const step = async <T>(description: string, run: () => Promise<T>): Promise<T> => {
  try {
    return await run()
  } catch (error) {
    throw failedStep(description, error)
  }
}
