import {
  type CallToolResult,
  SERVER_INFO_META_KEY,
  type ServerContext,
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
} from '@modelcontextprotocol/server'

import { errorMessage, ToolError } from './errors.js'

export interface IServerInfo {
  name: string
  version: string
}

// An SDK v2 client closes its stdio connection, losing every call in flight, when a line outgrows its read buffer
// (STDIO_DEFAULT_MAX_BUFFER_SIZE). The buffer holds a line's unread bytes plus the whole incoming chunk, which can also
// carry the start of the next message, so one read stays in reserve: 64 KiB, libuv's read size (measured on Node 24).
const READ_CHUNK_BYTES = 64 * 1024
export const MAX_LINE_BYTES = STDIO_DEFAULT_MAX_BUFFER_SIZE - READ_CHUNK_BYTES

// One text block of compact JSON: the one result form every measured client delivers to the model.
export const textResult = (value: unknown, isError = false): CallToolResult => ({
  isError,
  content: [{ type: 'text', text: JSON.stringify(value) }],
})

export const errorResult = (message: string, details: Record<string, unknown> = {}): CallToolResult =>
  textResult({ error: { message, ...details } }, true)

// The SDK stamps a result with resultType and the server info unless the handler did, so stamping here makes the
// measured line the one it sends. The handler's own _meta entries stay, a server info of its own included, as the SDK
// keeps them; one left undefined the SDK fills, so it gets the server info here.
export const stamp = (result: CallToolResult, serverInfo: IServerInfo): CallToolResult => ({
  ...result,
  resultType: 'complete',
  _meta: { ...result._meta, [SERVER_INFO_META_KEY]: result._meta?.[SERVER_INFO_META_KEY] ?? serverInfo },
})

// Wraps a tool handler so what the SDK sends for every call fits in one stdio line. A ToolError the handler throws
// becomes an error result with its message and code, and any other exception one with its message, so errors are
// measured too. A result too large becomes an error carrying the tool's advice and the sizes, never caller input.
export const fitted =
  <TArguments>(
    serverInfo: IServerInfo,
    tooLarge: (isError: boolean) => string,
    handler: (args: TArguments, ctx: ServerContext) => Promise<CallToolResult>
  ) =>
  async (args: TArguments, ctx: ServerContext): Promise<CallToolResult> => {
    const result = stamp(withTextFallback(await settle(handler, args, ctx)), serverInfo)
    const bytes = lineBytes(ctx.mcpReq.id, result)

    if (bytes <= MAX_LINE_BYTES) {
      return result
    }

    return replacement(ctx.mcpReq.id, tooLarge(result.isError === true), bytes, serverInfo)
  }

type RequestId = ServerContext['mcpReq']['id']

// The handler runs inside the try, so a ToolError it throws before returning its promise is caught like a rejection.
const settle = async <TArguments>(
  handler: (args: TArguments, ctx: ServerContext) => Promise<CallToolResult>,
  args: TArguments,
  ctx: ServerContext
): Promise<CallToolResult> => {
  try {
    return await handler(args, ctx)
  } catch (error) {
    return error instanceof ToolError
      ? errorResult(error.message, { code: error.code })
      : errorResult(errorMessage(error))
  }
}

// SDK 2.4.0's 2026-07-28 codec gives a result whose structuredContent is not an object, and that has no text block, a
// text block holding that value's JSON after the handler returns (appendTextFallbackForNonObject). Adding it here makes
// the measured result the one sent; the SDK then finds the text block and adds nothing. Like the SDK, it takes a result
// from a JavaScript handler that has no content at all.
const withTextFallback = (result: CallToolResult): CallToolResult => {
  const value: unknown = result.structuredContent
  const isObject = typeof value === 'object' && value !== null && !Array.isArray(value)
  const content: CallToolResult['content'] | undefined = result.content

  if (value === undefined || isObject || content?.some((block) => block.type === 'text') === true) {
    return result
  }

  return { ...result, content: [...(content ?? []), { type: 'text', text: JSON.stringify(value) }] }
}

// The bytes of the line the SDK sends: the JSON-RPC response and its newline. The id is measured apart from the rest,
// in place of a placeholder id that encodes as one byte, so a long id is encoded once.
const lineBytes = (id: RequestId, result: CallToolResult): number =>
  Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 0, result })) - 1 + Buffer.byteLength(JSON.stringify(id)) + 1

// Sent when the request id leaves no room for the sizes. No real client sends an id that long, so when even this does
// not fit beside it, it is sent anyway.
const UNSENDABLE_MESSAGE = 'The response is too large to send.'

// The error that replaces a result too large to send, measured like any result: the advice is cut to the room the
// request id and the sizes leave, so the replacement fits whatever either holds.
const replacement = (id: RequestId, advice: string, bytes: number, serverInfo: IServerInfo): CallToolResult => {
  const sizes = `It comes to ${bytes} bytes; one response carries ${MAX_LINE_BYTES}.`
  const characters = Array.from(advice)

  const withAdvice = (count: number): CallToolResult => {
    const kept = characters.slice(0, count).join('')

    return stamp(errorResult(kept === '' ? sizes : `${kept} ${sizes}`), serverInfo)
  }

  const fits = (count: number): boolean => lineBytes(id, withAdvice(count)) <= MAX_LINE_BYTES

  if (fits(characters.length)) {
    return withAdvice(characters.length)
  }

  if (!fits(0)) {
    return stamp(errorResult(UNSENDABLE_MESSAGE), serverInfo)
  }

  // The line grows with every character kept, so a binary search finds the longest advice that fits, the sizes alone
  // at the least.
  let fitting = 0
  let tooLong = characters.length

  while (tooLong - fitting > 1) {
    const middle = Math.floor((fitting + tooLong) / 2)

    if (fits(middle)) {
      fitting = middle
    } else {
      tooLong = middle
    }
  }

  return withAdvice(fitting)
}
