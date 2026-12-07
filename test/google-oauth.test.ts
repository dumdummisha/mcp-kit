import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  exchangeGoogleCode,
  GOOGLE_TOKEN_URL,
  googleCallbackCode,
  refreshGoogleToken,
  requireGoogleClient,
  signInWithGoogle,
} from '../src/google-oauth.js'
import { mockGoogleBrowser } from '../src/testing/browsers.js'

const CALLBACK = 'https://app.example/integrations/google/callback'
const CLIENT = { clientId: 'test-client', clientSecret: 'test-secret' }
const SCOPES = ['openid', 'email']
// Far longer than a loopback sign-in with fake browsers takes, so only a hung sign-in meets it.
const SIGN_IN_TIMEOUT_MS = 30_000

const idToken = (claims: string): string => `header.${Buffer.from(claims).toString('base64url')}.signature`

const issuedTokens = (claims: string): Response =>
  Response.json({
    access_token: 'test-access',
    refresh_token: 'test-refresh',
    expires_in: 3600,
    scope: 'openid email',
    id_token: idToken(claims),
  })

const signIn = (address?: string): ReturnType<typeof signInWithGoogle> =>
  signInWithGoogle(
    address,
    CLIENT,
    { progress: () => undefined, opened: () => undefined },
    AbortSignal.timeout(SIGN_IN_TIMEOUT_MS),
    SCOPES
  )

afterEach(() => {
  vi.restoreAllMocks()
})

describe('[google-oauth] signInWithGoogle', () => {
  it('should exchange the code from the loopback callback for tokens and the signed-in address', async () => {
    // Arrange
    const browser = mockGoogleBrowser(onTestFinished)
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(issuedTokens('{"email":"Ada@Example.com"}'))

    // Act
    const issued = await signIn('ada@example.com')

    // Assert
    expect(issued).toStrictEqual({
      access: 'test-access',
      refresh: 'test-refresh',
      expires: expect.any(Number),
      scopes: SCOPES,
      email: 'ada@example.com',
    })

    expect(await browser.finished).toStrictEqual({ status: 200, body: 'Signed in to Google. You can close this tab.' })
    const [url, init] = fetched.mock.calls[0] ?? []
    const body = new URLSearchParams(String(init?.body))

    expect({ url, grant: body.get('grant_type'), code: body.get('code') }).toStrictEqual({
      url: GOOGLE_TOKEN_URL,
      grant: 'authorization_code',
      code: 'test-code',
    })

    const authorization = new URL(browser.opened[0] ?? '')
    expect(authorization.searchParams.get('login_hint')).toBe('ada@example.com')
  })

  it.for(['denied', 'mismatch'] as const)(
    'should answer a %s loopback callback with a readable 400 and no token exchange',
    async (mode) => {
      // Arrange
      const browser = mockGoogleBrowser(onTestFinished, mode)
      const fetched = vi.spyOn(globalThis, 'fetch')

      // Act
      const attempt = signIn()

      // Assert
      await expect(attempt).rejects.toMatchObject({
        code: 'AUTH_INVALID',
        message: expect.stringMatching(/callback was denied/u),
      })

      expect(await browser.finished).toStrictEqual({
        status: 400,
        body: 'Google sign-in failed. Return to the terminal.',
      })

      expect(fetched).not.toHaveBeenCalled()
    }
  )

  it('should refuse a sign-in to another address than the one asked for', async () => {
    // Arrange
    mockGoogleBrowser(onTestFinished)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(issuedTokens('{"email":"other@example.com"}'))

    // Act
    const attempt = signIn('ada@example.com')

    // Assert
    await expect(attempt).rejects.toMatchObject({
      code: 'AUTH_INVALID',
      message:
        'Google signed in other@example.com, not ada@example.com. Log in again and pick ada@example.com in the browser.',
    })
  })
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
      const root = await mkdtemp(join(tmpdir(), 'mcp-kit-google-'))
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
    const root = await mkdtemp(join(tmpdir(), 'mcp-kit-google-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const path = join(root, 'client.json')
    await writeFile(path, JSON.stringify(CLIENT))

    // Act
    const client = await requireGoogleClient(path)

    // Assert
    expect(client).toStrictEqual(CLIENT)
  })
})

describe('[google-oauth] googleCallbackCode', () => {
  it('should extract a code only from the exact callback and state', () => {
    // Arrange
    const refused = [
      'not a URL',
      `${CALLBACK}?code=one&state=wrong`,
      `${CALLBACK}?code=one`,
      `${CALLBACK}?code=one&code=two&state=state-one`,
      `${CALLBACK}?code=one&state=state-one&state=state-one`,
      `${CALLBACK}?error=access_denied&code=one&state=state-one`,
      `${CALLBACK}?code=one&state=state-one#fragment`,
      `${CALLBACK.replace('app.example', 'other.example')}?code=one&state=state-one`,
      `${CALLBACK.replace('/callback', '/other')}?code=one&state=state-one`,
      `${CALLBACK.replace('https://', 'https://secret@')}?code=one&state=state-one`,
    ]

    // Act
    const code = googleCallbackCode(`${CALLBACK}?code=one&state=state-one`, CALLBACK, 'state-one')

    // Assert
    expect(code).toBe('one')

    for (const address of refused) {
      expect(() => googleCallbackCode(address, CALLBACK, 'state-one')).toThrow(/Google callback/u)
    }
  })
})

describe('[google-oauth] token requests', () => {
  it.for(['invalid_client', 'invalid_request', 'redirect_uri_mismatch', 'private-reflected-secret'])(
    'should show only an allowed token error code for %s',
    async (error) => {
      // Arrange
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        Response.json({ error, error_description: 'private-description' }, { status: 400 })
      )

      // Act
      const attempt = refreshGoogleToken('test-refresh', CLIENT)

      // Assert
      await expect(attempt).rejects.toMatchObject({
        code: 'EXTERNAL_API_ERROR',
        message: `Google token request failed (400${error === 'private-reflected-secret' ? '' : ` ${error}`})`,
      })
    }
  )

  it('should read invalid_grant as a revoked sign-in only on HTTP 400', async () => {
    // Arrange
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 503 }))

    // Act
    const first = refreshGoogleToken('test-refresh', CLIENT)
    await expect(first).rejects.toMatchObject({ code: 'AUTH_INVALID' })
    const second = refreshGoogleToken('test-refresh', CLIENT)

    // Assert
    await expect(second).rejects.toMatchObject({ code: 'EXTERNAL_API_ERROR' })
  })

  it('should give the refreshed token, its expiry and the scopes Google names', async () => {
    // Arrange
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ access_token: 'new-access', expires_in: 60, scope: 'openid  email' })
    )

    // Act
    const refreshed = await refreshGoogleToken('test-refresh', CLIENT)

    // Assert
    expect(refreshed).toStrictEqual({ access: 'new-access', expires: expect.any(Number), scopes: SCOPES })
  })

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
        message: 'Google returned an invalid identity token. Reconnect Google.',
      })
    }
  )
})
