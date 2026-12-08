import { chmod, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter } from 'node:path'

import { ToolError } from './errors.js'
import { KILL_GRACE_MS, spawnGroup } from './process-group.js'
import { BROWSER_COMMAND, type IAttemptContext } from './sign-in.js'

// A sign-in an external CLI performs (aws sso login), as an attempt's acquire step. The CLI runs with a fixed argv and
// opens the browser through a private opener script of the attempt, named by BROWSER, which tells the attempt on the
// CLI's stdout whether the browser opened. The CLI's process group belongs to the attempt: a cancel, or the server
// shutting down, ends it and waits until it is gone. What the CLI prints is never kept or shown, since it can carry its
// device code or URL.

const OPENED = 'mcp-kit-browser-opened'
const FAILED = 'mcp-kit-browser-failed'
// The opener runs as the CLI's BROWSER program, so it needs execute permission: the user's only.
const OPENER_MODE = 0o700
// setTimeout's largest delay (2^31 - 1 ms, Node's documented maximum). The attempt has no kit deadline, so the CLI runs
// until the attempt is cancelled, its own expiry ends it, or the server stops.
const NO_DEADLINE_MS = 2 ** 31 - 1

export interface ISignInCliOptions {
  readonly command: string
  readonly args: readonly string[]
  // The child's whole environment; BROWSER is set on top of it.
  readonly env: NodeJS.ProcessEnv
  // The command as the human knows it, for example "aws sso login".
  readonly label: string
  // What the human approves in the browser once it opened.
  readonly approve: string
}

export const runSignInCli = async (
  ctx: IAttemptContext,
  { command, args, env, label, approve }: ISignInCliOptions
): Promise<void> => {
  const opener = ctx.attemptFile('opener')

  // Python's webbrowser, which the AWS CLI uses, reads BROWSER as programs split on the path delimiter.
  if (opener.includes(delimiter)) {
    throw new ToolError(`The opener path ${opener} holds "${delimiter}", which BROWSER cannot name`, 'INTERNAL_ERROR')
  }

  // BROWSER is unset before the platform opener runs: xdg-open falls back to the program BROWSER names, this opener.
  const script = `#!/bin/sh\nunset BROWSER\nif ${BROWSER_COMMAND} "$1" >/dev/null 2>&1; then echo ${OPENED}; else echo ${FAILED}; fi\n`
  await writeFile(opener, script, { mode: OPENER_MODE, flag: 'wx' })
  await chmod(opener, OPENER_MODE)

  const group = spawnGroup(
    {
      program: command,
      args,
      cwd: homedir(),
      env: { ...env, BROWSER: opener },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeoutMs: NO_DEADLINE_MS,
      killGraceMs: KILL_GRACE_MS,
    },
    ctx.signal
  )

  let partial = ''
  let hasBrowserFailed = false

  group.child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (partial + chunk).split('\n')
    partial = lines.pop() ?? ''

    if (lines.includes(OPENED)) {
      ctx.pending(approve)
    }

    if (lines.includes(FAILED)) {
      hasBrowserFailed = true
      group.stop('release')
    }
  })

  const exit = await group.closed

  if (exit.stopReason === 'abort') {
    throw new ToolError(`${label} was cancelled.`, 'ABORTED')
  }

  if (hasBrowserFailed) {
    throw new ToolError(`${label} needs a desktop browser on this machine; none could be opened.`, 'INTERNAL_ERROR')
  }

  if (exit.code !== 0) {
    throw new ToolError(`${label} ended with ${exit.code ?? exit.signalName}; nothing was signed in.`, 'AUTH_INVALID')
  }
}
