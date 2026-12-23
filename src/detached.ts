// Starting a program meant to outlive the process that starts it, such as a run host or a workflow engine: it belongs
// to no tree the starter owns. POSIX: today's detached spawn (a process group of its own, unreferenced). Windows: it
// leaves the starter's Jobs as far as they allow breakaway, the kit's own included; a Job above them that allows none
// keeps it (windows-launch.ts, launchDetachedWindows).
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { type Writable } from 'node:stream'

import { ToolError } from './errors.js'
import { KILL_GRACE_MS } from './process-group.js'
import { type IProcessIdentity, readProcessIdentity } from './process-identity.js'
import { HEADLESS_SPAWN, launchEnvironment, resolveProgram } from './program.js'
import { launchDetachedWindows } from './windows-launch.js'

export interface IDetachedLaunch {
  readonly program: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  // stdin: a pipe the caller writes and ends, ignored, or a descriptor; stdout and stderr: ignored or a descriptor (a
  // pipe would break once the starter is gone).
  readonly stdio: readonly ['pipe' | 'ignore' | number, 'ignore' | number, 'ignore' | number]
}

export interface IDetachedProcess {
  // Read before the caller proceeds; on Windows from the handle its creation returned.
  readonly identity: IProcessIdentity
  // The program's stdin when it is a pipe, else null.
  readonly stdin: Writable | null
  // Windows: whether the program is in a Job, one that allowed no breakaway, for the caller to log. POSIX has no Jobs:
  // false.
  readonly isInJob: boolean
}

const isWindows = process.platform === 'win32'

// Starts the program detached and reads its identity. Rejects with the spawn error when it cannot start. A program whose
// identity cannot be read is ended and the start rejects, since no caller could judge it later.
export const startDetached = async ({ program, args, cwd, env, stdio }: IDetachedLaunch): Promise<IDetachedProcess> => {
  if (isWindows) {
    const launchEnv = launchEnvironment(env)

    return launchDetachedWindows(
      { program: resolveProgram(program, launchEnv, cwd), args, cwd, env: launchEnv, stdio },
      KILL_GRACE_MS
    )
  }

  const child = spawn(program, args, { cwd, env, stdio: [...stdio], detached: true, ...HEADLESS_SPAWN })
  child.unref()
  await once(child, 'spawn')
  // Nothing signals the child from here on; a later error event would otherwise end this process.
  child.on('error', () => undefined)

  const { pid } = child
  if (pid === undefined) {
    throw new ToolError(`${program} started without a pid.`, 'INTERNAL_ERROR')
  }

  const identity = await readProcessIdentity(pid).catch((error: unknown) => {
    child.kill('SIGKILL')
    throw error
  })

  if (identity === null) {
    throw new ToolError(`${program} exited before its identity could be read.`, 'INTERNAL_ERROR')
  }

  return { identity, stdin: child.stdin, isInJob: false }
}
