import { type ServerContext } from '@modelcontextprotocol/server'

import { Logger } from './logger.js'

const logger = new Logger('Progress')

// A reporter for one tool call: each message becomes an MCP progress notification, numbered from 1, when the client sent
// a progress token, and nothing otherwise. A notification that fails to send is logged and does not fail the call.
export const progressOf = (ctx: ServerContext): ((message: string) => void) => {
  const progressToken = ctx.mcpReq._meta?.progressToken
  let progress = 0

  return (message) => {
    if (progressToken === undefined) {
      return
    }

    progress += 1

    ctx.mcpReq
      .notify({ method: 'notifications/progress', params: { progressToken, progress, message } })
      .catch((error: unknown) => logger.warn('Sending a progress notification failed', error))
  }
}
