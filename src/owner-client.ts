import { isDeepStrictEqual } from 'node:util'

import { z } from 'zod'

import { PublicToolError, ToolError } from './errors.js'
import { loadOnce } from './load-once.js'
import { type ISecretField, secretFields } from './secret-page.js'
import { type IAttemptContext, type ISignIn } from './sign-in.js'
import { assertSignInName, type ISignInStore, openSignInStore } from './sign-in-store.js'

// The OAuth client the owner registers with a provider (a Google Desktop client, an Atlassian 3LO app), kept in the
// sign-in state of a scope: ~/.<scope>/sign-in/, the server's own or a namespace several servers name to share one
// client, each keeping its own grant bound to the client id. A sign-in's acquire step gets it through `forAttempt`:
// with none stored, or when the login asked to replace it, the sealed page asks the owner for a new one, which is staged
// and stored only once the attempt has signed in with it (consent, exchange and the identity check passed), and only
// over what was stored when the page opened: of two servers setting one up at once, one stores its client and the
// other fails, storing nothing. A failed attempt never replaces a working client.

// The credential slot of the client in its scope's state.
const SLOT = 'oauth-client'

export interface IOwnerClientOptions<TClient extends { readonly clientId: string }, TName extends string> {
  // The namespace whose folder ~/.<scope>/ holds the client; servers that share one client name the same scope.
  readonly scope: string
  // What the owner sets up, for example "Google OAuth client".
  readonly label: string
  // The stored client's shape. Its JSON must read back through it unchanged.
  readonly schema: z.ZodType<TClient>
  // Where the owner creates the client: an https URL the server names.
  readonly consolePage: string
  // The redirect URI the owner registers with the client, exactly as the sign-in sends it; none for a provider that
  // takes any loopback port (Google's Desktop clients).
  readonly redirectUri?: string
  // What else the owner reads before filling in the page, as plain text.
  readonly details?: readonly string[]
  readonly fields: readonly ISecretField<TName>[]
  // The client from the page's values. Throws a PublicToolError, which never quotes a value, for values that make none.
  readonly read: (values: Readonly<Record<TName, string>>) => TClient
}

export interface IOwnerClient<TClient> {
  readonly label: string
  readonly scope: string
  // The stored client, for API code that refreshes a grant; the sign-in's error naming its login when none is stored.
  readonly current: <TTarget>(
    signIn: Pick<ISignIn<TTarget, unknown>, 'required'>,
    target: TTarget,
    signal: AbortSignal
  ) => Promise<TClient>
  // For an attempt's acquire step: the stored client, or, when none is stored or the login asked to replace it, a new
  // one from the sealed page, stored once the attempt's candidate is verified (IAttemptContext.afterVerify).
  readonly forAttempt: (ctx: IAttemptContext) => Promise<TClient>
  // Called by the sign-in that declares the client, once its own attempts have ended; a client two sign-ins of one
  // process declare closes with the first.
  readonly close: () => Promise<void>
}

export const ownerClient = <TClient extends { readonly clientId: string }, TName extends string>({
  scope,
  label,
  schema,
  consolePage,
  redirectUri,
  details = [],
  fields,
  read,
}: IOwnerClientOptions<TClient, TName>): IOwnerClient<TClient> => {
  const folder = assertSignInName(scope, 'scope')
  const shutdown = new AbortController()
  const store = loadOnce(() => openSignInStore(folder, shutdown.signal))
  const inFlight = new Set<Promise<unknown>>()
  const unreadable = `The stored ${label} is unreadable; sign in with replaceClient true to set up a new one.`

  const register = redirectUri === undefined ? [] : [`Register this redirect URI with it, exactly: ${redirectUri}`]

  const admit = <T>(work: (state: ISignInStore) => Promise<T>): Promise<T> => {
    if (shutdown.signal.aborted) {
      return Promise.reject(new ToolError(`The ${label} is shutting down.`, 'ABORTED'))
    }

    const running = store.load().then(work)
    const forget = (): void => void inFlight.delete(running)
    inFlight.add(running)
    running.then(forget, forget)

    return running
  }

  const parse = (value: string): TClient | null => {
    try {
      const parsed = schema.safeParse(JSON.parse(value))

      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }

  // The JSON stored, checked to read back unchanged; the schema's own words stay private.
  const serialize = (client: TClient): string => {
    const json = JSON.stringify(client)
    const stored: unknown = JSON.parse(json)
    const readBack = schema.safeParse(stored)

    if (!readBack.success || !isDeepStrictEqual(readBack.data, stored)) {
      throw new PublicToolError(`The new ${label} does not have the shape the sign-in stores.`, 'INTERNAL_ERROR')
    }

    return json
  }

  return {
    label,
    scope,
    current: (signIn, target, signal) =>
      admit(async (state) => {
        const stored = await state.read(SLOT, signal)

        if (stored === null) {
          throw signIn.required('AUTH_MISSING', target, `No ${label} is set up; the login sets one up.`)
        }

        const client = parse(stored.value)

        if (client === null) {
          throw signIn.required('AUTH_INVALID', target, unreadable)
        }

        return client
      }),
    // Only its reads and writes are the client's work, which close waits for; the page waits for the human under the
    // attempt's own signal, which the sign-in's close ends.
    forAttempt: async (ctx) => {
      const stored = await admit((state) => state.read(SLOT, ctx.signal))

      if (stored !== null && !ctx.replaceClient) {
        const client = parse(stored.value)

        if (client === null) {
          throw new PublicToolError(unreadable, 'AUTH_INVALID')
        }

        return client
      }

      const replacing =
        stored === null ? [] : [`This replaces the ${label} set up before, once the sign-in with the new one works.`]

      const values = await secretFields({
        title: label,
        issuerPage: consolePage,
        details: [...details, ...register, ...replacing],
        approve:
          `Create a ${label} at ${consolePage}${redirectUri === undefined ? '' : ` with the redirect URI ${redirectUri}`}, ` +
          "enter it in the page that opened in the browser and press Send; the provider's consent screen opens next.",
        fields,
      })(ctx)

      const candidate = read(values)
      const json = serialize(candidate)

      ctx.afterVerify((signal) =>
        admit(async (state) => {
          if (await state.put(SLOT, stored, json, ctx.attemptId, signal)) {
            return
          }

          // Another sign-in stored a client first: the same one is no conflict.
          const now = await state.read(SLOT, signal)

          if (now === null || !isDeepStrictEqual(JSON.parse(now.value), JSON.parse(json))) {
            throw new PublicToolError(
              `Another sign-in set up a ${label} while this one did, so this one stored nothing; call the login ` +
                'again to sign in with the one set up.',
              'ABORTED'
            )
          }
        })
      )

      return candidate
    },
    close: async () => {
      shutdown.abort()
      await Promise.allSettled([...inFlight])
      const state = await store.current?.catch(() => null)
      store.reset()
      state?.close()
    },
  }
}
