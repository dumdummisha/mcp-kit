import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInThisContext } from 'node:vm'

import { z } from 'zod'
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { PublicToolError } from '../src/errors.js'
import { maxSecretBytes, SEAL_SOURCE, secretFields, secretPage } from '../src/secret-page.js'
import {
  createSignIn,
  type ISignIn,
  type IStoredSignIn,
  NO_TARGET,
  type NoTarget,
  storedSignIn,
} from '../src/sign-in.js'
import { mockOpeningBrowser, readSecretPage, submitSecretPage } from '../src/testing/browsers.js'
import { boundPort } from '../src/testing/listeners.js'

const { home } = vi.hoisted(() => ({ home: { path: '' } }))

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()

  return { ...os, homedir: () => home.path }
})

home.path = await mkdtemp(join(tmpdir(), 'mcp-kit-secret-page-'))

afterAll(() => rm(home.path, { recursive: true, force: true }))

const UNCANCELLED = new AbortController().signal
const ISSUER = 'https://notes.example/settings/keys'
// What the losing envelope of two sent at once gets (src/loopback.ts): 409 when the listener had read it whole before the
// winner ended the attempt; otherwise its connection is closed, which the client reads as a reset (Node's "socket hang
// up" carries the same code). Never 204: one envelope is accepted.
const LOSER_OUTCOMES: readonly (number | string)[] = [409, 'ECONNRESET']
let serverCount = 0

const errorCode = (error: unknown): string => {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }

  throw error
}

const deferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
  let resolve = (_value: T): void => undefined
  const promise = new Promise<T>((settle) => (resolve = settle))

  return { promise, resolve }
}

const nextServer = (): string => {
  serverCount += 1

  return `kit-secret-page-${serverCount}`
}

// A key sign-in through the page, recording each key it verifies; the provider refuses the key "refused" and names
// the account of any other, never the key.
const keySignIn = (server = nextServer(), verified: string[] = []): IStoredSignIn => {
  const signIn = storedSignIn({
    serverInfo: { name: server, version: '0.0.0' },
    prefix: 'notes',
    slot: 'api-key',
    label: 'Notes API key',
    acquire: secretPage({ label: 'Notes API key', issuerPage: ISSUER }),
    verify: (key) => {
      verified.push(key)

      return key === 'refused'
        ? Promise.reject(new PublicToolError('Notes refused the key.', 'AUTH_INVALID'))
        : Promise.resolve('ada@notes.example')
    },
  })

  onTestFinished(() => signIn.close())

  return signIn
}

// Starts a sign-in and reads its page as the browser loaded it, while the attempt is pending.
const startPage = async (
  signIn: IStoredSignIn,
  opened: string[]
): Promise<{ attemptId: string; path: string; html: string }> => {
  const { attempt } = await signIn.start({}, UNCANCELLED)
  const path = opened.at(-1) ?? ''

  return { attemptId: attempt.attemptId, path, html: await readFile(path, 'utf8') }
}

const untilSettled = async (
  signIn: Pick<ISignIn<NoTarget, unknown>, 'status'>,
  attemptId: string
): Promise<string | undefined> => {
  let phase = (await signIn.status({}, { attemptId }, UNCANCELLED)).attempt?.phase

  while (phase === 'pending') {
    await new Promise((resolve) => setImmediate(resolve))
    phase = (await signIn.status({}, { attemptId }, UNCANCELLED)).attempt?.phase
  }

  return phase
}

// One raw request to the page's listener, as anything on the machine could send it.
const send = (
  url: string,
  { method = 'POST', host, path, type = 'text/plain;charset=UTF-8', body = '' }: Record<string, string> = {}
): Promise<number> =>
  new Promise((resolve, reject) => {
    const target = new URL(url)

    const sent = request(
      {
        host: '127.0.0.1',
        port: target.port,
        method,
        path: path ?? target.pathname,
        headers: { host: host ?? target.host, 'content-type': type },
      },
      (response) => {
        response.resume()
        resolve(response.statusCode ?? 0)
      }
    )

    sent.on('error', reject)
    sent.end(body)
  })

describe('[secret-page] secretPage', () => {
  it('should store the secret the page seals, verified, and remove its launch file', async () => {
    // Arrange
    const browser = mockOpeningBrowser(onTestFinished)
    const signIn = keySignIn()
    const { attemptId, path, html } = await startPage(signIn, browser.opened)

    // Act
    const submitted = await submitSecretPage(html, 'key-123')
    const phase = await untilSettled(signIn, attemptId)

    // Assert
    expect({ status: submitted.status, phase }).toStrictEqual({ status: 204, phase: 'signed_in' })
    expect(await signIn.read(UNCANCELLED)).toBe('key-123')
    expect((await signIn.status({}, { attemptId }, UNCANCELLED)).attempt?.identity).toBe('ada@notes.example')
    expect(existsSync(path)).toBe(false)
  })

  it('should open the browser on a private launch file holding the whole page, with no remote content', async () => {
    // Arrange
    const browser = mockOpeningBrowser(onTestFinished)
    const server = nextServer()

    // Act
    const { attempt } = await keySignIn(server).start({}, UNCANCELLED)
    const path = browser.opened[0] ?? ''
    const html = await readFile(path, 'utf8')

    // Assert
    const script = /<script>([\s\S]*)<\/script>/u.exec(html)?.[1] ?? ''
    const port = new URL(readSecretPage(html).url).port

    expect(path).toBe(
      join(home.path, `.${server}`, 'sign-in', 'attempts', 'api-key', `launch-${attempt.attemptId}.html`)
    )
    // Windows keeps no permission bits, and Node reports a writable file there as 0o666.
    expect((await stat(path)).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600)

    expect(attempt).toMatchObject({
      phase: 'pending',
      approve: `Paste the Notes API key (from ${ISSUER}) into the page that opened in the browser and press Send.`,
    })

    expect(html).toContain(
      `content="default-src &#39;none&#39;; script-src &#39;sha256-${createHash('sha256').update(script).digest('base64')}&#39;; ` +
        `connect-src http://127.0.0.1:${port}; form-action &#39;none&#39;; base-uri &#39;none&#39;"`
    )

    expect(html).toContain('<meta name="referrer" content="no-referrer">')
    // A src attribute follows whitespace; the page's random base64 key can end in "src=" but holds no whitespace.
    expect(html).not.toMatch(/<form|<iframe|<img|\ssrc=/u)
    // The page cannot read the answer of its no-cors request, so its advice sends the human back to the agent.
    expect(script).toContain('if (new TextEncoder().encode(secret).length > config.maxSecretBytes)')
    expect(script).toContain('This page could not encrypt the values; nothing was sent.')
    expect(script).toContain('Sent. Go back to your agent, which checks whether the sign-in worked.')
    expect(script).toContain(
      'Sending failed. Ask your agent to check the sign-in, or to cancel it and start a new one.'
    )
  })

  it('should refuse a foreign, replayed or damaged envelope without consuming the attempt, then take the right one', async () => {
    // Arrange - a page of an earlier attempt, still loaded in the browser after that attempt was cancelled
    const browser = mockOpeningBrowser(onTestFinished)
    const signIn = keySignIn()
    const stale = await startPage(signIn, browser.opened)
    await signIn.cancel(stale.attemptId, UNCANCELLED)
    const current = await startPage(signIn, browser.opened)
    const { url, seal } = readSecretPage(current.html)
    const damaged = await seal('key-456')

    // Act
    const replayed = await submitSecretPage(stale.html, 'key-456', url)
    const tampered = await send(url, { body: JSON.stringify({ ...damaged, ciphertext: btoa('not-the-ciphertext') }) })
    const plain = await send(url, { body: JSON.stringify({ secret: 'key-456' }) })
    const pendingAfter = (await signIn.status({}, { attemptId: current.attemptId }, UNCANCELLED)).attempt?.phase
    const right = await submitSecretPage(current.html, 'key-456')

    // Assert
    expect([replayed.status, tampered, plain, pendingAfter]).toStrictEqual([400, 400, 400, 'pending'])
    expect(right.status).toBe(204)
    expect(await untilSettled(signIn, current.attemptId)).toBe('signed_in')
    expect(existsSync(stale.path)).toBe(false)
  })

  it('should send whatever listens on a stale page’s port only ciphertext', async () => {
    // Arrange - another program takes the port after the attempt ended
    const browser = mockOpeningBrowser(onTestFinished)
    const signIn = keySignIn()
    const stale = await startPage(signIn, browser.opened)
    await signIn.cancel(stale.attemptId, UNCANCELLED)
    const bodies: string[] = []

    const squatter = createServer((incoming, response) => {
      incoming.setEncoding('utf8').on('data', (chunk: string) => bodies.push(chunk))
      incoming.on('end', () => response.end('Paste it again'))
    })

    squatter.listen(Number(new URL(readSecretPage(stale.html).url).port), '127.0.0.1')
    onTestFinished(() => new Promise<void>((resolve) => squatter.close(() => resolve())))
    await boundPort(squatter)

    // Act
    const { envelope } = await submitSecretPage(stale.html, 'secret-never-sent')

    // Assert
    expect(JSON.parse(bodies.join(''))).toStrictEqual(envelope)
    expect(bodies.join('')).not.toContain('secret-never-sent')
    expect(Object.keys(envelope)).toStrictEqual(['attempt', 'iv', 'ciphertext'])
  })

  it('should take one of two right envelopes sent at once, refusing or cutting the other, and verify it once', async () => {
    // Arrange
    const browser = mockOpeningBrowser(onTestFinished)
    const verified: string[] = []
    const signIn = keySignIn(nextServer(), verified)
    const { attemptId, html } = await startPage(signIn, browser.opened)
    const { url, seal } = readSecretPage(html)
    const body = JSON.stringify(await seal('key-789'))
    const sendOrCut = (): Promise<number | string> => send(url, { body }).catch((error: unknown) => errorCode(error))

    // Act
    const outcomes = await Promise.all([sendOrCut(), sendOrCut()])

    // Assert - which one wins and whether the listener had read the loser whole by then is the scheduler's choice
    const [winner, loser] = outcomes.toSorted()
    expect(winner).toBe(204)
    expect(LOSER_OUTCOMES).toContain(loser)
    expect(await untilSettled(signIn, attemptId)).toBe('signed_in')
    expect(verified).toStrictEqual(['key-789'])
  })

  it('should cut off a request still being read once the right envelope ends the attempt', async () => {
    // Arrange - a request holds part of its body, unfinished
    const browser = mockOpeningBrowser(onTestFinished)
    const signIn = keySignIn()
    const { attemptId, html } = await startPage(signIn, browser.opened)
    const { url } = readSecretPage(html)
    const target = new URL(url)

    const unfinished = request({
      host: '127.0.0.1',
      port: target.port,
      method: 'POST',
      path: target.pathname,
      headers: { host: target.host, 'content-type': 'text/plain' },
    })

    const ended = new Promise<string>((resolve) => {
      unfinished.on('error', (error) => resolve(error.message))
      unfinished.on('response', (response) => resolve(String(response.statusCode)))
    })

    unfinished.write('x'.repeat(1024))
    // A request the listener answers after it has read what came in before it.
    await send(url, { path: '/other' })

    // Act
    const submitted = await submitSecretPage(html, 'key-123')

    // Assert - its connection is closed without an answer; the test's timeout bounds the wait
    expect(submitted.status).toBe(204)
    expect(await ended).toBe('socket hang up')
    expect(await untilSettled(signIn, attemptId)).toBe('signed_in')
  })

  it('should close a connection that sent no headers yet once the right envelope ends the attempt', async () => {
    // Arrange - a spare connection to the page's listener, as a browser opens one, with nothing sent on it
    const browser = mockOpeningBrowser(onTestFinished)
    const signIn = keySignIn()
    const { html } = await startPage(signIn, browser.opened)
    const spare = connect(Number(new URL(readSecretPage(html).url).port), '127.0.0.1')
    onTestFinished(() => void spare.destroy())
    await once(spare, 'connect')
    const closed = once(spare, 'close')
    // A request the listener answers after it has accepted the spare connection.
    await send(readSecretPage(html).url, { path: '/other' })

    // Act
    const submitted = await submitSecretPage(html, 'key-123')

    // Assert - the listener closed it; the test's timeout bounds the wait
    expect(submitted.status).toBe(204)
    await closed
  })

  it('should bound the secret so that its sealed envelope fits the listener’s budget exactly', async () => {
    // Arrange
    const browser = mockOpeningBrowser(onTestFinished)
    const signIn = keySignIn()
    const { attemptId, html } = await startPage(signIn, browser.opened)
    const { seal } = readSecretPage(html)
    // The page seals its values as JSON, {"secret":"<value>"}, and bounds that.
    const longest = maxSecretBytes(attemptId) - JSON.stringify({ secret: '' }).length

    // Act
    const fitting = JSON.stringify(await seal('x'.repeat(longest))).length
    const over = JSON.stringify(await seal('x'.repeat(longest + 3))).length

    // Assert - three more bytes take one more base64 group
    expect(fitting).toBeLessThanOrEqual(64 * 1024)
    expect(over).toBeGreaterThan(64 * 1024)
  })

  it('should refuse a body that takes the bytes held across requests over the budget, keeping the attempt', async () => {
    // Arrange - one request holds 40 KiB of its body, unfinished
    const browser = mockOpeningBrowser(onTestFinished)
    const signIn = keySignIn()
    const { attemptId, html } = await startPage(signIn, browser.opened)
    const { url } = readSecretPage(html)
    const target = new URL(url)
    const firstStatus = deferred<number>()

    const first = request(
      {
        host: '127.0.0.1',
        port: target.port,
        method: 'POST',
        path: target.pathname,
        headers: { host: target.host, 'content-type': 'text/plain' },
      },
      (response) => {
        response.resume()
        firstStatus.resolve(response.statusCode ?? 0)
      }
    )

    first.write('x'.repeat(40 * 1024))
    // A request the listener answers after it has read what came in before it.
    await send(url, { path: '/other' })

    // Act
    const second = await send(url, { body: 'x'.repeat(40 * 1024) })
    first.end()

    // Assert
    expect([second, await firstStatus.promise]).toStrictEqual([413, 400])
    expect((await signIn.status({}, { attemptId }, UNCANCELLED)).attempt?.phase).toBe('pending')
  })

  it('should refuse a request with another Host, route, method, media type or an oversized body', async () => {
    // Arrange
    const browser = mockOpeningBrowser(onTestFinished)
    const signIn = keySignIn()
    const { attemptId, html } = await startPage(signIn, browser.opened)
    const { url } = readSecretPage(html)
    const port = new URL(url).port

    // Act
    const statuses = [
      await send(url, { host: `localhost:${port}` }),
      await send(url, { host: '127.0.0.1' }),
      await send(url, { path: `http://127.0.0.1:${port}/submit` }),
      await send(url, { method: 'GET' }),
      await send(url, { path: '/other' }),
      await send(url, { type: 'application/x-www-form-urlencoded', body: 'secret=key' }),
      await send(url, { body: 'x'.repeat(64 * 1024 + 1) }),
      await send(url, { path: '//[' }),
    ]

    // Assert
    expect(statuses).toStrictEqual([421, 421, 421, 404, 404, 415, 413, 404])
    expect((await signIn.status({}, { attemptId }, UNCANCELLED)).attempt?.phase).toBe('pending')
  })

  it('should end as refused, keeping nothing, when the provider refuses the pasted key', async () => {
    // Arrange
    const browser = mockOpeningBrowser(onTestFinished)
    const signIn = keySignIn()
    const { attemptId, html } = await startPage(signIn, browser.opened)

    // Act
    await submitSecretPage(html, 'refused')

    // Assert
    expect(await untilSettled(signIn, attemptId)).toBe('refused')
    expect((await signIn.status({}, { attemptId }, UNCANCELLED)).attempt?.outcome).toBe('Notes refused the key.')
    await expect(signIn.read(UNCANCELLED)).rejects.toMatchObject({ code: 'AUTH_MISSING' })
  })

  it('should remove the launch files an earlier process left behind when the claim is next started', async () => {
    // Arrange - a crashed attempt's page, in the claim's attempt folder
    mockOpeningBrowser(onTestFinished)
    const server = nextServer()
    const signIn = keySignIn(server)
    await signIn.status({}, {}, UNCANCELLED)
    const folder = join(home.path, `.${server}`, 'sign-in', 'attempts', 'api-key')
    await mkdir(folder, { mode: 0o700 })
    const leftover = join(folder, 'launch-crashed.html')
    await writeFile(leftover, 'stale', { mode: 0o600 })

    // Act
    await signIn.start({}, UNCANCELLED)

    // Assert
    expect(existsSync(leftover)).toBe(false)
  })

  it('should refuse an issuer page that is not https', () => {
    // Act
    const making = (): unknown => secretPage({ label: 'Notes API key', issuerPage: 'http://notes.example/keys' })

    // Assert
    expect(making).toThrow('The issuer page of the Notes API key must be an https URL')
  })
})

const HarvestKeySchema = z.object({ accountId: z.string(), token: z.string() })

type HarvestKey = z.infer<typeof HarvestKeySchema>

const ACCOUNT_PROBLEM = 'The Harvest account ID is the number shown beside the token; enter the digits alone.'

// A sign-in that needs two values on one page, as Harvest does: an account id the human sees and a token kept hidden.
const harvestSignIn = (check: (value: string) => unknown): ISignIn<NoTarget, HarvestKey> => {
  const signIn = createSignIn<NoTarget, HarvestKey>({
    serverInfo: { name: nextServer(), version: '0.0.0' },
    prefix: 'harvest',
    label: 'Harvest sign-in',
    schema: HarvestKeySchema,
    targetSchema: NO_TARGET,
    targetIdentity: () => '',
    slot: () => 'token',
    acquire: (_target, ctx) =>
      secretFields({
        title: 'Harvest personal access token',
        issuerPage: 'https://id.getharvest.com/developers',
        details: ['Create a token there; the page shows the account ID beside it.'],
        fields: [
          { name: 'accountId', label: 'Harvest account ID', kind: 'line', check },
          { name: 'token', label: 'Personal access token', kind: 'secret' },
        ],
      })(ctx),
    verify: () => Promise.resolve('ada@harvest.example'),
    check: () => Promise.resolve('ada@harvest.example'),
  })

  onTestFinished(() => signIn.close())

  return signIn
}

const digitsOnly = (value: string): void => {
  if (!/^\d+$/u.test(value)) {
    throw new PublicToolError(ACCOUNT_PROBLEM, 'VALIDATION_ERROR')
  }
}

// Seals any plaintext under the page's key, as only the page could: what a page that skipped its own checks would send.
const sealPlaintext = (html: string, plaintext: string): Promise<unknown> => {
  const config: unknown = JSON.parse(/const config = (\{.*\})\n/u.exec(html)?.[1] ?? 'null')
  const seal = runInThisContext(`(${SEAL_SOURCE.replace('const seal = ', '')})`) as (
    page: unknown,
    secret: string
  ) => Promise<unknown>

  return seal(config, plaintext)
}

describe('[secret-page] secretFields', () => {
  it('should store the fields the page seals, trimmed and checked, and show none of them back', async () => {
    // Arrange
    const browser = mockOpeningBrowser(onTestFinished)
    const signIn = harvestSignIn(digitsOnly)
    const { attempt } = await signIn.start({}, UNCANCELLED)
    const path = browser.opened[0] ?? ''
    const html = await readFile(path, 'utf8')

    // Act
    const submitted = await submitSecretPage(html, { accountId: ' 1234567 ', token: 'pat-SECRET-91' })
    const phase = await untilSettled(signIn, attempt.attemptId)
    const shown = JSON.stringify([attempt, await signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)])

    // Assert
    expect({ status: submitted.status, phase }).toStrictEqual({ status: 204, phase: 'signed_in' })
    expect(await signIn.credential({}, UNCANCELLED)).toStrictEqual({ accountId: '1234567', token: 'pat-SECRET-91' })

    expect(attempt.approve).toBe(
      'Fill in the Harvest personal access token (Harvest account ID, Personal access token) from ' +
        'https://id.getharvest.com/developers in the page that opened in the browser and press Send.'
    )

    expect(html).toContain(
      '<p>Get them from <a href="https://id.getharvest.com/developers" rel="noreferrer noopener" target="_blank">' +
        'https://id.getharvest.com/developers</a>, fill them in here and press Send. They are encrypted on this page ' +
        'and go only to the server that opened it.</p>\n<p>Create a token there; the page shows the account ID beside it.</p>\n' +
        '<label for="field-0">Harvest account ID</label>\n<input id="field-0" type="text" autocomplete="off" spellcheck="false">\n' +
        '<label for="field-1">Personal access token</label>\n<input id="field-1" type="password" autocomplete="off" spellcheck="false">\n'
    )

    expect(html).toContain("for (const input of inputs) input.value = ''")
    expect(shown).not.toMatch(/1234567|pat-SECRET-91/u)
    expect(existsSync(path)).toBe(false)
  })

  it.for([
    ['a public refusal', digitsOnly, ACCOUNT_PROBLEM],
    [
      'any other throw',
      (value: string): never => {
        throw new Error(`bad account ${value}`)
      },
      'The Harvest account ID given is not valid.',
    ],
  ] as const)(
    'should end the attempt as failed, storing nothing, when a field check refuses a value with %s',
    async ([, check, outcome]) => {
      // Arrange
      const browser = mockOpeningBrowser(onTestFinished)
      const signIn = harvestSignIn(check)
      const { attempt } = await signIn.start({}, UNCANCELLED)
      const html = await readFile(browser.opened[0] ?? '', 'utf8')

      // Act
      const submitted = await submitSecretPage(html, { accountId: 'acme-PRIVATE-7', token: 'pat-SECRET-91' })
      const phase = await untilSettled(signIn, attempt.attemptId)
      const status = await signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)

      // Assert
      expect({ status: submitted.status, phase, outcome: status.attempt?.outcome }).toStrictEqual({
        status: 422,
        phase: 'failed',
        outcome,
      })

      expect(JSON.stringify(status)).not.toMatch(/PRIVATE|SECRET/u)
      await expect(signIn.credential({}, UNCANCELLED)).rejects.toMatchObject({ code: 'AUTH_MISSING' })
    }
  )

  it('should await a check that rejects, ending the attempt with a fixed text and no unhandled rejection', async () => {
    // Arrange - a check that rejects later, quoting the value in an ordinary error
    const browser = mockOpeningBrowser(onTestFinished)
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    onTestFinished(() => void process.off('unhandledRejection', onUnhandled))

    const signIn = harvestSignIn(async (value) => {
      await new Promise((resolve) => setImmediate(resolve))
      throw new Error(`cannot parse ${value}`)
    })

    const { attempt } = await signIn.start({}, UNCANCELLED)
    const html = await readFile(browser.opened[0] ?? '', 'utf8')

    // Act
    const submitted = await submitSecretPage(html, { accountId: 'SENTINEL-41', token: 'pat-SECRET-91' })
    const phase = await untilSettled(signIn, attempt.attemptId)
    const status = await signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)
    // A turn of the event loop, in which Node would report a rejection nothing handled.
    await new Promise((resolve) => setImmediate(resolve))

    // Assert
    expect({ status: submitted.status, phase, outcome: status.attempt?.outcome }).toStrictEqual({
      status: 422,
      phase: 'failed',
      outcome: 'The Harvest account ID given is not valid.',
    })

    expect(JSON.stringify(status)).not.toMatch(/SENTINEL|SECRET/u)
    expect(unhandled).toStrictEqual([])
    await expect(signIn.credential({}, UNCANCELLED)).rejects.toMatchObject({ code: 'AUTH_MISSING' })
  })

  it('should keep waiting when an envelope leaves a field empty, misses one or adds one, then take the right one', async () => {
    // Arrange - envelopes a page that skipped its own checks would send
    const browser = mockOpeningBrowser(onTestFinished)
    const signIn = harvestSignIn(digitsOnly)
    const { attempt } = await signIn.start({}, UNCANCELLED)
    const html = await readFile(browser.opened[0] ?? '', 'utf8')
    const { url } = readSecretPage(html)

    const plaintexts = [
      { accountId: '', token: 'pat-1' },
      { accountId: '', token: '' },
      { token: 'pat-1' },
      { accountId: '1', token: 'pat-1', extra: 'x' },
    ]

    // Act
    const statuses = []

    for (const plaintext of plaintexts) {
      statuses.push(await send(url, { body: JSON.stringify(await sealPlaintext(html, JSON.stringify(plaintext))) }))
    }

    const pendingAfter = (await signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)).attempt?.phase
    const right = await submitSecretPage(html, { accountId: '1', token: 'pat-1' })

    // Assert
    expect([...statuses, pendingAfter, right.status]).toStrictEqual([400, 400, 400, 400, 'pending', 204])
    expect(await untilSettled(signIn, attempt.attemptId)).toBe('signed_in')
  })

  it.for([
    ['no field', []],
    [
      'two fields with one name',
      [
        { name: 'token', label: 'Token', kind: 'secret' },
        { name: 'token', label: 'Other token', kind: 'line' },
      ],
    ],
  ] as const)('should refuse a page with %s', ([, fields]) => {
    // Act
    const making = (): unknown => secretFields({ title: 'Harvest token', issuerPage: ISSUER, fields })

    // Assert
    expect(making).toThrow('The Harvest token needs at least one field, each with its own name')
  })
})
