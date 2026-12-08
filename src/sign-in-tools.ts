import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { fitted, textResult } from './results.js'
import { type ISignIn, type IStartResult } from './sign-in.js'

const ATTEMPT_ID = z
  .string()
  .min(1)
  .describe('The attempt id the login tool returned, for example "u9Vq3b0s-2kq1y8XlTq0Ag"')
const STATUS_ATTEMPT = z.object({ attemptId: ATTEMPT_ID.optional() })

// Registers the sign-in's tools, with the package's own target fields (a site, an account, or none: NO_TARGET):
// <prefix>_login, <prefix>_auth_status, <prefix>_login_cancel, and <prefix>_logout when the sign-in keeps a local grant.
// Call it in the server factory, once per connection; the sign-in itself is shared.
export const registerSignInTools = <TShape extends z.ZodRawShape, TCredential>(
  server: McpServer,
  signIn: ISignIn<z.infer<z.ZodObject<TShape>>, TCredential>,
  target: z.ZodObject<TShape>
): void => {
  const { prefix, label, serverInfo, logout } = signIn
  const status = `${prefix}_auth_status`
  const cancel = `${prefix}_login_cancel`
  // Every result is a few hundred bytes, far below what one response carries.
  const tooLarge = (): string => 'The sign-in result is too large to send.'

  const next = ({ outcome, attempt }: IStartResult): string => {
    if (attempt === null) {
      return `Another process is starting this sign-in now; call ${status} in a moment.`
    }

    if (outcome === 'busy') {
      return (
        `Another sign-in (${attempt.target}) holds what this one needs. Wait for it with ${status}, or end it with ` +
        `${cancel} and attemptId "${attempt.attemptId}", then call ${prefix}_login again.`
      )
    }

    return (
      `Tell the human what to approve. Then call ${status} with attemptId "${attempt.attemptId}" for the result; ` +
      `${cancel} with it ends the attempt.`
    )
  }

  server.registerTool(
    `${prefix}_login`,
    {
      title: `Sign in: ${label}`,
      description:
        `Start the ${label} with the human in the browser, or join the one in flight for the target, and return at ` +
        `once with the attempt id and what the human approves. Only with the human present: a non-interactive ` +
        `worker never calls it. The attempt goes on after the call returns; ${status} reports it and ${cancel} ` +
        'ends it. No secret passes through this tool.',
      inputSchema: target,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    fitted(serverInfo, tooLarge, async (args, ctx) => {
      const started = await signIn.start(target.parse(args), ctx.mcpReq.signal)

      return textResult({ ...started, next: next(started) })
    })
  )

  server.registerTool(
    status,
    {
      title: `Sign-in status: ${label}`,
      description:
        `Report the ${label}: the requested attempt (or the target's latest) as pending, signed_in, refused, ` +
        'cancelled, interrupted, failed or superseded, and, apart from it, whether the stored credential works now ' +
        '(works, missing, expired, refused, or unknown when the provider cannot be reached). Opens no browser.',
      inputSchema: target.extend(STATUS_ATTEMPT.shape),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    fitted(serverInfo, tooLarge, async (args, ctx) =>
      textResult(await signIn.status(target.parse(args), STATUS_ATTEMPT.parse(args).attemptId, ctx.mcpReq.signal))
    )
  )

  server.registerTool(
    cancel,
    {
      title: `Cancel sign-in: ${label}`,
      description:
        `End a ${label} attempt from any client: the process that owns it closes its listener and ends its CLI. ` +
        'The stored credential stays as it was.',
      inputSchema: z.object({ attemptId: ATTEMPT_ID }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    fitted(serverInfo, tooLarge, async ({ attemptId }, ctx) =>
      textResult(await signIn.cancel(attemptId, ctx.mcpReq.signal))
    )
  )

  if (logout !== undefined) {
    server.registerTool(
      `${prefix}_logout`,
      {
        title: `Log out: ${label}`,
        description:
          `Forget the stored ${label} for the target on this machine and cancel its attempt in flight. It does not ` +
          'revoke the grant at the provider; the result says where the human does that.',
        inputSchema: target,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      },
      fitted(serverInfo, tooLarge, async (args, ctx) => textResult(await logout(target.parse(args), ctx.mcpReq.signal)))
    )
  }
}
