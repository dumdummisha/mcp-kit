import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { ToolError } from '../src/errors.js'
import { secretPage } from '../src/secret-page.js'
import { type IStoredSignIn, storedSignIn } from '../src/sign-in.js'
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
let serverCount = 0

const nextServer = (): string => {
  serverCount += 1

  return `kit-secret-page-${serverCount}`
}

// A key sign-in through the page; the provider refuses the key "refused".
const keySignIn = (server = nextServer()): IStoredSignIn => {
  const signIn = storedSignIn({
    serverInfo: { name: server, version: '0.0.0' },
    prefix: 'notes',
    slot: 'api-key',
    label: 'Notes API key',
    acquire: secretPage({ label: 'Notes API key', issuerPage: ISSUER }),
    verify: (key) =>
      key === 'refused'
        ? Promise.reject(new ToolError('Notes refused the key.', 'AUTH_INVALID'))
        : Promise.resolve(`owner-of-${key}`),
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

  return { attemptId: attempt?.attemptId ?? '', path, html: await readFile(path, 'utf8') }
}

const untilSettled = async (signIn: IStoredSignIn, attemptId: string): Promise<string | undefined> => {
  let phase = (await signIn.status({}, attemptId, UNCANCELLED)).attempt?.phase

  while (phase === 'pending') {
    await new Promise((resolve) => setImmediate(resolve))
    phase = (await signIn.status({}, attemptId, UNCANCELLED)).attempt?.phase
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
    expect((await signIn.status({}, attemptId, UNCANCELLED)).attempt?.identity).toBe('owner-of-key-123')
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

    expect(path).toBe(join(home.path, `.${server}`, 'sign-in', `launch-api-key-${attempt?.attemptId}.html`))
    expect((await stat(path)).mode & 0o777).toBe(0o600)

    expect(attempt).toMatchObject({
      phase: 'pending',
      approve: `Paste the Notes API key (from ${ISSUER}) into the page that opened in the browser and press Send.`,
    })

    expect(html).toContain(
      `content="default-src &#39;none&#39;; script-src &#39;sha256-${createHash('sha256').update(script).digest('base64')}&#39;; ` +
        `connect-src http://127.0.0.1:${port}; form-action &#39;none&#39;; base-uri &#39;none&#39;"`
    )

    expect(html).toContain('<meta name="referrer" content="no-referrer">')
    expect(html).not.toMatch(/<form|<iframe|<img|src=/u)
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
    const pendingAfter = (await signIn.status({}, current.attemptId, UNCANCELLED)).attempt?.phase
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
    ]

    // Assert
    expect(statuses).toStrictEqual([421, 421, 421, 404, 404, 415, 413])
    expect((await signIn.status({}, attemptId, UNCANCELLED)).attempt?.phase).toBe('pending')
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
    expect((await signIn.status({}, attemptId, UNCANCELLED)).attempt?.outcome).toBe('Notes refused the key.')
    await expect(signIn.read(UNCANCELLED)).rejects.toMatchObject({ code: 'AUTH_MISSING' })
  })

  it('should remove the launch files an earlier process left behind when the slot is next claimed', async () => {
    // Arrange - a crashed attempt's page, with the state folder in place
    mockOpeningBrowser(onTestFinished)
    const server = nextServer()
    const signIn = keySignIn(server)
    await signIn.status({}, undefined, UNCANCELLED)
    const leftover = join(home.path, `.${server}`, 'sign-in', 'launch-api-key-crashed.html')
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
