import { spawn, type StdioOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { performance } from 'node:perf_hooks'
import { type Readable, type Writable } from 'node:stream'

import { errorMessage, hasErrorCode, ToolError } from './errors.js'
import { sleep } from './format.js'
import { Logger } from './logger.js'
import { HEADLESS_SPAWN, launchEnvironment, resolveProgram } from './program.js'
import { launchWindows, ownedTree, type StdioSlot, WindowsChild } from './windows-launch.js'

const logger = new Logger('ProcessGroup')

const isWindows = process.platform === 'win32'

// How long a process group gets after SIGTERM before SIGKILL; on Windows, how long ending a tree waits for its Job to
// empty. Carried over unchanged from the code this was extracted from, where check runs and database tunnels use it; no
// measurement is recorded behind it. skipKillGrace ends it once the server shuts down.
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

// The started program as the kit's callers use it. A Node ChildProcess has this shape (POSIX); on Windows it is the
// kit's own WindowsChild, whose streams are Node streams over the runtime's pipes and whose exit is read from the
// process handle. Events: 'spawn', 'error' (the program did not start), 'exit' (code, signal) and 'close' (code,
// signal) once its stdout and stderr have closed too.
export interface IOwnedChild extends EventEmitter {
  readonly pid?: number | undefined
  readonly spawnfile: string
  readonly stdin: Writable | null
  readonly stdout: Readable | null
  readonly stderr: Readable | null
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  // POSIX: signals the program. Windows: ends its whole tree at once; there is no other signal.
  kill(signal?: NodeJS.Signals): boolean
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
  readonly child: IOwnedChild
  // Settles once the leader exited, its group is gone and its pipes closed. Rejects with the spawn error when it did not
  // start, and with a ToolError when the leader or a member of its group survives SIGKILL.
  readonly closed: Promise<IGroupExit>
  readonly stop: (reason: StopReason) => void
  // The stop issued so far, null while none was. Read at the leader's exit, it tells an end of its own from one a stop
  // asked for, which closed cannot once a later stop has been issued during the group's cleanup.
  readonly issuedStop: () => StopReason | null
}

// The program leads its own process group (POSIX) or starts suspended inside a Job Object of its own and is then
// resumed (Windows), so its whole tree is owned from its first instruction. A timeout, an abort or a stop ends the tree:
// POSIX sends the group SIGTERM, then SIGKILL after the grace; Windows terminates the Job at once, since it has no polite
// stop for an arbitrary console tree, and waits up to the grace for it to empty. The tree is also ended once the leader
// exits, so no member it left in the background outlives the call. On Windows nothing the tree starts can leave its
// Job, a program started through startDetached included; on POSIX such a program leaves the group and can outlive the
// tree, so it is tracked by its own identity. One path settles the call, whichever comes first, the leader's exit or a
// stop, and every wait on it is bounded: the call fails when the leader or a member survives the forced end, and a pipe
// still held open past the grace by a process that left the group is destroyed. An abort counts until the call
// settles; a timeout only while the leader runs. On Windows the program must resolve to a real executable
// (resolveProgram) and stdio takes 'pipe', 'ignore', 'inherit' or a descriptor for the three standard streams; anything
// else fails the call as the spawn error.
export const spawnGroup = (
  { program, args, cwd, env, stdio, timeoutMs, killGraceMs }: IGroupSpawn,
  signal: AbortSignal
): IGroupProcess => {
  const child: IOwnedChild = isWindows
    ? startWindowsTree({ program, args, cwd, env, stdio, killGraceMs })
    : spawn(program, args, { cwd, env, stdio, detached: true, ...HEADLESS_SPAWN })
  let stopReason: StopReason | null = null
  let finishing: Promise<IGroupExit> | null = null
  let triggerFinish = (): void => undefined

  const isStopped = new Promise<void>((resolve) => {
    triggerFinish = resolve
  })

  // On Windows a timeout counts only when its own termination ends a leader that still runs: one that ended on its own,
  // or was ended by an earlier kill or terminateGroup, keeps its own exit, and a timeout that ended nothing takes no
  // stop reason, so a later abort still counts.
  const stop = (reason: StopReason): void => {
    if (stopReason !== null) {
      return
    }

    if (reason === 'timeout' && child instanceof WindowsChild && !child.endFirst()) {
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
  readonly child: IOwnedChild
  readonly exited: Promise<unknown>
  readonly streamsClosed: Promise<void>
}

// Ends the group the leader leads, whether the leader still runs or has exited and left members behind: SIGTERM, then
// SIGKILL after the grace. Resolves once the leader has exited, the group is gone and the pipes have closed, and every
// wait is bounded by the grace: it fails when the leader or a group member survives SIGKILL, and a pipe still held open
// past the grace by a process that left the group is destroyed.
// On Windows the group's own child ends its tree, so the end joins any stop already made through terminateGroup instead
// of looking the tree up by a pid.
const endGroup = async (leader: IGroupLeader, killGraceMs: number): Promise<void> => {
  const { child } = leader
  let isGone = child.pid === undefined

  if (child instanceof WindowsChild) {
    isGone = await child.endTree()
  } else if (child.pid !== undefined) {
    await terminateGroup(child.pid, killGraceMs, () => {
      isGone = true
    })
  }

  await confirmGroupEnded(leader, isGone, killGraceMs)
}

// SIGTERM, then SIGKILL for whatever is still in the group once the grace has passed, or at once after skipKillGrace.
// Calls onGone once the group is observed gone: a signal or an existence check found no process with that group id
// (ESRCH). The id is only a number: from that observation on, it can name another group, so the caller must not signal
// it again. onGone runs synchronously at the observation, before anything else does (a signal listener later in the
// same dispatch, the host's exit), so a caller with other paths that signal the group retires them in it, not after
// this promise settles.
// Windows: pid names a tree this process started (spawnGroup, launchGated); its Job is terminated at once and onGone
// runs once the Job holds no process, within the grace the tree was started with. A tree already being ended is joined:
// onGone runs when that end proves the tree gone, at once when it already has. Any other pid is a ToolError: a pid
// names no Job.
export const terminateGroup = async (pid: number, killGraceMs: number, onGone: () => void): Promise<void> => {
  if (isWindows) {
    return terminateWindowsTree(pid, onGone)
  }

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
      `The process ${child.spawnfile} (pid ${child.pid}) did not exit after ${isWindows ? 'its Job was terminated' : 'SIGTERM and SIGKILL'}.`,
      'INTERNAL_ERROR'
    )
  }

  if (!isGone) {
    throw new ToolError(
      child instanceof WindowsChild
        ? `The Job of process ${child.pid} was not proven empty after it was terminated: ${child.endProblem ?? 'unknown'}.`
        : `Process group ${child.pid} still has members after SIGKILL.`,
      'INTERNAL_ERROR'
    )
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

const startWindowsTree = ({
  program,
  args,
  cwd,
  env,
  stdio,
  killGraceMs,
}: Omit<IGroupSpawn, 'timeoutMs'>): IOwnedChild => {
  let child: WindowsChild

  try {
    const launchEnv = launchEnvironment(env)

    child = launchWindows(
      { program: resolveProgram(program, launchEnv, cwd), args, cwd, env: launchEnv, stdio: windowsSlots(stdio) },
      { pollMs: GROUP_POLL_MS, graceMs: killGraceMs }
    )
  } catch (error) {
    return failedChild(program, error)
  }

  try {
    child.resume()
  } catch (error) {
    // The program never ran: its tree is ended, and the failure is the start's.
    const ended = child
    ended.on('error', (watchError: unknown) => logger.warn(errorMessage(watchError)))
    void ended.endTree().then((isGone) => {
      if (!isGone) {
        logger.warn(`The tree of ${program} (pid ${ended.pid}) that could not be resumed was not proven gone.`)
      }
    })

    return failedChild(program, error)
  }

  return child
}

const terminateWindowsTree = async (pid: number, onGone: () => void): Promise<void> => {
  const tree = ownedTree(pid)

  if (tree === undefined) {
    throw new ToolError(
      `No process tree this process started has the pid ${pid}; on Windows only such a tree can be ended as a group.`,
      'INTERNAL_ERROR'
    )
  }

  await tree.endTree(onGone)
}

// The three standard streams as Windows carries them; Node's other stdio forms (an IPC channel, a stream object, extra
// descriptors) have no owned-tree form there.
const windowsSlots = (stdio: StdioOptions): [StdioSlot, StdioSlot, StdioSlot] => {
  const entries = typeof stdio === 'string' ? [stdio, stdio, stdio] : stdio

  if (entries.length > 3) {
    throw new ToolError('On Windows an owned process tree carries only the three standard streams.', 'VALIDATION_ERROR')
  }

  const slot = (index: number): StdioSlot => {
    const entry = entries[index]

    if (entry === undefined || entry === null) {
      return 'pipe'
    }

    if (entry === 'pipe' || entry === 'ignore' || entry === 'inherit' || typeof entry === 'number') {
      return entry
    }

    throw new ToolError(
      `On Windows an owned process tree cannot take the stdio entry ${String(entry)}.`,
      'VALIDATION_ERROR'
    )
  }

  return [slot(0), slot(1), slot(2)]
}

// A program that did not start: no pid, no streams, and the reason as its error event, as a ChildProcess reports a
// spawn failure.
const failedChild = (program: string, error: unknown): IOwnedChild => {
  const child = Object.assign(new EventEmitter(), {
    pid: undefined,
    spawnfile: program,
    stdin: null,
    stdout: null,
    stderr: null,
    exitCode: null,
    signalCode: null,
    kill: () => false,
  })

  process.nextTick(() => child.emit('error', error))

  return child
}
