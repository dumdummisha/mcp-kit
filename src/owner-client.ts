import { isDeepStrictEqual } from 'node:util'

import { z } from 'zod'

import { PublicToolError, ToolError } from './errors.js'
import { loadOnce } from './load-once.js'
import { UnsafePrivateFileError } from './private-files.js'
import { type ISecretField, secretFields } from './secret-page.js'
import { type IAttemptContext } from './sign-in.js'
import { assertSignInName, type ISignInStore, openSignInStore } from './sign-in-store.js'

// The OAuth client the owner registers with a provider (a Google Desktop client, an Atlassian 3LO app), kept in the
// sign-in state of a scope: ~/.<scope>/sign-in/, the server's own or a namespace several servers name to share one
// client. It is only the client a new sign-in starts with: every grant carries the client it was issued with, in its
// own server's credential store, and refreshes with that one. A sign-in's acquire step gets it through `forAttempt`:
// with none stored, or when the login asked to replace it, the sealed page asks the owner for a new one. That one is
// published only after the attempt's credential is committed (IAttemptContext.afterCommit), and only over what was
// stored when the page opened: a first setup inserts only when none is stored, a replacement only over the version it
// started from. A failed attempt publishes nothing; losing the publication race, or dying before it, leaves the
// committed grant working with its own client and at worst has the next server's sign-in ask for a client again.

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
  // For an attempt's acquire step, which puts the client into the credential it returns: the stored client, or, when
  // none is stored or the login asked to replace it, a new one from the sealed page, published once the attempt's
  // credential is committed.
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

    // A store refused as unsafe or from an earlier kit names its file and the recovery, public text the attempt shows;
    // any other failure stays private.
    const running = store
      .load()
      .then(work)
      .catch((error: unknown) => {
        throw error instanceof UnsafePrivateFileError ? new PublicToolError(error.message, 'AUTH_INVALID') : error
      })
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
        stored === null
          ? []
          : [
              `This replaces the ${label} set up before, once the sign-in with the new one works. A server signed in ` +
                'with the old one keeps it until it signs in again.',
            ]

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

      ctx.afterCommit(() =>
        admit(async (state) => {
          if (!(await state.put(SLOT, stored, json, ctx.attemptId))) {
            throw new PublicToolError(
              `Another sign-in published a ${label} first, so this one was not published; this sign-in keeps the ` +
                'client it was issued with.',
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
