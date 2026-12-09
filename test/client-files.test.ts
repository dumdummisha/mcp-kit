import { mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { type ISyncResult, syncClientFiles } from '../src/client-files.js'

const NO_CHANGE: ISyncResult = { linked: [], replaced: [], removed: [], conflicts: [] }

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

  it('should remove the links of a skill the package dropped, and its own stray links, and keep the rest', async () => {
    // Arrange - a temporary link a start left behind when it was killed between making and renaming it
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha', 'beta'] })
    const context = { packageRoot: root, home, env: {} }
    await syncClientFiles(context)
    await rm(join(root, 'skills', 'beta'), { recursive: true })
    await symlink(join(root, 'skills', 'alpha'), join(home, '.agents', 'skills', '.alpha.left.tmp'))

    // Act
    const result = await syncClientFiles(context)

    // Assert
    expect(result).toStrictEqual({
      ...NO_CHANGE,
      removed: [
        join(home, '.claude', 'skills', 'beta'),
        join(home, '.agents', 'skills', '.alpha.left.tmp'),
        join(home, '.agents', 'skills', 'beta'),
      ],
    })

    expect(await readdir(join(home, '.claude', 'skills'))).toStrictEqual(['alpha'])
    expect(await readdir(join(home, '.agents', 'skills'))).toStrictEqual(['alpha'])
  })

  it('should replace the broken links a moved checkout left with links to its new place', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const before = await makePackage(folder, 'pkg', { skills: ['alpha'], commands: ['run'] })
    await syncClientFiles({ packageRoot: before, home, env: {} })
    const after = join(folder, 'pkg-moved')
    await rename(before, after)

    // Act
    const result = await syncClientFiles({ packageRoot: after, home, env: {} })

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
    expect(await readdir(join(home, '.agents', 'skills'))).toStrictEqual(['alpha'])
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
      conflicts: [
        conflict(join(home, '.claude', 'skills', 'alpha')),
        conflict(join(home, '.agents', 'skills', 'alpha')),
      ],
    })

    expect(await readlink(join(home, '.claude', 'skills', 'alpha'))).toBe(join(first, 'skills', 'alpha'))
  })

  it('should leave the links whole and its folders clean when two starts of one server sync at once', async () => {
    // Arrange - one link to create, one own link to replace and one dropped skill's link to remove, in each folder
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha', 'beta'] })

    for (const skills of [join(home, '.claude', 'skills'), join(home, '.agents', 'skills')]) {
      await mkdir(skills, { recursive: true })
      await symlink(join(root, 'skills', 'alpha'), join(skills, 'beta'))
      await symlink(join(root, 'skills', 'gamma'), join(skills, 'gamma'))
    }

    const context = { packageRoot: root, home, env: {} }

    // Act
    const results = await Promise.all([syncClientFiles(context), syncClientFiles(context)])

    // Assert
    expect(results.flatMap(({ conflicts }) => conflicts)).toStrictEqual([])

    for (const skills of [join(home, '.claude', 'skills'), join(home, '.agents', 'skills')]) {
      expect((await readdir(skills)).sort()).toStrictEqual(['alpha', 'beta'])
      expect(await readlink(join(skills, 'alpha'))).toBe(join(root, 'skills', 'alpha'))
      expect(await readlink(join(skills, 'beta'))).toBe(join(root, 'skills', 'beta'))
    }
  })

  it('should link a name two servers start with at once only once, and report it to the other', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const first = await makePackage(folder, 'first', { skills: ['alpha'] })
    const second = await makePackage(folder, 'second', { skills: ['alpha'] })

    // Act
    const results = await Promise.all(
      [first, second].map((root) => syncClientFiles({ packageRoot: root, home, env: {} }))
    )

    // Assert - each folder's link belongs to the server that did not report it
    for (const path of [join(home, '.claude', 'skills', 'alpha'), join(home, '.agents', 'skills', 'alpha')]) {
      const target = await readlink(path)
      const reporters = results.map(({ conflicts }) => conflicts.some((conflict) => conflict.path === path))

      expect([join(first, 'skills', 'alpha'), join(second, 'skills', 'alpha')]).toContain(target)
      expect(reporters).toStrictEqual(target === join(first, 'skills', 'alpha') ? [false, true] : [true, false])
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

  it('should take an empty variable as unset and refuse a relative one before linking anything', async () => {
    // Arrange
    const folder = await temporaryFolder()
    const home = join(folder, 'home')
    const root = await makePackage(folder, 'pkg', { skills: ['alpha'] })

    // Act
    const { linked } = await syncClientFiles({ packageRoot: root, home, env: { CLAUDE_CONFIG_DIR: '' } })
    const refused = syncClientFiles({ packageRoot: root, home: folder, env: { CLAUDE_CONFIG_DIR: 'relative' } })

    // Assert
    expect(linked).toContain(join(home, '.claude', 'skills', 'alpha'))
    await expect(refused).rejects.toThrow('CLAUDE_CONFIG_DIR is "relative", not an absolute path')
    expect((await readdir(folder)).sort()).toStrictEqual(['home', 'pkg'])
  })

  it('should link nothing and create no folder for a package without skills/ or commands/', async () => {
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
    expect(await readdir(home)).toStrictEqual([])
  })
})
