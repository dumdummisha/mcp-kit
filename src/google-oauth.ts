import { homedir } from 'node:os'

import { z } from 'zod'

import { browserConsent } from './browser-consent.js'
import { readJsonConfig } from './config-file.js'
import { ToolError } from './errors.js'
import { shownPath } from './format.js'
import { fetchWithDeadline, readErrorJson } from './http.js'
import { type IAttemptContext, type ISignIn, SignInRequiredError } from './sign-in.js'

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

// A Google sign-in as a sign-in stores it: bound to the OAuth client that made it and the account it signed in.
export const GoogleGrantSchema = z.object({
  access: z.string(),
  refresh: z.string(),
  expires: z.number(),
  scopes: z.array(z.string()),
  email: z.string(),
  clientId: z.string(),
})

export type IGoogleGrant = z.infer<typeof GoogleGrantSchema>

export const googleAuthorizationUrl = (
  clientId: string,
  redirectUri: string,
  scopes: readonly string[],
  { state, challenge }: { readonly state: string; readonly challenge: string },
  address?: string
): string =>
  `${GOOGLE_AUTH_URL}?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    access_type: 'offline',
    prompt: 'consent',
    ...(address === undefined ? {} : { login_hint: address }),
  })}`

export const exchangeGoogleCode = async (
  code: string,
  client: IGoogleClient,
  redirectUri: string,
  verifier: string,
  signal?: AbortSignal
): Promise<Omit<IGoogleGrant, 'clientId'>> => {
  const issued = CodeTokenResponseSchema.safeParse(
    await requestToken(
      client,
      { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri },
      signal
    )
  )

  if (!issued.success) {
    throw new ToolError('Google did not grant offline access, identity, or scopes.', 'AUTH_INVALID')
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

// The Google exchange on the consent lifecycle, as an attempt's acquire step. A Desktop client may redirect to any
// loopback port (Google's documented loopback flow), and PKCE binds the code to this attempt. With an address, Google is
// asked for that account and a sign-in to another is refused.
export const signInWithGoogle = async (
  ctx: IAttemptContext,
  client: IGoogleClient,
  scopes: readonly string[],
  address?: string
): Promise<IGoogleGrant> => {
  const { code, redirectUri, verifier } = await browserConsent(ctx, {
    port: 0,
    redirectUri: (port) => `http://127.0.0.1:${port}${GOOGLE_CALLBACK_PATH}`,
    authorizationUrl: ({ redirectUri: redirect, state, challenge }) =>
      googleAuthorizationUrl(client.clientId, redirect, scopes, { state, challenge }, address),
    approve: `Choose ${address ?? 'the Google account'} on Google's consent screen in the browser and allow access.`,
  })

  const issued = await exchangeGoogleCode(code, client, redirectUri, verifier, ctx.signal)

  if (address !== undefined && issued.email !== address) {
    throw new ToolError(
      `Google signed in ${issued.email}, not ${address}; pick ${address} in the browser.`,
      'AUTH_INVALID'
    )
  }

  return { ...issued, clientId: client.clientId }
}

// The stored grant with an access token that lasts at least validForMs (the caller's request deadline, so the token
// outlives the request), refreshed through the sign-in's serialized update when it does not.
export const refreshGoogleToken = async <TTarget>(
  signIn: ISignIn<TTarget, IGoogleGrant>,
  target: TTarget,
  client: IGoogleClient,
  validForMs: number,
  signal: AbortSignal
): Promise<IGoogleGrant> => {
  const lasts = (grant: IGoogleGrant): boolean => grant.expires - Date.now() >= validForMs
  const stored = await signIn.credential(target, signal)

  if (stored.clientId !== client.clientId) {
    throw signIn.required('AUTH_INVALID', target, 'The Google sign-in was made with another OAuth client.')
  }

  if (lasts(stored)) {
    return stored
  }

  try {
    return await signIn.update(
      target,
      async (current) =>
        lasts(current) ? current : { ...current, ...(await requestRefresh(current.refresh, client)) },
      signal
    )
  } catch (error) {
    if (error instanceof ToolError && error.code === 'AUTH_INVALID' && !(error instanceof SignInRequiredError)) {
      throw signIn.required('AUTH_INVALID', target, error.message)
    }

    throw error
  }
}

const requestRefresh = async (
  refresh: string,
  client: IGoogleClient
): Promise<Pick<IGoogleGrant, 'access' | 'expires'> & { readonly scopes?: string[] }> => {
  const refreshed = TokenResponseSchema.safeParse(
    await requestToken(client, { grant_type: 'refresh_token', refresh_token: refresh })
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
            ? 'Google authorization expired or was revoked (invalid_grant).'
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
    throw new ToolError('Google returned an invalid identity token.', 'AUTH_INVALID')
  }
}

const expiresAt = (expiresInSeconds: number): number => Date.now() + expiresInSeconds * 1000
