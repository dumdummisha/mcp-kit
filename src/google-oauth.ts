import { createHash, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'

import { z } from 'zod'

import { type IBrowserLogin, runBrowserLogin } from './browser-login.js'
import { readJsonConfig } from './config-file.js'
import { ToolError } from './errors.js'
import { shownPath } from './format.js'
import { fetchWithDeadline, readErrorJson } from './http.js'

// Google's OAuth for a Desktop client. Each server names its own scopes and its own client file: the OAuth client is
// the user's, made in their own Google Cloud project, and never ships with the kit or a server.

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
// The token request's deadline. Carried over unchanged from the code this was extracted from; no measurement is
// recorded behind it.
export const GOOGLE_TOKEN_TIMEOUT_MS = 30_000
export const GOOGLE_CALLBACK_PATH = '/callback'

export const GoogleClientSchema = z.object({ clientId: z.string().min(1), clientSecret: z.string().min(1) })

export type IGoogleClient = z.infer<typeof GoogleClientSchema>

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  scope: z.string().min(1).optional(),
})

const CodeTokenResponseSchema = TokenResponseSchema.extend({
  refresh_token: z.string().min(1),
  id_token: z.string().min(1),
  scope: z.string().min(1),
})

const IdTokenClaimsSchema = z.object({ email: z.email() })

const TokenErrorSchema = z.object({
  error: z.enum([
    'invalid_request',
    'invalid_client',
    'invalid_grant',
    'unauthorized_client',
    'unsupported_grant_type',
    'invalid_scope',
    'redirect_uri_mismatch',
    'access_denied',
    'disallowed_useragent',
    'org_internal',
    'admin_policy_enforced',
  ]),
})

const CallbackQuerySchema = z.object({
  code: z.tuple([z.string().min(1)]),
  state: z.tuple([z.string().min(1)]),
  error: z.never().optional(),
})

export interface IGoogleTokens {
  readonly access: string
  readonly refresh: string
  readonly expires: number
}

export interface IGoogleChallenge {
  readonly state: string
  readonly verifier: string
}

export const createGoogleChallenge = (): IGoogleChallenge => ({
  state: randomBytes(32).toString('base64url'),
  verifier: randomBytes(32).toString('base64url'),
})

export const googleAuthorizationUrl = (
  clientId: string,
  redirectUri: string,
  scopes: readonly string[],
  challenge: IGoogleChallenge,
  address?: string
): string =>
  `${GOOGLE_AUTH_URL}?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    state: challenge.state,
    code_challenge: createHash('sha256').update(challenge.verifier).digest('base64url'),
    code_challenge_method: 'S256',
    access_type: 'offline',
    prompt: 'consent',
    ...(address === undefined ? {} : { login_hint: address }),
  })}`

export const googleCallbackCode = (address: string, redirectUri: string, state: string): string => {
  let url: URL

  try {
    url = new URL(address)
  } catch {
    throw new ToolError('Google callback is not a URL. Reconnect Google.', 'AUTH_INVALID')
  }

  const query = CallbackQuerySchema.safeParse({
    code: url.searchParams.getAll('code'),
    state: url.searchParams.getAll('state'),
    error: url.searchParams.get('error') ?? undefined,
  })

  url.search = ''

  if (url.href !== new URL(redirectUri).href || !query.success || query.data.state[0] !== state) {
    throw new ToolError('Google callback was denied or returned an unexpected state. Reconnect Google.', 'AUTH_INVALID')
  }

  return query.data.code[0]
}

export const exchangeGoogleCode = async (
  code: string,
  client: IGoogleClient,
  redirectUri: string,
  verifier: string,
  signal?: AbortSignal
): Promise<IGoogleTokens & { readonly scopes: string[]; readonly email: string }> => {
  const issued = CodeTokenResponseSchema.safeParse(
    await requestToken(
      client,
      { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri },
      signal
    )
  )

  if (!issued.success) {
    throw new ToolError('Google did not grant offline access, identity, or scopes. Reconnect Google.', 'AUTH_INVALID')
  }

  return {
    access: issued.data.access_token,
    refresh: issued.data.refresh_token,
    expires: expiresAt(issued.data.expires_in),
    scopes: issued.data.scope.split(/\s+/u).filter(Boolean),
    email: idTokenEmail(issued.data.id_token),
  }
}

// The client file, named with the home as ~ in every message, since a tool error reaches the calling model as it is.
// Never its contents or the parser's words.
export const requireGoogleClient = async (clientPath: string): Promise<IGoogleClient> => {
  const shown = shownPath(clientPath, homedir())

  const client = await readJsonConfig(clientPath, GoogleClientSchema).catch(() => {
    throw new ToolError(
      `Google OAuth client file ${shown} is unreadable or invalid. It must be JSON with a clientId and a clientSecret.`,
      'VALIDATION_ERROR'
    )
  })

  if (client === null) {
    throw new ToolError(
      `Google OAuth client not found. STOP - ask the user to create ${shown} with ` +
        '{ "clientId": "...", "clientSecret": "..." } from a Desktop OAuth client of their Google Cloud project.',
      'AUTH_MISSING'
    )
  }

  return client
}

// Desktop clients may redirect to any loopback port, and PKCE binds the code to this process. progress and opened hear
// of the browser side as runBrowserLogin reports it.
export const signInWithGoogle = async (
  address: string | undefined,
  client: IGoogleClient,
  { progress, opened }: Pick<IBrowserLogin<unknown>, 'progress' | 'opened'>,
  signal: AbortSignal,
  scopes: readonly string[]
): Promise<IGoogleTokens & { readonly scopes: string[]; readonly email: string }> => {
  const challenge = createGoogleChallenge()
  const redirectUri = (origin: string): string => `${origin}${GOOGLE_CALLBACK_PATH}`

  const { code, origin } = await runBrowserLogin({
    label: 'Google sign-in',
    port: 0,
    startUrl: (listening) =>
      googleAuthorizationUrl(client.clientId, redirectUri(listening), scopes, challenge, address),
    handle: (request, response, listening) => {
      const url = new URL(request.url ?? '/', listening)

      if (url.pathname !== GOOGLE_CALLBACK_PATH) {
        response.writeHead(404).end()
        return undefined
      }

      try {
        const authorizationCode = googleCallbackCode(url.href, redirectUri(listening), challenge.state)
        response.end('Signed in to Google. You can close this tab.')

        return { code: authorizationCode, origin: listening }
      } catch (error) {
        response.writeHead(400).end('Google sign-in failed. Return to the terminal.')
        throw error
      }
    },
    progress,
    opened,
    signal,
  })

  const issued = await exchangeGoogleCode(code, client, redirectUri(origin), challenge.verifier, signal)

  const signedIn = issued.email

  if (address !== undefined && signedIn !== address) {
    throw new ToolError(
      `Google signed in ${signedIn}, not ${address}. Log in again and pick ${address} in the browser.`,
      'AUTH_INVALID'
    )
  }

  return issued
}

export const refreshGoogleToken = async (
  refresh: string,
  client: IGoogleClient,
  signal?: AbortSignal
): Promise<Pick<IGoogleTokens, 'access' | 'expires'> & { readonly scopes?: string[] }> => {
  const refreshed = TokenResponseSchema.safeParse(
    await requestToken(client, { grant_type: 'refresh_token', refresh_token: refresh }, signal)
  )

  if (!refreshed.success) {
    throw new ToolError('Google returned an invalid token response', 'EXTERNAL_API_ERROR')
  }

  return {
    access: refreshed.data.access_token,
    expires: expiresAt(refreshed.data.expires_in),
    ...(refreshed.data.scope === undefined ? {} : { scopes: refreshed.data.scope.split(/\s+/u).filter(Boolean) }),
  }
}

const requestToken = (client: IGoogleClient, grant: Record<string, string>, signal?: AbortSignal): Promise<unknown> =>
  fetchWithDeadline(
    GOOGLE_TOKEN_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...grant }),
      redirect: 'error',
    },
    { label: 'Google token request', timeoutMs: GOOGLE_TOKEN_TIMEOUT_MS, signal },
    async (response) => {
      if (!response.ok) {
        const error = TokenErrorSchema.safeParse(await readErrorJson(response))
        const isInvalidGrant = response.status === 400 && error.success && error.data.error === 'invalid_grant'

        throw new ToolError(
          isInvalidGrant
            ? 'Google authorization expired or was revoked (invalid_grant). Reconnect Google.'
            : `Google token request failed (${response.status}${error.success ? ` ${error.data.error}` : ''})`,
          isInvalidGrant ? 'AUTH_INVALID' : 'EXTERNAL_API_ERROR'
        )
      }

      return response.json() as Promise<unknown>
    }
  )

// The ID token comes straight from Google's token endpoint over TLS, so its signature needs no check here.
const idTokenEmail = (idToken: string): string => {
  const [, payload = ''] = idToken.split('.')

  try {
    return IdTokenClaimsSchema.parse(
      JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8'))
    ).email.toLowerCase()
  } catch {
    throw new ToolError('Google returned an invalid identity token. Reconnect Google.', 'AUTH_INVALID')
  }
}

const expiresAt = (expiresInSeconds: number): number => Date.now() + expiresInSeconds * 1000
