import { homedir } from 'node:os'

import { z } from 'zod'

import { browserConsent } from './browser-consent.js'
import { readJsonConfig } from './config-file.js'
import { PublicToolError, ToolError } from './errors.js'
import { shownPath } from './format.js'
import { fetchWithDeadline, readErrorJson } from './http.js'
import { type IAttemptContext, type ISignIn } from './sign-in.js'

// Google's OAuth for a Desktop client. Each server names its own scopes and its own client file: the OAuth client is
// the user's, made in their own Google Cloud project, and never ships with the kit or a server. A token request's
// deadline is the caller's (its own request budget); every error here is public, never a text Google returned.

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const GOOGLE_CALLBACK_PATH = '/callback'

export const GoogleClientSchema = z.object({ clientId: z.string().min(1), clientSecret: z.string().min(1) })

export type IGoogleClient = z.infer<typeof GoogleClientSchema>

// A refresh response may carry a replacement refresh token (RFC 6749 section 6); it replaces the stored one when it does.
const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  scope: z.string().min(1).optional(),
  refresh_token: z.string().min(1).optional(),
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

export interface ITokenRequest {
  // The token request's deadline, from the caller's own budget.
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}

export const exchangeGoogleCode = async (
  code: string,
  client: IGoogleClient,
  redirectUri: string,
  verifier: string,
  request: ITokenRequest
): Promise<Omit<IGoogleGrant, 'clientId'>> => {
  const issued = CodeTokenResponseSchema.safeParse(
    await requestToken(
      client,
      { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri },
      request
    )
  )

  if (!issued.success) {
    throw new PublicToolError('Google did not grant offline access, identity, or scopes.', 'AUTH_INVALID')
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
// Never its contents or the parser's words. A missing file is the sign-in's error, naming its login tool.
export const requireGoogleClient = async <TTarget>(
  clientPath: string,
  signIn: Pick<ISignIn<TTarget, unknown>, 'required'>,
  target: TTarget
): Promise<IGoogleClient> => {
  const shown = shownPath(clientPath, homedir())

  const client = await readJsonConfig(clientPath, GoogleClientSchema).catch(() => {
    throw new ToolError(
      `Google OAuth client file ${shown} is unreadable or invalid. It must be JSON with a clientId and a clientSecret.`,
      'VALIDATION_ERROR'
    )
  })

  if (client === null) {
    throw signIn.required(
      'AUTH_MISSING',
      target,
      `Google OAuth client not found: the human creates ${shown} with { "clientId": "...", "clientSecret": "..." } ` +
        'from a Desktop OAuth client of their Google Cloud project, then signs in.'
    )
  }

  return client
}

export interface IGoogleSignInOptions extends Omit<ITokenRequest, 'signal'> {
  readonly client: IGoogleClient
  readonly scopes: readonly string[]
  // Asks Google for this account and refuses a sign-in to another.
  readonly address?: string
}

// The Google exchange on the consent lifecycle, as an attempt's acquire step. A Desktop client may redirect to any
// loopback port (Google's documented loopback flow), and PKCE binds the code to this attempt.
export const signInWithGoogle = async (
  ctx: IAttemptContext,
  { client, scopes, address, timeoutMs }: IGoogleSignInOptions
): Promise<IGoogleGrant> => {
  const { code, redirectUri, verifier } = await browserConsent(ctx, {
    port: 0,
    redirectUri: (port) => `http://127.0.0.1:${port}${GOOGLE_CALLBACK_PATH}`,
    authorizationUrl: ({ redirectUri: redirect, state, challenge }) =>
      googleAuthorizationUrl(client.clientId, redirect, scopes, { state, challenge }, address),
    approve: `Choose ${address ?? 'the Google account'} on Google's consent screen in the browser and allow access.`,
  })

  const issued = await exchangeGoogleCode(code, client, redirectUri, verifier, { timeoutMs, signal: ctx.signal })

  if (address !== undefined && issued.email !== address) {
    throw new PublicToolError(
      `Google signed in ${issued.email}, not ${address}; pick ${address} in the browser.`,
      'AUTH_INVALID'
    )
  }

  return { ...issued, clientId: client.clientId }
}

export interface IGoogleRefreshOptions extends Omit<ITokenRequest, 'signal'> {
  readonly client: IGoogleClient
  // How long the returned access token must still last: the caller's request deadline, so it outlives the request.
  readonly validForMs: number
}

// The stored grant with an access token that lasts at least validForMs, refreshed through the sign-in's serialized
// update when it does not. The client binding is checked on the grant actually used, the one read under the update lock
// and the one returned, since a new sign-in can replace the grant between them. A refreshed grant (its access token,
// expiry, scopes, and a replacement refresh token when Google sends one) is saved before the lifetime is checked, so a
// rotation is kept even when the token is too short for this request.
export const refreshGoogleToken = async <TTarget>(
  signIn: ISignIn<TTarget, IGoogleGrant>,
  target: TTarget,
  { client, validForMs, timeoutMs }: IGoogleRefreshOptions,
  signal: AbortSignal
): Promise<IGoogleGrant> => {
  const lasts = (grant: IGoogleGrant): boolean => grant.expires - Date.now() >= validForMs

  const bound = (grant: IGoogleGrant): IGoogleGrant => {
    if (grant.clientId !== client.clientId) {
      throw signIn.required('AUTH_INVALID', target, 'The Google sign-in was made with another OAuth client.')
    }

    return grant
  }

  const stored = bound(await signIn.credential(target, signal))

  if (lasts(stored)) {
    return stored
  }

  // The update turns a refusal into the sign-in error and keeps any other text private unless it is public.
  const refreshed = bound(
    await signIn.update(
      target,
      async (current) =>
        lasts(bound(current))
          ? current
          : { ...current, ...(await requestRefresh(current.refresh, client, { timeoutMs })) },
      signal
    )
  )

  if (!lasts(refreshed)) {
    throw new PublicToolError(
      `Google issued an access token that lasts less than the ${validForMs / 1000} s this request needs.`,
      'EXTERNAL_API_ERROR'
    )
  }

  return refreshed
}

const requestRefresh = async (
  refresh: string,
  client: IGoogleClient,
  request: ITokenRequest
): Promise<Pick<IGoogleGrant, 'access' | 'expires'> & { readonly scopes?: string[]; readonly refresh?: string }> => {
  const refreshed = TokenResponseSchema.safeParse(
    await requestToken(client, { grant_type: 'refresh_token', refresh_token: refresh }, request)
  )

  if (!refreshed.success) {
    throw new PublicToolError('Google returned an invalid token response.', 'EXTERNAL_API_ERROR')
  }

  return {
    access: refreshed.data.access_token,
    expires: expiresAt(refreshed.data.expires_in),
    ...(refreshed.data.scope === undefined ? {} : { scopes: refreshed.data.scope.split(/\s+/u).filter(Boolean) }),
    ...(refreshed.data.refresh_token === undefined ? {} : { refresh: refreshed.data.refresh_token }),
  }
}

const requestToken = (
  client: IGoogleClient,
  grant: Record<string, string>,
  { timeoutMs, signal }: ITokenRequest
): Promise<unknown> =>
  fetchWithDeadline(
    GOOGLE_TOKEN_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...grant }),
      redirect: 'error',
    },
    { label: 'Google token request', timeoutMs, signal },
    async (response) => {
      if (!response.ok) {
        const error = TokenErrorSchema.safeParse(await readErrorJson(response))
        const isInvalidGrant = response.status === 400 && error.success && error.data.error === 'invalid_grant'

        throw new PublicToolError(
          isInvalidGrant
            ? 'Google authorization expired or was revoked (invalid_grant).'
            : `Google token request failed (${response.status}${error.success ? ` ${error.data.error}` : ''})`,
          isInvalidGrant ? 'AUTH_INVALID' : 'EXTERNAL_API_ERROR'
        )
      }

      // Parsed here, so a parser's message, which can quote the body, never leaves.
      try {
        return JSON.parse(await response.text()) as unknown
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new PublicToolError('Google returned a token response that is not JSON.', 'EXTERNAL_API_ERROR')
        }

        throw error
      }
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
    throw new PublicToolError('Google returned an invalid identity token.', 'AUTH_INVALID')
  }
}

const expiresAt = (expiresInSeconds: number): number => Date.now() + expiresInSeconds * 1000
