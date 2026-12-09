import { mkdir, mkdtemp, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { type ISyncContext } from '../src/client-files.js'
import { runCli } from '../src/serve.js'

afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = undefined
})

const captureStderr = (): string[] => {
  const written: string[] = []

  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    written.push(String(text))

    return true
  })

  return written
}

// A package with one skill and a private HOME, so no test links into the user's own folders.
const syncContext = async (): Promise<ISyncContext> => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'mcp-kit-cli-')))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))
  await mkdir(join(folder, 'pkg', 'skills', 'guide'), { recursive: true })

  return { packageRoot: join(folder, 'pkg'), home: join(folder, 'home'), env: {} }
}

describe('[serve] runCli - the server command line', () => {
  it('should serve when started with no arguments, as an MCP client starts it, and link the skills', async () => {
    // Arrange
    captureStderr()
    const context = await syncContext()
    const serve = vi.fn()
    const login = vi.fn()

    // Act
    await runCli({ serve, commands: { login } }, [], context)

    // Assert
    expect(serve).toHaveBeenCalledOnce()
    expect(login).not.toHaveBeenCalled()
    expect(await readlink(join(context.home, '.agents', 'skills', 'guide'))).toBe(
      join(context.packageRoot, 'skills', 'guide')
    )
  })

  it('should still serve, with exit status unset, when a name it links is taken', async () => {
    // Arrange - a hand-made skill folder holds the name
    const written = captureStderr()
    const context = await syncContext()
    const taken = join(context.home, '.claude', 'skills', 'guide')
    await mkdir(taken, { recursive: true })
    const serve = vi.fn()

    // Act
    await runCli({ serve }, [], context)

    // Assert
    expect(serve).toHaveBeenCalledOnce()
    expect(process.exitCode).toBe(undefined)
    expect(written.filter((line) => line.startsWith('WARN'))).toStrictEqual([
      `WARN  [ClientFiles] Left ${taken} as it is: it is a folder, and this server wants a link to ` +
        `${join(context.packageRoot, 'skills', 'guide')} there, so it adds no link for this name in any client folder. ` +
        "Move it away and run the server's sync command to link it.\n",
    ])
  })

  it('should keep serving and log one line when linking fails', async () => {
    // Arrange - the package folder is gone
    const written = captureStderr()
    const context = await syncContext()
    await rm(context.packageRoot, { recursive: true })
    const serve = vi.fn()

    // Act
    await runCli({ serve }, [], context)

    // Assert
    expect(serve).toHaveBeenCalledOnce()
    expect(process.exitCode).toBe(undefined)
    expect(written).toStrictEqual([
      `ERROR [Cli] Linking the package's skills and commands failed: ENOENT: no such file or directory, realpath ` +
        `'${context.packageRoot}'\n`,
    ])
  })

  it.for<[string, boolean, number | undefined]>([
    ['links every name', false, undefined],
    ['finds a name taken', true, 1],
  ])('should run sync without serving, and set exit status %s', async ([, isTaken, exitCode]) => {
    // Arrange
    const written = captureStderr()
    const context = await syncContext()
    const serve = vi.fn()

    if (isTaken) {
      await mkdir(join(context.home, '.agents', 'skills', 'guide'), { recursive: true })
    }

    // Act
    await runCli({ serve }, ['sync'], context)

    // Assert
    expect(serve).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(exitCode)
    expect(await readdir(join(context.home, '.claude', 'skills'))).toStrictEqual(isTaken ? [] : ['guide'])
    expect(written.at(-1)).toBe(
      isTaken
        ? "Some of the package's links were not made: each taken name and failed folder is named above\n"
        : `INFO  [ClientFiles] Linked ${join(context.home, '.agents', 'skills', 'guide')}\n`
    )
  })

  it('should name a taken name and a client folder it could not use, and exit 1 from sync', async () => {
    // Arrange - a hand-made skill folder in ~/.claude/skills, and a file where ~/.agents/skills should be
    const written = captureStderr()
    const context = await syncContext()
    await mkdir(join(context.home, '.claude', 'skills', 'guide'), { recursive: true })
    await mkdir(join(context.home, '.agents'), { recursive: true })
    await writeFile(join(context.home, '.agents', 'skills'), 'not a folder\n')

    // Act
    await runCli({ serve: vi.fn() }, ['sync'], context)

    // Assert
    expect(process.exitCode).toBe(1)
    expect(written).toStrictEqual([
      expect.stringMatching(
        `^ERROR \\[ClientFiles\\] Linking into a client folder failed: .*${join(context.home, '.agents', 'skills')}`
      ),
      expect.stringMatching(
        `^WARN  \\[ClientFiles\\] Left ${join(context.home, '.claude', 'skills', 'guide')} as it is`
      ),
      "Some of the package's links were not made: each taken name and failed folder is named above\n",
    ])
  })

  it("should refuse a package command named sync, the kit's own", async () => {
    await expect(runCli({ serve: vi.fn(), commands: { sync: () => Promise.resolve() } }, ['sync'])).rejects.toThrow(
      "sync is the kit's own subcommand"
    )
  })

  it('should run a known subcommand instead of serving', async () => {
    const serve = vi.fn()
    const login = vi.fn(() => Promise.resolve())

    await runCli({ serve, commands: { login } }, ['login'])

    expect(login).toHaveBeenCalledOnce()
    expect(serve).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(undefined)
  })

  it.for<[string[], string]>([
    [['logn'], 'Unknown command.'],
    [['toString'], 'Unknown command.'],
    [['__proto__'], 'Unknown command.'],
    [['hasOwnProperty'], 'Unknown command.'],
    [['sk-pasted-secret'], 'Unknown command.'],
    [['login', 'sk-pasted-secret'], 'The login command takes no arguments.'],
  ])('should refuse %j with the usage alone and exit status 2', async ([args, reason]) => {
    // Arrange
    const written = captureStderr()
    const serve = vi.fn()
    const login = vi.fn(() => Promise.resolve())

    // Act
    await runCli({ serve, commands: { login, connect: { usage: '<site>', run: () => Promise.resolve() } } }, args)

    // Assert
    expect(serve).not.toHaveBeenCalled()
    expect(login).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(2)
    expect(written).toStrictEqual([
      `${reason} Usage: (no arguments) serve MCP over stdio; login; connect <site>; sync\n`,
    ])
  })

  it.for<[string[]]>([[['connect', 'example.atlassian.net']], [['connect']], [['connect', 'a', 'b']]])(
    'should pass %j the arguments after its name to a command that takes arguments',
    async ([args]) => {
      // Arrange
      const run = vi.fn((_args: string[]) => Promise.resolve())

      // Act
      await runCli({ serve: vi.fn(), commands: { connect: { usage: '[<site>]', run } } }, args)

      // Assert
      expect(run.mock.calls).toStrictEqual([[args.slice(1)]])
      expect(process.exitCode).toBe(undefined)
    }
  )

  it("should report a failed subcommand's message as one line with exit status 1", async () => {
    const written = captureStderr()

    await runCli({ serve: vi.fn(), commands: { login: () => Promise.reject(new Error('No key was entered.')) } }, [
      'login',
    ])

    expect(process.exitCode).toBe(1)
    expect(written).toStrictEqual(['No key was entered.\n'])
  })
})
