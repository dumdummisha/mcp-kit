import { randomUUID } from 'node:crypto'
import { type Dirent } from 'node:fs'
import { lstat, mkdir, readdir, readlink, realpath, rename, symlink, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

import { hasErrorCode } from './errors.js'
import { ifPresent, statIfPresent } from './fs.js'
import { Logger } from './logger.js'

const logger = new Logger('ClientFiles')

// Where a sync reads the package's files from and where it links them.
export interface ISyncContext {
  // The package folder that holds skills/ and commands/.
  packageRoot: string
  home: string
  // Read for CLAUDE_CONFIG_DIR, OPENCODE_CONFIG_DIR and XDG_CONFIG_HOME, which move the clients' folders.
  env: NodeJS.ProcessEnv
}

// A name the package wants in a client folder that something else holds; the sync leaves it as it is.
export interface IClientFileConflict {
  path: string
  // What is there: "a folder", "a file", "a special file" or "a link to <path>".
  found: string
  // The path the package's link would point at.
  wanted: string
}

export interface ISyncResult {
  linked: string[]
  replaced: string[]
  removed: string[]
  conflicts: IClientFileConflict[]
}

type Entry =
  { type: 'absent' } | { type: 'link'; target: string; isDangling: boolean } | { type: 'other'; description: string }

// The context of the running server: its entry is <package>/dist/cli.js (or <package>/src/cli.ts), so the package is
// the folder above the entry's folder, with links resolved, so a server started through a linked path finds its own
// links.
export const processSyncContext = async (): Promise<ISyncContext> => {
  const [, entry] = process.argv

  if (entry === undefined) {
    throw new Error('The process has no entry script, so the package folder holding skills/ and commands/ is unknown')
  }

  return { packageRoot: dirname(dirname(await realpath(entry))), home: homedir(), env: process.env }
}

// Links each skill folder skills/<name>/ of the package into the skill folders the clients read, and each command file
// commands/<name>.md into their command folders, as whole-folder and whole-file symbolic links:
// - <claude>/skills: Claude Code and OpenCode; ~/.agents/skills: Codex, Antigravity and OpenCode. Claude Code reads no
//   other global folder and Codex and Antigravity do not read ~/.claude/skills, so these two reach all four clients
//   (measured 2026-12-09 with Claude Code 2.1.339, OpenCode 2.4.5, Codex 0.174.0 and Antigravity 1.5.25).
// - <claude>/commands: Claude Code; <opencode>/commands: OpenCode. Codex and Antigravity read no command folder
//   (measured, same date).
// A link is the package's own when its target is inside the package's skills/ or commands/ folder. The sync creates a
// missing link, replaces an own link that points elsewhere and a broken link (its target is gone, so no client loads it
// and no package can still use it, as when the checkout was moved), and removes an own link the package no longer wants.
// Anything else at a wanted name is a conflict, left untouched and reported. Every change is atomic within its folder,
// so concurrent starts of one server never leave a half-made link, and a name two servers want is kept by the first.
// Reports every change and conflict through the logger and returns them.
export const syncClientFiles = async ({ packageRoot, home, env }: ISyncContext): Promise<ISyncResult> => {
  const root = await realpath(packageRoot)
  const claude = configFolder(env, 'CLAUDE_CONFIG_DIR') ?? join(home, '.claude')
  const opencodeParent = configFolder(env, 'XDG_CONFIG_HOME') ?? join(home, '.config')
  const opencode = configFolder(env, 'OPENCODE_CONFIG_DIR') ?? join(opencodeParent, 'opencode')
  const skills = join(root, 'skills')
  const commands = join(root, 'commands')
  const result: ISyncResult = { linked: [], replaced: [], removed: [], conflicts: [] }

  const kinds = [
    {
      source: skills,
      names: await entryNames(skills, (entry) => entry.isDirectory()),
      folders: [join(claude, 'skills'), join(home, '.agents', 'skills')],
    },
    {
      source: commands,
      names: await entryNames(commands, (entry) => entry.isFile() && entry.name.endsWith('.md')),
      folders: [join(claude, 'commands'), join(opencode, 'commands')],
    },
  ]

  for (const { source, names, folders } of kinds) {
    for (const folder of folders) {
      await syncFolder(folder, source, names, result)
    }
  }

  report(result)

  return result
}

// Claude Code takes its folder from CLAUDE_CONFIG_DIR, defaulting to ~/.claude, and refuses a value that is not an
// absolute path (Claude Code 2.1.339's own messages). OpenCode takes its folder from OPENCODE_CONFIG_DIR, else
// $XDG_CONFIG_HOME/opencode, else ~/.config/opencode, and ignores an empty XDG_CONFIG_HOME (measured with
// `opencode debug paths config`, OpenCode 2.4.5). An empty value counts as unset; a relative one is refused, since the
// client resolves it against its own working folder, which the server does not share.
const configFolder = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const value = env[name]

  if (value === undefined || value === '') {
    return undefined
  }

  if (!isAbsolute(value)) {
    throw new Error(`${name} is "${value}", not an absolute path, so the folder the client reads is unknown`)
  }

  return value
}

// The sorted names of the entries a package folder holds that count, or none when the package has no such folder.
const entryNames = async (folder: string, counts: (entry: Dirent) => boolean): Promise<string[]> => {
  const entries = (await ifPresent(readdir(folder, { withFileTypes: true }))) ?? []

  return entries
    .filter(counts)
    .map((entry) => entry.name)
    .sort()
}

// Places every wanted link first and only then removes own links: a concurrent start of the same server that finds this
// one's temporary link and removes it has by then put the right link in place itself.
const syncFolder = async (folder: string, source: string, names: string[], result: ISyncResult): Promise<void> => {
  const isOwn = (target: string): boolean => target.startsWith(`${source}${sep}`)

  // The client may be installed later, so a missing folder is created; a package with nothing to link creates none.
  if (names.length > 0) {
    await mkdir(folder, { recursive: true })
  }

  for (const name of names) {
    await placeLink(join(folder, name), join(source, name), isOwn, result)
  }

  const present = (await ifPresent(readdir(folder))) ?? []

  for (const name of present.sort()) {
    if (names.includes(name)) {
      continue
    }

    const path = join(folder, name)
    const entry = await describe(path)

    if (entry.type === 'link' && isOwn(entry.target) && (await ranIfPresent(unlink(path)))) {
      result.removed.push(path)
    }
  }
}

const placeLink = async (
  path: string,
  target: string,
  isOwn: (target: string) => boolean,
  result: ISyncResult
): Promise<void> => {
  const entry = await describe(path)

  if (entry.type === 'absent') {
    // Creating the link fails when another start made the name first; what it made is then judged like any entry.
    try {
      await symlink(target, path)
      result.linked.push(path)

      return
    } catch (error) {
      if (!hasErrorCode(error, 'EEXIST')) {
        throw error
      }
    }

    judge(path, target, await describe(path), result)

    return
  }

  if (entry.type === 'link' && entry.target !== target && (isOwn(entry.target) || entry.isDangling)) {
    await replaceLink(path, target, result)

    return
  }

  judge(path, target, entry, result)
}

// A new link made beside the old one and renamed over it, so a reader sees the old link or the new one, never neither.
const replaceLink = async (path: string, target: string, result: ISyncResult): Promise<void> => {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)

  await symlink(target, temporary)

  // A concurrent start of the same server removes the temporary link as an own one it does not want only after placing
  // the right link itself.
  if (!(await ranIfPresent(rename(temporary, path)))) {
    judge(path, target, await describe(path), result)

    return
  }

  result.replaced.push(path)
}

// An entry the sync leaves as it is: the wanted link, or a conflict.
const judge = (path: string, target: string, entry: Entry, result: ISyncResult): void => {
  if (entry.type === 'link' && entry.target === target) {
    return
  }

  result.conflicts.push({ path, found: foundAt(entry), wanted: target })
}

const foundAt = (entry: Entry): string => {
  switch (entry.type) {
    case 'absent':
      return 'nothing'
    case 'link':
      return `a link to ${entry.target}`
    case 'other':
      return entry.description
  }
}

// Whether an operation on a path ran: false when nothing was there (a concurrent start removed it); any other failure
// is thrown.
const ranIfPresent = async (operation: Promise<void>): Promise<boolean> =>
  (await ifPresent(operation.then(() => true))) === true

// An entry that disappears while it is read (a concurrent start removing its temporary link) counts as absent.
const describe = async (path: string): Promise<Entry> => {
  const stats = await ifPresent(lstat(path))

  if (stats === undefined) {
    return { type: 'absent' }
  }

  if (!stats.isSymbolicLink()) {
    const description = stats.isDirectory() ? 'a folder' : stats.isFile() ? 'a file' : 'a special file'

    return { type: 'other', description }
  }

  const link = await ifPresent(readlink(path))

  if (link === undefined) {
    return { type: 'absent' }
  }

  return { type: 'link', target: resolve(dirname(path), link), isDangling: (await statIfPresent(path)) === undefined }
}

const report = ({ linked, replaced, removed, conflicts }: ISyncResult): void => {
  for (const path of linked) {
    logger.log(`Linked ${path}`)
  }

  for (const path of replaced) {
    logger.log(`Replaced the link at ${path}`)
  }

  for (const path of removed) {
    logger.log(`Removed ${path}: the package no longer links anything there`)
  }

  for (const { path, found, wanted } of conflicts) {
    logger.warn(
      `Left ${path} as it is: it is ${found}, and this server wants a link to ${wanted} there. Move it away and run ` +
        "the server's sync command to link it."
    )
  }
}
