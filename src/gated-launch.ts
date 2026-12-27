// A program started so that it cannot run any of its own code until released, with its real identity known first: a
// caller registers that identity (a session's writer) and only then lets the program open the session. An aborted
// launch is never released, and its abort resolves only once the program is proven gone.
//
// POSIX: the program is exec'd by a /bin/sh gate that first reads one line from descriptor 3, a pipe only the kit
// writes; exec keeps the pid and the start token, so the identity read of the gate is the program's own. Windows: the
// program is created suspended inside a Job of its own and resumed on release.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { type Readable, type Writable } from 'node:stream'

import { errorMessage, ToolError } from './errors.js'
import { Logger } from './logger.js'
import { confirmGroupEnded, GROUP_POLL_MS, type IOwnedChild, KILL_GRACE_MS, within } from './process-group.js'
import { type IProcessIdentity, readProcessIdentity } from './process-identity.js'
import { HEADLESS_SPAWN, launchEnvironment, resolveProgram } from './program.js'
import { launchWindows, type WindowsChild } from './windows-launch.js'

export interface IGatedLaunch {
  readonly program: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
}

export interface IGatedProcess {
  // The program's own identity, read before it could run: the identity a later reader judges.
  readonly identity: IProcessIdentity
  // The program: its exit events, pid and exit status. Its kill ends it (on Windows, its whole Job).
  readonly child: IOwnedChild
  // Its standard streams, always pipes. stdin is the program's alone: nothing written to it releases the program.
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  // Lets the program run. Once; throws after abort, and when the launch's signal has been aborted, which starts the
  // abort. A release that fails starts the abort too, which abort() then joins.
  readonly release: () => void
  // Ends the program, never released. Resolves once it is proven gone (on Windows, its whole Job); a ToolError when it
  // could not be proven within the kit's kill grace.
  readonly abort: () => Promise<void>
}

// The gate: `read` takes the release line from descriptor 3, a pipe only the kit writes, and `exec` closes that
// descriptor for the program, so the program's stdin is its own and no input releases it. `exec` keeps the pid and the
// start time, so the registered identity is the program's; the gated-launch tests check all three.
const GATE_SHELL = '/bin/sh'
const GATE_SCRIPT = 'read -r _ <&3 && exec "$0" "$@" 3<&-'
const GATE_RELEASE = '\n'
const RELEASE_FD = 3

const isWindows = process.platform === 'win32'

const logger = new Logger('GatedLaunch')

// Starts the program gated and reads its identity. A signal aborted before or during the launch ends what was started
// and rejects with a ToolError coded ABORTED; a program gone before its identity could be read rejects too, after the
// same cleanup. The signal covers the launch until this settles: from then on the caller owns the gate, and on a
// cancellation (or a failure of its own while registering the identity) it must await abort(). release() refuses once
// the signal is aborted.
export const launchGated = async (launch: IGatedLaunch, signal: AbortSignal): Promise<IGatedProcess> => {
  if (signal.aborted) {
    throw new ToolError('The launch was aborted before it started.', 'ABORTED')
  }

  return isWindows ? launchGatedWindows(launch, signal) : launchGatedPosix(launch, signal)
}

const abortedRelease = (): ToolError =>
  new ToolError('The launch was aborted before the program was released.', 'ABORTED')

const launchGatedPosix = async (
  { program, args, cwd, env }: IGatedLaunch,
  signal: AbortSignal
): Promise<IGatedProcess> => {
  const child = spawn(GATE_SHELL, ['-c', GATE_SCRIPT, program, ...args], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    ...HEADLESS_SPAWN,
  })

  // Observed before anything else is touched: a spawn that fails (EMFILE, ENFILE) fills in no stdio and reports its
  // error on the next tick, which these take; the launch then rejects with that error, and there is no process to end.
  const exited = once(child, 'exit').then(() => undefined)
  exited.catch(() => undefined)
  await once(child, 'spawn')
  let aborting: Promise<void> | undefined
  let isReleased = false

  // Ends the gate once, however many callers ask: one SIGKILL, then a wait for its exit within the grace.
  const abort = (): Promise<void> => {
    aborting ??= (async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
      }

      if (!(await within(exited, KILL_GRACE_MS))) {
        throw new ToolError(
          `The gated program (pid ${String(child.pid)}) did not exit after SIGKILL.`,
          'INTERNAL_ERROR'
        )
      }
    })()

    return aborting
  }

  try {
    const gate = child.stdio[RELEASE_FD] as Writable | null | undefined

    if (gate === null || gate === undefined) {
      throw new Error('The gate was started without its release pipe.')
    }

    // The shell ends without running the program when the gate closes unreleased; its exit reports that.
    gate.on('error', () => undefined)
    const identity = await readIdentity(child.pid, signal)

    if (signal.aborted) {
      throw abortedRelease()
    }

    return {
      identity,
      child,
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      release: () => {
        if (aborting !== undefined) {
          throw new Error('The gated program was aborted; it can no longer be released.')
        }

        if (signal.aborted) {
          abort().catch((error: unknown) => logger.warn(errorMessage(error)))
          throw abortedRelease()
        }

        if (!isReleased) {
          isReleased = true
          gate.end(GATE_RELEASE)
        }
      },
      abort,
    }
  } catch (error) {
    await abort()
    throw error
  }
}

const launchGatedWindows = async (
  { program, args, cwd, env }: IGatedLaunch,
  signal: AbortSignal
): Promise<IGatedProcess> => {
  const launchEnv = launchEnvironment(env)

  const child: WindowsChild = launchWindows(
    { program: resolveProgram(program, launchEnv, cwd), args, cwd, env: launchEnv, stdio: ['pipe', 'pipe', 'pipe'] },
    { pollMs: GROUP_POLL_MS, graceMs: KILL_GRACE_MS }
  )

  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  const streamsClosed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  // A failure to observe the program ends its tree and is reported here; abort() then fails on the missing exit.
  child.on('error', (error: unknown) => logger.warn(errorMessage(error)))
  let isAborted = false
  let isReleased = false
  let ending: Promise<void> | undefined

  // Ends the Job once: at an abort, or once the program has exited, so no member of its Job outlives it (a program it
  // started through startDetached can outlive the Job, and is tracked by its own identity); then waits, within the
  // grace, for the exit to be recorded and the pipes to close, and destroys a pipe a process outside the tree held.
  // The join is published before the tree's end starts, so anything that end leads back here joins it.
  const endTree = (): Promise<void> => {
    if (ending !== undefined) {
      return ending
    }

    let settle = (_ended: Promise<void>): void => undefined

    const joined = new Promise<void>((resolve) => {
      settle = resolve
    })

    ending = joined
    settle(child.endTree().then((isGone) => confirmGroupEnded({ child, exited, streamsClosed }, isGone, KILL_GRACE_MS)))

    return joined
  }

  const abort = (): Promise<void> => {
    isAborted = true

    return endTree()
  }

  child.once('exit', () => {
    endTree().catch((error: unknown) => logger.warn(errorMessage(error)))
  })

  const { stdin, stdout, stderr } = child

  if (stdin === null || stdout === null || stderr === null) {
    await abort()
    throw new Error('The gated program was started without its three pipes.')
  }

  // The identity comes from the creation time read at the launch; an abort that arrived meanwhile wins.
  if (signal.aborted) {
    await abort()
    throw abortedRelease()
  }

  return {
    identity: { pid: child.pid, start: child.start },
    child,
    stdin,
    stdout,
    stderr,
    release: () => {
      if (isAborted) {
        throw new Error('The gated program was aborted; it can no longer be released.')
      }

      if (signal.aborted) {
        abort().catch((error: unknown) => logger.warn(errorMessage(error)))
        throw abortedRelease()
      }

      if (isReleased) {
        return
      }

      try {
        child.resume()
      } catch (error) {
        abort().catch((abortError: unknown) => logger.warn(errorMessage(abortError)))
        throw error
      }

      isReleased = true
    },
    abort,
  }
}

const readIdentity = async (pid: number | undefined, signal: AbortSignal): Promise<IProcessIdentity> => {
  const identity =
    pid === undefined
      ? null
      : await readProcessIdentity(pid, signal).catch((error: unknown) => {
          if (signal.aborted) {
            throw new ToolError('The launch was aborted while the identity was read.', 'ABORTED', { cause: error })
          }

          throw error
        })

  if (identity === null) {
    throw new ToolError('The gated program exited before its identity could be read.', 'INTERNAL_ERROR')
  }

  return identity
}
