import { type CallToolResult, McpServer, SERVER_INFO_META_KEY, type ServerContext } from '@modelcontextprotocol/server'
import { describe, expect, it, onTestFinished } from 'vitest'
import { z } from 'zod'

import { ToolError } from '../src/errors.js'
import { errorResult, fitted, MAX_LINE_BYTES, stamp, textResult } from '../src/results.js'
import { connectInMemory } from '../src/testing/in-memory.js'

const SERVER_INFO = { name: 'kit-test', version: '0.0.0' }
const TOO_LARGE = (isError: boolean): string => (isError ? 'The error is too large.' : 'The result is too large.')
const UNSENDABLE = 'The response is too large to send.'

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

// The part of a handler's context fitted reads: the request id it measures the response line with.
const contextWith = (id: string): ServerContext => ({ mcpReq: { id } }) as unknown as ServerContext

// The bytes of the line the SDK sends for a result: the JSON-RPC response and its newline.
const lineWith = (id: string, result: CallToolResult): number =>
  Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id, result })) + 1

const firstText = (result: CallToolResult): string => {
  const [block] = result.content

  return block?.type === 'text' ? block.text : ''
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

  it("should keep the handler's own _meta entries through stamping and on the wire", async () => {
    // Arrange
    const meta = { 'example.com/trace': 'abc' }

    // Act
    const stamped = stamp({ ...textResult(1), _meta: meta }, SERVER_INFO)
    const sent = await callProbe(() => Promise.resolve({ ...textResult(1), _meta: meta }))

    // Assert
    expect(stamped._meta).toStrictEqual({ [SERVER_INFO_META_KEY]: SERVER_INFO, ...meta })
    expect(sent._meta).toStrictEqual({ [SERVER_INFO_META_KEY]: SERVER_INFO, ...meta })
  })

  it('should give a server info the handler left undefined the server info, so the SDK adds nothing after measurement', () => {
    const stamped = stamp({ ...textResult(1), _meta: { [SERVER_INFO_META_KEY]: undefined } }, SERVER_INFO)

    expect(stamped._meta).toStrictEqual({ [SERVER_INFO_META_KEY]: SERVER_INFO })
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

  it.for<[string, unknown, string]>([
    ['an Error', new Error('unexpected'), 'unexpected'],
    ['a value that is not an Error', 'plain text thrown', 'plain text thrown'],
  ])('should answer %s thrown by the handler as an error result with its message', async ([, thrown, message]) => {
    const result = await callProbe(() => Promise.reject(thrown))

    expect(result).toMatchObject({ isError: true })
    expect(result.content).toStrictEqual([{ type: 'text', text: JSON.stringify({ error: { message } }) }])
  })

  it('should replace a thrown error whose message is too large with the advice for errors', async () => {
    const result = await callProbe(() => Promise.reject(new Error('e'.repeat(MAX_LINE_BYTES))))

    expect(result.content).toStrictEqual([{ type: 'text', text: expect.stringContaining('The error is too large.') }])
  })

  it('should count a non-object structuredContent twice, as the SDK also sends it as a text block', async () => {
    // Arrange - once the value fits a line, twice it does not
    const value = ['x'.repeat(Math.ceil(MAX_LINE_BYTES * 0.6))]

    // Act
    const result = await callProbe(() => Promise.resolve({ content: [], structuredContent: value }))

    // Assert
    expect(result).toMatchObject({ isError: true })
    expect(result.content).toStrictEqual([{ type: 'text', text: expect.stringContaining('The result is too large.') }])
  })

  it('should give a non-object structuredContent its text block when a JavaScript handler returns no content', async () => {
    const handler = fitted(SERVER_INFO, TOO_LARGE, () =>
      Promise.resolve({ structuredContent: [1] } as unknown as CallToolResult)
    )

    const result = await handler({}, contextWith('1'))

    expect(result.content).toStrictEqual([{ type: 'text', text: '[1]' }])
  })

  it('should cut the advice so the replacement fits beside a long request id', async () => {
    // Arrange - the advice and the id together hold more than a line; quotes and accents grow in escaping and UTF-8
    const id = 'i'.repeat(MAX_LINE_BYTES / 2)
    const advice = '"\u00e9'.repeat(MAX_LINE_BYTES / 2)

    const handler = fitted(
      SERVER_INFO,
      () => advice,
      () => Promise.resolve(textResult('x'.repeat(MAX_LINE_BYTES)))
    )

    // Act
    const result = await handler({}, contextWith(id))

    // Assert - the line is full to within one character's encoding (a quote takes 4 bytes there)
    const bytes = lineWith(id, result)
    const { error } = JSON.parse(firstText(result)) as { error: { message: string } }
    expect(bytes).toBeLessThanOrEqual(MAX_LINE_BYTES)
    expect(bytes).toBeGreaterThan(MAX_LINE_BYTES - 4)
    expect(advice.startsWith(error.message.slice(0, error.message.indexOf(' It comes to ')))).toBe(true)
    expect(error.message).toMatch(/ It comes to \d+ bytes; one response carries \d+\.$/u)
  })

  it('should send the short message, filling the line exactly, when the request id leaves no room for the sizes', async () => {
    // Arrange - an id that leaves room for the short message and not one byte more
    const short = stamp(errorResult(UNSENDABLE), SERVER_INFO)
    const id = 'i'.repeat(MAX_LINE_BYTES - lineWith('', short))
    const handler = fitted(SERVER_INFO, TOO_LARGE, () => Promise.resolve(textResult('x'.repeat(MAX_LINE_BYTES))))

    // Act
    const result = await handler({}, contextWith(id))

    // Assert
    expect(result).toStrictEqual(short)
    expect(lineWith(id, result)).toBe(MAX_LINE_BYTES)
  })

  it('should send the short message anyway when even it does not fit beside the request id', async () => {
    const id = 'i'.repeat(MAX_LINE_BYTES)
    const handler = fitted(SERVER_INFO, TOO_LARGE, () => Promise.resolve(textResult('')))

    const result = await handler({}, contextWith(id))

    expect(result).toStrictEqual(stamp(errorResult(UNSENDABLE), SERVER_INFO))
  })
})
