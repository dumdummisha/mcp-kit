import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { type ISyncContext, type ISyncResult, syncClientFiles } from '../src/client-files.js'
import { ifPresent } from '../src/fs.js'
import { readPrivateFile, writePrivateFile } from '../src/private-files.js'
import { isBusy } from '../src/sqlite-lock.js'

// The record read is a step under the sync's lock, and the first record write names the links before any is made; a
// test replaces either once to act while the lock is held, or to stop the sync right after the write.
vi.mock('../src/private-files.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/private-files.js')>()

  return { ...actual, readPrivateFile: vi.fn(actual.readPrivateFile), writePrivateFile: vi.fn(actual.writePrivateFile) }
})

const { readPrivateFile: readRecord, writePrivateFile: writeRecord } =
  await vi.importActual<typeof import('../src/private-files.js')>('../src/private-files.js')

// Whether the test folder's volume tells names apart by case (APFS by default does not).
const isCaseSensitive = async (folder: string): Promise<boolean> => {
  await writeFile(join(folder, 'Case'), '')

  return (await ifPresent(lstat(join(folder, 'case')))) === undefined
}

// Replacing a link renames a new link over it, which Windows refuses for a folder link (EPERM); linking skills on
// Windows is not part of the kit's Windows support yet, so the cases that replace a link run on POSIX only. Windows also
// keeps no permission bits that could make a folder refuse a write.
const isWindows = process.platform === 'win32'

const NO_CHANGE: ISyncResult = { linked: [], replaced: [], removed: [], conflicts: [] }

// Holds the lock file named by its argument, as a sync does, and says so on stdout; it lives until it is killed.
const HOLD_LOCK = `const { DatabaseSync } = require('node:sqlite')
const lock = new DatabaseSync(process.argv[1], { timeout: 0 })
lock.exec('BEGIN IMMEDIATE')
process.stdout.write('held')
process.stdin.resume()`

// The sync logs every change and conflict to stderr; the tests read its result instead.
beforeEach(() => {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})

afterEach(() => {
  vi.restoreAllMocks()
})

// A private folder, with links resolved, so the paths the sync records compare equal to paths built from it.
const temporaryFolder = async (): Promise<string> => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'mcp-kit-client-files-')))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))

  return folder
}

// A package named after its folder, with the skill folders and command files named, under the folder given.
const makePackage = async (
  folder: string,
  name: string,
  { skills = [], commands = [] }: { skills?: string[]; commands?: string[] }
): Promise<string> => {
  const root = join(folder, name)
  await mkdir(join(root, 'commands'), { recursive: true })
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: `misha-${basename(name)}` }))

  for (const skill of skills) {
    await mkdir(join(root, 'skills', skill), { recursive: true })
    await writeFile(join(root, 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: A skill.\n---\n`)
  }

  for (const command of commands) {
    await writeFile(join(root, 'commands', `${command}.md`), 'Run it.\n')
  }

  return root
}

// A context whose HOME and kit state folder are under the test's folder.
const contextFor = (folder: string, packageRoot: string, home = 'home', env = {}): ISyncContext => ({
  packageRoot,
  home: join(folder, home),
  env,
  stateFolder: join(folder, 'state'),
})

const skillFolders = (home: string): string[] => [join(home, '.claude', 'skills'), join(home, '.agents', 'skills')]

// Whether the lock was free: takes it with no wait and lets it go at once; false when another connection holds it.
const tryLock = (path: string): boolean => {
  const db = new DatabaseSync(path, { timeout: 0 })

  try {
    db.exec('BEGIN IMMEDIATE')
    db.exec('ROLLBACK')

    return true
  } catch (error) {
    if (!isBusy(error)) {
      throw error
    }

    return false
  } finally {
    db.close()
  }
}

describe('[client-files] syncClientFiles - linking a package into the clients', () => {
  it('should link each skill and command into both of its folders, and record every link it made', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['beta', 'alpha'], commands: ['run'] })
    await writeFile(join(root, 'commands', 'notes.txt'), 'Not a command.\n')

    // Act
    const result = await syncClientFiles(contextFor(folder, root))

    // Assert
    const links = [
      [join(home, '.claude', 'skills', 'alpha'), join(root, 'skills', 'alpha')],
      [join(home, '.agents', 'skills', 'alpha'), join(root, 'skills', 'alpha')],
      [join(home, '.claude', 'skills', 'beta'), join(root, 'skills', 'beta')],
      [join(home, '.agents', 'skills', 'beta'), join(root, 'skills', 'beta')],
      [join(home, '.claude', 'commands', 'run.md'), join(root, 'commands', 'run.md')],
      [join(home, '.config', 'opencode', 'commands', 'run.md'), join(root, 'commands', 'run.md')],
    ]

    const record = JSON.parse(await readFile(join(folder, 'state', 'client-links.json'), 'utf8')) as {
      links: { path: string; text: string; package: string }[]
    }

    expect(result).toStrictEqual({ ...NO_CHANGE, linked: links.map(([path]) => path) })
    expect(await Promise.all(links.map(([path]) => readlink(path ?? '')))).toStrictEqual(links.map(([, to]) => to))
    expect(record.links.map(({ path, text, package: owner }) => [path, text, owner])).toStrictEqual(
      links.map(([path, text]) => [path, text, 'misha-pkg'])
    )
  })

  it('should change nothing when the links are already in place', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const context = contextFor(folder, await makePackage(folder, 'pkg', { skills: ['alpha'] }))
    await syncClientFiles(context)

    // Act
    const result = await syncClientFiles(context)

    // Assert
    expect(result).toStrictEqual(NO_CHANGE)
  })

  it('should remove only its recorded links to a dropped skill, never a link it has no record of', async () => {
    // Arrange - an alias to a live skill, a link through an offline folder link, and a looping link, none recorded
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha', 'beta'] })
    const context = contextFor(folder, root)
    await syncClientFiles(context)
    await rm(join(root, 'skills', 'beta'), { recursive: true })
    await symlink(join(folder, 'volume', 'shared'), join(root, 'skills', 'shared'))
    const kept = { 'alpha-alias': join(root, 'skills', 'alpha'), 'my-guide': join(root, 'skills', 'shared', 'guide') }

    for (const [name, text] of Object.entries(kept)) {
      await symlink(text, join(home, '.agents', 'skills', name))
    }

    await symlink('loop', join(home, '.agents', 'skills', 'loop'))

    // Act
    const result = await syncClientFiles(context)

    // Assert
    expect(result).toStrictEqual({
      ...NO_CHANGE,
      removed: [join(home, '.claude', 'skills', 'beta'), join(home, '.agents', 'skills', 'beta')],
    })

    expect((await readdir(join(home, '.agents', 'skills'))).sort()).toStrictEqual([
      'alpha',
      'alpha-alias',
      'loop',
      'my-guide',
    ])

    for (const [name, text] of Object.entries(kept)) {
      expect(await readlink(join(home, '.agents', 'skills', name))).toBe(text)
    }
  })

  it.skipIf(isWindows)('should relink its recorded links after the checkout moved', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const before = await makePackage(folder, 'pkg', { skills: ['alpha'], commands: ['run'] })
    await syncClientFiles(contextFor(folder, before))
    const after = join(folder, 'moved', 'pkg')
    await mkdir(join(folder, 'moved'))
    await rename(before, after)

    // Act
    const result = await syncClientFiles(contextFor(folder, after))

    // Assert
    expect(result).toStrictEqual({
      ...NO_CHANGE,
      replaced: [
        join(home, '.claude', 'skills', 'alpha'),
        join(home, '.agents', 'skills', 'alpha'),
        join(home, '.claude', 'commands', 'run.md'),
        join(home, '.config', 'opencode', 'commands', 'run.md'),
      ],
    })

    expect(await readlink(join(home, '.agents', 'skills', 'alpha'))).toBe(join(after, 'skills', 'alpha'))
  })

  it('should take every link it has no record of as taken, broken or not, even one with the text it wants', async () => {
    // Arrange - a hand-made link with exactly the wanted text, and a command link to a file on an unmounted volume
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha'], commands: ['run'] })
    await mkdir(join(home, '.claude', 'skills'), { recursive: true })
    await mkdir(join(home, '.config', 'opencode', 'commands'), { recursive: true })
    await symlink(join(root, 'skills', 'alpha'), join(home, '.claude', 'skills', 'alpha'))
    await symlink(join(folder, 'volume', 'run.md'), join(home, '.config', 'opencode', 'commands', 'run.md'))

    // Act
    const result = await syncClientFiles(contextFor(folder, root))

    // Assert - neither name is linked in its other folder
    expect(result).toStrictEqual({
      ...NO_CHANGE,
      conflicts: [
        {
          path: join(home, '.claude', 'skills', 'alpha'),
          found: `a link to ${join(root, 'skills', 'alpha')}`,
          wanted: join(root, 'skills', 'alpha'),
        },
        {
          path: join(home, '.config', 'opencode', 'commands', 'run.md'),
          found: `a link to ${join(folder, 'volume', 'run.md')}`,
          wanted: join(root, 'commands', 'run.md'),
        },
      ],
    })

    expect(await readdir(join(home, '.agents', 'skills'))).toStrictEqual([])
    expect(await readdir(join(home, '.claude', 'commands'))).toStrictEqual([])
  })

  it('should leave a real folder at a wanted name as it is, report it, and link that name in no folder', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha'] })
    await mkdir(join(home, '.claude', 'skills', 'alpha'), { recursive: true })
    await writeFile(join(home, '.claude', 'skills', 'alpha', 'SKILL.md'), 'hand-made\n')

    // Act
    const result = await syncClientFiles(contextFor(folder, root))

    // Assert
    expect(result).toStrictEqual({
      ...NO_CHANGE,
      conflicts: [
        { path: join(home, '.claude', 'skills', 'alpha'), found: 'a folder', wanted: join(root, 'skills', 'alpha') },
      ],
    })

    expect(await readFile(join(home, '.claude', 'skills', 'alpha', 'SKILL.md'), 'utf8')).toBe('hand-made\n')
    expect(await readdir(join(home, '.agents', 'skills'))).toStrictEqual([])
  })

  it("should not fill a folder when another package's recorded link holds the name in the other folder", async () => {
    // Arrange - the first package's Claude link was removed by hand; its link in ~/.agents/skills stays
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const first = await makePackage(folder, 'first', { skills: ['alpha'] })
    const second = await makePackage(folder, 'second', { skills: ['alpha'] })
    await syncClientFiles(contextFor(folder, first))
    await rm(join(home, '.claude', 'skills', 'alpha'))

    // Act
    const result = await syncClientFiles(contextFor(folder, second))

    // Assert
    expect(result.conflicts.map(({ path }) => path)).toStrictEqual([join(home, '.agents', 'skills', 'alpha')])
    expect(await readdir(join(home, '.claude', 'skills'))).toStrictEqual([])
  })

  it('should drop from its record a link someone changed, leave the link, and take the name as a conflict', async () => {
    // Arrange - the owner points the recorded ~/.agents/skills/alpha at a folder of their own
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha'] })
    const context = contextFor(folder, root)
    await syncClientFiles(context)
    await rm(join(home, '.agents', 'skills', 'alpha'))
    await symlink(join(folder, 'mine'), join(home, '.agents', 'skills', 'alpha'))

    // Act
    const result = await syncClientFiles(context)
    const again = await syncClientFiles(context)

    // Assert
    const record = await readFile(join(folder, 'state', 'client-links.json'), 'utf8')

    expect(result.conflicts.map(({ path }) => path)).toStrictEqual([join(home, '.agents', 'skills', 'alpha')])
    expect(again).toStrictEqual(result)
    expect(await readlink(join(home, '.agents', 'skills', 'alpha'))).toBe(join(folder, 'mine'))
    expect(record).not.toContain(join(home, '.agents', 'skills', 'alpha'))
  })

  it('should take two client folders with one real path as one destination', async () => {
    // Arrange - ~/.claude/skills is a link to ~/.agents/skills
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha'] })
    await mkdir(join(home, '.agents', 'skills'), { recursive: true })
    await mkdir(join(home, '.claude'), { recursive: true })
    await symlink(join(home, '.agents', 'skills'), join(home, '.claude', 'skills'))
    const context = contextFor(folder, root)

    // Act
    const first = await syncClientFiles(context)
    const second = await syncClientFiles(context)

    // Assert
    expect(first).toStrictEqual({ ...NO_CHANGE, linked: [join(home, '.agents', 'skills', 'alpha')] })
    expect(second).toStrictEqual(NO_CHANGE)
  })

  it.skipIf(isWindows)(
    'should report the conflicts it found, keep the record of what it linked, and fail when a folder rejects a write',
    async () => {
      // Arrange - a hand-made skill folder, and an OpenCode command folder nobody may write to
      const folder = await temporaryFolder()
      const home = join(folder, 'home')
      const root = await makePackage(folder, 'pkg', { skills: ['alpha'], commands: ['run'] })
      const written = vi.mocked(process.stderr.write)
      const locked = join(home, '.config', 'opencode', 'commands')
      await mkdir(join(home, '.claude', 'skills', 'alpha'), { recursive: true })
      await mkdir(locked, { recursive: true })
      await chmod(locked, 0o500)
      onTestFinished(() => chmod(locked, 0o700))

      // Act
      const syncing = syncClientFiles(contextFor(folder, root))

      // Assert
      await expect(syncing).rejects.toThrow(join(locked, 'run.md'))
      expect(written.mock.calls.map(([line]) => String(line).slice(0, 25))).toContain('WARN  [ClientFiles] Left ')
      expect(await readFile(join(folder, 'state', 'client-links.json'), 'utf8')).toContain(
        join(home, '.claude', 'commands', 'run.md')
      )
    }
  )

  it.for(['a first install', ...(isWindows ? [] : ['a moved checkout'])])(
    'should complete %s that stopped right after recording what it would link',
    async (scenario) => {
      // Arrange
      const folder = await temporaryFolder()
      const home = join(folder, 'home')
      let root = await makePackage(folder, 'pkg', { skills: ['alpha'] })

      if (scenario === 'a moved checkout') {
        await syncClientFiles(contextFor(folder, root))
        await mkdir(join(folder, 'moved'))
        await rename(root, join(folder, 'moved', 'pkg'))
        root = join(folder, 'moved', 'pkg')
      }

      vi.mocked(writePrivateFile).mockImplementationOnce(async (...args) => {
        await writeRecord(...args)
        throw new Error('the server was stopped')
      })

      // Act
      await expect(syncClientFiles(contextFor(folder, root))).rejects.toThrow('the server was stopped')
      const result = await syncClientFiles(contextFor(folder, root))

      // Assert
      const paths = skillFolders(home).map((skills) => join(skills, 'alpha'))

      expect(result).toStrictEqual(
        scenario === 'a moved checkout' ? { ...NO_CHANGE, replaced: paths } : { ...NO_CHANGE, linked: paths }
      )

      expect(await syncClientFiles(contextFor(folder, root))).toStrictEqual(NO_CHANGE)
    }
  )

  it.skipIf(isWindows)(
    'should fail a start queued behind a move of its checkout and leave the moved checkout its links',
    async () => {
      // Arrange - the test holds the lock while one start waits from the old path and the checkout moves
      const folder = await temporaryFolder()
      const home = join(folder, 'home')
      const before = await makePackage(folder, 'pkg', { skills: ['alpha'] })
      await syncClientFiles(contextFor(folder, before))
      const lock = new DatabaseSync(join(folder, 'state', 'client-links.lock'), { timeout: 0 })
      lock.exec('BEGIN IMMEDIATE')
      const queued = syncClientFiles(contextFor(folder, before))
      await mkdir(join(folder, 'moved'))
      const after = join(folder, 'moved', 'pkg')
      await rename(before, after)
      const current = syncClientFiles(contextFor(folder, after))

      // Act
      lock.exec('ROLLBACK')
      lock.close()
      const [queuedOutcome, currentOutcome] = await Promise.allSettled([queued, current])

      // Assert
      expect(queuedOutcome.status).toBe('rejected')
      expect(currentOutcome.status).toBe('fulfilled')

      for (const skills of skillFolders(home)) {
        expect(await readlink(join(skills, 'alpha'))).toBe(join(after, 'skills', 'alpha'))
      }

      expect(await syncClientFiles(contextFor(folder, after))).toStrictEqual(NO_CHANGE)
    }
  )

  it.skipIf(isWindows)(
    'should never prune links another checkout of the package made for a file this checkout lacks',
    async () => {
      // Arrange - two checkouts of one package; only the first has the extra skill
      const folder = await temporaryFolder()
      const home = join(folder, 'home')
      const first = await makePackage(folder, 'a/pkg', { skills: ['alpha', 'extra'] })
      const second = await makePackage(folder, 'b/pkg', { skills: ['alpha'] })
      await syncClientFiles(contextFor(folder, first))

      // Act
      const result = await syncClientFiles(contextFor(folder, second))

      // Assert - the second relinks the shared name and leaves the first checkout's extra skill linked
      expect(result).toStrictEqual({
        ...NO_CHANGE,
        replaced: skillFolders(home).map((skills) => join(skills, 'alpha')),
      })

      for (const skills of skillFolders(home)) {
        expect(await readlink(join(skills, 'extra'))).toBe(join(first, 'skills', 'extra'))
      }
    }
  )

  it('should forget a recorded link whose folder now resolves elsewhere, without touching what is there', async () => {
    // Arrange - ~/.claude/commands becomes a link to a dotfiles folder holding the owner's link with the same text
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { commands: ['ship'] })
    await syncClientFiles(contextFor(folder, root))
    await rm(join(home, '.claude', 'commands'), { recursive: true })
    await mkdir(join(folder, 'dotfiles', 'commands'), { recursive: true })
    await symlink(join(root, 'commands', 'ship.md'), join(folder, 'dotfiles', 'commands', 'ship.md'))
    await symlink(join(folder, 'dotfiles', 'commands'), join(home, '.claude', 'commands'))
    await rm(join(root, 'commands', 'ship.md'))

    // Act
    const result = await syncClientFiles(contextFor(folder, root))

    // Assert
    expect(result).toStrictEqual({ ...NO_CHANGE, removed: [join(home, '.config', 'opencode', 'commands', 'ship.md')] })
    expect(await readlink(join(folder, 'dotfiles', 'commands', 'ship.md'))).toBe(join(root, 'commands', 'ship.md'))
    expect(await readFile(join(folder, 'state', 'client-links.json'), 'utf8')).toBe('{"links":[]}')
  })

  it('should not take a link in a folder that now resolves elsewhere for its own, even with its recorded text', async () => {
    // Arrange - ~/.claude/commands becomes a link to a dotfiles folder holding the owner's link to the old checkout,
    // then the checkout moves
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const before = await makePackage(folder, 'pkg', { commands: ['ship'] })
    await syncClientFiles(contextFor(folder, before))
    const dotfiles = join(folder, 'dotfiles', 'commands')
    await rm(join(home, '.claude', 'commands'), { recursive: true })
    await mkdir(dotfiles, { recursive: true })
    await symlink(join(before, 'commands', 'ship.md'), join(dotfiles, 'ship.md'))
    await symlink(dotfiles, join(home, '.claude', 'commands'))
    await mkdir(join(folder, 'moved'))
    const after = join(folder, 'moved', 'pkg')
    await rename(before, after)

    // Act
    const result = await syncClientFiles(contextFor(folder, after))

    // Assert - a conflict, the owner's link kept, and no replacement in the OpenCode folder either
    expect(result).toStrictEqual({
      ...NO_CHANGE,
      conflicts: [
        {
          path: join(dotfiles, 'ship.md'),
          found: `a link to ${join(before, 'commands', 'ship.md')}`,
          wanted: join(after, 'commands', 'ship.md'),
        },
      ],
    })

    expect(await readlink(join(dotfiles, 'ship.md'))).toBe(join(before, 'commands', 'ship.md'))
    expect(await readlink(join(home, '.config', 'opencode', 'commands', 'ship.md'))).toBe(
      join(before, 'commands', 'ship.md')
    )
  })

  it.skipIf(isWindows)('should log a conflict it found before a later read of the same name fails', async () => {
    // Arrange - a hand-made skill folder in ~/.claude/skills, and ~/.agents/skills that cannot be searched
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha'] })
    const written = vi.mocked(process.stderr.write)
    const closed = join(home, '.agents', 'skills')
    await mkdir(join(home, '.claude', 'skills', 'alpha'), { recursive: true })
    await mkdir(closed, { recursive: true })
    await chmod(closed, 0o000)
    onTestFinished(() => chmod(closed, 0o700))

    // Act
    const syncing = syncClientFiles(contextFor(folder, root))

    // Assert
    await expect(syncing).rejects.toThrow(join(closed, 'alpha'))
    expect(written.mock.calls.map(([line]) => String(line).slice(0, 25))).toContain('WARN  [ClientFiles] Left ')
  })

  it('should relink a command renamed only in case in one sync on a case-insensitive volume', async (context) => {
    // Arrange
    const folder = await temporaryFolder()
    context.skip(await isCaseSensitive(folder), 'the volume tells names apart by case')
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { commands: ['Run'] })
    await syncClientFiles(contextFor(folder, root))
    await rename(join(root, 'commands', 'Run.md'), join(root, 'commands', 'run.md'))

    // Act
    const result = await syncClientFiles(contextFor(folder, root))

    // Assert
    expect(result.conflicts).toStrictEqual([])
    expect(result.replaced).toHaveLength(2)
    expect(await readlink(join(home, '.claude', 'commands', 'run.md'))).toBe(join(root, 'commands', 'run.md'))
    expect(await syncClientFiles(contextFor(folder, root))).toStrictEqual(NO_CHANGE)
  })

  it.skipIf(isWindows)('should leave the links whole when two starts of one server sync at once', async () => {
    // Arrange - one recorded link to replace after a move, and one link to create, in each folder
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const before = await makePackage(folder, 'pkg', { skills: ['alpha'] })
    await syncClientFiles(contextFor(folder, before))
    await mkdir(join(folder, 'moved'))
    const root = join(folder, 'moved', 'pkg')
    await rename(before, root)
    await mkdir(join(root, 'skills', 'beta'))
    const context = contextFor(folder, root)

    // Act
    const results = await Promise.all([syncClientFiles(context), syncClientFiles(context)])

    // Assert
    expect(results.flatMap(({ conflicts }) => conflicts)).toStrictEqual([])

    for (const skills of skillFolders(home)) {
      expect((await readdir(skills)).sort()).toStrictEqual(['alpha', 'beta'])
      expect(await readlink(join(skills, 'alpha'))).toBe(join(root, 'skills', 'alpha'))
    }
  })

  it('should give a name two servers start with at once to one of them in every folder', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const first = await makePackage(folder, 'first', { skills: ['alpha'] })
    const roots = [first, await makePackage(folder, 'second', { skills: ['alpha'] })]

    // Act
    const results = await Promise.all(roots.map((root) => syncClientFiles(contextFor(folder, root))))

    // Assert - the winner made both links and reported nothing; the other reported both paths
    const winner = results.findIndex(({ conflicts }) => conflicts.length === 0)
    const paths = skillFolders(home).map((skills) => join(skills, 'alpha'))

    expect(await Promise.all(paths.map((path) => readlink(path)))).toStrictEqual(
      paths.map(() => join(roots[winner] ?? '', 'skills', 'alpha'))
    )

    expect(results[1 - winner]?.conflicts.map(({ path }) => path)).toStrictEqual(paths)
  })

  it('should keep every other sync out while it works, whatever HOME that sync has', async () => {
    // Arrange - a dropped skill's recorded link in a shared Claude profile, and a claimant with another HOME
    const folder = await temporaryFolder()
    const profile = join(folder, 'profile')
    const env = { CLAUDE_CONFIG_DIR: profile }
    const dropped = await makePackage(folder, 'dropped', { skills: ['alpha'] })
    const claimant = await makePackage(folder, 'claimant', { skills: ['alpha'] })
    await syncClientFiles(contextFor(folder, dropped, 'home-a', env))
    await rm(join(dropped, 'skills', 'alpha'), { recursive: true })
    let holding!: () => void
    let releasing!: () => void
    const held = new Promise<void>((resolve) => (holding = resolve))
    const release = new Promise<void>((resolve) => (releasing = resolve))

    vi.mocked(readPrivateFile).mockImplementationOnce(async (...args) => {
      holding()
      await release

      return readRecord(...args)
    })

    const cleaning = syncClientFiles(contextFor(folder, dropped, 'home-a', env))
    await held

    // Act - while the cleaner holds the lock, probe it and start the claimant
    const isFree = tryLock(join(folder, 'state', 'client-links.lock'))
    const claiming = syncClientFiles(contextFor(folder, claimant, 'home-b', env))
    releasing()
    const [cleaned, claimed] = await Promise.all([cleaning, claiming])

    // Assert - the claimant ran only after the cleaner removed the dropped link
    expect(isFree).toBe(false)
    expect(cleaned.removed).toContain(join(profile, 'skills', 'alpha'))

    expect(claimed).toStrictEqual({
      ...NO_CHANGE,
      linked: [join(profile, 'skills', 'alpha'), join(folder, 'home-b', '.agents', 'skills', 'alpha')],
    })
  })

  it('should read the package only once it holds the lock, so a skill dropped while it waited is not linked', async () => {
    // Arrange - the package drops beta while the sync holds the lock
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha', 'beta'] })

    vi.mocked(readPrivateFile).mockImplementationOnce(async (...args) => {
      await rm(join(root, 'skills', 'beta'), { recursive: true })

      return readRecord(...args)
    })

    // Act
    const result = await syncClientFiles(contextFor(folder, root))

    // Assert
    expect(result).toStrictEqual({ ...NO_CHANGE, linked: skillFolders(home).map((skills) => join(skills, 'alpha')) })
  })

  it('should take the lock its holder held when it died, without removing the lock file', async () => {
    // Arrange - a child process holds the lock until it is killed
    const folder = await temporaryFolder()
    const root = await makePackage(folder, 'pkg', { skills: ['alpha'] })
    const lock = join(folder, 'state', 'client-links.lock')
    await mkdir(join(folder, 'state'), { mode: 0o700 })
    const holder = spawn(process.execPath, ['-e', HOLD_LOCK, lock], { stdio: ['pipe', 'pipe', 'ignore'] })
    const exited = once(holder, 'exit')

    onTestFinished(async () => {
      if (holder.exitCode === null && holder.signalCode === null) {
        holder.kill('SIGKILL')
        await exited
      }
    })

    await Promise.race([once(holder.stdout, 'data'), exited.then(() => Promise.reject(new Error('the holder exited')))])

    // Act
    const syncing = syncClientFiles(contextFor(folder, root))
    holder.kill('SIGKILL')
    const result = await syncing

    // Assert
    expect(result.linked).toContain(join(folder, 'home', '.agents', 'skills', 'alpha'))
    expect((await lstat(lock)).isFile()).toBe(true)
  })

  it.for<[string, Record<string, string>, string, string]>([
    ['CLAUDE_CONFIG_DIR', { CLAUDE_CONFIG_DIR: 'claude-config' }, 'claude-config/skills', 'claude-config/commands'],
    ['XDG_CONFIG_HOME', { XDG_CONFIG_HOME: 'xdg' }, 'home/.claude/skills', 'xdg/opencode/commands'],
    [
      'OPENCODE_CONFIG_DIR over XDG_CONFIG_HOME',
      { OPENCODE_CONFIG_DIR: 'opencode-config', XDG_CONFIG_HOME: 'xdg' },
      'home/.claude/skills',
      'opencode-config/commands',
    ],
  ])('should follow %s to the folder the client reads', async ([, variables, claudeSkills, opencodeCommands]) => {
    // Arrange - each variable holds a folder under the test's own folder
    const folder = await temporaryFolder()
    const root = await makePackage(folder, 'pkg', { skills: ['alpha'], commands: ['run'] })
    const env = Object.fromEntries(Object.entries(variables).map(([name, value]) => [name, join(folder, value)]))

    // Act
    const { linked } = await syncClientFiles(contextFor(folder, root, 'home', env))

    // Assert
    expect(linked).toContain(join(folder, claudeSkills, 'alpha'))
    expect(linked).toContain(join(folder, opencodeCommands, 'run.md'))
    expect(linked).toHaveLength(4)
  })

  it('should not read an XDG_CONFIG_HOME that OPENCODE_CONFIG_DIR overrides', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const root = await makePackage(folder, 'pkg', { commands: ['run'] })
    const env = { OPENCODE_CONFIG_DIR: join(folder, 'opencode-config'), XDG_CONFIG_HOME: 'relative' }

    // Act
    const { linked } = await syncClientFiles(contextFor(folder, root, 'home', env))

    // Assert
    expect(linked).toContain(join(folder, 'opencode-config', 'commands', 'run.md'))
  })

  it('should take an empty variable as unset, and fail as a whole on a relative one, linking nothing', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const root = await makePackage(folder, 'pkg', { skills: ['alpha'] })

    // Act
    const { linked } = await syncClientFiles(contextFor(folder, root, 'home', { CLAUDE_CONFIG_DIR: '' }))
    const refused = syncClientFiles(contextFor(folder, root, 'other-home', { CLAUDE_CONFIG_DIR: 'relative' }))

    // Assert
    expect(linked).toContain(join(folder, 'home', '.claude', 'skills', 'alpha'))
    await expect(refused).rejects.toThrow('CLAUDE_CONFIG_DIR is "relative", not an absolute path')
    expect((await readdir(folder)).sort()).toStrictEqual(['home', 'pkg', 'state'])
  })

  it('should link nothing for a package without skills/ or commands/', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const root = join(folder, 'pkg')
    await mkdir(root)
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'misha-empty' }))

    // Act
    const result = await syncClientFiles(contextFor(folder, root))

    // Assert
    expect(result).toStrictEqual(NO_CHANGE)
    expect(await readdir(join(folder, 'home', '.agents', 'skills'))).toStrictEqual([])
  })
})
