// A process that runs one kit operation of its own, for tests that need it run by another process than the test:
// test/detached.test.ts, test/gated-launch.test.ts and test/process-group.test.ts bundle it with the kit's sources
// (Koffi kept external, as mcp-kit-build keeps it) and read the one JSON line it writes on stdout.
//   detached <host script> [after-spawn]: waits for a line on stdin, then (after a regular spawn of its own, which puts
//     this process in libuv's Job, when asked) starts the host script twice: the ordinary way (Node's detached spawn),
//     then detached (startDetached); writes both identities and whether the detached one is in a Job, and any failure
//     beside what was started; then stays until stdin ends
//   gate <script> <marker>: launches the script gated (launchGated), never releases it, and writes its identity; then
//     stays until it is killed
//   throwing-exit (Windows): starts an owned tree whose exit listener throws, and ends it through two waiters that
//     join its end while its Job reads as holding a process and its leader's end is hidden from the watch, so the end's
//     retirement records the exit; writes what each waiter got, whether the tree's streams closed, how its call
//     settled and the uncaught exceptions this process saw
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'

import { startDetached } from '../../src/detached.js'
import { errorMessage } from '../../src/errors.js'
import { launchGated } from '../../src/gated-launch.js'
import { KILL_GRACE_MS, spawnGroup, terminateGroup, within } from '../../src/process-group.js'
import { describeProcess } from '../../src/process-identity.js'
import { replaceWin32Calls, WAIT_TIMEOUT, win32 } from '../../src/win32.js'

const [mode = '', script = '', marker = ''] = process.argv.slice(2)
const say = (event: Record<string, unknown>): void => void process.stdout.write(`${JSON.stringify(event)}\n`)

// The detached mode's starts, in order: the regular spawn when asked (its status checked, so a failed one never repeats
// the plain case), the ordinary host with its identity, and only then the detached host, so a failure never leaves a
// detached host whose identity goes unwritten. Whatever was started is written beside the failure.
const startHosts = async (): Promise<Record<string, unknown>> => {
  const answer: Record<string, unknown> = {}

  try {
    if (marker === 'after-spawn') {
      const regular = spawnSync(process.execPath, ['-e', ''], { windowsHide: true })

      if (regular.status !== 0) {
        throw new Error(`The regular spawn failed: ${regular.error?.message ?? `status ${String(regular.status)}`}`)
      }
    }

    const ordinary = spawn(process.execPath, [script], { detached: true, stdio: 'ignore', windowsHide: true })
    ordinary.unref()
    await once(ordinary, 'spawn')
    answer.ordinary = describeProcess(ordinary.pid ?? 0)

    const { identity, isInJob } = await startDetached({
      program: process.execPath,
      args: [script],
      cwd: process.cwd(),
      env: process.env,
      stdio: ['ignore', 'ignore', 'ignore'],
    })

    Object.assign(answer, { identity, isInJob })
  } catch (error) {
    answer.error = errorMessage(error)
  }

  return answer
}

if (mode === 'detached') {
  createInterface({ input: process.stdin }).once('line', () => {
    void startHosts().then(say)
  })
}

if (mode === 'gate') {
  const gated = await launchGated(
    { program: process.execPath, args: [script, marker], cwd: process.cwd(), env: process.env },
    new AbortController().signal
  )

  say({ identity: gated.identity })
  setInterval(() => undefined, 1000)
}

if (mode === 'throwing-exit') {
  const uncaught: string[] = []
  process.on('uncaughtException', (error, origin) => uncaught.push(`${origin}: ${error.message}`))
  const real = win32()
  let isAccountingHeld = true
  let isExitHidden = true

  // The leader's termination returns once it has ended; the Job's accounting reads as holding a process until both
  // waiters have joined, and the first look past that also shows the watch the leader's end, so the end's retirement,
  // not the watch, records the exit.
  replaceWin32Calls({
    TerminateProcess: (handle, code) => {
      const isTerminated = real.TerminateProcess(handle, code)
      real.WaitForSingleObject(handle, KILL_GRACE_MS)

      return isTerminated
    },
    WaitForSingleObject: (handle, ms) => (isExitHidden ? WAIT_TIMEOUT : real.WaitForSingleObject(handle, ms)),
    QueryInformationJobObject: (job, infoClass, info, length, returned) => {
      const isRead = real.QueryInformationJobObject(job, infoClass, info, length, returned)

      if (isAccountingHeld) {
        Object.assign(info, { ActiveProcesses: 1 })
      } else {
        isExitHidden = false
      }

      return isRead
    },
  })

  const group = spawnGroup(
    {
      program: process.execPath,
      args: ['-e', 'setInterval(() => undefined, 1000)'],
      cwd: process.cwd(),
      env: process.env,
      stdio: 'pipe',
      timeoutMs: null,
      killGraceMs: KILL_GRACE_MS,
    },
    new AbortController().signal
  )

  const streamsClosed = new Promise<void>((resolve) => group.child.once('close', () => resolve()))

  group.child.on('exit', () => {
    throw new Error('the exit listener failed')
  })

  await once(group.child, 'spawn')
  const pid = group.child.pid ?? 0
  const gone = [false, false]
  const waiting = Promise.allSettled(
    gone.map((_, index) => terminateGroup(pid, KILL_GRACE_MS, () => (gone[index] = true)))
  )
  isAccountingHeld = false
  const waiters = (await waiting).map((result) =>
    result.status === 'fulfilled' ? 'proven' : errorMessage(result.reason)
  )
  const isClosed = await within(streamsClosed, KILL_GRACE_MS)
  const exit = await group.closed.catch((error: unknown) => errorMessage(error))
  say({ waiters, gone, isClosed, exit, uncaught })
}
