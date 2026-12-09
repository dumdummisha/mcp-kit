import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  GOOGLE_CLIENT_CONSOLE,
  GOOGLE_TOKEN_URL,
  GoogleGrantSchema,
  type IGoogleClient,
  type IGoogleGrant,
  googleOwnerClient,
  signInWithGoogle,
} from '../src/google-oauth.js'
import { type IOwnerClient } from '../src/owner-client.js'
import { createSignIn, type ISignIn, type NoTarget, storedSignIn } from '../src/sign-in.js'
import { mockGoogleBrowser, readSecretPage, submitSecretPage } from '../src/testing/browsers.js'

const { home } = vi.hoisted(() => ({ home: { path: '' } }))

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()

  return { ...os, homedir: () => home.path }
})

home.path = await mkdtemp(join(tmpdir(), 'mcp-kit-owner-client-'))

afterAll(() => rm(home.path, { recursive: true, force: true }))

afterEach(() => {
  vi.restoreAllMocks()
})

const UNCANCELLED = new AbortController().signal
// The fake Google answers at once; a token request's deadline only has to be one a real request could meet.
const TOKEN_TIMEOUT_MS = 10_000
const SCOPES = ['openid', 'email']
// Every secret below carries SECRET, so a test can show that none reaches an attempt, a status or a page.
const CLIENT_A: IGoogleClient = { clientId: 'a-1.apps.googleusercontent.com', clientSecret: 'GOCSPX-SECRET-a' }
const CLIENT_B: IGoogleClient = { clientId: 'b-2.apps.googleusercontent.com', clientSecret: 'GOCSPX-SECRET-b' }

const CLIENT_APPROVE =
  `Create a Google OAuth client at ${GOOGLE_CLIENT_CONSOLE}, enter it in the page that opened in the browser and ` +
  "press Send; the provider's consent screen opens next."

const CONFLICT =
  'Another sign-in set up a Google OAuth client while this one did, so this one stored nothing; call the login again ' +
  'to sign in with the one set up.'

let count = 0

const next = (kind: string): string => {
  count += 1

  return `kit-${kind}-${count}`
}

// The JSON the Google Cloud console downloads for a client: "installed" for a Desktop app, "web" for a Web application.
const download = (kind: 'installed' | 'web', fields: Record<string, unknown>): string =>
  JSON.stringify({
    [kind]: {
      project_id: 'acme-mail',
      auth_uri: 'https://accounts.google.com/o/oauth2/auth',
      token_uri: 'https://oauth2.googleapis.com/token',
      redirect_uris: ['http://localhost'],
      ...fields,
    },
  })

const DESKTOP_DOWNLOAD = download('installed', { client_id: CLIENT_A.clientId, client_secret: CLIENT_A.clientSecret })

// Google's token endpoint, faked: every exchange issues tokens for ada@example.com, or each is refused as from an
// unknown client.
const fakeGoogle = (answer: 'issue' | 'refuse' = 'issue') =>
  vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
    Promise.resolve(
      answer === 'refuse'
        ? Response.json({ error: 'invalid_client' }, { status: 401 })
        : Response.json({
            access_token: 'test-access',
            refresh_token: 'test-refresh',
            expires_in: 3600,
            scope: 'openid email',
            id_token: `header.${Buffer.from('{"email":"ada@example.com"}').toString('base64url')}.signature`,
          })
    )
  )

interface IGoogleServer {
  readonly signIn: ISignIn<NoTarget, IGoogleGrant>
  readonly client: IOwnerClient<IGoogleClient>
}

// A Google sign-in as a package wires it, with the owner's client in `scope`, shared with any server naming it.
const googleServer = (prefix: string, scope: string): IGoogleServer => {
  const client = googleOwnerClient(scope)

  const signIn: ISignIn<NoTarget, IGoogleGrant> = createSignIn<NoTarget, IGoogleGrant>({
    serverInfo: { name: next(prefix), version: '0.0.0' },
    prefix,
    label: 'Google sign-in',
    schema: GoogleGrantSchema,
    slot: () => 'google',
    acquire: async (_target, ctx) =>
      signInWithGoogle(ctx, { client: await client.forAttempt(ctx), scopes: SCOPES, timeoutMs: TOKEN_TIMEOUT_MS }),
    verify: (grant) => Promise.resolve(grant.email),
    check: (target, signal) => signIn.credential(target, signal).then(({ email }) => email),
    revoke: () => 'Remove the app at https://myaccount.google.com/permissions.',
    client,
  })

  onTestFinished(() => signIn.close())

  return { signIn, client }
}

const settled = async (signIn: ISignIn<NoTarget, IGoogleGrant>, attemptId: string) => {
  let status = await signIn.status({}, { attemptId }, UNCANCELLED)

  while (status.attempt?.phase === 'pending' || status.attempt?.phase === 'starting') {
    await new Promise((resolve) => setImmediate(resolve))
    status = await signIn.status({}, { attemptId }, UNCANCELLED)
  }

  return status
}

// Starts a sign-in whose client page opens, and gives the page what the owner enters there.
const setUp = async (
  { signIn }: IGoogleServer,
  opened: string[],
  given: Readonly<Record<string, string>>,
  replaceClient = false
) => {
  const started = await signIn.start({}, UNCANCELLED, { replaceClient })
  const html = await readFile(opened.at(-1) ?? '', 'utf8')
  const submitted = await submitSecretPage(html, given)

  return { started, html, submitted, status: await settled(signIn, started.attempt.attemptId) }
}

const typed = ({ clientId, clientSecret }: IGoogleClient) => ({ clientId, clientSecret })

describe('[owner-client] googleOwnerClient', () => {
  it('should set up the client from the downloaded Desktop file, then sign in with it and store both', async () => {
    // Arrange
    const browser = mockGoogleBrowser(onTestFinished)
    const fetched = fakeGoogle()
    const server = googleServer('workspace', next('google-client'))

    // Act
    const { started, html, submitted, status } = await setUp(server, browser.opened, { file: DESKTOP_DOWNLOAD })

    // Assert
    expect(started.attempt).toMatchObject({ phase: 'pending', approve: CLIENT_APPROVE })
    expect(submitted.status).toBe(204)
    expect(status.attempt).toMatchObject({ phase: 'signed_in', identity: 'ada@example.com' })
    expect(await server.client.current(server.signIn, {}, UNCANCELLED)).toStrictEqual(CLIENT_A)
    expect((await server.signIn.credential({}, UNCANCELLED)).clientId).toBe(CLIENT_A.clientId)
    expect(new URLSearchParams(String(fetched.mock.calls[0]?.[1]?.body)).get('client_id')).toBe(CLIENT_A.clientId)
    expect(fetched.mock.calls.map(([url]) => url)).toStrictEqual([GOOGLE_TOKEN_URL])
    // The client page, then the consent.
    expect(browser.opened).toHaveLength(2)

    expect(readSecretPage(html).fields).toStrictEqual([
      { name: 'clientId', label: 'Client ID', kind: 'line', isOptional: true },
      { name: 'clientSecret', label: 'Client secret', kind: 'secret', isOptional: true },
      { name: 'file', label: 'Downloaded client file', kind: 'file', isOptional: true },
    ])

    expect(html).toContain(
      '<p>Create a client of application type Desktop app; it needs no redirect URI. Then paste its client ID and ' +
        'client secret, or choose the JSON file the console downloads for it.</p>'
    )

    expect(html).toContain('<input id="field-2" type="file" autocomplete="off" spellcheck="false">')
    expect(JSON.stringify([started, status])).not.toContain('SECRET')
  })

  it.for([
    [
      'a Web application client',
      { file: download('web', { client_id: CLIENT_A.clientId, client_secret: CLIENT_A.clientSecret }) },
      422,
      'The file is a Web application client; create a Desktop app client and download its JSON.',
    ],
    [
      'a Desktop download missing its secret',
      { file: download('installed', { client_id: CLIENT_A.clientId }) },
      422,
      'The downloaded client has no valid client_id or client_secret; download its JSON again.',
    ],
    [
      'a file that is not JSON',
      { file: 'GOCSPX-SECRET-not-json' },
      422,
      'The file is not a Google OAuth client download: it is not JSON.',
    ],
    [
      'a client ID that is not Google’s',
      { clientId: 'SECRET-not-an-id', clientSecret: 'GOCSPX-SECRET-x' },
      422,
      'That is not a Google OAuth client ID, which ends in .apps.googleusercontent.com.',
    ],
    [
      'a client ID without its secret',
      { clientId: CLIENT_A.clientId },
      204,
      'Give both the client ID and the client secret, or the downloaded client file.',
    ],
    [
      'both the file and typed fields',
      { ...typed(CLIENT_B), file: DESKTOP_DOWNLOAD },
      204,
      'Give the downloaded client file or the client ID and secret, not both.',
    ],
  ] as const)(
    'should end as failed, storing no client and opening no consent, for %s',
    async ([, given, httpStatus, outcome]) => {
      // Arrange
      const browser = mockGoogleBrowser(onTestFinished)
      const fetched = fakeGoogle()
      const server = googleServer('workspace', next('google-client'))

      // Act
      const { submitted, status } = await setUp(server, browser.opened, given)

      // Assert
      expect({ http: submitted.status, phase: status.attempt?.phase, outcome: status.attempt?.outcome }).toStrictEqual({
        http: httpStatus,
        phase: 'failed',
        outcome,
      })

      expect(JSON.stringify(status)).not.toContain('SECRET')
      expect(browser.opened).toHaveLength(1)
      expect(fetched).not.toHaveBeenCalled()
      await expect(server.client.current(server.signIn, {}, UNCANCELLED)).rejects.toMatchObject({
        code: 'AUTH_MISSING',
      })
    }
  )

  it('should keep the stored client when a replacement fails at the exchange, and replace it once one works', async () => {
    // Arrange - client A works
    const browser = mockGoogleBrowser(onTestFinished)
    const server = googleServer('workspace', next('google-client'))
    fakeGoogle()
    await setUp(server, browser.opened, typed(CLIENT_A))
    vi.restoreAllMocks()
    fakeGoogle('refuse')

    // Act
    const failed = await setUp(server, browser.opened, typed(CLIENT_B), true)
    const kept = await server.client.current(server.signIn, {}, UNCANCELLED)
    vi.restoreAllMocks()
    fakeGoogle()
    const replaced = await setUp(server, browser.opened, typed(CLIENT_B), true)

    // Assert
    expect(failed.status.attempt).toMatchObject({
      phase: 'failed',
      outcome: 'Google token request failed (401 invalid_client)',
    })

    expect(failed.html).toContain(
      '<p>This replaces the Google OAuth client set up before, once the sign-in with the new one works.</p>'
    )

    expect(kept).toStrictEqual(CLIENT_A)
    expect(replaced.status.attempt?.phase).toBe('signed_in')
    expect(await server.client.current(server.signIn, {}, UNCANCELLED)).toStrictEqual(CLIENT_B)
    expect((await server.signIn.credential({}, UNCANCELLED)).clientId).toBe(CLIENT_B.clientId)
  })

  it('should share one client between two servers, each keeping its own grant bound to it', async () => {
    // Arrange - email-mcp and google-workspace-mcp, which name one client scope
    const browser = mockGoogleBrowser(onTestFinished)
    fakeGoogle()
    const scope = next('google-client')
    const email = googleServer('email', scope)
    const workspace = googleServer('workspace', scope)
    await setUp(email, browser.opened, { file: DESKTOP_DOWNLOAD })
    const openedBefore = browser.opened.length

    // Act
    const { attempt } = await workspace.signIn.start({}, UNCANCELLED)
    const status = await settled(workspace.signIn, attempt.attemptId)
    await email.signIn.logout?.({}, UNCANCELLED)

    // Assert - the second server opened only its consent, and the first one's logout left the client and the grant
    expect(attempt.approve).toBe(
      "Choose the Google account on Google's consent screen in the browser and allow access."
    )
    expect(browser.opened.length - openedBefore).toBe(1)
    expect(status.attempt?.phase).toBe('signed_in')
    expect((await workspace.signIn.credential({}, UNCANCELLED)).clientId).toBe(CLIENT_A.clientId)
    expect(await workspace.client.current(workspace.signIn, {}, UNCANCELLED)).toStrictEqual(CLIENT_A)
    await expect(email.signIn.credential({}, UNCANCELLED)).rejects.toMatchObject({ code: 'AUTH_MISSING' })
  })

  it('should store one client when two servers set up different ones at once, failing the other sign-in', async () => {
    // Arrange - both pages open before either is sent
    const browser = mockGoogleBrowser(onTestFinished)
    fakeGoogle()
    const scope = next('google-client')
    const servers = [googleServer('email', scope), googleServer('workspace', scope)] as const
    const starts = [await servers[0].signIn.start({}, UNCANCELLED), await servers[1].signIn.start({}, UNCANCELLED)]
    const pages = await Promise.all(browser.opened.map((path) => readFile(path, 'utf8')))

    // Act
    await Promise.all([
      submitSecretPage(pages[0] ?? '', typed(CLIENT_A)),
      submitSecretPage(pages[1] ?? '', typed(CLIENT_B)),
    ])

    const statuses = await Promise.all(
      servers.map(({ signIn }, index) => settled(signIn, starts[index]?.attempt.attemptId ?? ''))
    )

    // Assert
    const winner = statuses.findIndex(({ attempt }) => attempt?.phase === 'signed_in')
    const loser = 1 - winner
    const stored = await servers[0].client.current(servers[0].signIn, {}, UNCANCELLED)

    expect(statuses[loser]?.attempt).toMatchObject({ phase: 'failed', outcome: CONFLICT })
    expect(stored).toStrictEqual([CLIENT_A, CLIENT_B][winner])
    expect((await servers[winner]?.signIn.credential({}, UNCANCELLED))?.clientId).toBe(stored.clientId)
    await expect(servers[loser]?.signIn.credential({}, UNCANCELLED)).rejects.toMatchObject({ code: 'AUTH_MISSING' })
  })

  it('should sign both servers in when they set up the same client at once', async () => {
    // Arrange
    const browser = mockGoogleBrowser(onTestFinished)
    fakeGoogle()
    const scope = next('google-client')
    const servers = [googleServer('email', scope), googleServer('workspace', scope)] as const
    const starts = [await servers[0].signIn.start({}, UNCANCELLED), await servers[1].signIn.start({}, UNCANCELLED)]
    const pages = await Promise.all(browser.opened.map((path) => readFile(path, 'utf8')))

    // Act
    await Promise.all(pages.map((html) => submitSecretPage(html, typed(CLIENT_A))))

    const phases = await Promise.all(
      servers.map(
        async ({ signIn }, index) => (await settled(signIn, starts[index]?.attempt.attemptId ?? '')).attempt?.phase
      )
    )

    // Assert
    expect(phases).toStrictEqual(['signed_in', 'signed_in'])
  })

  it('should report a missing client as the sign-in error that names the login', async () => {
    // Arrange
    const { signIn, client } = googleServer('workspace', next('google-client'))

    // Act
    const reading = client.current(signIn, {}, UNCANCELLED)

    // Assert
    await expect(reading).rejects.toMatchObject({ code: 'AUTH_MISSING' })
    await expect(reading).rejects.toThrow(
      /^No Google OAuth client is set up; the login sets one up\. STOP .*call workspace_login;/u
    )
  })

  it('should refuse replaceClient for a sign-in that sets up no client, starting nothing', async () => {
    // Arrange
    const signIn = storedSignIn({
      serverInfo: { name: next('notes'), version: '0.0.0' },
      prefix: 'notes',
      slot: 'api-key',
      label: 'Notes API key',
      acquire: () => Promise.reject(new Error('not started')),
      verify: () => Promise.resolve(null),
    })

    onTestFinished(() => signIn.close())

    // Act
    const starting = signIn.start({}, UNCANCELLED, { replaceClient: true })

    // Assert
    await expect(starting).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'The Notes API key sets up no OAuth client, so there is none to replace.',
    })

    expect((await signIn.status({}, {}, UNCANCELLED)).attempt).toBeNull()
  })
})
