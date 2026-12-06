import {
  type CallToolResult,
  SERVER_INFO_META_KEY,
  type ServerContext,
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
} from '@modelcontextprotocol/server'

import { ToolError } from './errors.js'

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
// measured line the one it sends.
export const stamp = (result: CallToolResult, serverInfo: IServerInfo): CallToolResult => ({
  ...result,
  resultType: 'complete',
  _meta: { [SERVER_INFO_META_KEY]: serverInfo },
})

// Wraps a tool handler so every result fits in one stdio line, and a ToolError it throws becomes an error result with
// its message and code. A result too large becomes an error carrying the tool's advice and the sizes, never caller
// input, so the replacement is small whatever the request held. Any other exception passes to the SDK, which answers
// it as an error result too.
export const fitted =
  <TArguments>(
    serverInfo: IServerInfo,
    tooLarge: (isError: boolean) => string,
    handler: (args: TArguments, ctx: ServerContext) => Promise<CallToolResult>
  ) =>
  async (args: TArguments, ctx: ServerContext): Promise<CallToolResult> => {
    const result = stamp(await settle(handler, args, ctx), serverInfo)
    const bytes = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: ctx.mcpReq.id, result })) + 1

    if (bytes <= MAX_LINE_BYTES) {
      return result
    }

    const message = `${tooLarge(result.isError === true)} It comes to ${bytes} bytes; one response carries ${MAX_LINE_BYTES}.`

    return stamp(errorResult(message), serverInfo)
  }

// The handler runs inside the try, so a ToolError it throws before returning its promise is caught like a rejection.
const settle = async <TArguments>(
  handler: (args: TArguments, ctx: ServerContext) => Promise<CallToolResult>,
  args: TArguments,
  ctx: ServerContext
): Promise<CallToolResult> => {
  try {
    return await handler(args, ctx)
  } catch (error) {
    if (error instanceof ToolError) {
      return errorResult(error.message, { code: error.code })
    }

    throw error
  }
}
