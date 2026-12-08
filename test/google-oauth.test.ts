import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  exchangeGoogleCode,
  GOOGLE_TOKEN_URL,
  GoogleGrantSchema,
  type IGoogleGrant,
  refreshGoogleToken,
  requireGoogleClient,
  signInWithGoogle,
} from '../src/google-oauth.js'
import { createSignIn, type ISignIn, type NoTarget } from '../src/sign-in.js'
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

afterEach(() => {
  vi.restoreAllMocks()
})

// A Google sign-in as a package wires it: signInWithGoogle as the acquire step, the refresh as the live check.
const googleSignIn = (address?: string): ISignIn<NoTarget, IGoogleGrant> => {
  serverCount += 1

  const signIn: ISignIn<NoTarget, IGoogleGrant> = createSignIn<NoTarget, IGoogleGrant>({
    serverInfo: { name: `kit-google-${serverCount}`, version: '0.0.0' },
    prefix: 'workspace',
    label: 'Google sign-in',
    schema: GoogleGrantSchema,
    slot: () => 'google',
    acquire: (_target, ctx) => signInWithGoogle(ctx, CLIENT, SCOPES, address),
    verify: (grant) => Promise.resolve(grant.email),
    check: async (target, signal) => (await refreshGoogleToken(signIn, target, CLIENT, 0, signal)).email,
    revoke: () => 'Remove the app at https://myaccount.google.com/permissions.',
  })

  onTestFinished(() => signIn.close())

  return signIn
}

const untilSettled = async (signIn: ISignIn<NoTarget, IGoogleGrant>, attemptId: string) => {
  let status = await signIn.status({}, attemptId, UNCANCELLED)

  while (status.attempt?.phase === 'pending' || status.attempt?.phase === 'starting') {
    await new Promise((resolve) => setImmediate(resolve))
    status = await signIn.status({}, attemptId, UNCANCELLED)
  }

  return status
}

const signedIn = async (claims = '{"email":"ada@example.com"}'): Promise<ISignIn<NoTarget, IGoogleGrant>> => {
  const browser = mockGoogleBrowser(onTestFinished)
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(issuedTokens(claims))
  const signIn = googleSignIn()
  const { attempt } = await signIn.start({}, UNCANCELLED)
  await browser.finished
  await untilSettled(signIn, attempt?.attemptId ?? '')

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
    const status = await untilSettled(signIn, attempt?.attemptId ?? '')

    // Assert
    expect(page).toStrictEqual({ status: 200, body: 'Approved. Return to your agent, which finishes the sign-in.' })
    expect(status.attempt).toMatchObject({ phase: 'signed_in', identity: 'ada@example.com' })

    expect(await signIn.credential({}, UNCANCELLED)).toStrictEqual({
      access: 'test-access',
      refresh: 'test-refresh',
      expires: expect.any(Number),
      scopes: SCOPES,
      email: 'ada@example.com',
      clientId: CLIENT.clientId,
    })

    const [url, init] = fetched.mock.calls[0] ?? []
    const body = new URLSearchParams(String(init?.body))

    expect({ url, grant: body.get('grant_type'), code: body.get('code') }).toStrictEqual({
      url: GOOGLE_TOKEN_URL,
      grant: 'authorization_code',
      code: 'test-code',
    })

    expect(body.get('code_verifier')).toMatch(/^[\w-]{43}$/u)
    expect(browser.opened[0]).toMatch(/launch-google-[\w-]+\.html$/u)
  })

  it('should end as refused when Google answers access_denied with the attempt’s state', async () => {
    // Arrange
    const browser = mockGoogleBrowser(onTestFinished, 'denied')
    const fetched = vi.spyOn(globalThis, 'fetch')
    const signIn = googleSignIn()

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)
    const page = await browser.finished
    const status = await untilSettled(signIn, attempt?.attemptId ?? '')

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
    const status = await signIn.status({}, attempt?.attemptId, UNCANCELLED)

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
    const status = await untilSettled(signIn, attempt?.attemptId ?? '')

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
    const grant = await refreshGoogleToken(signIn, {}, CLIENT, 0, UNCANCELLED)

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
      Response.json({ access_token: 'new-access', expires_in: 7200, scope: 'openid  email' })
    )

    // Act
    const grant = await refreshGoogleToken(signIn, {}, CLIENT, LONGER_THAN_ISSUED_MS, UNCANCELLED)

    // Assert
    expect(grant).toMatchObject({ access: 'new-access', refresh: 'test-refresh', scopes: SCOPES })
    expect((await signIn.credential({}, UNCANCELLED)).access).toBe('new-access')
    expect(new URLSearchParams(String(fetched.mock.calls[0]?.[1]?.body)).get('grant_type')).toBe('refresh_token')
  })

  it('should read invalid_grant as a revoked sign-in naming the login tool, and only on HTTP 400', async () => {
    // Arrange
    const signIn = await signedIn()

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 503 }))

    // Act
    const revoked = refreshGoogleToken(signIn, {}, CLIENT, LONGER_THAN_ISSUED_MS, UNCANCELLED)
    await expect(revoked).rejects.toMatchObject({ code: 'AUTH_INVALID' })
    const outage = refreshGoogleToken(signIn, {}, CLIENT, LONGER_THAN_ISSUED_MS, UNCANCELLED)

    // Assert
    await expect(revoked).rejects.toThrow(/^Google authorization expired or was revoked \(invalid_grant\)\. STOP/u)
    await expect(revoked).rejects.toThrow(/call workspace_login;/u)
    await expect(outage).rejects.toMatchObject({
      code: 'EXTERNAL_API_ERROR',
      message: 'Google token request failed (503 invalid_grant)',
    })
    expect((await signIn.credential({}, UNCANCELLED)).access).toBe('test-access')
  })

  it.for(['invalid_client', 'invalid_request', 'redirect_uri_mismatch', 'private-reflected-secret'])(
    'should show only an allowed token error code for %s',
    async (error) => {
      // Arrange
      const signIn = await signedIn()

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        Response.json({ error, error_description: 'private-description' }, { status: 400 })
      )

      // Act
      const attempt = refreshGoogleToken(signIn, {}, CLIENT, LONGER_THAN_ISSUED_MS, UNCANCELLED)

      // Assert
      await expect(attempt).rejects.toMatchObject({
        code: 'EXTERNAL_API_ERROR',
        message: `Google token request failed (400${error === 'private-reflected-secret' ? '' : ` ${error}`})`,
      })
    }
  )

  it('should refuse a grant another OAuth client made', async () => {
    // Arrange
    const signIn = await signedIn()

    // Act
    const attempt = refreshGoogleToken(signIn, {}, { ...CLIENT, clientId: 'replaced-client' }, 0, UNCANCELLED)

    // Assert
    await expect(attempt).rejects.toMatchObject({ code: 'AUTH_INVALID' })
    await expect(attempt).rejects.toThrow(/^The Google sign-in was made with another OAuth client\. STOP/u)
  })
})

describe('[google-oauth] exchangeGoogleCode', () => {
  it.for(['private-malformed-json', JSON.stringify({ email: 'private-invalid-email' })])(
    'should refuse an identity token whose claims are %s without showing them',
    async (claims) => {
      // Arrange
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(issuedTokens(claims))

      // Act
      const attempt = exchangeGoogleCode('test-code', CLIENT, CALLBACK, 'test-verifier')

      // Assert
      await expect(attempt).rejects.toMatchObject({
        code: 'AUTH_INVALID',
        message: 'Google returned an invalid identity token.',
      })
    }
  )
})

describe('[google-oauth] requireGoogleClient', () => {
  it.for([
    ['missing', undefined, 'AUTH_MISSING', /^Google OAuth client not found\. STOP - ask the user to create /u],
    [
      'not a client',
      JSON.stringify({ clientId: 'private-invalid-value' }),
      'VALIDATION_ERROR',
      /^Google OAuth client file .*client\.json is unreadable or invalid\. It must be JSON with a clientId and a clientSecret\.$/u,
    ],
  ] as const)(
    'should refuse a client file that is %s without showing its contents',
    async ([, text, code, message]) => {
      // Arrange
      const root = await mkdtemp(join(tmpdir(), 'mcp-kit-google-client-'))
      onTestFinished(() => rm(root, { recursive: true, force: true }))
      const path = join(root, 'client.json')

      if (text !== undefined) {
        await writeFile(path, text)
      }

      // Act
      const attempt = requireGoogleClient(path)

      // Assert
      await expect(attempt).rejects.toMatchObject({ code, message })
      await expect(attempt).rejects.not.toThrow(/private-invalid-value/u)
    }
  )

  it('should read a valid client file', async () => {
    // Arrange
    const root = await mkdtemp(join(tmpdir(), 'mcp-kit-google-client-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const path = join(root, 'client.json')
    await writeFile(path, JSON.stringify(CLIENT))

    // Act
    const client = await requireGoogleClient(path)

    // Assert
    expect(client).toStrictEqual(CLIENT)
  })
})
