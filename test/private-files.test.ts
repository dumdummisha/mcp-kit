import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  createPrivateFile,
  ensurePrivateDirectory,
  type IRefusedObject,
  readPrivateFile,
  stateDirectory,
  UnsafePrivateFileError,
  writePrivateFile,
} from '../src/private-files.js'

// A signal for calls no test cancels.
const UNCANCELLED = { signal: new AbortController().signal }
const RECOVERY = ({ path, kind }: IRefusedObject): string => `Remove the ${kind} ${path}.`

afterEach(() => {
  vi.restoreAllMocks()
})

// A private parent folder, with the state folder inside it not yet created; returns a file path in the state folder.
const stateFile = async (name = 'secret'): Promise<string> => {
  const parent = await mkdtemp(join(tmpdir(), 'mcp-kit-private-'))
  onTestFinished(() => rm(parent, { recursive: true, force: true }))

  return join(parent, 'state', name)
}

const modeOf = async (path: string): Promise<number> => (await stat(path)).mode & 0o777

// Windows keeps no POSIX modes and the kit reads no permissions there (it does not guard against other accounts on the
// same PC), so the tests of modes and of refusals for permissions run on POSIX only.
const isWindows = process.platform === 'win32'

// A text as a regular expression matching it literally; a Windows path's backslashes would read as escapes.
const literally = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

describe('[private-files] Private state files', () => {
  it("should name the server's state folder in the home folder", () => {
    expect(stateDirectory('misha-example')).toBe(join(homedir(), '.misha-example'))
  })

  it('should read null while the file or its folder does not exist, without creating either', async () => {
    const path = await stateFile()

    expect(await readPrivateFile(path, UNCANCELLED)).toBe(null)
    await expect(stat(join(path, '..'))).rejects.toThrow('ENOENT')
  })

  it('should replace a file whole, leaving only it in its folder', async () => {
    // Act
    const path = await stateFile()
    await writePrivateFile(path, 'first\n', UNCANCELLED)
    await writePrivateFile(path, 'second\n', UNCANCELLED)

    // Assert
    expect(await readPrivateFile(path, UNCANCELLED)).toBe('second\n')
    expect(await readdir(join(path, '..'))).toStrictEqual(['secret'])
  })

  it.skipIf(isWindows)(
    'should write a file 0600 in a folder created 0700, and keep it 0600 when it replaces it',
    async () => {
      // Act
      const path = await stateFile()
      await writePrivateFile(path, 'first\n', UNCANCELLED)
      const created = await modeOf(path)
      await writePrivateFile(path, 'second\n', UNCANCELLED)

      // Assert
      expect({ created, replaced: await modeOf(path), folder: await modeOf(join(path, '..')) }).toStrictEqual({
        created: 0o600,
        replaced: 0o600,
        folder: 0o700,
      })
    }
  )

  it('should replace a file another handle holds open for reading', async () => {
    // Arrange - a reader in this or another server process has the old content open
    const path = await stateFile()
    await writePrivateFile(path, 'old\n', UNCANCELLED)
    const reader = await open(path, 'r')
    onTestFinished(() => reader.close())

    // Act
    await writePrivateFile(path, 'new\n', UNCANCELLED)

    // Assert
    expect(await readPrivateFile(path, UNCANCELLED)).toBe('new\n')
    expect(await reader.readFile('utf8')).toBe('old\n')
  })

  it.for<[string, (path: string) => Promise<unknown>, string | null]>([
    ['no file', () => Promise.resolve(), null],
    ['a private file', (path) => writeFile(path, 'old', { mode: 0o600 }), null],
    ...(isWindows
      ? []
      : [
          [
            'a file other accounts can read',
            (path: string) => writeFile(path, 'old', { mode: 0o644 }),
            'is readable by other accounts',
          ] as [string, (path: string) => Promise<unknown>, string | null],
        ]),
    ['a symbolic link', (path) => symlink(`${path}.target`, path), 'is a symbolic link'],
  ])('should replace %s, returning what was unsafe about it with the recovery', async ([, arrange, problem]) => {
    // Arrange - the folder exists private, with the given file in place
    const path = await stateFile()
    await mkdir(dirname(path), { mode: 0o700 })
    await writeFile(`${path}.target`, 'elsewhere', { mode: 0o600 })
    await arrange(path)

    // Act
    const replaced = await writePrivateFile(path, 'new\n', { ...UNCANCELLED, recovery: RECOVERY })

    // Assert
    expect(replaced?.problem ?? null).toStrictEqual(problem === null ? null : expect.stringContaining(problem))
    expect(replaced?.message.endsWith(` Remove the file ${path}.`) ?? true).toBe(true)
    expect(await readPrivateFile(path, UNCANCELLED)).toBe('new\n')
    expect(await readFile(`${path}.target`, 'utf8')).toBe('elsewhere')

    // POSIX: the replacement is exactly 0600, which readPrivateFile alone would not show (it refuses only group and
    // other access). Windows keeps no POSIX modes.
    if (!isWindows) {
      expect(await modeOf(path)).toBe(0o600)
    }
  })

  it('should create a file once and give every later and concurrent creator the content that won', async () => {
    // Arrange
    const path = await stateFile()

    // Act
    const contents = await Promise.all(
      Array.from({ length: 20 }, (_, index) => createPrivateFile(path, `${index}`, UNCANCELLED))
    )

    const later = await createPrivateFile(path, 'later', UNCANCELLED)

    // Assert
    expect(new Set(contents).size).toBe(1)
    expect(later).toBe(contents[0])
    expect(await readFile(path, 'utf8')).toBe(contents[0])
    expect(await readdir(join(path, '..'))).toStrictEqual(['secret'])
  })

  it('should remove its temporary file when writing fails', async () => {
    // Arrange - every file handle's writeFile fails once, as on a full disk
    const path = await stateFile()
    await mkdir(join(path, '..'), { mode: 0o700 })
    const probe = await open(join(path, '..', 'probe'), 'w')
    const fileHandle = Object.getPrototypeOf(probe) as { writeFile: () => Promise<void> }
    await probe.close()
    await rm(join(path, '..', 'probe'))
    vi.spyOn(fileHandle, 'writeFile').mockRejectedValueOnce(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }))

    // Act
    const writing = writePrivateFile(path, 'content', UNCANCELLED)

    // Assert
    await expect(writing).rejects.toThrow(/^Writing .*\.tmp failed: ENOSPC$/u)
    expect(await readdir(join(path, '..'))).toStrictEqual([])
  })

  it('should name the step that failed when the filesystem refuses', async () => {
    // A file holds the name of the folder's parent, so the folder cannot be created under it.
    const path = await stateFile()
    await writeFile(join(path, '..'), '')

    await expect(writePrivateFile(join(path, 'inner'), 'content', UNCANCELLED)).rejects.toThrow(
      `Creating the folder ${path} failed: ENOTDIR`
    )
  })

  // The signal stops the access-list check's child process, which only POSIX runs.
  it.skipIf(isWindows)('should stop as ABORTED, not as a failed step, when its signal is aborted', async () => {
    // Arrange
    const path = await stateFile()
    const cancel = new AbortController()

    // Act - the abort lands while the folder's access control list check is under way
    const writing = writePrivateFile(path, 'content', { signal: cancel.signal })
    cancel.abort()

    // Assert
    await expect(writing).rejects.toMatchObject({
      code: 'ABORTED',
      message: `Listing the access control list of ${dirname(path)} with /bin/ls was aborted.`,
    })
  })

  it.for<[string, (path: string) => Promise<unknown>, string, 'directory' | 'file']>([
    ...(isWindows
      ? []
      : ([
          [
            'a file other accounts can read',
            (path: string) => chmod(path, 0o644),
            'is readable by other accounts',
            'file',
          ],
          [
            'a folder other accounts can enter',
            (path: string) => chmod(join(path, '..'), 0o755),
            'is readable by other accounts',
            'directory',
          ],
          // mkfifo is POSIX; Windows has no FIFO at a file path.
          [
            'a FIFO in place of the file, without blocking on it',
            async (path: string) => {
              await rm(path)
              await promisify(execFile)('/usr/bin/mkfifo', ['-m', '600', path])
            },
            'is not a regular file',
            'file',
          ],
        ] as [string, (path: string) => Promise<unknown>, string, 'directory' | 'file'][])),
    [
      'a symbolic link in place of the file',
      async (path) => {
        await writeFile(`${path}.target`, 'elsewhere', { mode: 0o600 })
        await rm(path)
        await symlink(`${path}.target`, path)
      },
      'is a symbolic link',
      'file',
    ],
  ])('should refuse %s, with the recovery for the refused object', async ([, makeUnsafe, problem, kind]) => {
    // Arrange
    const path = await stateFile()
    await writePrivateFile(path, 'content', UNCANCELLED)
    await makeUnsafe(path)

    // Act
    const reading = readPrivateFile(path, { ...UNCANCELLED, recovery: RECOVERY })

    // Assert
    const refused = { path: kind === 'file' ? path : dirname(path), kind }
    await expect(reading).rejects.toThrow(UnsafePrivateFileError)
    await expect(reading).rejects.toMatchObject({ refused })
    await expect(reading).rejects.toThrow(`${refused.path} ${problem}`)
    await expect(reading).rejects.toThrow(new RegExp(`\\. Remove the ${kind} ${literally(refused.path)}\\.$`, 'u'))
  })

  it.runIf(process.platform === 'darwin')('should refuse a file an access control list opens to others', async () => {
    const path = await stateFile()
    await writePrivateFile(path, 'content', UNCANCELLED)
    await promisify(execFile)('/bin/chmod', ['+a', 'group:everyone allow read', path])

    await expect(readPrivateFile(path, UNCANCELLED)).rejects.toThrow('access control list')
  })
})

describe('[private-files] ensurePrivateDirectory', () => {
  it('should create a missing folder and accept it as it is on the next call', async () => {
    // Arrange
    const directory = dirname(await stateFile())

    // Act
    await ensurePrivateDirectory(directory, UNCANCELLED)
    await ensurePrivateDirectory(directory, UNCANCELLED)

    // Assert
    expect(await readdir(directory)).toStrictEqual([])
    expect(isWindows || (await modeOf(directory)) === 0o700).toBe(true)
  })

  it.for<[string, (directory: string) => Promise<unknown>, string]>([
    ...(isWindows
      ? []
      : [
          [
            'a folder other accounts can enter',
            (directory: string) => mkdir(directory, { mode: 0o755 }),
            'is readable by other accounts',
          ] as [string, (directory: string) => Promise<unknown>, string],
        ]),
    [
      'a symbolic link to a private folder',
      async (directory) => {
        await mkdir(`${directory}.target`, { mode: 0o700 })
        await symlink(`${directory}.target`, directory)
      },
      'is not a regular directory',
    ],
    [
      'a file in place of the folder',
      (directory) => writeFile(directory, '', { mode: 0o600 }),
      'is not a regular directory',
    ],
  ])('should refuse %s, as the readers refuse the folder of a file', async ([, arrange, problem]) => {
    // Arrange
    const directory = dirname(await stateFile())
    await arrange(directory)

    // Act
    const ensuring = ensurePrivateDirectory(directory, { ...UNCANCELLED, recovery: RECOVERY })

    // Assert
    await expect(ensuring).rejects.toThrow(UnsafePrivateFileError)
    await expect(ensuring).rejects.toMatchObject({ refused: { path: directory, kind: 'directory' } })
    await expect(ensuring).rejects.toThrow(`${directory} ${problem}`)
    await expect(ensuring).rejects.toThrow(new RegExp(`\\. Remove the directory ${literally(directory)}\\.$`, 'u'))
  })
})
