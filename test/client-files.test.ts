import { mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { type ISyncResult, syncClientFiles } from '../src/client-files.js'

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
      [join(home, '.claude', 'skills', 'beta'), join(root, 'skills', 'beta')],
      [join(home, '.agents', 'skills', 'alpha'), join(root, 'skills', 'alpha')],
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
      linked: [join(home, '.agents', 'skills', 'guide')],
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

  it('should leave a real folder at a wanted name as it is, report it, and still link the rest', async () => {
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
      linked: [join(home, '.agents', 'skills', 'alpha')],
      conflicts: [
        { path: join(home, '.claude', 'skills', 'alpha'), found: 'a folder', wanted: join(root, 'skills', 'alpha') },
      ],
    })

    expect(await readFile(join(home, '.claude', 'skills', 'alpha', 'SKILL.md'), 'utf8')).toBe('hand-made\n')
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

  it('should never remove a link another server made while two starts of the old owner clean up', async () => {
    // Arrange - the first package dropped alpha, and its broken links are still there
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const dropped = await makePackage(folder, 'dropped', { skills: ['alpha'] })
    const claimant = await makePackage(folder, 'claimant', { skills: ['alpha'] })
    await syncClientFiles({ packageRoot: dropped, home, env: {} })
    await rm(join(dropped, 'skills', 'alpha'), { recursive: true })

    // Act
    const [, , claimed] = await Promise.all(
      [dropped, dropped, claimant].map((root) => syncClientFiles({ packageRoot: root, home, env: {} }))
    )

    // Assert - each path holds the claimant's link exactly when the claimant did not find it taken, and is empty otherwise
    for (const path of skillFolders(home).map((skills) => join(skills, 'alpha'))) {
      const isTaken = claimed?.conflicts.some((conflict) => conflict.path === path)
      const entries = await readdir(join(path, '..'))

      expect(isTaken ? entries : await readlink(path)).toStrictEqual(isTaken ? [] : join(claimant, 'skills', 'alpha'))
    }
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

  it('should link nothing and create no client folder for a package without skills/ or commands/', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = join(folder, 'pkg')
    await mkdir(home)
    await mkdir(root)

    // Act
    const result = await syncClientFiles({ packageRoot: root, home, env: {} })

    // Assert - only the kit's own folder, which holds the sync's lock
    expect(result).toStrictEqual(NO_CHANGE)
    expect(await readdir(home)).toStrictEqual(['.mcp-kit'])
  })
})
