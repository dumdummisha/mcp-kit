// A process that runs one kit operation of its own, for tests that need it run by another process than the test:
// test/detached.test.ts, test/gated-launch.test.ts and test/process-group.test.ts bundle it with the kit's sources
// (Koffi kept external, as mcp-kit-build keeps it) and read the one JSON line it writes on stdout.
//   detached <host script> [after-spawn]: waits for a line on stdin, then (after a regular spawn of its own, which puts
//     this process in libuv's Job, when asked) starts the host script twice: detached (startDetached) and the ordinary
//     way (Node's detached spawn); writes both identities and whether the detached one is in a Job, or the refusal; then
//     stays until stdin ends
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

if (mode === 'detached') {
  createInterface({ input: process.stdin }).once('line', () => {
    if (marker === 'after-spawn') {
      spawnSync(process.execPath, ['-e', ''], { windowsHide: true })
    }

    const ordinary = spawn(process.execPath, [script], { detached: true, stdio: 'ignore', windowsHide: true })
    ordinary.unref()

    Promise.all([
      once(ordinary, 'spawn').then(() => describeProcess(ordinary.pid ?? 0)),
      startDetached({
        program: process.execPath,
        args: [script],
        cwd: process.cwd(),
        env: process.env,
        stdio: ['ignore', 'ignore', 'ignore'],
      }),
    ]).then(
      ([ordinaryIdentity, { identity, isInJob }]) => say({ identity, isInJob, ordinary: ordinaryIdentity }),
      (error: unknown) => say({ error: error instanceof Error ? error.message : String(error) })
    )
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
