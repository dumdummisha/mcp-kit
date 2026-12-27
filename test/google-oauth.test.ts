import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'

import { z } from 'zod'
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { PublicToolError } from '../src/errors.js'
import { fetchWithDeadline } from '../src/http.js'
import {
  exchangeGoogleCode,
  GOOGLE_TOKEN_URL,
  GoogleGrantSchema,
  type IGoogleGrant,
  refreshGoogleToken,
  signInWithGoogle,
} from '../src/google-oauth.js'
import { createSignIn, type ISignIn, NO_TARGET, type NoTarget } from '../src/sign-in.js'
import { mockGoogleBrowser } from '../src/testing/browsers.js'

const { home } = vi.hoisted(() => ({ home: { path: '' } }))

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()

  return { ...os, homedir: () => home.path }
})

home.path = await mkdtemp(join(tmpdir(), 'mcp-kit-google-'))

afterAll(() => rm(home.path, { recursive: true, force: true }))

const CALLBACK = 'https://app.example/integrations/google/callback'
const CLIENT = { clientId: 'test-client', clientSecret: 'test-secret' }
const SCOPES = ['openid', 'email']
const UNCANCELLED = new AbortController().signal
// A validity longer than the 3,600 s the fake Google issues, so a stored grant always needs a refresh.
const LONGER_THAN_ISSUED_MS = 7_200_000
// The fake Google answers at once; a token request's deadline only has to be one a real request could meet.
const TOKEN_TIMEOUT_MS = 10_000
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo'
// Text that must never reach an error: it stands for a token or a reply Google sent.
const MARKER = 'MARKER-9b2e47'
let serverCount = 0

const idToken = (claims: string): string => `header.${Buffer.from(claims).toString('base64url')}.signature`

const issuedTokens = (claims: string): Response =>
  Response.json({
    access_token: 'test-access',
    refresh_token: 'test-refresh',
    expires_in: 3600,
    scope: 'openid email',
    id_token: idToken(claims),
  })

// No test reaches the network: a request a test did not fake fails, and so does the test.
beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('This request was not faked; no test reaches the network.'))
})

afterEach(() => {
  vi.restoreAllMocks()
})

// A Google sign-in as a package wires it: signInWithGoogle as the acquire step, and as the live check a call Google
// answers only for a token it still honours (a refresh alone proves nothing while the stored token has not expired).
const googleSignIn = (address?: string): ISignIn<NoTarget, IGoogleGrant> => {
  serverCount += 1

  const signIn: ISignIn<NoTarget, IGoogleGrant> = createSignIn<NoTarget, IGoogleGrant>({
    serverInfo: { name: `kit-google-${serverCount}`, version: '0.0.0' },
    prefix: 'workspace',
    label: 'Google sign-in',
    schema: GoogleGrantSchema,
    targetSchema: NO_TARGET,
    targetIdentity: () => '',
    slot: () => 'google',
    acquire: (_target, ctx) =>
      signInWithGoogle(ctx, {
        client: CLIENT,
        scopes: SCOPES,
        timeoutMs: TOKEN_TIMEOUT_MS,
        ...(address === undefined ? {} : { address }),
      }),
    verify: (grant) => Promise.resolve(grant.email),
    check: async (target, signal) => {
      const { access } = await refreshGoogleToken(
        signIn,
        target,
        { validForMs: TOKEN_TIMEOUT_MS, timeoutMs: TOKEN_TIMEOUT_MS },
        signal
      )

      // Bounded like the refresh, the body included; a timeout, like any failure but a 401, is no verdict: unknown.
      return fetchWithDeadline(
        USERINFO_URL,
        { headers: { authorization: `Bearer ${access}` } },
        { label: "Google's identity check", timeoutMs: TOKEN_TIMEOUT_MS, signal },
        async (response) => {
          if (response.status === 401) {
            throw signIn.required('AUTH_INVALID', target, 'Google no longer honours the stored sign-in.')
          }

          if (!response.ok) {
            throw new PublicToolError(`Google's identity check answered ${response.status}.`, 'EXTERNAL_API_ERROR')
          }

          return z.object({ email: z.email() }).parse(await response.json()).email
        }
      )
    },
    revoke: () => 'Remove the app at https://myaccount.google.com/permissions.',
  })

  onTestFinished(() => signIn.close())

  return signIn
}

const untilSettled = async (signIn: ISignIn<NoTarget, IGoogleGrant>, attemptId: string) => {
  let status = await signIn.status({}, { attemptId }, UNCANCELLED)

  while (status.attempt?.phase === 'pending' || status.attempt?.phase === 'starting') {
    await new Promise((resolve) => setImmediate(resolve))
    status = await signIn.status({}, { attemptId }, UNCANCELLED)
  }

  return status
}

const refreshing = (validForMs: number) => ({ validForMs, timeoutMs: TOKEN_TIMEOUT_MS })

const signedIn = async (claims = '{"email":"ada@example.com"}'): Promise<ISignIn<NoTarget, IGoogleGrant>> => {
  const browser = mockGoogleBrowser(onTestFinished)
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(issuedTokens(claims))
  const signIn = googleSignIn()
  const { attempt } = await signIn.start({}, UNCANCELLED)
  await browser.finished
  await untilSettled(signIn, attempt.attemptId)

  return signIn
}

describe('[google-oauth] signInWithGoogle', () => {
  it('should exchange the code from the loopback callback and store the grant bound to the client', async () => {
    // Arrange
    const browser = mockGoogleBrowser(onTestFinished)
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(issuedTokens('{"email":"Ada@Example.com"}'))
    const signIn = googleSignIn('ada@example.com')

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)
    const page = await browser.finished
    const status = await untilSettled(signIn, attempt.attemptId)

    // Assert
    expect(page).toStrictEqual({ status: 200, body: 'Approved. Return to your agent, which finishes the sign-in.' })
    expect(status.attempt).toMatchObject({ phase: 'signed_in', identity: 'ada@example.com' })

    expect(await signIn.credential({}, UNCANCELLED)).toStrictEqual({
      access: 'test-access',
      refresh: 'test-refresh',
      expires: expect.any(Number),
      scopes: SCOPES,
      email: 'ada@example.com',
      client: CLIENT,
    })

    const [url, init] = fetched.mock.calls[0] ?? []
    const body = new URLSearchParams(String(init?.body))
    const opened = (browser.opened[0] ?? '').split(sep)

    expect({ url, grant: body.get('grant_type'), code: body.get('code') }).toStrictEqual({
      url: GOOGLE_TOKEN_URL,
      grant: 'authorization_code',
      code: 'test-code',
    })

    expect(body.get('code_verifier')).toMatch(/^[\w-]{43}$/u)
    expect(opened.slice(-3, -1)).toStrictEqual(['attempts', 'google'])
    expect(opened.at(-1)).toMatch(/^launch-[\w-]+\.html$/u)
  })

  it('should end as refused when Google answers access_denied with the attempt’s state', async () => {
    // Arrange
    const browser = mockGoogleBrowser(onTestFinished, 'denied')
    const fetched = vi.spyOn(globalThis, 'fetch')
    const signIn = googleSignIn()

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)
    const page = await browser.finished
    const status = await untilSettled(signIn, attempt.attemptId)

    // Assert
    expect(page).toStrictEqual({ status: 400, body: 'The sign-in was refused. Return to your agent.' })
    expect(status.attempt).toMatchObject({ phase: 'refused', outcome: 'The sign-in was refused in the browser.' })
    expect(fetched).not.toHaveBeenCalled()
  })

  it('should keep waiting, exchanging nothing, when a callback carries a foreign state', async () => {
    // Arrange
    const browser = mockGoogleBrowser(onTestFinished, 'mismatch')
    const fetched = vi.spyOn(globalThis, 'fetch')
    const signIn = googleSignIn()

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)
    const page = await browser.finished
    const status = await signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)

    // Assert
    expect(page).toStrictEqual({ status: 400, body: 'This is not the sign-in this listener waits for.' })
    expect(status.attempt?.phase).toBe('pending')
    expect(fetched).not.toHaveBeenCalled()
  })

  it('should refuse a sign-in to another address than the one asked for', async () => {
    // Arrange
    const browser = mockGoogleBrowser(onTestFinished)
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(issuedTokens('{"email":"other@example.com"}'))
    const signIn = googleSignIn('ada@example.com')

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)
    await browser.finished
    const status = await untilSettled(signIn, attempt.attemptId)

    // Assert
    expect(status.attempt).toMatchObject({
      phase: 'refused',
      outcome: 'Google signed in other@example.com, not ada@example.com; pick ada@example.com in the browser.',
    })
  })
})

describe('[google-oauth] refreshGoogleToken', () => {
  it('should return the stored grant without a request while its token lasts', async () => {
    // Arrange
    const signIn = await signedIn()
    const fetched = vi.spyOn(globalThis, 'fetch')
    fetched.mockClear()

    // Act
    const grant = await refreshGoogleToken(signIn, {}, refreshing(0), UNCANCELLED)

    // Assert
    expect(grant.access).toBe('test-access')
    expect(fetched).not.toHaveBeenCalled()
  })

  it('should refresh a token that does not last as long as asked, and store the new one', async () => {
    // Arrange
    const signIn = await signedIn()
    const fetched = vi.spyOn(globalThis, 'fetch')
    fetched.mockClear()
    fetched.mockResolvedValueOnce(
      Response.json({ access_token: 'new-access', expires_in: 10_800, scope: 'openid  email' })
    )

    // Act
    const grant = await refreshGoogleToken(signIn, {}, refreshing(LONGER_THAN_ISSUED_MS), UNCANCELLED)

    // Assert
    expect(grant).toMatchObject({ access: 'new-access', refresh: 'test-refresh', scopes: SCOPES })
    expect((await signIn.credential({}, UNCANCELLED)).access).toBe('new-access')
    // With the client the grant was issued with.
    expect(Object.fromEntries(new URLSearchParams(String(fetched.mock.calls[0]?.[1]?.body)))).toMatchObject({
      grant_type: 'refresh_token',
      client_id: CLIENT.clientId,
      client_secret: CLIENT.clientSecret,
    })
  })

  it('should keep a replacement refresh token when Google sends one with the refreshed access token', async () => {
    // Arrange
    const signIn = await signedIn()

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({ access_token: 'new-access', expires_in: 10_800, refresh_token: 'new-refresh' })
    )

    // Act
    const grant = await refreshGoogleToken(signIn, {}, refreshing(LONGER_THAN_ISSUED_MS), UNCANCELLED)

    // Assert
    expect(grant).toMatchObject({ access: 'new-access', refresh: 'new-refresh' })
    expect((await signIn.credential({}, UNCANCELLED)).refresh).toBe('new-refresh')
  })

  it('should read invalid_grant as a revoked sign-in naming the login tool, and only on HTTP 400', async () => {
    // Arrange
    const signIn = await signedIn()

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 503 }))

    // Act
    const revoked = refreshGoogleToken(signIn, {}, refreshing(LONGER_THAN_ISSUED_MS), UNCANCELLED)
    await expect(revoked).rejects.toMatchObject({ code: 'AUTH_INVALID' })
    const outage = refreshGoogleToken(signIn, {}, refreshing(LONGER_THAN_ISSUED_MS), UNCANCELLED)

    // Assert
    await expect(revoked).rejects.toThrow(/^Google authorization expired or was revoked \(invalid_grant\)\. STOP/u)
    await expect(revoked).rejects.toThrow(/call workspace_login;/u)
    await expect(outage).rejects.toMatchObject({
      code: 'EXTERNAL_API_ERROR',
      message: 'Google token request failed (503 invalid_grant)',
    })
    expect((await signIn.credential({}, UNCANCELLED)).access).toBe('test-access')
  })

  it.for(['invalid_request', 'redirect_uri_mismatch', 'private-reflected-secret'])(
    'should show only an allowed token error code for %s',
    async (error) => {
      // Arrange
      const signIn = await signedIn()

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        Response.json({ error, error_description: 'private-description' }, { status: 400 })
      )

      // Act
      const attempt = refreshGoogleToken(signIn, {}, refreshing(LONGER_THAN_ISSUED_MS), UNCANCELLED)

      // Assert
      await expect(attempt).rejects.toMatchObject({
        code: 'EXTERNAL_API_ERROR',
        message: `Google token request failed (400${error === 'private-reflected-secret' ? '' : ` ${error}`})`,
      })
    }
  )

  it('should keep a refreshed token that lasts less than asked, and fail the request', async () => {
    // Arrange
    const signIn = await signedIn()
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ access_token: 'short-access', expires_in: 60 }))

    // Act
    const refreshed = refreshGoogleToken(signIn, {}, refreshing(LONGER_THAN_ISSUED_MS), UNCANCELLED)

    // Assert
    await expect(refreshed).rejects.toMatchObject({
      code: 'EXTERNAL_API_ERROR',
      message: 'Google issued an access token that lasts less than the 7200 s this request needs.',
    })

    expect((await signIn.credential({}, UNCANCELLED)).access).toBe('short-access')
  })

  it.for([
    ['not JSON', `{"access_token":"${MARKER}"`, 'Google returned a token response that is not JSON.'],
    ['not a token response', JSON.stringify({ access_token: MARKER }), 'Google returned an invalid token response.'],
  ])('should refuse a refresh response that is %s without quoting it', async ([, body, message]) => {
    // Arrange
    const signIn = await signedIn()
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(body, { status: 200 }))

    // Act
    const refreshed = refreshGoogleToken(signIn, {}, refreshing(LONGER_THAN_ISSUED_MS), UNCANCELLED)

    // Assert
    await expect(refreshed).rejects.toMatchObject({ code: 'EXTERNAL_API_ERROR', message })
  })

  it.for([400, 401])(
    'should read invalid_client on HTTP %i as a refused client, naming the login and replaceClient',
    async (status) => {
      // Arrange - the stored token has expired, so the live check refreshes it too
      const signIn = await signedIn()
      await signIn.update({}, (grant) => Promise.resolve({ ...grant, expires: 0 }), UNCANCELLED)
      const refused = (): Response => Response.json({ error: 'invalid_client' }, { status })
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(refused()).mockResolvedValueOnce(refused())

      // Act
      const refreshed = refreshGoogleToken(signIn, {}, refreshing(LONGER_THAN_ISSUED_MS), UNCANCELLED)
      await expect(refreshed).rejects.toMatchObject({ code: 'AUTH_INVALID' })
      const checked = await signIn.status({}, { checkCredential: true }, UNCANCELLED)

      // Assert
      const problem =
        'Google refused the OAuth client used for this request (invalid_client). Sign in again, with replaceClient ' +
        'true if the configured shared client itself needs correcting.'

      await expect(refreshed).rejects.toThrow(`${problem} STOP`)
      await expect(refreshed).rejects.toThrow(/call workspace_login;/u)
      expect(checked.credential).toStrictEqual({ state: 'refused', detail: problem })
    }
  )

  it.for([
    ['a server error carrying invalid_client', () => Response.json({ error: 'invalid_client' }, { status: 503 })],
    [
      'a failed connection',
      () => {
        throw new TypeError('fetch failed')
      },
    ],
  ] as const)('should keep %s inconclusive, the stored grant kept', async ([, answer]) => {
    // Arrange - the stored token has expired, so the live check asks the token endpoint
    const signIn = await signedIn()
    await signIn.update({}, (grant) => Promise.resolve({ ...grant, expires: 0 }), UNCANCELLED)
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve().then(answer))

    // Act
    const checked = await signIn.status({}, { checkCredential: true }, UNCANCELLED)

    // Assert
    expect(checked.credential?.state).toBe('unknown')
    expect((await signIn.credential({}, UNCANCELLED)).access).toBe('test-access')
  })

  it('should report an outage of the identity check as unknown, not as a refusal', async () => {
    // Arrange
    const signIn = await signedIn()
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 503 }))

    // Act
    const status = await signIn.status({}, { checkCredential: true }, UNCANCELLED)

    // Assert
    expect(status.credential).toStrictEqual({ state: 'unknown', detail: "Google's identity check answered 503." })
  })

  it('should report a token Google no longer honours through the probe, though it has not expired', async () => {
    // Arrange
    const signIn = await signedIn()
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 401 }))

    // Act
    const status = await signIn.status({}, { checkCredential: true }, UNCANCELLED)

    // Assert
    expect(status.credential).toStrictEqual({
      state: 'refused',
      detail: 'Google no longer honours the stored sign-in.',
    })
  })
})

describe('[google-oauth] exchangeGoogleCode', () => {
  it.for(['private-malformed-json', JSON.stringify({ email: 'private-invalid-email' })])(
    'should refuse an identity token whose claims are %s without showing them',
    async (claims) => {
      // Arrange
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(issuedTokens(claims))

      // Act
      const attempt = exchangeGoogleCode('test-code', CLIENT, CALLBACK, 'test-verifier', {
        timeoutMs: TOKEN_TIMEOUT_MS,
      })

      // Assert
      await expect(attempt).rejects.toMatchObject({
        code: 'AUTH_INVALID',
        message: 'Google returned an invalid identity token.',
      })
    }
  )
})

describe('[google-oauth] exchangeGoogleCode - malformed responses', () => {
  it('should refuse a token response that is not JSON without quoting it', async () => {
    // Arrange
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(`{"id_token":"${MARKER}"`, { status: 200 }))

    // Act
    const attempt = exchangeGoogleCode('test-code', CLIENT, CALLBACK, 'test-verifier', { timeoutMs: TOKEN_TIMEOUT_MS })

    // Assert
    await expect(attempt).rejects.toMatchObject({
      code: 'EXTERNAL_API_ERROR',
      message: 'Google returned a token response that is not JSON.',
    })
  })
})
