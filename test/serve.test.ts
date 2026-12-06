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

  it.for<[string[]]>([[['logn']], [['login', 'extra']], [['toString']], [['__proto__']], [['hasOwnProperty']]])(
    'should refuse %j with the usage and exit status 2',
    async ([args]) => {
      // Arrange
      const written = captureStderr()
      const serve = vi.fn()

      // Act
      await runCli({ serve, commands: { login: () => Promise.resolve() } }, args)

      // Assert
      expect(serve).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(2)

      expect(written).toStrictEqual([
        `Unknown command: ${args.join(' ')}. Usage: (no arguments) serve MCP over stdio; login\n`,
      ])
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
