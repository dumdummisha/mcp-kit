import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  BROWSER_OPEN_TIMEOUT_MS,
  createSignIn,
  type IAttemptContext,
  type ISignIn,
  NO_TARGET,
  type NoTarget,
} from '../src/sign-in.js'
import { sleep } from '../src/format.js'
import { GROUP_POLL_MS, KILL_GRACE_MS } from '../src/process-group.js'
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
const isWindows = process.platform === 'win32'

// The authorization URL of a PKCE flow, the only kind whose URL may reach the opener as an argument: a state and a
// challenge, no bearer secret or device code.
const PKCE_URL =
  'https://oidc.example/authorize?response_type=code&client_id=cli&redirect_uri=http%3A%2F%2F127.0.0.1%3A49152%2F' +
  'oauth%2Fcallback&state=state-1&code_challenge=challenge-1&code_challenge_method=S256'

// A CLI that records its pid and argv, prints output of its own, opens the browser through BROWSER (unless
// SKIP_BROWSER is set) and exits with the status the test writes into its FIFO.
const FAKE_CLI = `#!/bin/sh
printf '%s\\n' "$$" > "$WORK/pid"
printf '%s\\n' "$@" > "$WORK/argv"
echo "private CLI output"
[ -n "$SKIP_BROWSER" ] || "$BROWSER" "${PKCE_URL}"
read answer < "$WORK/fifo"
exit "$answer"
`

// The platform opener the attempt's opener runs, found first on PATH: it records the URL and exits with OPEN_EXIT.
const FAKE_OPEN = `#!/bin/sh
printf '%s\\n' "$1" > "$WORK/opened"
exit "\${OPEN_EXIT:-0}"
`

// A CLI that handles SIGTERM with cleanup that takes a moment (half a second, well inside the kit's two-second grace),
// noting when it finished, as a CLI saving its cache before it exits would.
const FAKE_CLI_CLEANING_UP = `#!/bin/sh
printf '%s\\n' "$$" > "$WORK/pid"
trap 'sleep 0.5; printf x > "$WORK/cleaned"; exit 0' TERM
"$BROWSER" "${PKCE_URL}"
while :; do sleep 1; done
`

let serverCount = 0

// A sign-in whose credential the CLI keeps in its own cache: the kit stores none.
const cliSignIn = async ({ openExit = '0', skipBrowser = '', script = FAKE_CLI } = {}) => {
  serverCount += 1
  const server = `kit-cli-${serverCount}`
  const work = join(home.path, `work-${serverCount}`)
  await mkdir(join(work, 'bin'), { recursive: true })
  await writeFile(join(work, 'cli'), script, { mode: 0o700 })

  for (const opener of ['open', 'xdg-open']) {
    await writeFile(join(work, 'bin', opener), FAKE_OPEN, { mode: 0o700 })
  }

  execFileSync('mkfifo', [join(work, 'fifo')])

  const signIn = createSignIn<NoTarget, undefined>({
    serverInfo: { name: server, version: '0.0.0' },
    prefix: 'aws_session',
    label: 'AWS SSO sign-in',
    schema: null,
    targetSchema: NO_TARGET,
    targetIdentity: () => '',
    slot: () => 'portal',
    acquire: async (_target, ctx) => {
      await runSignInCli(ctx, {
        command: join(work, 'cli'),
        args: ['sso', 'login', '--sso-session', 'portal one'],
        env: { PATH: `${join(work, 'bin')}:/usr/bin:/bin`, WORK: work, OPEN_EXIT: openExit, SKIP_BROWSER: skipBrowser },
        label: 'fake-cli login',
        approve: 'Approve the device in the browser.',
        // The kit's own grace for the groups it ends; it also bounds the wait for the group to be gone after SIGKILL.
        killGraceMs: KILL_GRACE_MS,
      })

      return undefined
    },
    verify: () => Promise.resolve('dev-profile'),
    check: () => Promise.resolve(null),
  })

  onTestFinished(() => signIn.close())

  return { signIn, work, server }
}

const untilSettled = async (signIn: ISignIn<NoTarget, undefined>, attemptId: string) => {
  let status = await signIn.status({}, { attemptId }, UNCANCELLED)

  while (status.attempt?.phase === 'pending') {
    await new Promise((resolve) => setImmediate(resolve))
    status = await signIn.status({}, { attemptId }, UNCANCELLED)
  }

  return status.attempt
}

// The guard is a POSIX shell script, and the stand-ins are #!/bin/sh programs and a FIFO: on Windows runSignInCli refuses
// before it starts anything, which the describe after this one covers.
describe.skipIf(isWindows)('[sign-in-cli] runSignInCli', () => {
  it('should run the fixed argv, say pending once the browser opened, and sign in with no stored credential', async () => {
    // Arrange
    const { signIn, work } = await cliSignIn()

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)
    await writeFile(join(work, 'fifo'), '0\n')
    const ended = await untilSettled(signIn, attempt.attemptId)

    // Assert
    expect(attempt).toMatchObject({ phase: 'pending', approve: 'Approve the device in the browser.' })
    expect(ended).toMatchObject({ phase: 'signed_in', identity: 'dev-profile' })
    expect(await readFile(join(work, 'argv'), 'utf8')).toBe('sso\nlogin\n--sso-session\nportal one\n')

    expect(await readFile(join(work, 'opened'), 'utf8')).toBe(`${PKCE_URL}\n`)
  })

  it('should end the CLI and remove its opener when the attempt is cancelled', async () => {
    // Arrange
    const { signIn, work, server } = await cliSignIn()
    const { attempt } = await signIn.start({}, UNCANCELLED)
    const pid = Number(await readFile(join(work, 'pid'), 'utf8'))
    const opener = join(home.path, `.${server}`, 'sign-in', 'attempts', 'portal', `opener-${attempt.attemptId}`)
    const hadOpener = existsSync(opener)

    // Act
    const cancelled = await signIn.cancel(attempt.attemptId, UNCANCELLED)

    // Assert
    expect(cancelled.phase).toBe('cancelled')

    expect({ hadOpener, hasOpener: existsSync(opener), isRunning: isProcessRunning(pid) }).toStrictEqual({
      hadOpener: true,
      hasOpener: false,
      isRunning: false,
    })
  })

  it('should end as failed with its exit status alone, showing nothing the CLI printed, when it exits nonzero', async () => {
    // Arrange
    const { signIn, work } = await cliSignIn()
    const { attempt } = await signIn.start({}, UNCANCELLED)

    // Act
    await writeFile(join(work, 'fifo'), '3\n')
    const ended = await untilSettled(signIn, attempt.attemptId)

    // Assert
    expect(ended).toMatchObject({ phase: 'failed', outcome: 'fake-cli login ended with 3.' })
  })

  it('should fail, naming the missing browser, when the opener cannot open one', async () => {
    // Arrange
    const { signIn } = await cliSignIn({ openExit: '1' })

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)

    // Assert
    expect(attempt).toMatchObject({
      phase: 'failed',
      outcome: 'fake-cli login needs a desktop browser on this machine; none could be opened.',
    })
  })

  it('should fail, ending the CLI, when it does not open the browser within the opening bound', async () => {
    // Arrange - time runs on, and the test jumps it past the bound once the CLI runs
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    onTestFinished(() => void vi.useRealTimers())
    const { signIn, work } = await cliSignIn({ skipBrowser: '1' })
    const starting = signIn.start({}, UNCANCELLED)

    while (!existsSync(join(work, 'pid'))) {
      await new Promise((resolve) => setImmediate(resolve))
    }

    const pid = Number(await readFile(join(work, 'pid'), 'utf8'))

    // Act
    await vi.advanceTimersByTimeAsync(BROWSER_OPEN_TIMEOUT_MS)
    const { attempt } = await starting

    // Assert
    expect(attempt).toMatchObject({ phase: 'failed', outcome: 'fake-cli login did not open the browser within 180 s.' })
    expect(isProcessRunning(pid)).toBe(false)
  })

  it('should stop the CLI and fail, with no unhandled rejection, when recording that the browser opened fails', async () => {
    // Arrange - an attempt whose state cannot take the pending phase
    const { work } = await cliSignIn()
    const controller = new AbortController()
    onTestFinished(() => controller.abort())

    const ctx: IAttemptContext = {
      attemptId: 'attempt-1',
      signal: controller.signal,
      launch: () => Promise.reject(new Error('not used')),
      attemptFile: (kind) => join(work, `${kind}-attempt-1`),
      replaceClient: false,
      afterCommit: () => undefined,
      pending: () => Promise.reject(new Error('the state database is gone')),
      recordProcessGroup: () => Promise.resolve(),
    }

    // Act
    const running = runSignInCli(ctx, {
      command: join(work, 'cli'),
      args: [],
      env: { PATH: `${join(work, 'bin')}:/usr/bin:/bin`, WORK: work },
      label: 'fake-cli login',
      approve: 'Approve in the browser.',
      // The kit's own grace for the groups it ends; it also bounds the wait for the group to be gone after SIGKILL.
      killGraceMs: KILL_GRACE_MS,
    })

    // Assert
    await expect(running).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'fake-cli login opened the browser, but the attempt could not record it.',
    })

    expect(isProcessRunning(Number(await readFile(join(work, 'pid'), 'utf8')))).toBe(false)
  })

  it.for(['the CLI exits', 'the opening bound passes'] as const)(
    'should publish nothing still waiting for the state when %s',
    async (ending) => {
      // Arrange - a publication that waits for the state until its signal aborts
      if (ending === 'the opening bound passes') {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
        onTestFinished(() => void vi.useRealTimers())
      }

      const { work } = await cliSignIn()
      const controller = new AbortController()
      onTestFinished(() => controller.abort())
      let publication: AbortSignal | undefined

      const ctx: IAttemptContext = {
        attemptId: 'attempt-1',
        signal: controller.signal,
        launch: () => Promise.reject(new Error('not used')),
        attemptFile: (kind) => join(work, `${kind}-attempt-1`),
        replaceClient: false,
        afterCommit: () => undefined,
        pending: (_approve, signal) =>
          new Promise((_resolve, reject) => {
            publication = signal
            signal?.addEventListener('abort', () => reject(new Error('the write was not made')))
          }),
        recordProcessGroup: () => Promise.resolve(),
      }

      const running = runSignInCli(ctx, {
        command: join(work, 'cli'),
        args: [],
        env: { PATH: `${join(work, 'bin')}:/usr/bin:/bin`, WORK: work },
        label: 'fake-cli login',
        approve: 'Approve in the browser.',
        // The kit's own grace for the groups it ends; it also bounds the wait for the group to be gone after SIGKILL.
        killGraceMs: KILL_GRACE_MS,
      }).then(
        () => 'resolved',
        (error: unknown) => error
      )

      // The browser opened and the publication waits.
      while (publication === undefined) {
        await new Promise((resolve) => setImmediate(resolve))
      }

      // Act
      if (ending === 'the CLI exits') {
        await writeFile(join(work, 'fifo'), '0\n')
      } else {
        await vi.advanceTimersByTimeAsync(BROWSER_OPEN_TIMEOUT_MS)
      }

      const result = await running

      // Assert
      expect(publication?.aborted).toBe(true)

      expect(result).toEqual(
        ending === 'the CLI exits'
          ? 'resolved'
          : expect.objectContaining({
              code: 'TIMEOUT',
              message: 'fake-cli login did not open the browser within 180 s.',
            })
      )
    }
  )

  it('should never start the CLI when the attempt cannot record its process group', async () => {
    // Arrange - an attempt whose record of the group is refused
    const { work } = await cliSignIn()
    const controller = new AbortController()
    onTestFinished(() => controller.abort())

    const ctx: IAttemptContext = {
      attemptId: 'attempt-1',
      signal: controller.signal,
      launch: () => Promise.reject(new Error('not used')),
      attemptFile: (kind) => join(work, `${kind}-attempt-1`),
      replaceClient: false,
      afterCommit: () => undefined,
      pending: () => Promise.resolve(),
      // Refused only after a while (ten group poll periods), long enough for a CLI started without the record to write
      // its pid, its first command.
      recordProcessGroup: async () => {
        await sleep(GROUP_POLL_MS * 10)

        throw new Error('the attempt already ended')
      },
    }

    // Act
    const running = runSignInCli(ctx, {
      command: join(work, 'cli'),
      args: [],
      env: { PATH: `${join(work, 'bin')}:/usr/bin:/bin`, WORK: work },
      label: 'fake-cli login',
      approve: 'Approve in the browser.',
      // The kit's own grace for the groups it ends; it also bounds the wait for the group to be gone after SIGKILL.
      killGraceMs: KILL_GRACE_MS,
    })

    // Assert - the guard has ended by the time the call returns; the CLI never wrote its pid
    await expect(running).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'fake-cli login could not record its process group, so it did not start.',
    })

    expect(existsSync(join(work, 'pid'))).toBe(false)
  })

  it('should give a CLI that handles SIGTERM its grace on an ordinary cancel', async () => {
    // Arrange
    const { signIn, work } = await cliSignIn({ script: FAKE_CLI_CLEANING_UP })
    const { attempt } = await signIn.start({}, UNCANCELLED)

    // Act
    const cancelled = await signIn.cancel(attempt.attemptId, UNCANCELLED)

    // Assert - its cleanup ran to the end before the group was gone
    expect(cancelled.phase).toBe('cancelled')
    expect(existsSync(join(work, 'cleaned'))).toBe(true)
  })
})

describe.runIf(isWindows)('[sign-in-cli] runSignInCli on Windows', () => {
  it('should end the attempt as failed, naming Windows, before starting the CLI', async () => {
    // Arrange
    serverCount += 1
    const command = join(home.path, `work-${serverCount}`, 'cli.exe')

    const signIn = createSignIn<NoTarget, undefined>({
      serverInfo: { name: `kit-cli-${serverCount}`, version: '0.0.0' },
      prefix: 'aws_session',
      label: 'AWS SSO sign-in',
      schema: null,
      targetSchema: NO_TARGET,
      targetIdentity: () => '',
      slot: () => 'portal',
      acquire: async (_target, ctx) => {
        await runSignInCli(ctx, {
          command,
          args: ['sso', 'login'],
          env: {},
          label: 'fake-cli login',
          approve: 'Approve the device in the browser.',
          killGraceMs: KILL_GRACE_MS,
        })

        return undefined
      },
      verify: () => Promise.resolve('dev-profile'),
      check: () => Promise.resolve(null),
    })

    onTestFinished(() => signIn.close())

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)

    // Assert
    expect(attempt).toMatchObject({
      phase: 'failed',
      outcome: 'fake-cli login cannot sign in on Windows: CLI sign-ins run on macOS and Linux only.',
    })
  })
})
