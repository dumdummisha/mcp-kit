import childProcess, { type ExecFileException, type ExecFileOptionsWithStringEncoding } from 'node:child_process'
import { request } from 'node:http'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { runInThisContext } from 'node:vm'

import { z } from 'zod'

import { SEAL_SOURCE } from '../secret-page.js'
import { BROWSER_COMMAND, browserArguments } from '../sign-in.js'
import { installExecFileFake } from './exec-file-fakes.js'
import { type CleanupRegistrar } from './in-memory.js'

type ExecFileCallback = (error: ExecFileException | null, stdout: string, stderr: string) => void

// Runs in place of the browser command, which a sign-in gives the path of its launch page: the stand-in gets the path,
// the options the sign-in passed and the real execFile.
type BrowserStandIn = (
  path: string,
  options: ExecFileOptionsWithStringEncoding,
  callback: ExecFileCallback,
  execFile: typeof childProcess.execFile
) => childProcess.ChildProcess

// Whether a fake browser is installed and not yet restored. One at a time: two would both answer the browser command,
// and only the first would ever be asked.
let isInstalled = false

// Answers the browser command until the cleanup, through the one execFile replacement the media fakes share. Every
// other command goes to the real execFile, so the code under test keeps the programs it runs itself (the private files'
// access list check, /bin/ls); a browser command with anything but one page throws, so no real browser opens while the
// fake is in place.
const replaceBrowserCommand = (onCleanup: CleanupRegistrar, standIn: BrowserStandIn): string[] => {
  if (isInstalled) {
    throw new Error('A fake browser is already installed; install the next one after the test that holds it finished')
  }

  const opened: string[] = []

  const refusal = ([command, args]: unknown[]): Error =>
    new Error(
      `The fake browser expected ${BROWSER_COMMAND} <path> with a callback, not ` +
        [command, ...(Array.isArray(args) ? args : [])].join(' ')
    )

  isInstalled = true

  onCleanup(async () => {
    isInstalled = false
  })

  installExecFileFake(onCleanup, {
    answers: (command) => command === BROWSER_COMMAND,
    run: (call, execFile) => {
      const [, args, options, callback] = call
      const path = pageOf(args)

      if (path === undefined || typeof callback !== 'function') {
        throw refusal(call)
      }

      opened.push(path)

      return standIn(path, options as ExecFileOptionsWithStringEncoding, callback as ExecFileCallback, execFile)
    },
    // The browser command is faked in its callback form only, the one runSubprocess uses.
    runPromisified: (call) => Promise.reject(refusal(call)),
  })

  return opened
}

// The page the browser command was given, when its arguments are exactly those browserArguments makes for one page: the
// path itself, or on Windows the page's file URL after the handler's name.
const pageOf = (args: unknown): string | undefined => {
  const last: unknown = Array.isArray(args) ? args.at(-1) : undefined

  if (typeof last !== 'string') {
    return undefined
  }

  const path = process.platform === 'win32' && last.startsWith('file:') ? fileURLToPath(last) : last

  return isDeepStrictEqual(browserArguments(path), args) ? path : undefined
}

// A browser command that opens and leaves the page waiting for the person: it records each launch page path it was
// given, loads none, and exits 0, so a sign-in says it opened the browser and then waits. No real browser opens. Read
// a secret page while its attempt is pending (the file goes when the attempt ends) and submit it with
// submitSecretPage.
export const mockOpeningBrowser = (onCleanup: CleanupRegistrar): { readonly opened: string[] } => {
  const opened = replaceBrowserCommand(onCleanup, (_url, options, callback, execFile) =>
    execFile(process.execPath, ['-e', ''], options, callback)
  )

  return { opened }
}

// The browser follows the launch page to the authorization URL but contacts only its loopback redirect, never Google. A
// launch page that forwards nowhere (a secret page, such as the one for the OAuth client) it opens and leaves waiting.
const GOOGLE_BROWSER = `
const page = require('node:fs').readFileSync(process.argv[1], 'utf8')
const forwarding = /content="0;url=([^"]*)"/u.exec(page)
if (forwarding === null) process.exit(0)
const forwarded = forwarding[1].replace(/&#(\\d+);/gu, (_, code) => String.fromCharCode(Number(code)))
const auth = new URL(forwarded)
const callback = new URL(auth.searchParams.get('redirect_uri'))
if (callback.hostname !== '127.0.0.1' || callback.protocol !== 'http:') throw new Error('not loopback')
callback.searchParams.set('state', process.argv[2] === 'mismatch' ? 'foreign-state' : auth.searchParams.get('state'))
callback.searchParams.set(process.argv[2] === 'denied' ? 'error' : 'code', process.argv[2] === 'denied' ? 'access_denied' : 'test-code')
fetch(callback).then(async (response) => {
  process.stdout.write(JSON.stringify({ status: response.status, body: await response.text() }))
}).catch(() => process.exit(1))
`

export interface IGoogleBrowser {
  readonly opened: string[]
  // What the sign-in's loopback answered the browser.
  readonly finished: Promise<{ readonly status: number; readonly body: string }>
}

// A browser for Google's sign-in: it returns to the loopback callback with the code `test-code` and the state it was
// given ('success'), with Google's access_denied ('denied'), or with a foreign state ('mismatch'). `finished` is the
// first consent's answer; a secret page it opens and leaves to submitSecretPage, as mockOpeningBrowser does.
export const mockGoogleBrowser = (
  onCleanup: CleanupRegistrar,
  mode: 'success' | 'denied' | 'mismatch' = 'success'
): IGoogleBrowser => {
  let answer = (_answered: { status: number; body: string }): void => undefined
  let fail = (_error: unknown): void => undefined

  const finished = new Promise<{ status: number; body: string }>((resolve, reject) => {
    answer = resolve
    fail = reject
  })

  // A failed browser also reaches the sign-in through the callback, so a test that awaits only the sign-in leaves
  // finished unread; its rejection is still there for a test that reads it.
  void finished.catch(() => undefined)

  const opened = replaceBrowserCommand(onCleanup, (path, options, callback, execFile) =>
    execFile(process.execPath, ['-e', GOOGLE_BROWSER, path, mode], options, (error, stdout, stderr) => {
      if (error === null && stdout !== '') {
        answer(JSON.parse(stdout) as { status: number; body: string })
      } else if (error !== null) {
        fail(error)
      }

      callback(error, stdout, stderr)
    })
  )

  return { opened, finished }
}

export interface ISecretEnvelope {
  readonly attempt: string
  readonly iv: string
  readonly ciphertext: string
}

export interface ISecretPageField {
  readonly name: string
  readonly label: string
  readonly kind: 'line' | 'secret' | 'file'
  readonly isOptional: boolean
}

export interface ISecretPage {
  // Where the page posts its envelope.
  readonly url: string
  readonly fields: readonly ISecretPageField[]
  // Encrypts what the human gave, as the page's own script does in the browser, with Node's Web Crypto: one string for
  // a page with one field, or the values by field name (a file field takes the file's text). Like the page, it trims
  // the line and secret values, sends '' for a field left out and refuses what the page would not send.
  readonly seal: (given: string | Readonly<Record<string, string>>) => Promise<ISecretEnvelope>
}

const SecretConfigSchema = z.object({
  url: z.string(),
  fields: z.array(
    z.object({
      name: z.string(),
      label: z.string(),
      kind: z.enum(['line', 'secret', 'file']),
      isOptional: z.boolean(),
    })
  ),
})

// The secret page as a browser holds it once loaded: its fields, its sealing and where it posts.
export const readSecretPage = (html: string): ISecretPage => {
  const config = /const config = (\{.*\})\n/u.exec(html)?.[1]

  if (config === undefined) {
    throw new Error('Not a secret page: it holds no config')
  }

  const parsed: unknown = JSON.parse(config)
  const { url, fields } = SecretConfigSchema.parse(parsed)
  const seal = runInThisContext(`(${SEAL_SOURCE.replace('const seal = ', '')})`) as (
    page: unknown,
    secret: string
  ) => Promise<ISecretEnvelope>

  const values = (given: string | Readonly<Record<string, string>>): Record<string, string> => {
    const [only] = fields
    const byName =
      typeof given === 'string' && fields.length === 1 && only !== undefined ? { [only.name]: given } : given

    if (
      typeof byName === 'string' ||
      Object.keys(byName).some((name) => !fields.some((field) => field.name === name))
    ) {
      throw new Error(`The page has the fields ${fields.map(({ name }) => name).join(', ')}`)
    }

    const filled = Object.fromEntries(
      fields.map(({ name, kind }) => [name, kind === 'file' ? (byName[name] ?? '') : (byName[name] ?? '').trim()])
    )

    const empty = fields.find(({ name, isOptional }) => !isOptional && filled[name] === '')

    if (empty !== undefined || Object.values(filled).every((value) => value === '')) {
      throw new Error(`The page sends nothing while ${empty?.label ?? 'every field'} is empty`)
    }

    return filled
  }

  return { url, fields, seal: (given) => seal(parsed, JSON.stringify(values(given))) }
}

// Does what the person and the page do: seals what they gave and posts the envelope, to the page's listener or to
// `url`, as the page's fetch sends it (a text/plain body). It posts with node:http, not fetch, so a test that replaces
// fetch for the provider's API leaves it alone. Returns the HTTP status and the envelope sent.
export const submitSecretPage = async (
  html: string,
  given: string | Readonly<Record<string, string>>,
  url?: string
): Promise<{ readonly status: number; readonly envelope: ISecretEnvelope }> => {
  const page = readSecretPage(html)
  const envelope = await page.seal(given)
  const target = new URL(url ?? page.url)

  const status = await new Promise<number>((resolve, reject) => {
    request(target, { method: 'POST', headers: { 'content-type': 'text/plain;charset=UTF-8' } }, (response) => {
      response.resume()
      resolve(response.statusCode ?? 0)
    })
      .on('error', reject)
      .end(JSON.stringify(envelope))
  })

  return { status, envelope }
}
