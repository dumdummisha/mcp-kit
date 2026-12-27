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
// The CLI runs under a guard script that leads its process group and holds a pipe from the owner process. The guard
// starts the CLI only once the owner writes a line on that pipe, which it does after the attempt has durably recorded
// the group; a pipe that ends first (the owner died) ends the guard with the CLI never started. A cancel or a shutdown
// stops the group, and the attempt ends once the group is gone or its teardown failure is recorded. When the owner
// process dies, however it dies (SIGKILL included), the pipe closes and the guard kills the whole group on its own
// schedule; a cancel returns, and a new attempt of the claim starts, only once the operating system says that recorded
// group is gone, or, for a cancel, with the failure of an attempt that had already failed. A success establishes that
// the CLI no longer runs (a group that outlived SIGKILL is reported, and blocks new attempts). It does not establish
// what the CLI left in its own cache: a CLI stopped mid-write can leave it partial or unreadable, and the kit neither
// checks nor restores it. What the CLI prints is never kept or shown, since it can carry its device code or URL.

const OPENED = 'mcp-kit-browser-opened'
const FAILED = 'mcp-kit-browser-failed'
// The opener runs as the CLI's BROWSER program, so it needs execute permission: the user's only.
const OPENER_MODE = 0o700
// The owner's pipe moves to fd 3, since a non-interactive shell gives a background job /dev/null for stdin (POSIX). The
// guard waits for the owner's go line, exiting at the pipe's end before it; then the CLI runs in the background without
// the pipe, a watcher holding no other pipe of the owner's kills the whole group once the pipe reaches its end, and the
// CLI's own status is the guard's. A stop's SIGTERM leaves the guard's leader and watcher in place for the grace: the
// leader catches it (a caught signal is reset when the CLI starts, so the CLI gets SIGTERM as usual) and keeps waiting
// for the CLI, so its pipe stays open, and the watcher ignores it (its cat inherits that), so only SIGKILL or the
// owner's death ends them.
const GUARD = [
  'exec 3<&0',
  "trap ':' TERM",
  'read -r go <&3 || exit 0',
  '"$@" 3<&- &',
  'cli=$!',
  "(trap '' TERM; cat <&3; kill -KILL 0) >/dev/null 2>&1 &",
  'while :; do wait "$cli"; status=$?; kill -0 "$cli" 2>/dev/null || exit "$status"; done',
  '',
].join('\n')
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
  // The guard waits for `command` alone: a wrapper that hands the work to a child must exec the CLI, or the guard can
  // end, and kill that child, before the grace is over.
  readonly killGraceMs: number
}

export const runSignInCli = async (
  ctx: IAttemptContext,
  { command, args, env, label, approve, killGraceMs }: ISignInCliOptions
): Promise<void> => {
  // The guard is a POSIX shell script and the opener a #!/bin/sh program the CLI runs through BROWSER; Windows has
  // neither, so a CLI sign-in is refused there before anything starts.
  if (process.platform === 'win32') {
    throw new PublicToolError(
      `${label} cannot sign in on Windows: CLI sign-ins run on macOS and Linux only.`,
      'INTERNAL_ERROR'
    )
  }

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
      // stdin is the owner's pipe: one go line once the group is recorded, and its end is the owner's death.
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

  // The opening stage: it ends when the browser opened and that is recorded, when its bound passes, or when the group
  // closes. A publication still waiting for the state then announces nothing, so no stopped CLI is reported pending.
  // The bound is on opening the browser; recording how the attempt ended takes what the state takes.
  const stage = new AbortController()

  // Only opening the browser, and recording that it opened, is bounded; how long the human takes to approve is not.
  const opening = setTimeout(() => {
    stage.abort()
    fail(
      new PublicToolError(`${label} did not open the browser within ${BROWSER_OPEN_TIMEOUT_MS / 1000} s.`, 'TIMEOUT')
    )
  }, BROWSER_OPEN_TIMEOUT_MS)

  const { pid } = group.child
  // A write to a guard that already ended finds the pipe closed; the group's own end reports that.
  group.child.stdin?.on('error', () => undefined)

  // The CLI starts only once its group is durably recorded on the live attempt, so whenever it may run, a cancel and a
  // new attempt see the group. A refused or failed record starts nothing.
  const recorded =
    pid === undefined
      ? Promise.resolve()
      : ctx.recordProcessGroup(pid).then(
          () => void group.child.stdin?.write('go\n'),
          () => {
            fail(
              new PublicToolError(`${label} could not record its process group, so it did not start.`, 'INTERNAL_ERROR')
            )
          }
        )

  group.child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (partial + chunk).split('\n')
    partial = (lines.pop() ?? '').slice(0, MAX_MARKER_LENGTH + 1)

    if (lines.includes(OPENED) && publishing === null) {
      publishing = recorded
        .then(() => (failure === null ? ctx.pending(approve, stage.signal) : undefined))
        .then(
          () => clearTimeout(opening),
          () => {
            clearTimeout(opening)

            // Ended by the bound or the CLI's exit, whose own outcome stands; any other failure is the recording's.
            if (!stage.signal.aborted) {
              fail(
                new PublicToolError(
                  `${label} opened the browser, but the attempt could not record it.`,
                  'INTERNAL_ERROR'
                )
              )
            }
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
      throw error instanceof ToolError
        ? new AttemptTeardownError(
            `${label} did not stop: ${error.message} Its process group was not confirmed gone, and no new sign-in ` +
              'of it starts while that group exists.'
          )
        : error
    })
    .finally(() => {
      clearTimeout(opening)
      stage.abort()
    })

  await recorded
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
