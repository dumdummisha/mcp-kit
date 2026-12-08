import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { z } from 'zod'
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { createSignIn, type ISignIn, type NoTarget } from '../src/sign-in.js'
import { runSignInCli } from '../src/sign-in-cli.js'
import { isProcessRunning } from '../src/testing/process-fixture.js'

const { home } = vi.hoisted(() => ({ home: { path: '' } }))

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()

  return { ...os, homedir: () => home.path }
})

home.path = await mkdtemp(join(tmpdir(), 'mcp-kit-sign-in-cli-'))

afterAll(() => rm(home.path, { recursive: true, force: true }))

const UNCANCELLED = new AbortController().signal

// A CLI that records its pid and argv, prints a device code, opens the browser through BROWSER and exits with the
// status the test writes into its FIFO.
const FAKE_CLI = `#!/bin/sh
printf '%s\\n' "$$" > "$WORK/pid"
printf '%s\\n' "$@" > "$WORK/argv"
echo "Your code is SECRET-CODE"
"$BROWSER" "https://device.example/authorize?user_code=SECRET-CODE"
read answer < "$WORK/fifo"
exit "$answer"
`

// The platform opener the attempt's opener runs, found first on PATH: it records the URL and exits with OPEN_EXIT.
const FAKE_OPEN = `#!/bin/sh
printf '%s\\n' "$1" > "$WORK/opened"
exit "\${OPEN_EXIT:-0}"
`

let serverCount = 0

const cliSignIn = async (openExit = '0'): Promise<{ signIn: ISignIn<NoTarget, string>; work: string }> => {
  serverCount += 1
  const work = join(home.path, `work-${serverCount}`)
  await mkdir(join(work, 'bin'), { recursive: true })
  await writeFile(join(work, 'cli'), FAKE_CLI, { mode: 0o700 })

  for (const opener of ['open', 'xdg-open']) {
    await writeFile(join(work, 'bin', opener), FAKE_OPEN, { mode: 0o700 })
  }

  execFileSync('mkfifo', [join(work, 'fifo')])

  const signIn = createSignIn<NoTarget, string>({
    serverInfo: { name: `kit-cli-${serverCount}`, version: '0.0.0' },
    prefix: 'aws_session',
    label: 'AWS SSO sign-in',
    schema: z.string(),
    slot: () => 'portal',
    acquire: async (_target, ctx) => {
      await runSignInCli(ctx, {
        command: join(work, 'cli'),
        args: ['sso', 'login', '--sso-session', 'portal one'],
        env: { PATH: `${join(work, 'bin')}:/usr/bin:/bin`, WORK: work, OPEN_EXIT: openExit },
        label: 'fake-cli login',
        approve: 'Approve the device in the browser.',
      })

      return 'approved'
    },
    verify: () => Promise.resolve('dev-profile'),
    check: () => Promise.resolve(null),
  })

  onTestFinished(() => signIn.close())

  return { signIn, work }
}

const untilSettled = async (signIn: ISignIn<NoTarget, string>, attemptId: string) => {
  let status = await signIn.status({}, attemptId, UNCANCELLED)

  while (status.attempt?.phase === 'pending') {
    await new Promise((resolve) => setImmediate(resolve))
    status = await signIn.status({}, attemptId, UNCANCELLED)
  }

  return status.attempt
}

describe('[sign-in-cli] runSignInCli', () => {
  it('should run the fixed argv, say pending once the browser opened, and sign in when the CLI succeeds', async () => {
    // Arrange
    const { signIn, work } = await cliSignIn()

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)
    await writeFile(join(work, 'fifo'), '0\n')
    const ended = await untilSettled(signIn, attempt?.attemptId ?? '')

    // Assert
    expect(attempt).toMatchObject({ phase: 'pending', approve: 'Approve the device in the browser.' })
    expect(ended).toMatchObject({ phase: 'signed_in', identity: 'dev-profile' })
    expect(await readFile(join(work, 'argv'), 'utf8')).toBe('sso\nlogin\n--sso-session\nportal one\n')
    expect(await readFile(join(work, 'opened'), 'utf8')).toBe(
      'https://device.example/authorize?user_code=SECRET-CODE\n'
    )
  })

  it('should end the CLI and remove its opener when the attempt is cancelled', async () => {
    // Arrange
    const { signIn, work } = await cliSignIn()
    const { attempt } = await signIn.start({}, UNCANCELLED)
    const pid = Number(await readFile(join(work, 'pid'), 'utf8'))
    const opener = join(home.path, `.kit-cli-${serverCount}`, 'sign-in', `opener-portal-${attempt?.attemptId}`)
    const hadOpener = existsSync(opener)

    // Act
    const cancelled = await signIn.cancel(attempt?.attemptId ?? '', UNCANCELLED)

    // Assert
    expect(cancelled.phase).toBe('cancelled')
    expect({ hadOpener, hasOpener: existsSync(opener), isRunning: isProcessRunning(pid) }).toStrictEqual({
      hadOpener: true,
      hasOpener: false,
      isRunning: false,
    })
  })

  it('should end as refused, showing nothing the CLI printed, when it exits with a failure', async () => {
    // Arrange
    const { signIn, work } = await cliSignIn()
    const { attempt } = await signIn.start({}, UNCANCELLED)

    // Act
    await writeFile(join(work, 'fifo'), '3\n')
    const ended = await untilSettled(signIn, attempt?.attemptId ?? '')

    // Assert
    expect(ended).toMatchObject({ phase: 'refused', outcome: 'fake-cli login ended with 3; nothing was signed in.' })
  })

  it('should fail, naming the missing browser, when the opener cannot open one', async () => {
    // Arrange
    const { signIn } = await cliSignIn('1')

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)

    // Assert
    expect(attempt).toMatchObject({
      phase: 'failed',
      outcome: 'fake-cli login needs a desktop browser on this machine; none could be opened.',
    })
  })
})
