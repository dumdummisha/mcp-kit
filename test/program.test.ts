import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import { environmentValue, mergeEnvironment, resolveProgram } from '../src/program.js'
import { commandLineLength, commandLineOf, quoteArgument, WINDOWS_COMMAND_LINE_LIMIT } from '../src/windows-launch.js'

const isWindows = process.platform === 'win32'

// The PATHEXT Windows sets for every account.
const PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC'

// A real executable every Windows has, copied wherever a case needs a program that is one.
const realExecutable = (): string => {
  const root = environmentValue(process.env, 'SystemRoot')

  if (root === undefined) {
    throw new Error('SystemRoot is not set, so no real executable can be found for the case')
  }

  return join(root, 'System32', 'whoami.exe')
}

// A folder holding the files named: each .exe a copy of a real executable, anything else an empty file.
const folderWith = async (files: string[], name = 'mcp-kit-program-'): Promise<string> => {
  const parent = await mkdtemp(join(tmpdir(), 'mcp-kit-program-'))
  onTestFinished(() => rm(parent, { recursive: true, force: true }))
  const folder = join(parent, name)
  await mkdir(folder, { recursive: true })

  for (const file of files) {
    await (file.endsWith('.exe') ? copyFile(realExecutable(), join(folder, file)) : writeFile(join(folder, file), ''))
  }

  return folder
}

const sameFile = (path: string): string => path.toLowerCase()

describe('[program] mergeEnvironment and environmentValue', () => {
  it('should lay overrides over the base and drop removed names and undefined values', () => {
    // Act
    const merged = mergeEnvironment({ KEEP: '1', SECRET: 's', GONE: undefined }, { KEEP: '2', ADDED: '3' }, ['SECRET'])

    // Assert
    expect(merged).toStrictEqual({ KEEP: '2', ADDED: '3' })
  })

  it('should compare names as the system does: exactly on POSIX, without regard to case on Windows', () => {
    // Act
    const merged = mergeEnvironment({ Path: 'base', Api_Key: 'k' }, { PATH: 'override' }, ['API_KEY'])

    // Assert
    expect(merged).toStrictEqual(isWindows ? { PATH: 'override' } : { Path: 'base', Api_Key: 'k', PATH: 'override' })
    expect(environmentValue({ Path: 'base' }, 'PATH')).toBe(isWindows ? 'base' : undefined)
  })

  it.for<[string, NodeJS.ProcessEnv, string | undefined, Record<string, string>, Record<string, string>]>([
    ['Path before PATH', { Path: 'old', PATH: 'new' }, 'new', { PATH: 'new' }, { Path: 'old', PATH: 'new' }],
    ['PATH before Path', { PATH: 'new', Path: 'old' }, 'old', { Path: 'old' }, { PATH: 'new', Path: 'old' }],
    [
      'an undefined spelling before a set one',
      { Path: undefined, PATH: 'new' },
      'new',
      { PATH: 'new' },
      { PATH: 'new' },
    ],
    [
      'a set spelling before an undefined one',
      { PATH: 'new', Path: undefined },
      'new',
      { PATH: 'new' },
      { PATH: 'new' },
    ],
  ])(
    'should read and merge %s alike on Windows, by the last spelling that has a value, and keep both on POSIX',
    ([, env, value, merged, posixMerged]) => {
      // Act
      const read = environmentValue(env, 'PATH')
      const passed = mergeEnvironment(env, {})

      // Assert
      expect({ read, passed }).toStrictEqual(
        isWindows ? { read: value, passed: merged } : { read: env.PATH, passed: posixMerged }
      )
    }
  )
})

describe.skipIf(isWindows)('[program] resolveProgram on POSIX', () => {
  it('should leave the program to the system search, as spawn does', () => {
    expect(resolveProgram('claude', {}, '/')).toBe('claude')
  })
})

describe.skipIf(!isWindows)('[program] resolveProgram on Windows', () => {
  it('should find a real executable through PATH, skipping a relative PATH folder and the folder it starts in', async () => {
    // Arrange - the launch folder holds a decoy that a search of the current folder, or of PATH's ".", would find first
    const tools = await folderWith(['tool.exe'])
    const decoys = await folderWith(['tool.exe'])

    // Act
    const found = resolveProgram('tool', { Path: ['.', tools].join(';'), PATHEXT }, decoys)

    // Assert
    expect(sameFile(found)).toBe(sameFile(join(tools, 'tool.exe')))
  })

  it('should try PATHEXT in its own order within one folder', async () => {
    // Arrange
    const tools = await folderWith(['tool.cmd', 'tool.exe'])

    // Act
    const executableFirst = resolveProgram('tool', { PATH: tools, PATHEXT: '.EXE;.CMD' }, tools)
    const shimFirst = (): string => resolveProgram('tool', { PATH: tools, PATHEXT: '.CMD;.EXE' }, tools)

    // Assert
    expect(sameFile(executableFirst)).toBe(sameFile(join(tools, 'tool.exe')))
    expect(shimFirst).toThrow(/\.cmd shim/u)
  })

  it.for<[string, string[], RegExp]>([
    ['a .cmd shim found first', ['tool.cmd'], /\.cmd shim/u],
    ['a .bat shim found first', ['tool.bat'], /\.bat shim/u],
    ['a script that is not an executable', ['tool.js'], /not an executable/u],
    ['nothing at all', [], /not installed or not on PATH/u],
  ])('should refuse %s with a validation error', async ([, files, message]) => {
    // Arrange
    const tools = await folderWith(files)

    // Act
    const resolving = (): string => resolveProgram('tool', { PATH: tools, PATHEXT }, tools)

    // Assert
    expect(resolving).toThrow(message)
    expect(resolving).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }))
  })

  it('should refuse a shim earlier on PATH even when a real executable comes later, as cmd.exe would run the shim', async () => {
    // Arrange
    const shims = await folderWith(['tool.cmd'])
    const tools = await folderWith(['tool.exe'])

    // Act
    const resolving = (): string => resolveProgram('tool', { PATH: [shims, tools].join(';'), PATHEXT }, tools)

    // Assert
    expect(resolving).toThrow(/\.cmd shim/u)
  })

  it('should read a quoted PATH folder in its place, a space or a semicolon in its name', async () => {
    // Arrange - the quoted first folder holds a shim, the second a real executable
    const shims = await folderWith(['tool.cmd'], 'First Tools')
    const semicolon = await folderWith(['tool.exe'], 'with;semicolon')
    const tools = await folderWith(['tool.exe'])

    // Act
    const shimFirst = (): string => resolveProgram('tool', { PATH: `"${shims}";${tools}`, PATHEXT }, tools)
    const quotedFound = resolveProgram('tool', { PATH: `'${semicolon}';${tools}`, PATHEXT }, tools)

    // Assert
    expect(shimFirst).toThrow(/\.cmd shim/u)
    expect(sameFile(quotedFound)).toBe(sameFile(join(semicolon, 'tool.exe')))
  })

  it('should refuse a PATHEXT entry that is not a plain extension, which could name another program', async () => {
    // Arrange - no tool at all, but an entry that would turn tool into other.exe
    const tools = await folderWith(['other.exe'])

    // Act
    const resolving = (): string => resolveProgram('tool', { PATH: tools, PATHEXT: '.COM;.x\\..\\other.exe' }, tools)

    // Assert
    expect(resolving).toThrow(/not a plain extension/u)
  })

  it('should take a program named relative to a folder from the launch folder, and refuse one relative to a drive', async () => {
    // Arrange
    const tools = await folderWith(['tool.exe'])

    // Act
    const relative = resolveProgram('.\\tool.exe', { PATHEXT }, tools)
    const driveRelative = (): string => resolveProgram(`${tools.slice(0, 2)}tool.exe`, { PATH: tools, PATHEXT }, tools)

    // Assert
    expect(sameFile(relative)).toBe(sameFile(join(tools, 'tool.exe')))
    expect(driveRelative).toThrow(/relative to the current folder of its drive/u)
  })

  it('should take a program named relative to a folder from a relative launch folder once, not from a folder below it', async () => {
    // Arrange - a launch folder named relative to this process's folder, and a decoy where that folder is applied twice
    const cache = join(process.cwd(), 'node_modules', '.cache')
    await mkdir(cache, { recursive: true })
    const parent = await mkdtemp(join(cache, 'mcp-kit-program-'))
    onTestFinished(() => rm(parent, { recursive: true, force: true }))
    const launchFolder = relative(process.cwd(), join(parent, 'project'))
    await mkdir(join(launchFolder, launchFolder), { recursive: true })
    await copyFile(realExecutable(), join(launchFolder, 'tool.exe'))
    await copyFile(realExecutable(), join(launchFolder, launchFolder, 'tool.exe'))

    // Act
    const found = resolveProgram('.\\tool.exe', { PATHEXT }, launchFolder)

    // Assert
    expect(sameFile(found)).toBe(sameFile(resolve(launchFolder, 'tool.exe')))
  })

  it('should find the program in the PATH a child would get when PATH has two spellings', async () => {
    // Arrange
    const older = await folderWith(['tool.exe'])
    const newer = await folderWith(['tool.exe'])
    const env = { Path: older, PATH: newer, PATHEXT }

    // Act
    const found = resolveProgram('tool', env, newer)

    // Assert
    expect({ found: sameFile(found), passed: mergeEnvironment(env, {}) }).toStrictEqual({
      found: sameFile(join(newer, 'tool.exe')),
      passed: { PATH: newer, PATHEXT },
    })
  })

  it('should take a path to an executable as it is, and refuse an environment without PATH or PATHEXT', async () => {
    // Arrange
    const tools = await folderWith(['tool.exe'])

    // Act + Assert
    expect(resolveProgram(join(tools, 'tool.exe'), {}, tools)).toBe(join(tools, 'tool.exe'))
    expect(() => resolveProgram('tool', { PATHEXT }, tools)).toThrow(/PATH is not set/u)
    expect(() => resolveProgram('tool', { PATH: tools }, tools)).toThrow(/PATHEXT is not set/u)
  })
})

describe('[windows-launch] Command line', () => {
  it.for<[string, string]>([
    ['plain', 'plain'],
    ['', '""'],
    ['with space', '"with space"'],
    ['with\ttab', '"with\ttab"'],
    ['say "hi"', '"say \\"hi\\""'],
    ['C:\\folder\\', 'C:\\folder\\'],
    ['C:\\my folder\\', '"C:\\my folder\\\\"'],
    ['a\\\\"b', '"a\\\\\\\\\\"b"'],
    ['line\nbreak', 'line\nbreak'],
  ])('should quote %j as libuv does, so the C runtime reads it back whole', ([argument, quoted]) => {
    expect(quoteArgument(argument)).toBe(quoted)
  })

  it('should refuse a NUL character', () => {
    expect(() => commandLineOf('program', ['a\0b'])).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }))
  })

  it.for<[string, string]>([
    ['an argument that needs no quotes', ''],
    ['an argument that is quoted', ' '],
  ])(
    'should count %s in UTF-16 units, a supplementary character as two, and refuse one unit past the limit',
    ([, quoting]) => {
      // Arrange - "p", a space, the argument (quoted when it holds a space) and the terminating NUL make the limit
      const fixed = 1 + 1 + 1 + (quoting === '' ? 0 : quoting.length + 2) + 2
      const atLimit = ['😀' + quoting + 'x'.repeat(WINDOWS_COMMAND_LINE_LIMIT - fixed)]
      const pastLimit = ['😀' + quoting + 'x'.repeat(WINDOWS_COMMAND_LINE_LIMIT - fixed + 1)]

      // Act
      const lengths = [commandLineLength('p', atLimit), commandLineLength('p', pastLimit)]

      // Assert - the limit as Microsoft documents it for CreateProcessW, and the buffer it is given: two bytes a unit
      expect(WINDOWS_COMMAND_LINE_LIMIT).toBe(32_767)
      expect(lengths).toStrictEqual([WINDOWS_COMMAND_LINE_LIMIT, WINDOWS_COMMAND_LINE_LIMIT + 1])
      expect(commandLineOf('p', atLimit).byteLength).toBe(2 * WINDOWS_COMMAND_LINE_LIMIT)
      expect(() => commandLineOf('p', pastLimit)).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }))
    }
  )
})
