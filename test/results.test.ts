import { type CallToolResult, McpServer, SERVER_INFO_META_KEY } from '@modelcontextprotocol/server'
import { describe, expect, it, onTestFinished } from 'vitest'
import { z } from 'zod'

import { ToolError } from '../src/errors.js'
import { errorResult, fitted, MAX_LINE_BYTES, stamp, textResult } from '../src/results.js'
import { connectInMemory } from '../src/testing/in-memory.js'

const SERVER_INFO = { name: 'kit-test', version: '0.0.0' }
const TOO_LARGE = (isError: boolean): string => (isError ? 'The error is too large.' : 'The result is too large.')

// A server with one tool whose handler is the given one, wrapped in fitted.
const serverWith = (handler: (args: { size: number }) => Promise<CallToolResult>) => (): McpServer => {
  const server = new McpServer(SERVER_INFO)

  server.registerTool(
    'kit_probe',
    { description: 'Probe', inputSchema: z.object({ size: z.number() }) },
    fitted(SERVER_INFO, TOO_LARGE, handler)
  )

  return server
}

const callProbe = async (handler: (args: { size: number }) => Promise<CallToolResult>, size = 0, sent?: string[]) => {
  const client = await connectInMemory(serverWith(handler), onTestFinished, { sent })

  return client.callTool({ name: 'kit_probe', arguments: { size } })
}

describe('[results] Result helpers', () => {
  it('should make one text block of compact JSON, and an error result with the message and details', () => {
    expect(textResult({ a: [1, 2] })).toStrictEqual({
      isError: false,
      content: [{ type: 'text', text: '{"a":[1,2]}' }],
    })
    expect(errorResult('Nope', { code: 'NOT_FOUND' })).toStrictEqual({
      isError: true,
      content: [{ type: 'text', text: '{"error":{"message":"Nope","code":"NOT_FOUND"}}' }],
    })
  })

  it('should stamp a result with its result type and the server info', () => {
    expect(stamp(textResult(1), SERVER_INFO)).toStrictEqual({
      ...textResult(1),
      resultType: 'complete',
      _meta: { [SERVER_INFO_META_KEY]: SERVER_INFO },
    })
  })
})

describe('[results] fitted - one stdio line per result', () => {
  it('should send a result at the budget whole and replace one a byte longer with the advice and the sizes', async () => {
    // Arrange - measure the line of an empty result, then grow the text to land exactly on the budget
    const probe: string[] = []
    await callProbe(() => Promise.resolve(textResult('')), 0, probe)
    const emptyLine = probe.find((line) => line.includes('"content"')) ?? ''
    const atBudget = MAX_LINE_BYTES - Buffer.byteLength(emptyLine)
    const sentAtBudget: string[] = []
    const sentOver: string[] = []

    // Act
    const whole = await callProbe((args) => Promise.resolve(textResult('x'.repeat(args.size))), atBudget, sentAtBudget)
    const replaced = await callProbe(
      (args) => Promise.resolve(textResult('x'.repeat(args.size))),
      atBudget + 1,
      sentOver
    )

    // Assert
    expect(Buffer.byteLength(sentAtBudget.find((line) => line.includes('"content"')) ?? '')).toBe(MAX_LINE_BYTES)
    expect(whole.isError).toBe(false)
    expect(replaced).toMatchObject({ isError: true })
    expect(replaced.content).toStrictEqual([
      {
        type: 'text',
        text: JSON.stringify({
          error: {
            message: `The result is too large. It comes to ${MAX_LINE_BYTES + 1} bytes; one response carries ${MAX_LINE_BYTES}.`,
          },
        }),
      },
    ])
  })

  it('should give an oversized error result the advice for errors', async () => {
    const result = await callProbe(() => Promise.resolve(errorResult('e'.repeat(MAX_LINE_BYTES))))

    expect(result.content).toStrictEqual([{ type: 'text', text: expect.stringContaining('The error is too large.') }])
  })

  it.for<[string, () => Promise<CallToolResult>]>([
    ['rejected', () => Promise.reject(new ToolError('No such meeting', 'NOT_FOUND'))],
    [
      'thrown before the handler returns its promise',
      () => {
        throw new ToolError('No such meeting', 'NOT_FOUND')
      },
    ],
  ])('should turn a ToolError %s into an error result with its message and code', async ([, handler]) => {
    const result = await callProbe(handler)

    expect(result).toMatchObject({ isError: true })
    expect(result.content).toStrictEqual([
      { type: 'text', text: '{"error":{"message":"No such meeting","code":"NOT_FOUND"}}' },
    ])
  })

  it('should leave any other exception to the SDK, which answers it as an error result', async () => {
    const result = await callProbe(() => Promise.reject(new Error('unexpected')))

    expect(result).toMatchObject({ isError: true })
    expect(result.content).toStrictEqual([{ type: 'text', text: expect.stringContaining('unexpected') }])
  })
})
