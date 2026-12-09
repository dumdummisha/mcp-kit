import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { z } from 'zod'
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { browserConsent, type IConsentCode } from '../src/browser-consent.js'
import { IPV4_LOOPBACK, IPV6_LOOPBACK } from '../src/loopback.js'
import { createSignIn, type ISignIn, NO_TARGET, type NoTarget } from '../src/sign-in.js'
import { mockOpeningBrowser } from '../src/testing/browsers.js'
import { boundPort } from '../src/testing/listeners.js'

const { home } = vi.hoisted(() => ({ home: { path: '' } }))

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()

  return { ...os, homedir: () => home.path }
})

home.path = await mkdtemp(join(tmpdir(), 'mcp-kit-consent-'))

afterAll(() => rm(home.path, { recursive: true, force: true }))

const UNCANCELLED = new AbortController().signal
const AUTHORIZE = 'https://auth.example/authorize'
let serverCount = 0

// A port no one listens on now, as a provider's registered callback port stands for.
const freePort = async (): Promise<number> => {
  const probe = createServer().listen(0, '127.0.0.1')
  const port = await boundPort(probe)
  await new Promise<void>((resolve) => probe.close(() => resolve()))

  return port
}

// A consent sign-in whose stored credential is what the consent gave, as an Atlassian-style exchange would start from.
const consentSignIn = (port: number, redirectHost: string): ISignIn<NoTarget, IConsentCode> => {
  serverCount += 1

  const signIn = createSignIn<NoTarget, IConsentCode>({
    serverInfo: { name: `kit-consent-${serverCount}`, version: '0.0.0' },
    prefix: 'test',
    label: 'test consent',
    schema: z.object({ code: z.string(), redirectUri: z.string(), verifier: z.string() }),
    targetSchema: NO_TARGET,
    targetIdentity: () => '',
    slot: () => 'test',
    acquire: (_target, ctx) =>
      browserConsent(ctx, {
        port,
        redirectUri: (bound) => `http://${redirectHost}:${bound}/callback`,
        authorizationUrl: ({ redirectUri, state, challenge }) =>
          `${AUTHORIZE}?${new URLSearchParams({ redirect_uri: redirectUri, state, code_challenge: challenge })}`,
        approve: 'Approve the test app.',
      }),
    verify: () => Promise.resolve(null),
    check: () => Promise.resolve(null),
  })

  onTestFinished(() => signIn.close())

  return signIn
}

// The consent screen's address, as the launch page forwards the browser to it.
const forwarded = async (path: string): Promise<URL> => {
  const page = await readFile(path, 'utf8')
  const url = /content="0;url=([^"]*)"/u.exec(page)?.[1] ?? ''

  return new URL(url.replace(/&#(\d+);/gu, (_match, code: string) => String.fromCharCode(Number(code))))
}

// One callback request as the browser sends it, over `via` (the loopback address "localhost" resolved to).
const callback = (
  redirect: string,
  query: string,
  { host, via = IPV4_LOOPBACK, path }: { host?: string; via?: string; path?: string } = {}
): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const target = new URL(redirect)

    const sent = request(
      {
        host: via,
        port: target.port,
        path: path ?? `${target.pathname}?${query}`,
        headers: { host: host ?? target.host },
      },
      (response) => {
        let body = ''
        response.setEncoding('utf8').on('data', (chunk: string) => (body += chunk))
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }))
      }
    )

    sent.on('error', reject)
    sent.end()
  })

const untilSettled = async (
  signIn: ISignIn<NoTarget, IConsentCode>,
  attemptId: string
): Promise<string | undefined> => {
  let phase = (await signIn.status({}, { attemptId }, UNCANCELLED)).attempt?.phase

  while (phase === 'pending') {
    await new Promise((resolve) => setImmediate(resolve))
    phase = (await signIn.status({}, { attemptId }, UNCANCELLED)).attempt?.phase
  }

  return phase
}

describe('[browser-consent] browserConsent', () => {
  it('should take the code only from the registered host and path with the attempt’s state, and give the verifier', async () => {
    // Arrange - a provider that redirects only to http://localhost:<fixed port>/callback
    const browser = mockOpeningBrowser(onTestFinished)
    const port = await freePort()
    const signIn = consentSignIn(port, 'localhost')
    const { attempt } = await signIn.start({}, UNCANCELLED)
    const consent = await forwarded(browser.opened[0] ?? '')
    const redirect = consent.searchParams.get('redirect_uri') ?? ''
    const state = consent.searchParams.get('state') ?? ''

    // Act
    const refusals = [
      await callback(redirect, `code=one&state=${state}`, { host: `127.0.0.1:${port}` }),
      await callback(redirect.replace('/callback', '/other'), `code=one&state=${state}`),
      await callback(redirect, 'code=one&state=foreign'),
      await callback(redirect, `code=one&state=${state}&state=${state}`),
      await callback(redirect, 'code=one'),
      await callback(redirect, '', { path: '//[' }),
    ]

    const pendingAfter = (await signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)).attempt?.phase
    // "localhost" resolved to ::1 by the browser
    const accepted = await callback(redirect, `code=the-code&state=${state}`, { via: IPV6_LOOPBACK })
    await untilSettled(signIn, attempt.attemptId)
    const stored = await signIn.credential({}, UNCANCELLED)

    // Assert
    expect(refusals.map(({ status }) => status)).toStrictEqual([421, 404, 400, 400, 400, 404])
    expect(pendingAfter).toBe('pending')
    expect(accepted).toStrictEqual({ status: 200, body: 'Approved. Return to your agent, which finishes the sign-in.' })
    expect(redirect).toBe(`http://localhost:${port}/callback`)
    expect(stored).toStrictEqual({ code: 'the-code', redirectUri: redirect, verifier: expect.any(String) })

    expect(consent.searchParams.get('code_challenge')).toBe(
      createHash('sha256').update(stored.verifier).digest('base64url')
    )

    expect(attempt).toMatchObject({ phase: 'pending', approve: 'Approve the test app.' })
  })

  it.for(['error=access_denied', 'code=one&code=two'])(
    'should end as refused on a callback with the attempt’s state and %s',
    async (query) => {
      // Arrange
      const browser = mockOpeningBrowser(onTestFinished)
      const signIn = consentSignIn(0, '127.0.0.1')
      const { attempt } = await signIn.start({}, UNCANCELLED)
      const consent = await forwarded(browser.opened[0] ?? '')

      // Act
      const answered = await callback(
        consent.searchParams.get('redirect_uri') ?? '',
        `${query}&state=${consent.searchParams.get('state') ?? ''}`
      )

      // Assert
      expect(answered).toStrictEqual({ status: 400, body: 'The sign-in was refused. Return to your agent.' })
      expect(await untilSettled(signIn, attempt.attemptId)).toBe('refused')
    }
  )

  it('should close its listeners when the attempt is cancelled, so the fixed port is free at once on both families', async () => {
    // Arrange
    mockOpeningBrowser(onTestFinished)
    const port = await freePort()
    const signIn = consentSignIn(port, 'localhost')
    const { attempt } = await signIn.start({}, UNCANCELLED)

    // Act
    await signIn.cancel(attempt.attemptId, UNCANCELLED)
    const reused = [IPV4_LOOPBACK, IPV6_LOOPBACK].map((address) => createServer().listen(port, address))

    for (const reuse of reused) {
      onTestFinished(() => new Promise<void>((resolve) => reuse.close(() => resolve())))
    }

    // Assert
    expect(await Promise.all(reused.map(boundPort))).toStrictEqual([port, port])
  })

  it.for([IPV4_LOOPBACK, IPV6_LOOPBACK])(
    'should fail the attempt, naming the port, when another program holds the fixed port on %s',
    async (address) => {
      // Arrange
      const browser = mockOpeningBrowser(onTestFinished)
      const port = await freePort()
      const squatter = createServer().listen(port, address)
      onTestFinished(() => new Promise<void>((resolve) => squatter.close(() => resolve())))
      await boundPort(squatter)
      const signIn = consentSignIn(port, 'localhost')

      // Act
      const { attempt } = await signIn.start({}, UNCANCELLED)

      // Assert
      expect(attempt).toMatchObject({
        phase: 'failed',
        outcome: expect.stringMatching(
          new RegExp(`^Cannot listen on ${address.replaceAll('.', '\\.')} port ${port}: `, 'u')
        ),
      })

      expect(browser.opened).toStrictEqual([])
    }
  )

  it('should hold a 127.0.0.1 redirect’s port on that address alone', async () => {
    // Arrange - another program holds the same port on ::1
    mockOpeningBrowser(onTestFinished)
    const port = await freePort()
    const other = createServer().listen(port, IPV6_LOOPBACK)
    onTestFinished(() => new Promise<void>((resolve) => other.close(() => resolve())))
    await boundPort(other)
    const signIn = consentSignIn(port, IPV4_LOOPBACK)

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)

    // Assert
    expect(attempt.phase).toBe('pending')
  })

  it('should refuse a redirect host other than localhost or 127.0.0.1, before any listener', async () => {
    // Arrange
    const browser = mockOpeningBrowser(onTestFinished)
    const signIn = consentSignIn(0, 'example.com')

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)

    // Assert
    expect(attempt).toMatchObject({
      phase: 'failed',
      outcome: 'The redirect host example.com is not localhost or 127.0.0.1.',
    })
    expect(browser.opened).toStrictEqual([])
  })
})
