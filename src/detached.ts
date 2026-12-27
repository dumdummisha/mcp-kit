// Starting a program meant to outlive the process that starts it, such as a background service: it belongs to no tree
// the starter owns. POSIX: Node's detached spawn (a process group of its own, unreferenced). Windows: it leaves the
// starter's Jobs as far as they allow breakaway; a Job that allows none keeps it, the kit's own included, so a program
// started from inside a tree the kit owns ends with that tree (windows-launch.ts, launchDetachedWindows).
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { type Writable } from 'node:stream'

import { ToolError } from './errors.js'
import { KILL_GRACE_MS } from './process-group.js'
import { inspectProcess, type IProcessIdentity, type ProcessInspection } from './process-identity.js'
import { HEADLESS_SPAWN, launchEnvironment, resolveProgram } from './program.js'
import { launchDetachedWindows, MAX_FD } from './windows-launch.js'

export interface IDetachedLaunch {
  readonly program: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  // stdin: a pipe the caller writes and ends, ignored, or a descriptor; stdout and stderr: ignored or a descriptor (a
  // pipe would break once the starter is gone). A descriptor must not be a pipe of a tree the program leaves (the
  // starter's own 1 and 2 can be one): the program would hold that tree's pipe open after the tree ended.
  readonly stdio: readonly ['pipe' | 'ignore' | number, 'ignore' | number, 'ignore' | number]
}

export interface IDetachedProcess {
  // Read before the caller proceeds; on Windows from the handle its creation returned.
  readonly identity: IProcessIdentity
  // The program's stdin when it is a pipe, else null.
  readonly stdin: Writable | null
  // Windows: whether the program was in some Job when the start looked, just after creating it, for the caller to log.
  // An observation at that moment, not its cause: a Job that allowed no breakaway keeps it in one (the Job of a tree the
  // kit owns among them), and so would a Job the running program had joined by then. POSIX has no Jobs: false.
  readonly isInJob: boolean
}

const isWindows = process.platform === 'win32'

// Starts the program detached and reads its identity. Rejects with the spawn error when it cannot start. A program whose
// identity cannot be read is ended and the start rejects, since no caller could judge it later. A stdio that is not
// three slots of the kinds IDetachedLaunch names is refused before anything is opened or started.
export const startDetached = async ({ program, args, cwd, env, stdio }: IDetachedLaunch): Promise<IDetachedProcess> => {
  assertDetachedStdio(stdio)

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

  // Read at the spawn handoff, before this process's event loop turns again: until it does, Node cannot reap the child,
  // so the pid still names it, running or exited, and no other process can have taken it.
  try {
    return { identity: spawnedIdentity(program, inspectProcess(pid)), stdin: child.stdin, isInJob: false }
  } catch (error) {
    child.kill('SIGKILL')
    throw error
  }
}

const SLOT_NAMES = ['stdin', 'stdout', 'stderr'] as const

// The type allows only these, but a JavaScript caller is not held to it, and Node makes a pipe of slot 0, 1 or 2 when it
// is missing or a negative number (Node 24, lib/internal/child_process.js, getValidStdio): an output pipe would be
// opened with no reader handed back, and a slot past the third would be inherited by the program. Each slot is read by
// its index, so a hole is checked too, and a descriptor is a C int (MAX_FD), as the Windows launch takes it. The
// message names the slot, never the value.
const assertDetachedStdio = (stdio: unknown): void => {
  if (!Array.isArray(stdio) || stdio.length !== 3) {
    throw new ToolError(
      'A detached start takes exactly three stdio slots: stdin, stdout and stderr.',
      'VALIDATION_ERROR'
    )
  }

  for (const [index, name] of SLOT_NAMES.entries()) {
    const slot: unknown = stdio[index]
    const isDescriptor = typeof slot === 'number' && Number.isInteger(slot) && slot >= 0 && slot <= MAX_FD

    if (slot !== 'ignore' && !isDescriptor && !(index === 0 && slot === 'pipe')) {
      throw new ToolError(
        `The ${name} slot of a detached start takes ${index === 0 ? "'pipe', " : ''}'ignore' or a descriptor ` +
          `from 0 to ${MAX_FD}.`,
        'VALIDATION_ERROR'
      )
    }
  }
}

// The identity a POSIX detached start hands back, from the inspection at its spawn handoff: a running process only. One
// that has exited already (absent, or a zombie not yet reaped) or cannot be read is refused.
export const spawnedIdentity = (program: string, inspection: ProcessInspection): IProcessIdentity => {
  if (inspection.kind === 'absent' || (inspection.kind === 'present' && inspection.entry.isZombie)) {
    throw new ToolError(`${program} exited before its identity could be read.`, 'INTERNAL_ERROR')
  }

  if (inspection.kind === 'unreadable' || inspection.entry.start === null) {
    const reason = inspection.kind === 'unreadable' ? inspection.reason : 'its start time could not be read'

    throw new ToolError(`The identity of ${program} could not be read: ${reason}.`, 'INTERNAL_ERROR')
  }

  return { pid: inspection.entry.pid, start: inspection.entry.start }
}
