import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import { environmentValue, mergeEnvironment, resolveProgram } from '../src/program.js'
import { commandLineOf, quoteArgument } from '../src/windows-launch.js'

const isWindows = process.platform === 'win32'

// The PATHEXT Windows sets for every account.
const PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC'

const folderWith = async (files: string[]): Promise<string> => {
  const folder = await mkdtemp(join(tmpdir(), 'mcp-kit-program-'))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))

  for (const file of files) {
    await writeFile(join(folder, file), '')
  }

  return folder
}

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
})

describe.skipIf(isWindows)('[program] resolveProgram on POSIX', () => {
  it('should leave the program to the system search, as spawn does', () => {
    expect(resolveProgram('claude', {})).toBe('claude')
  })
})

describe.skipIf(!isWindows)('[program] resolveProgram on Windows', () => {
  it('should find a real executable through PATH and PATHEXT, skipping a relative PATH folder', async () => {
    // Arrange
    const tools = await folderWith(['tool.exe'])

    // Act
    const found = resolveProgram('tool', { Path: ['.', tools].join(delimiter), PATHEXT })

    // Assert
    expect(found.toLowerCase()).toBe(join(tools, 'tool.exe').toLowerCase())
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
    const resolving = (): string => resolveProgram('tool', { PATH: tools, PATHEXT })

    // Assert
    expect(resolving).toThrow(message)
    expect(resolving).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }))
  })

  it('should refuse a shim earlier on PATH even when a real executable comes later, as cmd.exe would run the shim', async () => {
    // Arrange
    const shims = await folderWith(['tool.cmd'])
    const tools = await folderWith(['tool.exe'])

    // Act
    const resolving = (): string => resolveProgram('tool', { PATH: [shims, tools].join(delimiter), PATHEXT })

    // Assert
    expect(resolving).toThrow(/\.cmd shim/u)
  })

  it('should take a path to an executable as it is, and refuse an environment without PATH or PATHEXT', async () => {
    // Arrange
    const tools = await folderWith(['tool.exe'])

    // Act + Assert
    expect(resolveProgram(join(tools, 'tool.exe'), {})).toBe(join(tools, 'tool.exe'))
    expect(() => resolveProgram('tool', { PATHEXT })).toThrow(/PATH is not set/u)
    expect(() => resolveProgram('tool', { PATH: tools })).toThrow(/PATHEXT is not set/u)
  })
})

describe('[windows-launch] Command line', () => {
  it.for<[string, string]>([
    ['plain', 'plain'],
    ['', '""'],
    ['with space', '"with space"'],
    ['say "hi"', '"say \\"hi\\""'],
    ['C:\\folder\\', 'C:\\folder\\'],
    ['C:\\my folder\\', '"C:\\my folder\\\\"'],
    ['a\\\\"b', '"a\\\\\\\\\\"b"'],
    ['line\nbreak', '"line\nbreak"'],
  ])('should quote %j so the C runtime reads it back whole', ([argument, quoted]) => {
    expect(quoteArgument(argument)).toBe(quoted)
  })

  it('should refuse a NUL character and a command line past the Windows limit', () => {
    expect(() => commandLineOf('program', ['a\0b'])).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }))
    expect(() => commandLineOf('program', ['x'.repeat(32_767)])).toThrow(/32767/u)
  })
})
