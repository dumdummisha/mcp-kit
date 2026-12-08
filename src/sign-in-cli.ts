import { chmod, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter } from 'node:path'

import { PublicToolError } from './errors.js'
import { spawnGroup } from './process-group.js'
import { ToolError } from './errors.js'
import { AttemptTeardownError, BROWSER_COMMAND, BROWSER_OPEN_TIMEOUT_MS, type IAttemptContext } from './sign-in.js'

// A sign-in an external CLI performs (aws sso login), as an attempt's acquire step. The CLI runs with a fixed argv and
// opens the browser through a private opener script of the attempt, named by BROWSER, which tells the attempt on the
// CLI's stdout whether the browser opened. The CLI's URL reaches the opener and the platform opener as an argument:
// accepted for a flow whose URL carries a state and a PKCE challenge (the AWS CLI's), not a bearer secret or device code.
//
// The CLI runs under a guard script that leads its process group and holds a pipe from the owner process. A cancel or a
// shutdown stops the group, and the attempt ends only once the group is gone or its teardown failure is recorded. When
// the owner process dies, however it dies (SIGKILL included), the pipe closes and the guard kills the whole group: that
// happens right after the operating system releases the owner's claim, so a new attempt can begin a moment before the
// old CLI is gone. The kit does not fence the CLI's own cache (it takes no lock of ours), and a write the CLI made before
// it was stopped stays. What the CLI prints is never kept or shown, since it can carry its device code or URL.

const OPENED = 'mcp-kit-browser-opened'
const FAILED = 'mcp-kit-browser-failed'
// The opener runs as the CLI's BROWSER program, so it needs execute permission: the user's only.
const OPENER_MODE = 0o700
// The owner's pipe moves to fd 3, since a non-interactive shell gives a background job /dev/null for stdin (POSIX); the
// CLI runs in the background without it, a watcher holding no other pipe of the owner's kills the whole group once the
// pipe reaches its end, and the CLI's own status is the guard's.
const GUARD = 'exec 3<&0\n"$@" 3<&- &\ncli=$!\n(cat <&3; kill -KILL 0) >/dev/null 2>&1 &\nwait "$cli"\n'
// A marker line is at most the longer marker; a longer line is no marker, so no more of it is kept.
const MAX_MARKER_LENGTH = Math.max(OPENED.length, FAILED.length)

export interface ISignInCliOptions {
  readonly command: string
  readonly args: readonly string[]
  // The child's whole environment; BROWSER is set on top of it.
  readonly env: NodeJS.ProcessEnv
  // The command as the human knows it, for example "aws sso login".
  readonly label: string
  // What the human approves in the browser once it opened (public text).
  readonly approve: string
  // How long the CLI gets after SIGTERM on a cancel before SIGKILL, from what the CLI needs to leave its cache whole.
  readonly killGraceMs: number
}

export const runSignInCli = async (
  ctx: IAttemptContext,
  { command, args, env, label, approve, killGraceMs }: ISignInCliOptions
): Promise<void> => {
  const opener = ctx.attemptFile('opener')

  // Python's webbrowser, which the AWS CLI uses, reads BROWSER as programs split on the path delimiter.
  if (opener.includes(delimiter)) {
    throw new PublicToolError(
      `The opener path ${opener} holds "${delimiter}", which BROWSER cannot name`,
      'INTERNAL_ERROR'
    )
  }

  // BROWSER is unset before the platform opener runs: xdg-open falls back to the program BROWSER names, this opener.
  const script = `#!/bin/sh\nunset BROWSER\nif ${BROWSER_COMMAND} "$1" >/dev/null 2>&1; then echo ${OPENED}; else echo ${FAILED}; fi\n`
  await writeFile(opener, script, { mode: OPENER_MODE, flag: 'wx' })
  await chmod(opener, OPENER_MODE)

  const group = spawnGroup(
    {
      program: '/bin/sh',
      args: ['-c', GUARD, 'mcp-kit-sign-in-guard', command, ...args],
      cwd: homedir(),
      env: { ...env, BROWSER: opener },
      // stdin is the owner's pipe, never written: its end is the owner's death.
      stdio: ['pipe', 'pipe', 'ignore'],
      timeoutMs: null,
      killGraceMs,
    },
    ctx.signal
  )

  let partial = ''
  let failure: PublicToolError | null = null
  // Publishing what to approve, once the browser opened; awaited before the result, and its failure ends the CLI.
  let publishing: Promise<void> | null = null

  const fail = (error: PublicToolError): void => {
    failure ??= error
    group.stop('release')
  }

  // Only opening the browser, and recording that it opened, is bounded; how long the human takes to approve is not.
  const opening = setTimeout(
    () =>
      fail(
        new PublicToolError(`${label} did not open the browser within ${BROWSER_OPEN_TIMEOUT_MS / 1000} s.`, 'TIMEOUT')
      ),
    BROWSER_OPEN_TIMEOUT_MS
  )

  group.child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (partial + chunk).split('\n')
    partial = (lines.pop() ?? '').slice(0, MAX_MARKER_LENGTH + 1)

    if (lines.includes(OPENED) && publishing === null) {
      publishing = ctx.pending(approve).then(
        () => clearTimeout(opening),
        () => {
          clearTimeout(opening)
          fail(
            new PublicToolError(`${label} opened the browser, but the attempt could not record it.`, 'INTERNAL_ERROR')
          )
        }
      )
    }

    if (lines.includes(FAILED)) {
      clearTimeout(opening)
      fail(
        new PublicToolError(`${label} needs a desktop browser on this machine; none could be opened.`, 'INTERNAL_ERROR')
      )
    }
  })

  // A group that could not be ended is a teardown failure, which the attempt records even over a cancel.
  const exit = await group.closed
    .catch((error: unknown) => {
      throw error instanceof ToolError ? new AttemptTeardownError(`${label} did not stop: ${error.message}`) : error
    })
    .finally(() => clearTimeout(opening))

  await publishing

  if (exit.stopReason === 'abort') {
    throw new PublicToolError(`${label} was cancelled.`, 'ABORTED')
  }

  if (failure !== null) {
    throw failure
  }

  // A CLI's exit status does not say whether the provider refused or something else failed, so it is a failure here.
  if (exit.code !== 0) {
    throw new PublicToolError(`${label} ended with ${exit.code ?? exit.signalName}.`, 'EXTERNAL_API_ERROR')
  }
}
