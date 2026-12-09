import { z } from 'zod'

import { browserConsent } from './browser-consent.js'
import { PublicToolError } from './errors.js'
import { fetchWithDeadline, readErrorJson } from './http.js'
import { type IOwnerClient, ownerClient } from './owner-client.js'
import { type IAttemptContext, type ISignIn } from './sign-in.js'

// Google's OAuth for a Desktop client. Each server names its own scopes; the OAuth client is the owner's, made in their
// own Google Cloud project and set up through the login (googleOwnerClient), and never ships with the kit or a server. A token request's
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

// A Google sign-in as a sign-in stores it, in its server's own private credential store and never in a result: the
// account it signed in and the OAuth client it was issued with, which every refresh of it uses.
export const GoogleGrantSchema = z.object({
  access: z.string(),
  refresh: z.string(),
  expires: z.number(),
  scopes: z.array(z.string()),
  email: z.string(),
  client: GoogleClientSchema,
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
): Promise<Omit<IGoogleGrant, 'client'>> => {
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

// Where the owner creates a Desktop OAuth client in their own Google Cloud project.
export const GOOGLE_CLIENT_CONSOLE = 'https://console.cloud.google.com/auth/clients/create'

// Every Google OAuth client id ends so (the id Google issues for a client).
const GOOGLE_CLIENT_ID = /^[\w.-]+\.apps\.googleusercontent\.com$/u

// The JSON the Google Cloud console downloads for a Desktop client keeps it under "installed"; a Web application
// client's under "web". Only the id and the secret are read: the endpoints stay the kit's own.
const DesktopExportSchema = z.object({
  installed: z.object({ client_id: z.string().regex(GOOGLE_CLIENT_ID), client_secret: z.string().min(1) }),
})

const assertGoogleClientId = (clientId: string): void => {
  if (!GOOGLE_CLIENT_ID.test(clientId)) {
    throw new PublicToolError(
      'That is not a Google OAuth client ID, which ends in .apps.googleusercontent.com.',
      'VALIDATION_ERROR'
    )
  }
}

// The client in a file the Google Cloud console downloads, refusing any other kind of client. Every message is public:
// none quotes the file.
export const readGoogleClientExport = (text: string): IGoogleClient => {
  let parsed: unknown

  try {
    parsed = JSON.parse(text)
  } catch {
    throw new PublicToolError('The file is not a Google OAuth client download: it is not JSON.', 'VALIDATION_ERROR')
  }

  const record = z.record(z.string(), z.unknown()).safeParse(parsed)
  const kinds = record.success ? Object.keys(record.data) : []

  if (!kinds.includes('installed')) {
    throw new PublicToolError(
      kinds.includes('web')
        ? 'The file is a Web application client; create a Desktop app client and download its JSON.'
        : 'The file is not a Google OAuth client download of a Desktop app client.',
      'VALIDATION_ERROR'
    )
  }

  const exported = DesktopExportSchema.safeParse(parsed)

  if (!exported.success) {
    throw new PublicToolError(
      'The downloaded client has no valid client_id or client_secret; download its JSON again.',
      'VALIDATION_ERROR'
    )
  }

  return { clientId: exported.data.installed.client_id, clientSecret: exported.data.installed.client_secret }
}

// The owner's Desktop OAuth client, set up through the sealed page with its id and secret or the JSON file the console
// downloads; servers sharing one client name the same scope.
export const googleOwnerClient = (scope: string): IOwnerClient<IGoogleClient> =>
  ownerClient({
    scope,
    label: 'Google OAuth client',
    schema: GoogleClientSchema,
    consolePage: GOOGLE_CLIENT_CONSOLE,
    details: [
      'Create a client of application type Desktop app. No redirect URI needs to be registered for a Desktop app; the ' +
        'sign-in returns to this computer on a temporary loopback port. Then paste its client ID and client secret, ' +
        'or choose the JSON file the console downloads for it.',
    ],
    fields: [
      { name: 'clientId', label: 'Client ID', kind: 'line', isOptional: true, check: assertGoogleClientId },
      { name: 'clientSecret', label: 'Client secret', kind: 'secret', isOptional: true },
      { name: 'file', label: 'Downloaded client file', kind: 'file', isOptional: true, check: readGoogleClientExport },
    ],
    read: ({ clientId, clientSecret, file }) => {
      if (file !== '' && (clientId !== '' || clientSecret !== '')) {
        throw new PublicToolError(
          'Give the downloaded client file or the client ID and secret, not both.',
          'VALIDATION_ERROR'
        )
      }

      if (file !== '') {
        return readGoogleClientExport(file)
      }

      if (clientId === '' || clientSecret === '') {
        throw new PublicToolError(
          'Give both the client ID and the client secret, or the downloaded client file.',
          'VALIDATION_ERROR'
        )
      }

      return { clientId, clientSecret }
    },
  })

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

  return { ...issued, client }
}

export interface IGoogleRefreshOptions extends Omit<ITokenRequest, 'signal'> {
  // How long the returned access token must still last: the caller's request deadline, so it outlives the request.
  readonly validForMs: number
}

// The stored grant with an access token that lasts at least validForMs, refreshed with the grant's own client through
// the sign-in's serialized update when it does not. A refreshed grant (its access token, expiry, scopes, and a
// replacement refresh token when Google sends one) is saved before the lifetime is checked, so a rotation is kept even
// when the token is too short for this request.
export const refreshGoogleToken = async <TTarget>(
  signIn: ISignIn<TTarget, IGoogleGrant>,
  target: TTarget,
  { validForMs, timeoutMs }: IGoogleRefreshOptions,
  signal: AbortSignal
): Promise<IGoogleGrant> => {
  const lasts = (grant: IGoogleGrant): boolean => grant.expires - Date.now() >= validForMs
  const stored = await signIn.credential(target, signal)

  if (lasts(stored)) {
    return stored
  }

  // The update turns a refusal into the sign-in error and keeps any other text private unless it is public.
  const refreshed = await signIn.update(
    target,
    async (current) =>
      lasts(current)
        ? current
        : { ...current, ...(await requestRefresh(current.refresh, current.client, { timeoutMs })) },
    signal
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
        const code = error.success ? error.data.error : null
        const isInvalidGrant = response.status === 400 && code === 'invalid_grant'
        // RFC 6749 section 5.2 answers invalid_client with 400 or 401: a client error is a refusal of the client itself,
        // which no retry repairs; a server error carrying it stays inconclusive.
        const isInvalidClient = response.status >= 400 && response.status < 500 && code === 'invalid_client'

        if (isInvalidGrant) {
          throw new PublicToolError('Google authorization expired or was revoked (invalid_grant).', 'AUTH_INVALID')
        }

        if (isInvalidClient) {
          throw new PublicToolError(
            'Google refused the OAuth client this sign-in uses (invalid_client): its secret was reset or the client ' +
              'was deleted. Sign in again with replaceClient true to set up the current client.',
            'AUTH_INVALID'
          )
        }

        throw new PublicToolError(
          `Google token request failed (${response.status}${code === null ? '' : ` ${code}`})`,
          'EXTERNAL_API_ERROR'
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
