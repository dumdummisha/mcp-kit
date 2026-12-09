import { type ChildProcess, spawn, type StdioOptions } from 'node:child_process'
import { performance } from 'node:perf_hooks'

import { errorMessage, hasErrorCode, ToolError } from './errors.js'
import { sleep } from './format.js'
import { Logger } from './logger.js'

const logger = new Logger('ProcessGroup')

// How long a process group gets after SIGTERM before SIGKILL. Carried over unchanged from the code this was extracted
// from, where check runs and database tunnels use it; no measurement is recorded behind it. skipKillGrace ends it once
// the server shuts down.
export const KILL_GRACE_MS = 2_000
// How often a terminating process group is checked for members still alive. Carried over unchanged from the code this
// was extracted from: it bounds how late an ended group is noticed, and no measurement is recorded behind it.
export const GROUP_POLL_MS = 50

// Set for the rest of the process once skipKillGrace runs, which then wakes the stops waiting out their grace. Each such
// wait holds one waker here for its whole length and removes it when it ends, so only current waits are subscribed.
let isGraceSkipped = false
const graceWakers = new Set<() => void>()

// From now on every group the kit ends (spawnGroup, terminateGroup) gets SIGKILL right after SIGTERM, and a stop that is
// waiting out its grace sends it at once. serveOverStdio calls it when the server shuts down: the measured clients kill
// the server 300 to 500 ms after asking it to stop (develop-mcp-servers, clients.md), which would take a two-second
// escalation with it and leave the group running. A server with a shutdown of its own calls it before releasing its
// groups. It holds until the process exits.
export const skipKillGrace = (): void => {
  isGraceSkipped = true

  for (const wake of graceWakers) {
    wake()
  }
}

export interface IGroupSpawn {
  readonly program: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly stdio: StdioOptions
  // null for none: the group runs until it ends, is aborted or stopped.
  readonly timeoutMs: number | null
  readonly killGraceMs: number
}

// Why a group is stopped: its budget ran out, the call was aborted, it printed past a bound, or its owner is done with
// it (a fixture or a private server at the end of its use).
export type StopReason = 'timeout' | 'abort' | 'overflow' | 'release'

export interface IGroupExit {
  readonly code: number | null
  readonly signalName: NodeJS.Signals | null
  // Why the group was stopped before its leader exited on its own; null when it was not.
  readonly stopReason: StopReason | null
}

export interface IGroupProcess {
  readonly child: ChildProcess
  // Settles once the leader exited, its group is gone and its pipes closed. Rejects with the spawn error when it did not
  // start, and with a ToolError when the leader or a member of its group survives SIGKILL.
  readonly closed: Promise<IGroupExit>
  readonly stop: (reason: StopReason) => void
  // The stop issued so far, null while none was. Read at the leader's exit, it tells an end of its own from one a stop
  // asked for, which closed cannot once a later stop has been issued during the group's cleanup.
  readonly issuedStop: () => StopReason | null
}

// The program leads its own process group. A timeout, an abort or a stop sends the group SIGTERM, then SIGKILL after
// the grace; the group is also killed once the leader exits, so a process it left in the background does not outlive
// the call. One path settles the call, whichever comes first, the leader's exit or a stop, and every wait on it is
// bounded: the call fails when the leader or a group member survives SIGKILL, and a pipe still held open past the grace
// by a process that left the group is destroyed. An abort counts until the call settles; a timeout only while the
// leader runs.
export const spawnGroup = (
  { program, args, cwd, env, stdio, timeoutMs, killGraceMs }: IGroupSpawn,
  signal: AbortSignal
): IGroupProcess => {
  const child = spawn(program, args, { cwd, env, stdio, detached: true })
  let stopReason: StopReason | null = null
  let finishing: Promise<IGroupExit> | null = null
  let triggerFinish = (): void => undefined

  const isStopped = new Promise<void>((resolve) => {
    triggerFinish = resolve
  })

  const stop = (reason: StopReason): void => {
    if (stopReason !== null) {
      return
    }

    stopReason = reason
    triggerFinish()
  }

  const onAbort = (): void => stop('abort')
  const timer = timeoutMs === null ? undefined : setTimeout(() => stop('timeout'), Math.max(timeoutMs, 0))
  signal.addEventListener('abort', onAbort)

  const exited = new Promise<Pick<IGroupExit, 'code' | 'signalName'>>((resolve) => {
    child.once('exit', (code, signalName) => {
      clearTimeout(timer)
      resolve({ code, signalName })
    })
  })

  const streamsClosed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  const spawnFailed = new Promise<never>((_, reject) => child.once('error', reject))

  const finish = (): Promise<IGroupExit> => {
    finishing ??= (async () => {
      await endGroup({ child, exited, streamsClosed }, killGraceMs)

      return { ...(await exited), stopReason }
    })()

    return finishing
  }

  const closed = Promise.race([spawnFailed, Promise.race([exited, isStopped]).then(finish)]).finally(() => {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  })

  if (signal.aborted) {
    stop('abort')
  }

  return { child, closed, stop, issuedStop: () => stopReason }
}

// A process spawned detached, which leads its own group, with the promises of its exit and of its pipes closing. Both
// are taken at the spawn, since the events fire once.
export interface IGroupLeader {
  readonly child: ChildProcess
  readonly exited: Promise<unknown>
  readonly streamsClosed: Promise<void>
}

// Ends the group the leader leads, whether the leader still runs or has exited and left members behind: SIGTERM, then
// SIGKILL after the grace. Resolves once the leader has exited, the group is gone and the pipes have closed, and every
// wait is bounded by the grace: it fails when the leader or a group member survives SIGKILL, and a pipe still held open
// past the grace by a process that left the group is destroyed.
const endGroup = async (leader: IGroupLeader, killGraceMs: number): Promise<void> => {
  const { pid } = leader.child
  let isGone = pid === undefined

  if (pid !== undefined) {
    await terminateGroup(pid, killGraceMs, () => {
      isGone = true
    })
  }

  await confirmGroupEnded(leader, isGone, killGraceMs)
}

// SIGTERM, then SIGKILL for whatever is still in the group once the grace has passed, or at once after skipKillGrace.
// Calls onGone once the group is
// observed gone: a signal or an existence check found no process with that group id (ESRCH). The id is only a number:
// from that observation on, it can name another group, so the caller must not signal it again. onGone runs
// synchronously at the observation, before anything else does (a signal listener later in the same dispatch, the
// host's exit), so a caller with other paths that signal the group retires them in it, not after this promise settles.
export const terminateGroup = async (pid: number, killGraceMs: number, onGone: () => void): Promise<void> => {
  for (const signalName of ['SIGTERM', 'SIGKILL'] as const) {
    if (!signalGroup(pid, signalName)) {
      onGone()
      return
    }

    if (await waitForGroupExit(pid, killGraceMs, onGone, signalName === 'SIGTERM')) {
      return
    }
  }
}

// The rest of ending a group once terminateGroup has answered whether it is gone. Resolves once the leader has exited
// and the pipes have closed, and every wait is bounded by the grace: it fails when the leader did not exit, or when the
// group was not gone (a member survived SIGKILL), and a pipe still held open past the grace by a process that left the
// group is destroyed. It sends no signal.
export const confirmGroupEnded = async (
  { child, exited, streamsClosed }: IGroupLeader,
  isGone: boolean,
  killGraceMs: number
): Promise<void> => {
  if (!(await within(exited, killGraceMs))) {
    throw new ToolError(
      `The process ${child.spawnfile} (pid ${child.pid}) did not exit after SIGTERM and SIGKILL.`,
      'INTERNAL_ERROR'
    )
  }

  if (!isGone) {
    throw new ToolError(`Process group ${child.pid} still has members after SIGKILL.`, 'INTERNAL_ERROR')
  }

  if (!(await within(streamsClosed, killGraceMs))) {
    child.stdin?.destroy()
    child.stdout?.destroy()
    child.stderr?.destroy()
    await within(streamsClosed, killGraceMs)
  }
}

// True when the promise fulfilled within the time, false when the time ran out first; a rejection propagates.
export const within = async (promise: Promise<unknown>, timeoutMs: number): Promise<boolean> => {
  let timer: NodeJS.Timeout | undefined

  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs)
  })

  try {
    return await Promise.race([promise.then(() => true), expired])
  } finally {
    clearTimeout(timer)
  }
}

// True once the group is gone, with onGone called at the check that found it gone; false when the time ran out first,
// or, for a grace, when skipKillGrace ended it.
const waitForGroupExit = async (
  pid: number,
  timeoutMs: number,
  onGone: () => void,
  isGrace: boolean
): Promise<boolean> => {
  const deadline = performance.now() + timeoutMs
  let wake = (): void => undefined

  const graceEnded = new Promise<void>((resolve) => {
    wake = resolve
  })

  if (isGrace) {
    graceWakers.add(wake)
  }

  try {
    while (isGroupAlive(pid)) {
      if (performance.now() >= deadline || (isGrace && isGraceSkipped)) {
        return false
      }

      await (isGrace ? Promise.race([sleep(GROUP_POLL_MS), graceEnded]) : sleep(GROUP_POLL_MS))
    }
  } finally {
    graceWakers.delete(wake)
  }

  onGone()

  return true
}

// Signal 0 checks for existence; EPERM means a member exists that this process may not signal.
const isGroupAlive = (pid: number): boolean => {
  if (pid <= 1) {
    return false
  }

  try {
    process.kill(-pid, 0)

    return true
  } catch (error) {
    if (hasErrorCode(error, 'ESRCH')) {
      return false
    }

    if (hasErrorCode(error, 'EPERM')) {
      return true
    }

    throw error
  }
}

// A negative pid addresses the process group. False when there is no such group (ESRCH), or no pid that can lead one,
// which isGroupAlive reports as gone too; true when the signal was sent or failed otherwise.
const signalGroup = (pid: number, signalName: NodeJS.Signals): boolean => {
  if (pid <= 1) {
    return false
  }

  try {
    process.kill(-pid, signalName)
  } catch (error) {
    if (hasErrorCode(error, 'ESRCH')) {
      return false
    }

    logger.warn(`Failed to send ${signalName} to process group ${pid}: ${errorMessage(error)}`)
  }

  return true
}
