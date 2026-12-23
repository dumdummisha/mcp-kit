// A program started so that it cannot run any of its own code until released, with its real identity known first: a
// caller registers that identity (a session's writer) and only then lets the program open the session. An aborted
// launch is never released, and its abort resolves only once the program is proven gone.
//
// POSIX: the program is exec'd by a /bin/sh gate that reads one line from stdin first; exec keeps the pid and the start
// token, so the identity read of the gate is the program's own. Windows: the program is created suspended inside a Job
// of its own and resumed on release.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { type Readable, type Writable } from 'node:stream'

import { errorMessage, ToolError } from './errors.js'
import { Logger } from './logger.js'
import {
  GROUP_POLL_MS,
  type IOwnedChild,
  KILL_GRACE_MS,
  ownWindowsTree,
  terminateGroup,
  within,
} from './process-group.js'
import { type IProcessIdentity, readProcessIdentity } from './process-identity.js'
import { HEADLESS_SPAWN, resolveProgram } from './program.js'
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
  // Its standard streams, always pipes.
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  // Lets the program run. Once; throws after abort.
  readonly release: () => void
  // Ends the program, never released. Resolves once it is proven gone (on Windows, its whole Job); a ToolError when it
  // could not be proven within the kit's kill grace.
  readonly abort: () => Promise<void>
}

// The gate: `read` takes only its own line from the pipe (a shell reads a pipe a byte at a time, so the program's input
// stays whole), and `exec` keeps the pid and the start time, so the registered identity is the program's; the
// gated-launch tests check both.
const GATE_SHELL = '/bin/sh'
const GATE_SCRIPT = 'read -r _ && exec "$0" "$@"'
const GATE_RELEASE = '\n'

const isWindows = process.platform === 'win32'

const logger = new Logger('GatedLaunch')

// Starts the program gated and reads its identity. A signal aborted before or during the launch ends what was started
// and rejects with a ToolError coded ABORTED; a program gone before its identity could be read rejects too, after the
// same cleanup.
export const launchGated = async (launch: IGatedLaunch, signal: AbortSignal): Promise<IGatedProcess> => {
  if (signal.aborted) {
    throw new ToolError('The launch was aborted before it started.', 'ABORTED')
  }

  return isWindows ? launchGatedWindows(launch, signal) : launchGatedPosix(launch, signal)
}

const launchGatedPosix = async (
  { program, args, cwd, env }: IGatedLaunch,
  signal: AbortSignal
): Promise<IGatedProcess> => {
  const child = spawn(GATE_SHELL, ['-c', GATE_SCRIPT, program, ...args], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...HEADLESS_SPAWN,
  })

  const exited = once(child, 'exit').then(() => undefined)
  exited.catch(() => undefined)
  let isAborted = false
  let isReleased = false

  const abort = async (): Promise<void> => {
    isAborted = true

    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }

    if (!(await within(exited, KILL_GRACE_MS))) {
      throw new ToolError(`The gated program (pid ${String(child.pid)}) did not exit after SIGKILL.`, 'INTERNAL_ERROR')
    }
  }

  try {
    await once(child, 'spawn')
    const identity = await readIdentity(child.pid, signal)

    return {
      identity,
      child,
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      release: () => {
        if (isAborted) {
          throw new Error('The gated program was aborted; it can no longer be released.')
        }

        if (!isReleased) {
          isReleased = true
          child.stdin.write(GATE_RELEASE)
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
  const child: WindowsChild = launchWindows(
    { program: resolveProgram(program, env), args, cwd, env, stdio: ['pipe', 'pipe', 'pipe'] },
    GROUP_POLL_MS
  )

  ownWindowsTree(child)
  let isAborted = false
  let isReleased = false
  let ending: Promise<void> | undefined

  // Ends the Job once: at an abort, or once the program has exited, so nothing it started outlives it.
  const endTree = (): Promise<void> => {
    ending ??= (async () => {
      let isGone = false
      await terminateGroup(child.pid, KILL_GRACE_MS, () => {
        isGone = true
      })

      if (!isGone) {
        throw new ToolError(
          `The Job of the gated program (pid ${child.pid}) still has members after it was terminated.`,
          'INTERNAL_ERROR'
        )
      }
    })()

    return ending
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
    throw new ToolError('The launch was aborted before the program was released.', 'ABORTED')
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

      if (!isReleased) {
        isReleased = true

        if (!child.resume()) {
          throw new Error(`The gated program (pid ${child.pid}) could not be resumed.`)
        }
      }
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
