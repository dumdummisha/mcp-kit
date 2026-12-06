import { createConnection } from 'node:net'

import { McpServer } from '@modelcontextprotocol/server'
import { describe, expect, it, onTestFinished } from 'vitest'

import { connectInMemory } from '../src/testing/in-memory.js'
import { boundPort, listenSilently } from '../src/testing/listeners.js'
import { fullToolName, MAX_FULL_TOOL_NAME_LENGTH, toolNameProblem } from '../src/testing/tool-names.js'

const SERVER_INFO = { name: 'kit-test', version: '1.2.3' }
const createServer = (): McpServer => new McpServer(SERVER_INFO, { instructions: 'Kit test server.' })

describe('[testing] connectInMemory', () => {
  it('should negotiate protocol 2026-07-28 with the real serving options and collect the lines the server sends', async () => {
    const sent: string[] = []

    const client = await connectInMemory(createServer, onTestFinished, { sent })

    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')
    expect(client.getServerVersion()).toMatchObject(SERVER_INFO)
    expect(client.getInstructions()).toBe('Kit test server.')
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.every((line) => line.endsWith('\n') && JSON.parse(line) !== null)).toBe(true)
  })

  it('should have a client that offers only the 2025 handshake refused', async () => {
    await expect(connectInMemory(createServer, onTestFinished, { mode: 'legacy' })).rejects.toThrow()
  })
})

describe('[testing] Tool names', () => {
  it('should accept a name within the budget and build the full name a client builds', () => {
    const longest = 't'.repeat(MAX_FULL_TOOL_NAME_LENGTH - 'mcp__misha-example__'.length)

    expect(fullToolName('misha-example', 'example_echo')).toBe('mcp__misha-example__example_echo')
    expect(toolNameProblem('misha-example', 'example_echo')).toBe(undefined)
    expect(toolNameProblem('misha-example', longest)).toBe(undefined)
  })

  it.for([
    [
      'misha-example',
      `${'t'.repeat(MAX_FULL_TOOL_NAME_LENGTH - 'mcp__misha-example__'.length)}x`,
      'characters, more than 63',
    ],
    ['misha-example', 'example.echo', 'is not lowercase [a-z0-9_]'],
    ['misha-example', 'Example_echo', 'is not lowercase [a-z0-9_]'],
    ['misha-example', 'example-echo', 'is not lowercase [a-z0-9_]'],
    ['misha_example', 'example_echo', 'joined by single hyphens'],
    ['Misha-example', 'example_echo', 'joined by single hyphens'],
  ])('should refuse server %s with tool %s', ([serverName, toolName, problem]) => {
    expect(toolNameProblem(serverName ?? '', toolName ?? '')).toContain(problem)
  })
})

describe('[testing] Listeners', () => {
  it('should accept connections on a free loopback port and never answer them', async () => {
    // Arrange
    const listener = await listenSilently()
    onTestFinished(() => listener.close())
    const socket = createConnection(listener.port, '127.0.0.1')

    onTestFinished(() => {
      socket.destroy()
    })

    const received: Buffer[] = []
    socket.on('data', (data: Buffer) => received.push(data))

    // Act
    await new Promise((resolve) => socket.once('connect', resolve))
    await expect.poll(listener.connections).toBe(1)

    // Assert
    expect(listener.port).toBeGreaterThan(0)
    expect(received).toStrictEqual([])
  })

  it('should reject when the port cannot be bound', async () => {
    const listener = await listenSilently()
    onTestFinished(() => listener.close())
    const { createServer: createNetServer } = await import('node:net')
    const second = createNetServer()

    second.listen(listener.port, '127.0.0.1')

    await expect(boundPort(second)).rejects.toThrow('EADDRINUSE')
  })
})
