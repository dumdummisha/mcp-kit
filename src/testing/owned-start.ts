import { errorMessage } from '../errors.js'
import { type CleanupRegistrar } from './in-memory.js'

// How long a test may wait for a started sign-in to say it opened the browser: only a start that never says so meets
// it, since the fakes open at once. Well above the slowest first run of a newly written executable measured under
// load, 17 s (admitExecutable), which a sign-in's own browser opener can be.
export const OPEN_WATCHDOG_MS = 120_000

export interface IOwnedStart {
  // The words the start said it opened the browser with; it fails at once when the start settles before saying so.
  readonly opened: Promise<string>
  // The start itself, for a test that lets it finish.
  readonly result: Promise<unknown>
  // Aborts the start and settles as the start did.
  readonly stop: () => Promise<unknown>
}

// A sign-in start the test owns on every way out of the test: started with a signal of its own, with its teardown
// registered before the first wait, which aborts it and waits for its promise to settle, with no deadline of its own.
// Settling is all the start's contract gives: it does not show that a process the start ran has exited (runSubprocess
// rejects on abort once it sent SIGKILL, before the child's close) or that a listener has closed. vitest's
// onTestFinished runs cleanups last registered first, so register what has to wait for the start's end (a fake
// browser's restore, removing its files) before this call.
export const ownStart = (
  onCleanup: CleanupRegistrar,
  start: (signal: AbortSignal, opened: (started: string) => void) => Promise<unknown>
): IOwnedStart => {
  const controller = new AbortController()
  let say = (_started: string): void => undefined

  const said = new Promise<string>((resolve) => {
    say = resolve
  })

  const running = start(controller.signal, (started) => say(started))

  const ended = running.then(
    () => undefined,
    () => undefined
  )

  onCleanup(async () => {
    controller.abort()
    await ended
  })

  const settledFirst = running.then(
    () => {
      throw new Error('The start finished without saying it opened the browser')
    },
    (error: unknown) => {
      throw new Error(`The start failed before it said it opened the browser: ${errorMessage(error)}`, {
        cause: error,
      })
    }
  )

  const opened = Promise.race([said, settledFirst])
  // A test that lets the start fail without waiting for the browser leaves opened unread; its rejection is still
  // there for a test that reads it.
  void opened.catch(() => undefined)

  return {
    opened,
    result: running,
    stop: () => {
      controller.abort()

      return running
    },
  }
}
