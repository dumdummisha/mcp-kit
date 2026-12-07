import childProcess, { type ExecFileException, type ExecFileOptionsWithStringEncoding } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { promisify } from 'node:util'

import { BROWSER_COMMAND } from '../browser-login.js'
import { type CleanupRegistrar } from './in-memory.js'

type ExecFileCallback = (error: ExecFileException | null, stdout: string, stderr: string) => void

// Runs one browser URL in place of the browser command: the stand-in gets the URL and the options the sign-in passed.
type BrowserStandIn = (
  url: string,
  options: ExecFileOptionsWithStringEncoding,
  callback: ExecFileCallback
) => childProcess.ChildProcess

// The fakes installed and not yet restored. One at a time: a second fake would save the first as the execFile to
// restore, so whichever test finished first would restore the wrong one.
const installedFakes = new WeakSet<object>()

// Replaces child_process.execFile for the browser command until the cleanup restores it: syncBuiltinESMExports carries
// the replacement to every `import { execFile }` binding, the kit's runSubprocess included. Every other command goes to
// the real execFile, so the code under test keeps the programs it runs itself (the private files' access list check,
// /bin/ls); a browser command with anything but one URL throws, so no real browser opens while the fake is in place.
const replaceBrowserCommand = (onCleanup: CleanupRegistrar, standIn: BrowserStandIn): string[] => {
  const opened: string[] = []
  const { execFile } = childProcess

  if (installedFakes.has(execFile)) {
    throw new Error('A fake browser is already installed; install the next one after the test that holds it finished')
  }

  const promisifiedExecFile = promisify(execFile)

  const refusal = ([command, args]: unknown[]): Error =>
    new Error(
      `The fake browser expected ${BROWSER_COMMAND} <url> with a callback, not ` +
        [command, ...(Array.isArray(args) ? args : [])].join(' ')
    )

  const fake = (...call: unknown[]): childProcess.ChildProcess => {
    const [command, args, options, callback] = call

    if (command !== BROWSER_COMMAND) {
      return Reflect.apply(execFile, childProcess, call) as childProcess.ChildProcess
    }

    const url = Array.isArray(args) && args.length === 1 ? (args[0] as unknown) : undefined

    if (typeof url !== 'string' || typeof callback !== 'function') {
      throw refusal(call)
    }

    opened.push(url)

    return standIn(url, options as ExecFileOptionsWithStringEncoding, callback as ExecFileCallback)
  }

  // The real execFile resolves promisify() with { stdout, stderr } through promisify.custom; the fake keeps that for the
  // commands it passes through. The browser command is faked in its callback form only, the one runSubprocess uses.
  Object.defineProperty(fake, promisify.custom, {
    value: (...call: unknown[]): Promise<unknown> => {
      if (call[0] === BROWSER_COMMAND) {
        return Promise.reject(refusal(call))
      }

      return Reflect.apply(promisifiedExecFile, undefined, call) as Promise<unknown>
    },
  })

  installedFakes.add(fake)
  Object.assign(childProcess, { execFile: fake })
  syncBuiltinESMExports()

  onCleanup(async () => {
    Object.assign(childProcess, { execFile })
    syncBuiltinESMExports()
  })

  return opened
}

// A browser command that opens and leaves the page waiting for the person: it records each URL it was given, loads
// none, and exits 0, so a browser sign-in says it opened the browser and then waits. No real browser opens.
export const mockOpeningBrowser = (onCleanup: CleanupRegistrar): { readonly opened: string[] } => {
  const { execFile } = childProcess

  const opened = replaceBrowserCommand(onCleanup, (_url, options, callback) =>
    execFile(process.execPath, ['-e', ''], options, callback)
  )

  return { opened }
}

// The browser reads the authorization URL but contacts only its loopback redirect, never Google.
const GOOGLE_BROWSER = `
const auth = new URL(process.argv[1])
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
// given ('success'), with Google's access_denied ('denied'), or with a foreign state ('mismatch').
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

  const { execFile } = childProcess

  const opened = replaceBrowserCommand(onCleanup, (url, options, callback) =>
    execFile(process.execPath, ['-e', GOOGLE_BROWSER, url, mode], options, (error, stdout, stderr) => {
      if (error === null) {
        answer(JSON.parse(stdout) as { status: number; body: string })
      } else {
        fail(error)
      }

      callback(error, stdout, stderr)
    })
  )

  return { opened, finished }
}
