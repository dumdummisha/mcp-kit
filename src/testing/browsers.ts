import childProcess, { type ExecFileException, type ExecFileOptionsWithStringEncoding } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'

import { BROWSER_COMMAND } from '../browser-login.js'
import { type CleanupRegistrar } from './in-memory.js'

type ExecFileCallback = (error: ExecFileException | null, stdout: string, stderr: string) => void

// Runs one browser URL in place of the browser command: the stand-in gets the URL and the options the sign-in passed.
type BrowserStandIn = (
  url: string,
  options: ExecFileOptionsWithStringEncoding,
  callback: ExecFileCallback
) => childProcess.ChildProcess

// Replaces child_process.execFile for the browser command until the cleanup restores it: syncBuiltinESMExports carries
// the replacement to every `import { execFile }` binding, the kit's runSubprocess included. Any other command throws,
// so a test never starts a program it did not expect while the fake is in place.
const replaceBrowserCommand = (onCleanup: CleanupRegistrar, standIn: BrowserStandIn): string[] => {
  const opened: string[] = []
  const { execFile } = childProcess

  const fake = (
    command: string,
    args: readonly string[],
    options: ExecFileOptionsWithStringEncoding,
    callback: ExecFileCallback
  ): childProcess.ChildProcess => {
    const [url] = args

    if (command !== BROWSER_COMMAND || url === undefined) {
      throw new Error(`The fake browser expected ${BROWSER_COMMAND} <url>, not ${command} ${args.join(' ')}`)
    }

    opened.push(url)

    return standIn(url, options, callback)
  }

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
