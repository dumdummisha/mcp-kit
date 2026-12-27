import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'
import { z } from 'zod'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { sleep } from '../src/format.js'
import { ownerClient } from '../src/owner-client.js'
import { GROUP_POLL_MS } from '../src/process-group.js'
import { mergeEnvironment } from '../src/program.js'
import { createSignIn, type ISignIn, type IStartResult, NO_TARGET, type NoTarget } from '../src/sign-in.js'
import { mockOpeningBrowser } from '../src/testing/browsers.js'
import { boundPort } from '../src/testing/listeners.js'
import { isProcessRunning } from '../src/testing/process-fixture.js'

// The owner lock and the state database between real processes: each child bundles the kit's sources
// (fixtures/sign-in-child.ts) and shares this file's private HOME.
const { home } = vi.hoisted(() => ({ home: { path: '' } }))

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()

  return { ...os, homedir: () => home.path }
})

home.path = await mkdtemp(join(tmpdir(), 'mcp-kit-sign-in-processes-'))

const isWindows = process.platform === 'win32'
const CHILD_SOURCE = fileURLToPath(new URL('fixtures/sign-in-child.ts', import.meta.url))
const UNCANCELLED = new AbortController().signal

// A CLI that records its pid, opens the browser through BROWSER on a PKCE-shaped URL and waits on its FIFO, which no
// test writes.
const FAKE_CLI = `#!/bin/sh
printf '%s' "$$" > "$WORK/pid"
"$BROWSER" "https://oidc.example/authorize?response_type=code&state=state-1&code_challenge=challenge-1"
read answer < "$WORK/fifo"
exit "$answer"
`

// A CLI that survives SIGTERM, as one that delays it does: it notes the signal and keeps running (its own sleeps,
// one second each to keep it alive, die of it), so only SIGKILL ends it.
const FAKE_CLI_IGNORING_TERM = `#!/bin/sh
printf '%s' "$$" > "$WORK/pid"
trap 'printf x > "$WORK/termed"' TERM
"$BROWSER" "https://oidc.example/authorize?response_type=code&state=state-1&code_challenge=challenge-1"
while :; do sleep 1; done
`

const FAKE_OPEN = '#!/bin/sh\nexit 0\n'
let bundle = ''
let serverCount = 0

beforeAll(async () => {
  bundle = join(home.path, 'sign-in-child.mjs')
  await build({ entryPoints: [CHILD_SOURCE], bundle: true, platform: 'node', format: 'esm', outfile: bundle })
})

afterAll(() => rm(home.path, { recursive: true, force: true }))

type ChildEvent = Record<string, unknown>

interface IChild {
  // The first event, already seen or still to come, that matches; fails at once when the process exits first.
  readonly next: (match: (event: ChildEvent) => boolean) => Promise<ChildEvent>
  readonly send: (line: string) => void
  readonly kill: () => Promise<void>
}

// A child of the test, killed and waited for when the test ends however it ends; the teardown is registered before the
// first wait.
const spawnChild = (
  mode: 'hold' | 'start' | 'port' | 'cli' | 'client',
  server: string,
  env: Record<string, string> = {}
): IChild => {
  const child: ChildProcess = spawn(process.execPath, [bundle, mode, server], {
    // os.homedir() reads HOME on POSIX and USERPROFILE on Windows.
    env: mergeEnvironment(process.env, { ...env, HOME: home.path, USERPROFILE: home.path }),
    stdio: ['pipe', 'pipe', 'inherit'],
  })

  const exited = once(child, 'exit')

  const kill = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }

    await exited
  }

  onTestFinished(kill)
  const events: ChildEvent[] = []
  const listeners = new Set<() => void>()

  createInterface({ input: child.stdout ?? process.stdin }).on('line', (line) => {
    events.push(JSON.parse(line) as ChildEvent)

    for (const listener of listeners) {
      listener()
    }
  })

  const next = (match: (event: ChildEvent) => boolean): Promise<ChildEvent> =>
    new Promise((resolve, reject) => {
      const check = (): void => {
        const found = events.find(match)

        if (found !== undefined) {
          listeners.delete(check)
          resolve(found)
        }
      }

      listeners.add(check)
      check()
      void exited.then(() => reject(new Error(`The ${mode} child exited first; it said ${JSON.stringify(events)}`)))
    })

  return { next, send: (line) => child.stdin?.write(`${line}\n`), kill }
}

// This process's side of the same slot: its own sign-ins store `value` at once.
const parentFor = (server: string) => {
  let value = ''

  const signIn = createSignIn<NoTarget, string>({
    serverInfo: { name: server, version: '0.0.0' },
    prefix: 'test',
    label: 'test key',
    schema: z.string(),
    targetSchema: NO_TARGET,
    targetIdentity: () => '',
    slot: () => 'test',
    acquire: () => Promise.resolve(value),
    verify: (candidate) => Promise.resolve(`identity-${candidate}`),
    check: () => Promise.resolve(null),
    revoke: () => 'Revoke it at the test provider.',
  })

  onTestFinished(() => signIn.close())

  const store = async (stored: string, signal = UNCANCELLED): Promise<IStartResult> => {
    value = stored

    return signIn.start({}, signal)
  }

  return { signIn, store }
}

const nextServer = (): string => {
  serverCount += 1

  return `kit-processes-${serverCount}`
}

const started = async (child: IChild): Promise<IStartResult> =>
  (await child.next((event) => 'started' in event)).started as IStartResult

// Whether pgrep or pkill matched a process whose command line holds `pattern`: their exit status is 0 for a match and
// 1 for none (pgrep(1)); any other status, or no status, is a failed lookup and throws.
const matchProcesses = (program: 'pgrep' | 'pkill', args: readonly string[], pattern: string): boolean => {
  const { status, error } = spawnSync(program, [...args, '-f', pattern])

  if (status !== 0 && status !== 1) {
    throw new Error(`${program} failed (status ${String(status)}): ${String(error)}`)
  }

  return status === 0
}

// A fake CLI and platform opener in a work folder, for a child's CLI sign-in.
const cliWork = async (
  script = FAKE_CLI
): Promise<{ env: Record<string, string>; pid: () => Promise<number>; work: string }> => {
  const work = await mkdtemp(join(home.path, 'cli-'))
  await mkdir(join(work, 'bin'))
  await writeFile(join(work, 'cli'), script, { mode: 0o700 })

  for (const opener of ['open', 'xdg-open']) {
    await writeFile(join(work, 'bin', opener), FAKE_OPEN, { mode: 0o700 })
  }

  execFileSync('mkfifo', [join(work, 'fifo')])
  // Stops whatever of this work folder's CLI and guard still runs, even when a regression left them behind.
  onTestFinished(() => void matchProcesses('pkill', ['-KILL'], join(work, 'cli')))

  return {
    env: { CHILD_CLI: join(work, 'cli'), CHILD_PATH: `${join(work, 'bin')}:/usr/bin:/bin`, CHILD_WORK: work },
    pid: async () => Number(await readFile(join(work, 'pid'), 'utf8')),
    work,
  }
}

const groupOf = (pid: number): number =>
  Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }))

const isGroupAlive = (group: number): boolean => {
  try {
    process.kill(-group, 0)

    return true
  } catch {
    return false
  }
}

// The CLI cases run the kit's CLI sign-in, whose guard and stand-ins are POSIX shell programs (with a FIFO, pgrep and
// pkill): on Windows a CLI sign-in is refused before it starts, as test/sign-in-cli.test.ts covers, so they are skipped.
describe('[sign-in] Attempts - across processes', () => {
  it('should give the attempt to one of two contenders and the same attempt to the other', async () => {
    // Arrange
    const server = nextServer()

    // Act
    const results = await Promise.all([spawnChild('start', server), spawnChild('start', server)].map(started))

    // Assert - the joiner may see the attempt before or after it is pending; its id is the invariant
    const owner = results.find(({ outcome }) => outcome === 'started')

    expect(results.map(({ outcome }) => outcome).sort()).toStrictEqual(['joined', 'started'])
    expect(new Set(results.map(({ attempt }) => attempt.attemptId)).size).toBe(1)
    expect(owner?.attempt).toMatchObject({ phase: 'pending', approve: 'approve in the test' })
  })

  it('should attribute a contended claim to the new owner, never to the dead owner’s stale attempt', async () => {
    // Arrange - the first owner dies with its attempt still pending, and this process claims it next and publishes
    const server = nextServer()
    const dead = spawnChild('start', server)
    const { attempt: stale } = await started(dead)
    await dead.kill()

    const parent = createSignIn<NoTarget, string>({
      serverInfo: { name: server, version: '0.0.0' },
      prefix: 'test',
      label: 'test key',
      schema: z.string(),
      targetSchema: NO_TARGET,
      targetIdentity: () => '',
      slot: () => 'test',
      acquire: (_target, ctx) =>
        new Promise((_resolve, reject) => {
          void ctx.pending('approve in the parent')
          ctx.signal.addEventListener('abort', () => reject(new Error('the attempt ended')))
        }),
      verify: () => Promise.resolve(null),
      check: () => Promise.resolve(null),
    })

    onTestFinished(() => parent.close())
    const mine = await parent.start({}, UNCANCELLED)

    // Act - another process contends while the new generation holds the claim
    const contender = await started(spawnChild('start', server))

    // Assert
    expect(mine.outcome).toBe('started')
    expect(contender).toMatchObject({ outcome: 'joined', attempt: { attemptId: mine.attempt.attemptId } })
    expect((await parent.status({}, { attemptId: stale.attemptId }, UNCANCELLED)).attempt).toMatchObject({
      phase: 'interrupted',
      supersededBy: mine.attempt.attemptId,
    })
  })

  it('should report a cancel of a dead owner’s attempt as interrupted, the owner’s death being its cause', async () => {
    // Arrange
    const server = nextServer()
    const parent = parentFor(server)
    const dead = spawnChild('start', server)
    const { attempt } = await started(dead)
    await dead.kill()

    // Act
    const cancelled = await parent.signIn.cancel(attempt.attemptId, UNCANCELLED)

    // Assert
    expect(cancelled).toMatchObject({ phase: 'interrupted', outcome: 'The server process that owned it ended.' })
  })

  it('should wait, attributing nothing, while a claimant holds the claim unpublished, and claim it once killed', async () => {
    // Arrange - the state folder exists once this process has opened it
    const server = nextServer()
    const parent = parentFor(server)
    await parent.signIn.status({}, {}, UNCANCELLED)
    const holder = spawnChild('hold', server)
    await holder.next((event) => event.held === true)
    let settled = false

    // Act
    const starting = parent.store('new').finally(() => (settled = true))
    await sleep(GROUP_POLL_MS)
    const settledWhileHeld = settled
    await holder.kill()
    const after = await starting

    // Assert
    expect(settledWhileHeld).toBe(false)
    expect(after).toMatchObject({ outcome: 'started', attempt: { phase: 'signed_in', identity: 'identity-new' } })
  })

  it('should report an owner killed inside an uncommitted commit transaction as interrupted, keeping the credential', async () => {
    // Arrange
    const server = nextServer()
    const parent = parentFor(server)
    await parent.store('old')
    const owner = spawnChild('start', server)
    const { attempt } = await started(owner)
    owner.send('hang new')
    await owner.next((event) => event.inCommit === true)

    // Act
    await owner.kill()
    const status = await parent.signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)

    // Assert
    expect(status.attempt).toMatchObject({ phase: 'interrupted', outcome: 'The server process that owned it ended.' })
    expect(await parent.signIn.credential({}, UNCANCELLED)).toBe('old')
  })

  it('should report an owner killed just after its commit as signed in', async () => {
    // Arrange
    const server = nextServer()
    const parent = parentFor(server)
    await parent.store('old')
    const owner = spawnChild('start', server)
    const { attempt } = await started(owner)
    owner.send('approve new')
    await owner.next((event) => event.ended === 'signed_in')

    // Act
    await owner.kill()
    const status = await parent.signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)

    // Assert
    expect(status.attempt).toMatchObject({ phase: 'signed_in', identity: 'identity-new' })
    expect(await parent.signIn.credential({}, UNCANCELLED)).toBe('new')
  })

  it('should return from a cancel by another process only once the owner freed its fixed port', async () => {
    // Arrange
    const server = nextServer()
    const parent = parentFor(server)
    await parent.store('old')
    const probe = createServer().listen(0, '127.0.0.1')
    const port = await boundPort(probe)
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    const { attempt } = await started(spawnChild('port', server, { CHILD_PORT: String(port) }))

    // Act
    const cancelled = await parent.signIn.cancel(attempt.attemptId, UNCANCELLED)
    const reuse = createServer().listen(port, '127.0.0.1')
    onTestFinished(() => new Promise<void>((resolve) => reuse.close(() => resolve())))

    // Assert
    expect(await boundPort(reuse)).toBe(port)
    expect(cancelled).toMatchObject({ phase: 'cancelled', outcome: 'Cancelled with test_login_cancel.' })
    expect(await parent.signIn.credential({}, UNCANCELLED)).toBe('old')
    expect(await parent.store('newer')).toMatchObject({ outcome: 'started', attempt: { phase: 'signed_in' } })
  })

  // The next five cases are CLI sign-ins, skipped on Windows: runSignInCli refuses there before it starts anything
  // (sign-in-cli.test.ts covers that refusal).
  it.skipIf(isWindows)('should return from a cancel by another process only once the owner’s CLI is gone', async () => {
    // Arrange
    const server = nextServer()
    const parent = parentFor(server)
    const cli = await cliWork()
    const { attempt } = await started(spawnChild('cli', server, cli.env))
    const pid = await cli.pid()

    // Act
    await parent.signIn.cancel(attempt.attemptId, UNCANCELLED)

    // Assert
    expect(isProcessRunning(pid)).toBe(false)
  })

  it.skipIf(isWindows)(
    'should end the CLI’s whole process group when its owner is killed with SIGKILL mid-approval',
    async () => {
      // Arrange
      const server = nextServer()
      const cli = await cliWork()
      const owner = spawnChild('cli', server, cli.env)
      await started(owner)
      const group = groupOf(await cli.pid())

      // Act
      await owner.kill()

      while (isGroupAlive(group)) {
        await sleep(GROUP_POLL_MS)
      }

      // Assert - reaching here means the group is gone; the test's timeout is the bound
      expect(isGroupAlive(group)).toBe(false)
    }
  )

  it.skipIf(isWindows)(
    'should return from a cancel of a dead owner’s CLI attempt only once the CLI’s process group is gone',
    async () => {
      // Arrange - the owner dies mid-approval; its guard kills the CLI on its own schedule
      const server = nextServer()
      const parent = parentFor(server)
      const cli = await cliWork()
      const owner = spawnChild('cli', server, cli.env)
      const { attempt } = await started(owner)
      const group = groupOf(await cli.pid())
      await owner.kill()

      // Act
      const cancelled = await parent.signIn.cancel(attempt.attemptId, UNCANCELLED)

      // Assert
      expect(isGroupAlive(group)).toBe(false)
      expect(cancelled).toMatchObject({ phase: 'interrupted', outcome: 'The server process that owned it ended.' })
    }
  )

  it.skipIf(isWindows)(
    'should never start the CLI when its owner dies before the CLI’s group is recorded',
    async () => {
      // Arrange - the owner's record of the group waits for a state database it holds itself, and its guard is up
      const server = nextServer()
      const cli = await cliWork()
      const owner = spawnChild('cli', server, { ...cli.env, CHILD_HOLD_STATE: '1' })
      await owner.next((event) => event.holding === true)
      const isGuardRunning = (): boolean => matchProcesses('pgrep', [], join(cli.work, 'cli'))

      while (!isGuardRunning()) {
        await sleep(GROUP_POLL_MS)
      }

      // Ten poll periods: far longer than a CLI the guard had started would take to write its pid, its first command.
      await sleep(GROUP_POLL_MS * 10)

      // Act
      await owner.kill()

      while (isGuardRunning()) {
        await sleep(GROUP_POLL_MS)
      }

      // Assert - the guard ended without starting the CLI, which writes its pid first thing
      expect(existsSync(join(cli.work, 'pid'))).toBe(false)
    }
  )

  it.skipIf(isWindows)(
    'should keep the guard watching through a cancel’s SIGTERM, so the owner’s death during the grace ends the CLI',
    async () => {
      // Arrange - a CLI that survives SIGTERM, whose owner stops it on a cancel
      const server = nextServer()
      const parent = parentFor(server)
      const cli = await cliWork(FAKE_CLI_IGNORING_TERM)
      const owner = spawnChild('cli', server, cli.env)
      const { attempt } = await started(owner)
      const group = groupOf(await cli.pid())
      const stopWaiting = new AbortController()
      onTestFinished(() => stopWaiting.abort())
      const cancelling = parent.signIn.cancel(attempt.attemptId, stopWaiting.signal).catch((error: unknown) => error)

      while (!existsSync(join(cli.work, 'termed'))) {
        await sleep(GROUP_POLL_MS)
      }

      // Act - the owner dies during the SIGTERM grace, so its own SIGKILL never comes
      await owner.kill()

      while (isGroupAlive(group)) {
        await sleep(GROUP_POLL_MS)
      }

      // Assert - reaching here means the group is gone; the test's timeout is the bound
      expect(isGroupAlive(group)).toBe(false)
      // Recorded while the owner still held the claim; the cancel returns once the group is gone.
      expect(await cancelling).toMatchObject({ phase: 'cancelled', outcome: 'Cancelled with test_login_cancel.' })
    }
  )

  it('should never let a commit undo a logout that races it', async () => {
    // Arrange
    const server = nextServer()
    const parent = parentFor(server)
    await parent.store('old')
    const owner = spawnChild('start', server)
    const { attempt } = await started(owner)

    // Act - the approval and the logout race
    owner.send('approve new')
    const logout = await parent.signIn.logout?.({}, UNCANCELLED)
    await owner.next((event) => 'ended' in event)
    const status = await parent.signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)

    // Assert - whichever came first, the logout stands
    expect(logout).toStrictEqual({ forgotten: true, revoke: 'Revoke it at the test provider.' })
    expect(['signed_in', 'cancelled']).toContain(status.attempt?.phase)
    await expect(parent.signIn.credential({}, UNCANCELLED)).rejects.toMatchObject({ code: 'AUTH_MISSING' })
  })

  it('should keep a grant committed by an owner killed before it published its new client, and ask the next sign-in for one', async () => {
    // Arrange - the child's grant commits while it holds the client scope's store, so its publication waits
    const server = nextServer()
    const scope = `${server}-client`
    const child = spawnChild('client', server, { CHILD_CLIENT_SCOPE: scope })
    await started(child)
    child.send('holdclient')
    await child.next((event) => event.holdingClient === true)
    child.send('submit a-1')
    await child.next((event) => event.ended === 'signed_in')

    // Act
    await child.kill()

    // Assert - the grant works with its own client; the shared store holds none, so the next sign-in asks for one
    const ClientSchema = z.object({ clientId: z.string(), clientSecret: z.string() })
    const GrantSchema = z.object({ client: ClientSchema, token: z.string() })
    const browser = mockOpeningBrowser(onTestFinished)

    const client = ownerClient({
      scope,
      label: 'test OAuth client',
      schema: ClientSchema,
      consolePage: 'https://console.example/clients',
      fields: [{ name: 'clientId', label: 'Client ID', kind: 'line' }],
      read: ({ clientId }) => ({ clientId, clientSecret: 'unused' }),
    })

    const next: ISignIn<NoTarget, z.infer<typeof GrantSchema>> = createSignIn<NoTarget, z.infer<typeof GrantSchema>>({
      serverInfo: { name: server, version: '0.0.0' },
      prefix: 'test',
      label: 'test grant',
      schema: GrantSchema,
      targetSchema: NO_TARGET,
      targetIdentity: () => '',
      slot: () => 'test',
      acquire: async (_target, ctx) => ({ client: await client.forAttempt(ctx), token: 'token-2' }),
      verify: () => Promise.resolve(null),
      check: () => Promise.resolve(null),
      client,
    })

    onTestFinished(() => next.close())

    expect(await next.credential({}, UNCANCELLED)).toStrictEqual({
      client: { clientId: 'a-1', clientSecret: 'secret-a-1' },
      token: 'token-1',
    })

    const { attempt } = await next.start({}, UNCANCELLED)

    expect(attempt.approve).toBe(
      'Create a test OAuth client at https://console.example/clients, enter it in the page that opened in the ' +
        "browser and press Send; the provider's consent screen opens next."
    )

    expect(browser.opened).toHaveLength(1)
  })
})
