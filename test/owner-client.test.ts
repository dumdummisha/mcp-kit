import { chmod, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { z } from 'zod'
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  GOOGLE_CLIENT_CONSOLE,
  GOOGLE_TOKEN_URL,
  GoogleClientSchema,
  GoogleGrantSchema,
  type IGoogleClient,
  type IGoogleGrant,
  googleOwnerClient,
  refreshGoogleToken,
  signInWithGoogle,
} from '../src/google-oauth.js'
import { createSignIn, type ISignIn, NO_TARGET, type NoTarget, storedSignIn } from '../src/sign-in.js'
import { isBusy } from '../src/sqlite-lock.js'
import { mockGoogleBrowser, readSecretPage, submitSecretPage } from '../src/testing/browsers.js'

const { home } = vi.hoisted(() => ({ home: { path: '' } }))

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()

  return { ...os, homedir: () => home.path }
})

home.path = await mkdtemp(join(tmpdir(), 'mcp-kit-owner-client-'))

afterAll(() => rm(home.path, { recursive: true, force: true }))

// No test reaches the network: a request a test did not fake fails, and so does the test.
beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('This request was not faked; no test reaches the network.'))
})

afterEach(() => {
  vi.restoreAllMocks()
})

const UNCANCELLED = new AbortController().signal
// The fake Google answers at once; a token request's deadline only has to be one a real request could meet.
const TOKEN_TIMEOUT_MS = 10_000
// Longer than the 3,600 s an exchange issues and shorter than the 10,800 s a refresh issues, so a refresh is needed and
// its token lasts.
const NEEDS_REFRESH_MS = 7_200_000
const SCOPES = ['openid', 'email']
// Every secret below carries SECRET, so a test can show that none reaches an attempt, a status or a page.
const CLIENT_A: IGoogleClient = { clientId: 'a-1.apps.googleusercontent.com', clientSecret: 'GOCSPX-SECRET-a' }
const CLIENT_B: IGoogleClient = { clientId: 'b-2.apps.googleusercontent.com', clientSecret: 'GOCSPX-SECRET-b' }

const CLIENT_APPROVE =
  `Create a Google OAuth client at ${GOOGLE_CLIENT_CONSOLE}, enter it in the page that opened in the browser and ` +
  "press Send; the provider's consent screen opens next."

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

const tokenRequest = (init: RequestInit | undefined): Record<string, string> =>
  Object.fromEntries(new URLSearchParams(String(init?.body)))

// Google's token endpoint, faked: an exchange issues tokens for ada@example.com (or is refused as from an unknown
// client), a refresh issues a longer-lived access token; `waitFor` holds a request until it resolves.
const fakeGoogle = (
  answer: 'issue' | 'refuse' = 'issue',
  waitFor: (request: Record<string, string>) => Promise<void> = () => Promise.resolve()
) =>
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const request = tokenRequest(init)
    await waitFor(request)

    if (answer === 'refuse') {
      return Response.json({ error: 'invalid_client' }, { status: 401 })
    }

    return request.grant_type === 'refresh_token'
      ? Response.json({ access_token: 'refreshed-access', expires_in: 10_800 })
      : Response.json({
          access_token: 'test-access',
          refresh_token: 'test-refresh',
          expires_in: 3600,
          scope: 'openid email',
          id_token: `header.${Buffer.from('{"email":"ada@example.com"}').toString('base64url')}.signature`,
        })
  })

// A Google sign-in as a package wires it, starting from the owner's client in `scope`, shared with any server naming it.
const googleServer = (prefix: string, scope: string): ISignIn<NoTarget, IGoogleGrant> => {
  const client = googleOwnerClient(scope)

  const signIn = createSignIn<NoTarget, IGoogleGrant>({
    serverInfo: { name: next(prefix), version: '0.0.0' },
    prefix,
    label: 'Google sign-in',
    schema: GoogleGrantSchema,
    targetSchema: NO_TARGET,
    targetIdentity: () => '',
    slot: () => 'google',
    acquire: async (_target, ctx) =>
      signInWithGoogle(ctx, { client: await client.forAttempt(ctx), scopes: SCOPES, timeoutMs: TOKEN_TIMEOUT_MS }),
    verify: (grant) => Promise.resolve(grant.email),
    check: () => Promise.reject(new Error('not checked here')),
    revoke: () => 'Remove the app at https://myaccount.google.com/permissions.',
    client,
  })

  onTestFinished(() => signIn.close())

  return signIn
}

const SharedRowSchema = z.object({ value: z.string(), version: z.number() })

// What the scope's shared store holds, read as another process would, while a writer may hold it.
const sharedClient = async (scope: string): Promise<{ client: IGoogleClient; version: number } | null> => {
  for (;;) {
    try {
      const db = new DatabaseSync(join(home.path, `.${scope}`, 'sign-in', 'state.sqlite'), { readOnly: true })

      try {
        const row: unknown = db.prepare("SELECT value, version FROM credentials WHERE slot = 'oauth-client'").get()

        if (row === undefined) {
          return null
        }

        const { value, version } = SharedRowSchema.parse(row)

        return { client: GoogleClientSchema.parse(JSON.parse(value)), version }
      } finally {
        db.close()
      }
    } catch (error) {
      if (!isBusy(error)) {
        throw error
      }
    }

    await new Promise((resolve) => setImmediate(resolve))
  }
}

// Waits for a publication, which runs after the commit that status already shows.
const untilPublished = async (scope: string, version: number): Promise<void> => {
  while ((await sharedClient(scope))?.version !== version) {
    await new Promise((resolve) => setImmediate(resolve))
  }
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
  signIn: ISignIn<NoTarget, IGoogleGrant>,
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
  it('should set up the client from the downloaded Desktop file, sign in with it, then publish it', async () => {
    // Arrange
    const browser = mockGoogleBrowser(onTestFinished)
    const fetched = fakeGoogle()
    const scope = next('google-client')
    const signIn = googleServer('workspace', scope)

    // Act
    const { started, html, submitted, status } = await setUp(signIn, browser.opened, { file: DESKTOP_DOWNLOAD })
    const grant = await signIn.credential({}, UNCANCELLED)
    // Close waits for the publication after the commit.
    await signIn.close()

    // Assert
    expect(started.attempt).toMatchObject({ phase: 'pending', approve: CLIENT_APPROVE })
    expect(submitted.status).toBe(204)
    expect(status.attempt).toMatchObject({ phase: 'signed_in', identity: 'ada@example.com' })
    expect(grant.client).toStrictEqual(CLIENT_A)
    expect(await sharedClient(scope)).toStrictEqual({ client: CLIENT_A, version: 1 })
    expect(tokenRequest(fetched.mock.calls[0]?.[1]).client_id).toBe(CLIENT_A.clientId)
    expect(fetched.mock.calls.map(([url]) => url)).toStrictEqual([GOOGLE_TOKEN_URL])
    // The client page, then the consent.
    expect(browser.opened).toHaveLength(2)

    expect(readSecretPage(html).fields).toStrictEqual([
      { name: 'clientId', label: 'Client ID', kind: 'line', isOptional: true },
      { name: 'clientSecret', label: 'Client secret', kind: 'secret', isOptional: true },
      { name: 'file', label: 'Downloaded client file', kind: 'file', isOptional: true },
    ])

    expect(html).toContain(
      '<p>Create a client of application type Desktop app. No redirect URI needs to be registered for a Desktop app; ' +
        'the sign-in returns to this computer on a temporary loopback port. Then paste its client ID and client ' +
        'secret, or choose the JSON file the console downloads for it.</p>'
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
    'should end as failed, publishing no client and opening no consent, for %s',
    async ([, given, httpStatus, outcome]) => {
      // Arrange
      const browser = mockGoogleBrowser(onTestFinished)
      const fetched = fakeGoogle()
      const scope = next('google-client')
      const signIn = googleServer('workspace', scope)

      // Act
      const { submitted, status } = await setUp(signIn, browser.opened, given)
      await signIn.close()

      // Assert
      expect({ http: submitted.status, phase: status.attempt?.phase, outcome: status.attempt?.outcome }).toStrictEqual({
        http: httpStatus,
        phase: 'failed',
        outcome,
      })

      expect(JSON.stringify(status)).not.toContain('SECRET')
      expect(browser.opened).toHaveLength(1)
      expect(fetched).not.toHaveBeenCalled()
      expect(await sharedClient(scope)).toBeNull()
    }
  )

  it('should keep the published client when a replacement fails at the exchange, and replace it once one works', async () => {
    // Arrange - client A is published
    const browser = mockGoogleBrowser(onTestFinished)
    const scope = next('google-client')
    const signIn = googleServer('workspace', scope)
    fakeGoogle()
    await setUp(signIn, browser.opened, typed(CLIENT_A))
    await untilPublished(scope, 1)
    vi.restoreAllMocks()
    fakeGoogle('refuse')

    // Act
    const failed = await setUp(signIn, browser.opened, typed(CLIENT_B), true)
    const kept = await sharedClient(scope)
    const keptGrant = await signIn.credential({}, UNCANCELLED)
    vi.restoreAllMocks()
    fakeGoogle()
    const replaced = await setUp(signIn, browser.opened, typed(CLIENT_B), true)
    const grant = await signIn.credential({}, UNCANCELLED)
    await signIn.close()

    // Assert
    expect(failed.status.attempt).toMatchObject({
      phase: 'refused',
      outcome:
        'Google refused the OAuth client used for this request (invalid_client). Sign in again, with replaceClient ' +
        'true if the configured shared client itself needs correcting.',
    })

    expect(failed.html).toContain(
      '<p>This replaces the Google OAuth client set up before, once the sign-in with the new one works. A server ' +
        'signed in with the old one keeps it until it signs in again.</p>'
    )

    expect({ kept, keptClient: keptGrant.client }).toStrictEqual({
      kept: { client: CLIENT_A, version: 1 },
      keptClient: CLIENT_A,
    })

    expect(replaced.status.attempt?.phase).toBe('signed_in')
    expect(grant.client).toStrictEqual(CLIENT_B)
    expect(await sharedClient(scope)).toStrictEqual({ client: CLIENT_B, version: 2 })
  })

  it('should start the second server from the published client, opening only its consent', async () => {
    // Arrange - email-mcp and google-workspace-mcp, which name one client scope
    const browser = mockGoogleBrowser(onTestFinished)
    fakeGoogle()
    const scope = next('google-client')
    const email = googleServer('email', scope)
    const workspace = googleServer('workspace', scope)
    await setUp(email, browser.opened, { file: DESKTOP_DOWNLOAD })
    // Close waits for the publication after the commit.
    await email.close()
    const openedBefore = browser.opened.length

    // Act
    const { attempt } = await workspace.start({}, UNCANCELLED)
    const status = await settled(workspace, attempt.attemptId)

    // Assert
    expect(attempt.approve).toBe(
      "Choose the Google account on Google's consent screen in the browser and allow access."
    )

    expect(browser.opened.length - openedBefore).toBe(1)
    expect(status.attempt?.phase).toBe('signed_in')
    expect((await workspace.credential({}, UNCANCELLED)).client).toStrictEqual(CLIENT_A)
  })

  it('should keep both servers working, each on its own client, when one replaces the client during the other’s consent', async () => {
    // Arrange - workspace published A; email's exchange with A waits at Google while workspace replaces A with B
    const browser = mockGoogleBrowser(onTestFinished)
    const scope = next('google-client')
    const workspace = googleServer('workspace', scope)
    const email = googleServer('email', scope)
    fakeGoogle()
    await setUp(workspace, browser.opened, typed(CLIENT_A))
    await untilPublished(scope, 1)
    vi.restoreAllMocks()
    let reach = (): void => undefined
    let release = (): void => undefined
    const reached = new Promise<void>((resolve) => (reach = resolve))
    const released = new Promise<void>((resolve) => (release = resolve))

    const fetched = fakeGoogle('issue', async (request) => {
      if (request.grant_type === 'authorization_code' && request.client_id === CLIENT_A.clientId) {
        reach()
        await released
      }
    })

    const emailStart = await email.start({}, UNCANCELLED)
    await reached

    // Act
    const replaced = await setUp(workspace, browser.opened, typed(CLIENT_B), true)
    release()
    const emailStatus = await settled(email, emailStart.attempt.attemptId)
    fetched.mockClear()
    const refreshed = [
      await refreshGoogleToken(email, {}, { validForMs: NEEDS_REFRESH_MS, timeoutMs: TOKEN_TIMEOUT_MS }, UNCANCELLED),
      await refreshGoogleToken(
        workspace,
        {},
        { validForMs: NEEDS_REFRESH_MS, timeoutMs: TOKEN_TIMEOUT_MS },
        UNCANCELLED
      ),
    ]

    await workspace.close()

    // Assert
    expect([emailStatus.attempt?.phase, replaced.status.attempt?.phase]).toStrictEqual(['signed_in', 'signed_in'])
    expect(refreshed.map(({ client, access }) => ({ client, access }))).toStrictEqual([
      { client: CLIENT_A, access: 'refreshed-access' },
      { client: CLIENT_B, access: 'refreshed-access' },
    ])

    expect(fetched.mock.calls.map(([, init]) => tokenRequest(init).client_id)).toStrictEqual([
      CLIENT_A.clientId,
      CLIENT_B.clientId,
    ])

    expect(await sharedClient(scope)).toStrictEqual({ client: CLIENT_B, version: 2 })
  })

  it('should sign both servers in on their own clients when they set up different ones at once, publishing one', async () => {
    // Arrange - both pages open before either is sent
    const browser = mockGoogleBrowser(onTestFinished)
    fakeGoogle()
    const scope = next('google-client')
    const servers = [googleServer('email', scope), googleServer('workspace', scope)] as const
    const starts = [await servers[0].start({}, UNCANCELLED), await servers[1].start({}, UNCANCELLED)]
    const pages = await Promise.all(browser.opened.map((path) => readFile(path, 'utf8')))

    // Act
    await Promise.all([
      submitSecretPage(pages[0] ?? '', typed(CLIENT_A)),
      submitSecretPage(pages[1] ?? '', typed(CLIENT_B)),
    ])

    const phases = await Promise.all(
      servers.map(
        async (signIn, index) => (await settled(signIn, starts[index]?.attempt.attemptId ?? '')).attempt?.phase
      )
    )

    const clients = await Promise.all(servers.map(async (signIn) => (await signIn.credential({}, UNCANCELLED)).client))
    await Promise.all(servers.map((signIn) => signIn.close()))

    // Assert - whichever published first is the one stored, once
    const shared = await sharedClient(scope)

    expect(phases).toStrictEqual(['signed_in', 'signed_in'])
    expect(clients).toStrictEqual([CLIENT_A, CLIENT_B])
    expect(shared?.version).toBe(1)
    expect([CLIENT_A, CLIENT_B]).toContainEqual(shared?.client)
  })

  it('should keep the committed grant when its attempt is cancelled before the new client is published, and publish it once', async () => {
    // Arrange - A is published; the replacement with B commits while another connection holds the shared store
    const browser = mockGoogleBrowser(onTestFinished)
    fakeGoogle()
    const scope = next('google-client')
    const signIn = googleServer('workspace', scope)
    await setUp(signIn, browser.opened, typed(CLIENT_A))
    await untilPublished(scope, 1)

    const started = await signIn.start({}, UNCANCELLED, { replaceClient: true })
    const html = await readFile(browser.opened.at(-1) ?? '', 'utf8')
    const holder = new DatabaseSync(join(home.path, `.${scope}`, 'sign-in', 'state.sqlite'), { timeout: 0 })
    holder.exec('BEGIN IMMEDIATE')
    onTestFinished(() => void (holder.isOpen && holder.close()))
    await submitSecretPage(html, typed(CLIENT_B))
    const status = await settled(signIn, started.attempt.attemptId)

    // Act
    const cancelled = await signIn.cancel(started.attempt.attemptId, UNCANCELLED)
    const grant = await signIn.credential({}, UNCANCELLED)
    const during = await sharedClient(scope)
    holder.exec('ROLLBACK')
    holder.close()
    await signIn.close()

    // Assert
    expect([status.attempt?.phase, cancelled.phase]).toStrictEqual(['signed_in', 'signed_in'])
    expect(grant.client).toStrictEqual(CLIENT_B)
    expect(during).toStrictEqual({ client: CLIENT_A, version: 1 })
    expect(await sharedClient(scope)).toStrictEqual({ client: CLIENT_B, version: 2 })
  })

  it('should refuse a sign-in whose shared client store an earlier kit wrote, naming that store and what to do', async () => {
    // Arrange - this server's own state is new; the scope's shared client store holds schema 2, a secret in its row
    const browser = mockGoogleBrowser(onTestFinished)
    fakeGoogle()
    const scope = next('google-client')
    const folder = join(home.path, `.${scope}`, 'sign-in')
    const path = join(folder, 'state.sqlite')
    await mkdir(folder, { recursive: true, mode: 0o700 })
    await chmod(join(home.path, `.${scope}`), 0o700)
    const earlier = new DatabaseSync(path)
    earlier.exec(`CREATE TABLE credentials (slot TEXT PRIMARY KEY, value TEXT NOT NULL, attempt TEXT NOT NULL,
      version INTEGER NOT NULL); INSERT INTO credentials VALUES ('oauth-client', '${JSON.stringify(CLIENT_A)}', 'old', 1);
      PRAGMA user_version = 2;`)
    earlier.close()
    await chmod(path, 0o600)
    const signIn = googleServer('workspace', scope)

    // Act
    const started = await signIn.start({}, UNCANCELLED)
    const { attempt } = await settled(signIn, started.attempt.attemptId)

    // Assert
    expect(attempt).toMatchObject({
      phase: 'refused',
      outcome: expect.stringContaining(
        `${path} holds sign-in state of schema 2, from an earlier mcp-kit; this kit reads only schema 3 and does not ` +
          `migrate it. Stop every MCP server that uses ${folder}, move ${path} aside, then sign in again.`
      ),
    })

    expect(JSON.stringify(attempt)).not.toContain('SECRET')
    expect(browser.opened).toStrictEqual([])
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
