import { afterEach, describe, expect, it, vi } from 'vitest'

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

describe('[serve] runCli - the server command line', () => {
  it('should serve when started with no arguments, as an MCP client starts it', async () => {
    const serve = vi.fn()
    const login = vi.fn()

    await runCli({ serve, commands: { login } }, [])

    expect(serve).toHaveBeenCalledOnce()
    expect(login).not.toHaveBeenCalled()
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
    expect(written).toStrictEqual([`${reason} Usage: (no arguments) serve MCP over stdio; login; connect <site>\n`])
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
