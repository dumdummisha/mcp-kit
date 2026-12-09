import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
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
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { type ISyncResult, syncClientFiles } from '../src/client-files.js'
import { isBusy } from '../src/sqlite-lock.js'

const NO_CHANGE: ISyncResult = { linked: [], replaced: [], removed: [], conflicts: [], failures: [] }

// The sync logs every change and conflict to stderr; the tests read its result instead.
beforeEach(() => {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})

afterEach(() => {
  vi.restoreAllMocks()
})

// A private folder, with links resolved, so the targets the sync writes compare equal to paths built from it.
const temporaryFolder = async (): Promise<string> => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'mcp-kit-client-files-')))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))

  return folder
}

// A package with the skill folders and command files named, under the folder given.
const makePackage = async (
  folder: string,
  name: string,
  { skills = [], commands = [] }: { skills?: string[]; commands?: string[] }
): Promise<string> => {
  const root = join(folder, name)

  for (const skill of skills) {
    await mkdir(join(root, 'skills', skill), { recursive: true })
    await writeFile(join(root, 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: A skill.\n---\n`)
  }

  await mkdir(join(root, 'commands'), { recursive: true })

  for (const command of commands) {
    await writeFile(join(root, 'commands', `${command}.md`), 'Run it.\n')
  }

  return root
}

// Holds the lock file named by its argument, as a sync does, and says so on stdout; it lives until it is killed.
const HOLD_LOCK = `const { DatabaseSync } = require('node:sqlite')
const lock = new DatabaseSync(process.argv[1], { timeout: 0 })
lock.exec('BEGIN IMMEDIATE')
process.stdout.write('held')
setInterval(() => undefined, 1000)`

// Whether the lock was free: takes it with no wait and lets it go at once; false when another connection holds it.
const tryLock = (db: DatabaseSync): boolean => {
  try {
    db.exec('BEGIN IMMEDIATE')
    db.exec('ROLLBACK')

    return true
  } catch (error) {
    if (!isBusy(error)) {
      throw error
    }

    return false
  }
}

const skillFolders = (home: string): string[] => [join(home, '.claude', 'skills'), join(home, '.agents', 'skills')]

describe('[client-files] syncClientFiles - linking a package into the clients', () => {
  it('should link each skill folder into both skill folders and each command into both command folders', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['beta', 'alpha'], commands: ['run'] })
    await writeFile(join(root, 'commands', 'notes.txt'), 'Not a command.\n')

    // Act
    const result = await syncClientFiles({ packageRoot: root, home, env: {} })

    // Assert
    const links = [
      [join(home, '.claude', 'skills', 'alpha'), join(root, 'skills', 'alpha')],
      [join(home, '.agents', 'skills', 'alpha'), join(root, 'skills', 'alpha')],
      [join(home, '.claude', 'skills', 'beta'), join(root, 'skills', 'beta')],
      [join(home, '.agents', 'skills', 'beta'), join(root, 'skills', 'beta')],
      [join(home, '.claude', 'commands', 'run.md'), join(root, 'commands', 'run.md')],
      [join(home, '.config', 'opencode', 'commands', 'run.md'), join(root, 'commands', 'run.md')],
    ]

    expect(result).toStrictEqual({ ...NO_CHANGE, linked: links.map(([path]) => path) })
    expect(await Promise.all(links.map(([path]) => readlink(path ?? '')))).toStrictEqual(links.map(([, to]) => to))
    expect(await readFile(join(home, '.agents', 'skills', 'alpha', 'SKILL.md'), 'utf8')).toContain('name: alpha')
  })

  it('should change nothing when the links are already in place', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const context = { packageRoot: await makePackage(folder, 'pkg', { skills: ['alpha'] }), home: folder, env: {} }
    await syncClientFiles(context)

    // Act
    const result = await syncClientFiles(context)

    // Assert
    expect(result).toStrictEqual(NO_CHANGE)
  })

  it('should remove only its own links whose target is gone, and leave live aliases and foreign loops', async () => {
    // Arrange - a hand-made alias to a live command, an own link to a live skill under another name, a looping link
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha', 'beta'], commands: ['run'] })
    const context = { packageRoot: root, home, env: {} }
    await syncClientFiles(context)
    await rm(join(root, 'skills', 'beta'), { recursive: true })
    await symlink(join(root, 'commands', 'run.md'), join(home, '.claude', 'commands', 'ship.md'))
    await symlink(join(root, 'skills', 'alpha'), join(home, '.agents', 'skills', 'alpha-alias'))
    await symlink('loop', join(home, '.agents', 'skills', 'loop'))

    // Act
    const result = await syncClientFiles(context)

    // Assert
    expect(result).toStrictEqual({
      ...NO_CHANGE,
      removed: [join(home, '.claude', 'skills', 'beta'), join(home, '.agents', 'skills', 'beta')],
    })

    expect(await readdir(join(home, '.claude', 'skills'))).toStrictEqual(['alpha'])
    expect((await readdir(join(home, '.agents', 'skills'))).sort()).toStrictEqual(['alpha', 'alpha-alias', 'loop'])
    expect(await readlink(join(home, '.claude', 'commands', 'ship.md'))).toBe(join(root, 'commands', 'run.md'))
  })

  it('should leave a broken link it does not own, a moved checkout and an unmounted file alike, and report it', async () => {
    // Arrange - the links a checkout made before it moved, and a hand-made command whose file is gone
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const before = await makePackage(folder, 'pkg', { skills: ['alpha'], commands: ['run'] })
    await syncClientFiles({ packageRoot: before, home, env: {} })
    const after = join(folder, 'pkg-moved')
    await rename(before, after)
    const opencodeRun = join(home, '.config', 'opencode', 'commands', 'run.md')
    await rm(opencodeRun)
    await symlink(join(folder, 'volume', 'run.md'), opencodeRun)

    // Act
    const result = await syncClientFiles({ packageRoot: after, home, env: {} })

    // Assert
    const conflict = (path: string, found: string, kind: string, name: string) => ({
      path,
      found: `a link to ${found}`,
      wanted: join(after, kind, name),
    })

    expect(result).toStrictEqual({
      ...NO_CHANGE,
      conflicts: [
        conflict(join(home, '.claude', 'skills', 'alpha'), join(before, 'skills', 'alpha'), 'skills', 'alpha'),
        conflict(join(home, '.agents', 'skills', 'alpha'), join(before, 'skills', 'alpha'), 'skills', 'alpha'),
        conflict(join(home, '.claude', 'commands', 'run.md'), join(before, 'commands', 'run.md'), 'commands', 'run.md'),
        conflict(opencodeRun, join(folder, 'volume', 'run.md'), 'commands', 'run.md'),
      ],
    })

    expect(await readlink(join(home, '.agents', 'skills', 'alpha'))).toBe(join(before, 'skills', 'alpha'))
    expect(await readlink(opencodeRun)).toBe(join(folder, 'volume', 'run.md'))
  })

  it('should replace its own link that points at another place in the package', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const root = await makePackage(folder, 'pkg', { skills: ['alpha', 'beta'] })
    await mkdir(join(folder, '.agents', 'skills'), { recursive: true })
    await symlink(join(root, 'skills', 'beta'), join(folder, '.agents', 'skills', 'alpha'))

    // Act
    const result = await syncClientFiles({ packageRoot: root, home: folder, env: {} })

    // Assert
    expect(result.replaced).toStrictEqual([join(folder, '.agents', 'skills', 'alpha')])
    expect(await readlink(join(folder, '.agents', 'skills', 'alpha'))).toBe(join(root, 'skills', 'alpha'))
  })

  it('should resolve a relative link from the folder that physically holds it, so another checkout is not own', async () => {
    // Arrange - ~/.claude/skills links to a dotfiles folder whose relative link reaches the dotfiles' own checkout
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'home/code/pkg', { skills: ['guide'] })
    await makePackage(folder, 'dotfiles/code/pkg', { skills: ['guide'] })
    await mkdir(join(folder, 'dotfiles', '.claude', 'skills'), { recursive: true })
    await symlink(join(folder, 'dotfiles', '.claude'), join(home, '.claude'))
    await symlink('../../code/pkg/skills/guide', join(folder, 'dotfiles', '.claude', 'skills', 'guide'))

    // Act
    const result = await syncClientFiles({ packageRoot: root, home, env: {} })

    // Assert
    expect(result).toStrictEqual({
      ...NO_CHANGE,
      conflicts: [
        {
          path: join(home, '.claude', 'skills', 'guide'),
          found: `a link to ${join(folder, 'dotfiles', 'code', 'pkg', 'skills', 'guide')}`,
          wanted: join(root, 'skills', 'guide'),
        },
      ],
    })

    expect(await readlink(join(home, '.claude', 'skills', 'guide'))).toBe('../../code/pkg/skills/guide')
  })

  it('should leave a real folder at a wanted name as it is, report it, and link that name in no folder', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha'] })
    await mkdir(join(home, '.claude', 'skills', 'alpha'), { recursive: true })
    await writeFile(join(home, '.claude', 'skills', 'alpha', 'SKILL.md'), 'hand-made\n')

    // Act
    const result = await syncClientFiles({ packageRoot: root, home, env: {} })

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

  it("should not fill a folder another server's link in the other folder already claims", async () => {
    // Arrange - a start killed between folders, or one without the Claude profile override, left one link only
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const first = await makePackage(folder, 'first', { skills: ['alpha'] })
    const second = await makePackage(folder, 'second', { skills: ['alpha'] })
    await mkdir(join(home, '.agents', 'skills'), { recursive: true })
    await symlink(join(first, 'skills', 'alpha'), join(home, '.agents', 'skills', 'alpha'))

    // Act
    const result = await syncClientFiles({ packageRoot: second, home, env: {} })

    // Assert
    expect(result.conflicts.map(({ path }) => path)).toStrictEqual([join(home, '.agents', 'skills', 'alpha')])
    expect(await readdir(join(home, '.claude', 'skills'))).toStrictEqual([])
  })

  it('should keep a conflict it found and still sync the other folders when a client folder cannot be used', async () => {
    // Arrange - a hand-made skill folder, and a file where ~/.agents/skills should be
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha'], commands: ['run'] })
    await mkdir(join(home, '.claude', 'skills', 'alpha'), { recursive: true })
    await mkdir(join(home, '.agents'), { recursive: true })
    await writeFile(join(home, '.agents', 'skills'), 'not a folder\n')

    // Act
    const result = await syncClientFiles({ packageRoot: root, home, env: {} })

    // Assert
    expect(result.conflicts.map(({ path }) => path)).toStrictEqual([join(home, '.claude', 'skills', 'alpha')])
    expect(result.failures).toHaveLength(1)
    expect(result.failures[0]).toContain(join(home, '.agents', 'skills'))
    expect(result.linked).toStrictEqual([
      join(home, '.claude', 'commands', 'run.md'),
      join(home, '.config', 'opencode', 'commands', 'run.md'),
    ])
  })

  it('should leave a name another server linked first to it, and report the link that is there', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const first = await makePackage(folder, 'first', { skills: ['alpha'] })
    const second = await makePackage(folder, 'second', { skills: ['alpha'] })
    await syncClientFiles({ packageRoot: first, home, env: {} })

    // Act
    const result = await syncClientFiles({ packageRoot: second, home, env: {} })

    // Assert
    const conflict = (path: string) => ({
      path,
      found: `a link to ${join(first, 'skills', 'alpha')}`,
      wanted: join(second, 'skills', 'alpha'),
    })

    expect(result).toStrictEqual({
      ...NO_CHANGE,
      conflicts: skillFolders(home).map((skills) => conflict(join(skills, 'alpha'))),
    })
    expect(await readlink(join(home, '.claude', 'skills', 'alpha'))).toBe(join(first, 'skills', 'alpha'))
  })

  it('should leave the links whole and its folders clean when two starts of one server sync at once', async () => {
    // Arrange - one link to create, one own link to replace and one dropped skill's link to remove, in each folder
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha', 'beta'] })

    for (const skills of skillFolders(home)) {
      await mkdir(skills, { recursive: true })
      await symlink(join(root, 'skills', 'alpha'), join(skills, 'beta'))
      await symlink(join(root, 'skills', 'gamma'), join(skills, 'gamma'))
    }

    const context = { packageRoot: root, home, env: {} }

    // Act
    const results = await Promise.all([syncClientFiles(context), syncClientFiles(context)])

    // Assert
    expect(results.flatMap(({ conflicts, failures }) => [...conflicts, ...failures])).toStrictEqual([])

    for (const skills of skillFolders(home)) {
      expect((await readdir(skills)).sort()).toStrictEqual(['alpha', 'beta'])
      expect(await readlink(join(skills, 'alpha'))).toBe(join(root, 'skills', 'alpha'))
      expect(await readlink(join(skills, 'beta'))).toBe(join(root, 'skills', 'beta'))
    }
  })

  it('should give a name two servers start with at once to one of them in every folder', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const roots = [
      await makePackage(folder, 'first', { skills: ['alpha'] }),
      await makePackage(folder, 'second', { skills: ['alpha'] }),
    ]

    // Act
    const results = await Promise.all(roots.map((root) => syncClientFiles({ packageRoot: root, home, env: {} })))

    // Assert - the winner made both links and reported nothing; the other reported both paths
    const winner = results.findIndex(({ conflicts }) => conflicts.length === 0)
    const paths = skillFolders(home).map((skills) => join(skills, 'alpha'))

    expect(await Promise.all(paths.map((path) => readlink(path)))).toStrictEqual(
      paths.map(() => join(roots[winner] ?? '', 'skills', 'alpha'))
    )
    expect(results[1 - winner]?.conflicts.map(({ path }) => path)).toStrictEqual(paths)
  })

  it('should keep every writer of a folder out while it works, whatever HOME the other writer has', async () => {
    // Arrange - a dropped skill's broken link in a shared Claude profile, and a claimant of that name with another HOME
    const folder = await temporaryFolder()
    const profile = join(folder, 'profile')
    const env = { CLAUDE_CONFIG_DIR: profile }
    const dropped = await makePackage(folder, 'dropped', { skills: ['alpha'] })
    const claimant = await makePackage(folder, 'claimant', { skills: ['alpha'] })
    await syncClientFiles({ packageRoot: dropped, home: join(folder, 'home-a'), env })
    await rm(join(dropped, 'skills', 'alpha'), { recursive: true })
    let holding!: () => void
    let releasing!: () => void
    const held = new Promise<void>((resolve) => (holding = resolve))
    const release = new Promise<void>((resolve) => (releasing = resolve))

    const cleaning = syncClientFiles({
      packageRoot: dropped,
      home: join(folder, 'home-a'),
      env,
      onLocked: async () => {
        holding()
        await release
      },
    })

    await held

    // Act - while the cleaner holds its locks, probe the profile folder's lock and start the claimant
    const probe = new DatabaseSync(join(profile, '.skills.mcp-kit.lock'), { timeout: 0 })
    const isLocked = tryLock(probe)
    probe.close()
    const claiming = syncClientFiles({ packageRoot: claimant, home: join(folder, 'home-b'), env })
    const linkWhileHeld = await readlink(join(profile, 'skills', 'alpha'))
    releasing()
    const [cleaned, claimed] = await Promise.all([cleaning, claiming])

    // Assert
    expect(isLocked).toBe(false)
    expect(linkWhileHeld).toBe(join(dropped, 'skills', 'alpha'))
    expect(cleaned.removed).toContain(join(profile, 'skills', 'alpha'))

    expect(claimed).toStrictEqual({
      ...NO_CHANGE,
      linked: [join(profile, 'skills', 'alpha'), join(folder, 'home-b', '.agents', 'skills', 'alpha')],
    })

    expect(await readlink(join(profile, 'skills', 'alpha'))).toBe(join(claimant, 'skills', 'alpha'))
  })

  it('should read the package only once it holds its locks, so a skill dropped while it waited is not linked', async () => {
    // Arrange - the package drops beta while the sync waits for its locks
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha', 'beta'] })

    // Act
    const result = await syncClientFiles({
      packageRoot: root,
      home,
      env: {},
      onLocked: () => rm(join(root, 'skills', 'beta'), { recursive: true }),
    })

    // Assert
    expect(result).toStrictEqual({
      ...NO_CHANGE,
      linked: [join(home, '.claude', 'skills', 'alpha'), join(home, '.agents', 'skills', 'alpha')],
    })
  })

  it('should take a folder lock its holder held when it died, without removing the lock file', async () => {
    // Arrange - a child process holds the skills folder's lock until it is killed
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha'] })
    await mkdir(join(home, '.agents', 'skills'), { recursive: true })
    const lock = join(home, '.agents', '.skills.mcp-kit.lock')
    const holder = spawn(process.execPath, ['-e', HOLD_LOCK, lock], { stdio: ['ignore', 'pipe', 'ignore'] })
    const exited = once(holder, 'exit')

    onTestFinished(async () => {
      if (holder.exitCode === null && holder.signalCode === null) {
        holder.kill('SIGKILL')
        await exited
      }
    })

    await Promise.race([once(holder.stdout, 'data'), exited.then(() => Promise.reject(new Error('the holder exited')))])

    // Act
    const syncing = syncClientFiles({ packageRoot: root, home, env: {} })
    holder.kill('SIGKILL')
    const result = await syncing

    // Assert
    expect(result.linked).toContain(join(home, '.agents', 'skills', 'alpha'))
    expect(result.failures).toStrictEqual([])
    expect((await lstat(lock)).isFile()).toBe(true)
  })

  it('should decide by what a link reaches, so a linked folder followed by .. in its target is not taken for own', async () => {
    // Arrange - pkg/skills/shared links into another package; "shared/.." there reaches the other package's skills/
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha'] })
    const other = await makePackage(folder, 'other', { skills: ['alpha', 'guide', 'shared'] })
    await symlink(join(other, 'skills', 'shared'), join(root, 'skills', 'shared'))
    await mkdir(join(home, '.claude', 'skills'), { recursive: true })
    await mkdir(join(home, '.agents', 'skills'), { recursive: true })
    const indirect = (name: string): string => `${root}/skills/shared/../${name}`
    await symlink(indirect('guide'), join(home, '.agents', 'skills', 'my-guide'))
    await symlink(indirect('alpha'), join(home, '.claude', 'skills', 'alpha'))

    // Act
    const result = await syncClientFiles({ packageRoot: root, home, env: {} })

    // Assert - the alias to a live file stays, and the wanted name it really holds for another package is a conflict
    expect(result).toStrictEqual({
      ...NO_CHANGE,
      conflicts: [
        {
          path: join(home, '.claude', 'skills', 'alpha'),
          found: `a link to ${join(other, 'skills', 'alpha')}`,
          wanted: join(root, 'skills', 'alpha'),
        },
      ],
    })

    expect(await readlink(join(home, '.agents', 'skills', 'my-guide'))).toBe(indirect('guide'))
    expect(await readlink(join(home, '.claude', 'skills', 'alpha'))).toBe(indirect('alpha'))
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
    const { linked } = await syncClientFiles({ packageRoot: root, home: join(folder, 'home'), env })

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
    const result = await syncClientFiles({ packageRoot: root, home: join(folder, 'home'), env })

    // Assert
    expect(result.failures).toStrictEqual([])
    expect(result.linked).toContain(join(folder, 'opencode-config', 'commands', 'run.md'))
  })

  it('should take an empty variable as unset, and fail only the folders a relative one names', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha'] })

    // Act
    const { linked } = await syncClientFiles({ packageRoot: root, home, env: { CLAUDE_CONFIG_DIR: '' } })
    const refused = await syncClientFiles({ packageRoot: root, home: folder, env: { CLAUDE_CONFIG_DIR: 'relative' } })

    // Assert - the Claude Code skill and command folders fail; ~/.agents/skills is still linked
    expect(linked).toContain(join(home, '.claude', 'skills', 'alpha'))
    expect(refused.failures).toStrictEqual([
      'CLAUDE_CONFIG_DIR is "relative", not an absolute path, so the folder the client reads is unknown',
      'CLAUDE_CONFIG_DIR is "relative", not an absolute path, so the folder the client reads is unknown',
    ])
    expect(refused.linked).toStrictEqual([join(folder, '.agents', 'skills', 'alpha')])
  })

  it('should link nothing for a package without skills/ or commands/, leaving the client folders empty', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = join(folder, 'pkg')
    await mkdir(home)
    await mkdir(root)

    // Act
    const result = await syncClientFiles({ packageRoot: root, home, env: {} })

    // Assert
    expect(result).toStrictEqual(NO_CHANGE)
    expect(await readdir(join(home, '.agents', 'skills'))).toStrictEqual([])
    expect(await readdir(join(home, '.config', 'opencode', 'commands'))).toStrictEqual([])
  })
})
