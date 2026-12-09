import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { fitted, textResult } from './results.js'
import { type ISignIn, type IStartResult } from './sign-in.js'

const ATTEMPT_ID = z
  .string()
  .min(1)
  .describe('The attempt id the login tool returned, for example "u9Vq3b0s-2kq1y8XlTq0Ag"')
const STATUS_QUERY = z.object({
  attemptId: ATTEMPT_ID.optional(),
  checkCredential: z
    .boolean()
    .optional()
    .describe(
      'true also checks the stored credential with the provider (a network call); leave it out to read the attempt only'
    ),
})
const START_OPTIONS = z.object({
  replaceClient: z
    .boolean()
    .optional()
    .describe(
      "true sets up a new OAuth client of the owner's in the page first, replacing the stored one only once this " +
        'sign-in works with it; only when the human asks to replace the client'
    ),
})

// Registers the sign-in's tools, with the package's own target fields (a site, an account, or none: NO_TARGET):
// <prefix>_login (taking replaceClient when the sign-in declares an owner's OAuth client), <prefix>_auth_status,
// <prefix>_login_cancel, and <prefix>_logout when the sign-in keeps a local grant. Call it in the server factory, once
// per connection; the sign-in itself is shared.
export const registerSignInTools = <TShape extends z.ZodRawShape, TCredential>(
  server: McpServer,
  signIn: ISignIn<z.infer<z.ZodObject<TShape>>, TCredential>,
  target: z.ZodObject<TShape>
): void => {
  type Target = z.infer<z.ZodObject<TShape>>
  const { prefix, label, serverInfo, logout, client } = signIn
  const login = `${prefix}_login`
  const status = `${prefix}_auth_status`
  const cancel = `${prefix}_login_cancel`

  const reserved = [
    ...Object.keys(STATUS_QUERY.shape).map((field) => ({ field, tool: status })),
    ...(client === undefined ? [] : Object.keys(START_OPTIONS.shape).map((field) => ({ field, tool: login }))),
  ]

  for (const { field, tool } of reserved) {
    if (Object.hasOwn(target.shape, field)) {
      throw new Error(`The ${label} target cannot have a field named ${field}: ${tool} takes it as its own input`)
    }
  }

  const startInput = (args: Target): { fields: Target; replaceClient: boolean } => {
    if (client === undefined) {
      return { fields: args, replaceClient: false }
    }

    const { replaceClient = false, ...fields } = args as Target & z.infer<typeof START_OPTIONS>

    return { fields: fields as Target, replaceClient }
  }

  // Every result is a few hundred bytes, far below what one response carries.
  const tooLarge = (): string => 'The sign-in result is too large to send.'

  // What the caller does next, in calls it can make: status takes this call's own target fields.
  const next = ({ outcome, attempt }: IStartResult, target: Target): string => {
    const observe = `call ${status} with this call's target fields and attemptId "${attempt.attemptId}"`

    // Replaced while this call read it: nothing of that attempt is left to approve.
    if (attempt.supersededBy !== undefined) {
      return (
        `That attempt was replaced by attempt "${attempt.supersededBy}"; call ${prefix}_login again with this call's ` +
        'target fields.'
      )
    }

    if (outcome === 'busy') {
      return (
        `Another sign-in (${attempt.target}) holds what this one needs. Call ${prefix}_login again with this call's ` +
        `target fields once it has ended, or end it now with ${cancel} and attemptId "${attempt.attemptId}".`
      )
    }

    // A shared approval signs in what it was started for; whether this target then works is the credential check's.
    const shared =
      outcome === 'joined' && attempt.target !== JSON.stringify(target)
        ? ` It was started for ${attempt.target}; once it has signed in, ${status} with checkCredential true tells ` +
          'whether this target works.'
        : ''

    if (attempt.phase === 'pending') {
      return `Tell the human what to approve. Then ${observe} for the result; ${cancel} with it ends the attempt.${shared}`
    }

    if (attempt.phase === 'starting') {
      return `It is opening the browser now; ${observe} for what the human approves.${shared}`
    }

    return attempt.phase === 'signed_in'
      ? 'It is already signed in; nothing is left to approve.'
      : `It already ended as ${attempt.phase}; call ${prefix}_login again for a new attempt.`
  }

  server.registerTool(
    login,
    {
      title: `Sign in: ${label}`,
      description:
        `Start the ${label} with the human in the browser, or join the one in flight for the target, and return at ` +
        `once with the attempt id and what the human approves. Only with the human present: a non-interactive ` +
        `worker never calls it. The attempt goes on after the call returns; ${status} reports it and ${cancel} ` +
        'ends it. No secret passes through this tool.' +
        (client === undefined
          ? ''
          : ` With no ${client.label} set up, the page first asks the human for one, and the consent follows.`),
      inputSchema: target.extend(client === undefined ? {} : START_OPTIONS.shape),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    fitted(serverInfo, tooLarge, async (args, ctx) => {
      // As for status: the SDK parsed the target's fields and, for a sign-in with a client, the start options once,
      // with the extended schema. Without a client the parsed target goes on unchanged, whatever fields it has.
      const { fields, replaceClient } = startInput(args)
      const started = await signIn.start(fields, ctx.mcpReq.signal, { replaceClient })

      // Only an attempt this call started sets up a new client.
      const unreplaced =
        replaceClient && started.outcome !== 'started'
          ? ` replaceClient applied to nothing: this call ${started.outcome === 'busy' ? 'found another sign-in busy' : 'joined an attempt in flight'}; end that attempt with ${cancel}, then call ${login} with replaceClient again.`
          : ''

      return textResult({ ...started, next: next(started, fields) + unreplaced })
    })
  )

  server.registerTool(
    status,
    {
      title: `Sign-in status: ${label}`,
      description:
        `Report the ${label} attempt (the one asked for, or the target's latest) as starting, pending, signed_in, ` +
        'refused, cancelled, interrupted or failed (with supersededBy once a newer attempt replaced it), from local ' +
        'state alone. With checkCredential it also ' +
        'checks with the provider whether the stored credential works now (works, missing, expired, refused, or ' +
        'unknown when the provider cannot be reached). Opens no browser.',
      inputSchema: target.extend(STATUS_QUERY.shape),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    fitted(serverInfo, tooLarge, async (args, ctx) => {
      // The SDK parsed the input once with the extended schema: the target's fields, as it parsed them, and the query.
      // TypeScript cannot follow an extension of a generic shape, hence the one assertion.
      const { attemptId, checkCredential, ...fields } = args as Target & z.infer<typeof STATUS_QUERY>

      return textResult(await signIn.status(fields as Target, { attemptId, checkCredential }, ctx.mcpReq.signal))
    })
  )

  server.registerTool(
    cancel,
    {
      title: `Cancel sign-in: ${label}`,
      description:
        `End a ${label} attempt from any client. It returns once the process that owns it has closed its listener ` +
        'and stopped any CLI it ran, or once that process is dead and the CLI no longer runs. Once that process let ' +
        "go of an attempt that failed while its CLI's group still exists, it returns that failure: the CLI was not " +
        'confirmed stopped, and no new login starts until its group has ended. A credential this server stores stays ' +
        'as it was. What a CLI had already written to its own cache stays too, and a CLI stopped mid-write can leave ' +
        'that cache partial: this tool does not check or restore it.',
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
          `Forget the stored ${label} for the target on this machine and cancel its attempt in flight, only when they ` +
          "are this target's (notSignedIn says when another target's are stored). It does not revoke the grant at the " +
          'provider; the result says where the human does that.',
        inputSchema: target,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      },
      fitted(serverInfo, tooLarge, async (args, ctx) => textResult(await logout(args, ctx.mcpReq.signal)))
    )
  }
}
