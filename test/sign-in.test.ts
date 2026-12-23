import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { chmod, link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { z } from 'zod'
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { PublicToolError, ToolError } from '../src/errors.js'
import { sleep } from '../src/format.js'
import { ownerClient } from '../src/owner-client.js'
import {
  AttemptTeardownError,
  createSignIn,
  type IAttemptContext,
  type ISignIn,
  type ISignInOptions,
  NO_TARGET,
  type NoTarget,
  storedSignIn,
} from '../src/sign-in.js'
import { openSignInStore } from '../src/sign-in-store.js'
import { isBusy, LOCK_RETRY_MS } from '../src/sqlite-lock.js'

// The module reads the home folder through node:os; this file's home is a private temporary folder, so no test touches
// the user's own state. A test can run a step of its own once an attempt's pending write has committed.
const { home, afterPendingWrite } = vi.hoisted(() => ({
  home: { path: '' },
  afterPendingWrite: { run: null as (() => void) | null },
}))

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()

  return { ...os, homedir: () => home.path }
})

vi.mock('../src/sign-in-store.js', async (importOriginal) => {
  const module = await importOriginal<typeof import('../src/sign-in-store.js')>()

  const openSignInStore: typeof module.openSignInStore = async (...args) => {
    const store = await module.openSignInStore(...args)

    return {
      ...store,
      pending: async (...pending) => {
        const written = await store.pending(...pending)
        afterPendingWrite.run?.()

        return written
      },
    }
  }

  return { ...module, openSignInStore }
})

home.path = await mkdtemp(join(tmpdir(), 'mcp-kit-sign-in-'))

afterAll(() => rm(home.path, { recursive: true, force: true }))

const UNCANCELLED = new AbortController().signal
const isWindows = process.platform === 'win32'
// Text that must never reach an outcome, a result or the state: it stands for a pasted value a provider quoted back.
const MARKER = 'MARKER-6f1c2a'
let serverCount = 0

interface IDeferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
}

const deferred = <T>(): IDeferred<T> => {
  let resolve = (_value: T): void => undefined
  const promise = new Promise<T>((settle) => (resolve = settle))

  return { promise, resolve }
}

// An acquire step that publishes what to approve and ends only when its attempt does, as the kit's own steps do.
const untilEnded = (_target: unknown, ctx: IAttemptContext): Promise<string> =>
  new Promise((_resolve, reject) => {
    void ctx.pending('approve in the test')
    ctx.signal.addEventListener('abort', () => reject(new Error('the attempt ended')))
  })

// A process leading its own group, standing in for a CLI's guard: one `sleep` with no descendants, stopped through its
// handle. Its 30 s outlive any test, which stops it (or its cleanup does).
const groupLeader = async (): Promise<{ group: number; stop: () => Promise<void> }> => {
  const program = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' })
  const exited = once(program, 'exit')

  onTestFinished(() => {
    if (program.exitCode === null && program.signalCode === null) {
      program.kill('SIGKILL')
    }
  })

  await once(program, 'spawn')

  if (program.pid === undefined) {
    throw new Error('The stand-in program did not start')
  }

  return {
    group: program.pid,
    stop: async () => {
      program.kill('SIGKILL')
      await exited
    },
  }
}

const nextServer = (): string => {
  serverCount += 1

  return `kit-sign-in-${serverCount}`
}

const SITE_TARGET = z.object({ site: z.string() })
const SLOT_TARGET = z.object({ slot: z.string() })
// NAME_MAX is 255 bytes and the longest name derived from a slot is "<slot>.update.lock-journal"
const LONGEST_SLOT = 'a'.repeat(255 - '.update.lock-journal'.length)

// A sign-in with targets of the given shape.
const targetSignIn = <TTarget>(
  targetSchema: z.ZodType<TTarget>,
  targetIdentity: (target: TTarget) => string,
  overrides: Partial<ISignInOptions<TTarget, string>>,
  server = nextServer()
): ISignIn<TTarget, string> => {
  const signIn = createSignIn<TTarget, string>({
    serverInfo: { name: server, version: '0.0.0' },
    prefix: 'test',
    label: 'test key',
    schema: z.string(),
    targetSchema,
    targetIdentity,
    slot: () => 'test',
    acquire: () => Promise.resolve('value'),
    verify: () => Promise.resolve(null),
    check: () => Promise.resolve(null),
    ...overrides,
  })

  onTestFinished(() => signIn.close())

  return signIn
}

const testSignIn = (
  overrides: Partial<ISignInOptions<NoTarget, string>>,
  server = nextServer()
): ISignIn<NoTarget, string> => targetSignIn(NO_TARGET, () => '', overrides, server)

// A sign-in whose candidate arrives when the test says, and whose next verify can be held at a barrier of its own,
// heedless of a cancel, as a provider call already sent is, so its commit can arrive after the attempt ended.
const lateSignIn = (server = nextServer()) => {
  const candidates: IDeferred<string>[] = []
  const contexts: IAttemptContext[] = []
  let held: { gate: Promise<void>; reached: IDeferred<void> } | null = null

  const signIn: ISignIn<NoTarget, string> = testSignIn(
    {
      // Like the kit's acquire steps, it ends when the attempt is cancelled.
      acquire: (_target, ctx) => {
        const candidate = deferred<string>()
        candidates.push(candidate)
        contexts.push(ctx)

        return new Promise((resolve, reject) => {
          void candidate.promise.then(resolve)
          ctx.signal.addEventListener('abort', () => reject(new Error('the attempt ended')))
          void ctx.pending('approve in the test')
        })
      },
      verify: async (candidate) => {
        const barrier = held
        held = null
        barrier?.reached.resolve()
        await barrier?.gate

        return `identity-${candidate}`
      },
      check: async (target, signal) => `checked-${await signIn.credential(target, signal)}`,
      revoke: () => 'Revoke it at the test provider.',
    },
    server
  )

  // The next verify stops at `gate`; the returned promise resolves once it has reached it.
  const holdVerify = (gate: Promise<void>): Promise<void> => {
    const reached = deferred<void>()
    held = { gate, reached }

    return reached.promise
  }

  const settled = async (index: number): Promise<void> => {
    const attemptId = contexts[index]?.attemptId

    while (
      ['starting', 'pending'].includes((await signIn.status({}, { attemptId }, UNCANCELLED)).attempt?.phase ?? '')
    ) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  // Signs in with `value`, start to commit.
  const signInWith = async (value: string): Promise<void> => {
    await signIn.start({}, UNCANCELLED)
    candidates.at(-1)?.resolve(value)
    await settled(contexts.length - 1)
  }

  return { signIn, candidates, contexts, signInWith, settled, holdVerify }
}

describe('[sign-in] createSignIn - attempts', () => {
  it('should return at once with the pending attempt, then commit the verified candidate', async () => {
    // Arrange
    const { signIn, candidates, contexts, settled } = lateSignIn()

    // Act
    const started = await signIn.start({}, UNCANCELLED)
    candidates[0]?.resolve('first')
    await settled(0)
    const local = await signIn.status({}, {}, UNCANCELLED)
    const checked = await signIn.status({}, { checkCredential: true }, UNCANCELLED)

    // Assert
    const attemptId = contexts[0]?.attemptId

    expect(started).toStrictEqual({
      outcome: 'started',
      attempt: { attemptId, target: '{}', phase: 'pending', approve: 'approve in the test' },
    })

    expect(local).toStrictEqual({
      attempt: {
        attemptId,
        target: '{}',
        phase: 'signed_in',
        approve: 'approve in the test',
        identity: 'identity-first',
      },
    })

    expect(checked.credential).toStrictEqual({ state: 'works', identity: 'checked-first' })
  })

  it('should join the attempt in flight instead of starting another', async () => {
    // Arrange
    const { signIn } = lateSignIn()
    const first = await signIn.start({}, UNCANCELLED)

    // Act
    const second = await signIn.start({}, UNCANCELLED)

    // Assert
    expect(second).toStrictEqual({ outcome: 'joined', attempt: first.attempt })
  })

  it.for(['cancel', 'logout'] as const)('should refuse a commit that arrives after a %s', async (ending) => {
    // Arrange - the second attempt's candidate is being verified, held at its own barrier
    const { signIn, candidates, contexts, signInWith, settled, holdVerify } = lateSignIn()
    await signInWith('old')
    await signIn.start({}, UNCANCELLED)
    const attemptId = contexts[1]?.attemptId ?? ''
    const gate = deferred<void>()
    const reached = holdVerify(gate.promise)
    candidates[1]?.resolve('late')
    await reached

    // Act - the verified candidate arrives after the attempt ended
    const ended = ending === 'cancel' ? signIn.cancel(attemptId, UNCANCELLED) : signIn.logout?.({}, UNCANCELLED)
    await new Promise((resolve) => setImmediate(resolve))
    gate.resolve()
    await ended
    await settled(1)

    // Assert
    const status = await signIn.status({}, { attemptId, checkCredential: true }, UNCANCELLED)
    expect(status.attempt?.phase).toBe('cancelled')

    expect(status.credential).toStrictEqual(
      ending === 'cancel'
        ? { state: 'works', identity: 'checked-old' }
        : { state: 'missing', detail: 'No test key is stored.' }
    )
  })

  it('should refuse the commit of an attempt a newer attempt of the claim replaced', async () => {
    // Arrange - the old owner lost its lock, and a new claimant published after it
    const store = await openSignInStore(nextServer(), UNCANCELLED)
    onTestFinished(() => store.close())
    const old = await store.elect('test', 'test', 'test', '{}', UNCANCELLED)
    if (!('lock' in old)) throw new Error('the first claimant was not elected')
    old.lock.release()
    const newer = await store.elect('test', 'test', 'test', '{}', UNCANCELLED)
    onTestFinished(() => ('lock' in newer ? newer.lock.release() : undefined))

    // Act
    await store.finish(old.attempt, { phase: 'signed_in', value: '"late"', identity: null }, old.lock)

    // Assert
    expect(await store.read('test', UNCANCELLED)).toBeNull()
    expect((await store.find(old.attempt.id))?.phase).toBe('interrupted')
    expect('attempt' in newer ? (await store.find(newer.attempt.id))?.phase : null).toBe('starting')
  })

  it('should name the attempt that superseded an older one, keeping its own result, refuse an unknown id and another target’s id', async () => {
    // Arrange
    const sites = targetSignIn(SITE_TARGET, ({ site }) => site, { slot: ({ site }) => `site-${site}` })
    const { attempt: acme } = await sites.start({ site: 'acme' }, UNCANCELLED)
    const { attempt: newer } = await sites.start({ site: 'acme' }, UNCANCELLED)

    // Act
    const older = await sites.status({ site: 'acme' }, { attemptId: acme.attemptId }, UNCANCELLED)
    const unknown = sites.status({ site: 'acme' }, { attemptId: 'no-such-attempt' }, UNCANCELLED)
    const foreign = sites.status({ site: 'other' }, { attemptId: acme.attemptId }, UNCANCELLED)

    // Assert
    expect(older.attempt).toMatchObject({ phase: 'signed_in', supersededBy: newer.attemptId })
    await expect(unknown).rejects.toMatchObject({ code: 'NOT_FOUND' })

    await expect(foreign).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: `The attempt ${acme.attemptId} is for {"site":"acme"}, not this target.`,
    })
  })

  it.for([
    [
      'a public refusal',
      new PublicToolError('Notes refused the key.', 'AUTH_INVALID'),
      'refused',
      'Notes refused the key.',
    ],
    [
      'a refusal quoting a value',
      new ToolError(`Notes said: invalid key ${MARKER}`, 'AUTH_INVALID'),
      'refused',
      'The provider or the human refused the sign-in (AUTH_INVALID).',
    ],
    [
      'a local failure quoting a value',
      new Error(`parse error near ${MARKER}`),
      'failed',
      'The sign-in failed (INTERNAL_ERROR).',
    ],
  ] as const)(
    'should end an attempt whose verify meets %s with a public outcome',
    async ([, error, phase, outcome]) => {
      // Arrange
      const signIn = testSignIn({ verify: () => Promise.reject(error) })

      // Act
      const { attempt } = await signIn.start({}, UNCANCELLED)

      // Assert
      expect(attempt).toMatchObject({ phase, outcome })
      expect(JSON.stringify(attempt)).not.toContain(MARKER)
    }
  )

  it('should report a check that quotes a value by its code alone', async () => {
    // Arrange
    const signIn = testSignIn({ check: () => Promise.reject(new ToolError(`timed out reading ${MARKER}`, 'TIMEOUT')) })
    await signIn.start({}, UNCANCELLED)

    // Act
    const status = await signIn.status({}, { checkCredential: true }, UNCANCELLED)

    // Assert
    expect(status.credential).toStrictEqual({ state: 'unknown', detail: 'The check failed (TIMEOUT).' })
  })

  it('should keep another claim’s lock when a claim whose name prefixes it starts', async () => {
    // Arrange - "launch-c-x" starts with "launch-c-", the prefix claim c's launch files once had
    const server = nextServer()
    const named = targetSignIn(
      SLOT_TARGET,
      ({ slot }) => slot,
      { slot: ({ slot }) => slot, acquire: untilEnded },
      server
    )
    const other = await named.start({ slot: 'launch-c-x' }, UNCANCELLED)

    // Act
    await named.start({ slot: 'c' }, UNCANCELLED)
    const again = await targetSignIn(SLOT_TARGET, ({ slot }) => slot, { slot: ({ slot }) => slot }, server).start(
      { slot: 'launch-c-x' },
      UNCANCELLED
    )

    // Assert
    expect(existsSync(join(home.path, `.${server}`, 'sign-in', 'launch-c-x.owner.lock'))).toBe(true)
    expect(again).toStrictEqual({ outcome: 'joined', attempt: other.attempt })
  })
})

describe('[sign-in] createSignIn - close', () => {
  it('should end an attempt it owns as interrupted, and admit no more work', async () => {
    // Arrange
    const server = nextServer()
    const { signIn, contexts } = lateSignIn(server)
    await signIn.start({}, UNCANCELLED)
    const observer = lateSignIn(server).signIn

    // Act
    await signIn.close()
    const status = await observer.status({}, { attemptId: contexts[0]?.attemptId }, UNCANCELLED)
    const after = signIn.start({}, UNCANCELLED)

    // Assert
    expect(contexts[0]?.signal.aborted).toBe(true)
    expect(status.attempt).toMatchObject({
      phase: 'interrupted',
      outcome: 'The server process that owned it shut down.',
    })
    await expect(after).rejects.toMatchObject({ code: 'ABORTED', message: 'The test key is shutting down.' })
  })

  it('should fence a verify that succeeds during close, so nothing is committed', async () => {
    // Arrange
    const server = nextServer()
    const { signIn, candidates, contexts, holdVerify } = lateSignIn(server)
    await signIn.start({}, UNCANCELLED)
    const gate = deferred<void>()
    const reached = holdVerify(gate.promise)
    candidates[0]?.resolve('during-close')
    await reached

    // Act
    const closing = signIn.close()
    await new Promise((resolve) => setImmediate(resolve))
    gate.resolve()
    await closing
    const observer = lateSignIn(server).signIn

    // Assert
    expect((await observer.status({}, { attemptId: contexts[0]?.attemptId }, UNCANCELLED)).attempt?.phase).toBe(
      'interrupted'
    )

    await expect(observer.credential({}, UNCANCELLED)).rejects.toMatchObject({ code: 'AUTH_MISSING' })
  })

  it('should stop a start not yet elected, publishing nothing, and leave the claim free', async () => {
    // Arrange - the start is admitted, its state not open yet
    const server = nextServer()
    const signIn = testSignIn({ acquire: untilEnded }, server)
    const starting = signIn.start({}, UNCANCELLED)

    // Act
    const [started] = await Promise.allSettled([starting, signIn.close()])
    const observer = testSignIn({}, server)
    const before = await observer.status({}, {}, UNCANCELLED)
    const next = await observer.start({}, UNCANCELLED)

    // Assert
    expect(started).toMatchObject({ status: 'rejected', reason: { code: 'ABORTED' } })
    expect(before.attempt).toBeNull()
    expect(next).toMatchObject({ outcome: 'started', attempt: { phase: 'signed_in' } })
  })

  it('should wait for a refresh between its exchange and its save, so the rotated credential is kept', async () => {
    // Arrange
    const server = nextServer()
    const { signIn, signInWith } = lateSignIn(server)
    await signInWith('old')
    const gate = deferred<void>()
    const exchanged = deferred<void>()

    const updating = signIn.update(
      {},
      async () => {
        exchanged.resolve()
        await gate.promise

        return 'rotated'
      },
      UNCANCELLED
    )

    await exchanged.promise

    // Act
    const closing = signIn.close()
    gate.resolve()
    await closing

    // Assert
    expect(await updating).toBe('rotated')
    expect(await lateSignIn(server).signIn.credential({}, UNCANCELLED)).toBe('rotated')
  })
})

describe('[sign-in] createSignIn - update', () => {
  it('should serialize two updates of one credential, each seeing the other’s result', async () => {
    // Arrange - the first update holds the slot between its read and its save; updates are serialized, not queued in
    // call order, so the test waits for it to hold before the second starts
    const { signIn, signInWith } = lateSignIn()
    await signInWith('0')
    const gate = deferred<void>()
    const exchanged = deferred<void>()

    const first = signIn.update(
      {},
      async (current) => {
        exchanged.resolve()
        await gate.promise

        return String(Number(current) + 1)
      },
      UNCANCELLED
    )

    await exchanged.promise

    // Act - the second starts while the first holds the slot, and has two lock retries to reach the held lock
    const second = signIn.update({}, (current) => Promise.resolve(String(Number(current) + 1)), UNCANCELLED)
    await sleep(LOCK_RETRY_MS * 2)
    gate.resolve()

    // Assert
    expect(await Promise.all([first, second])).toStrictEqual(['1', '2'])
    expect(await signIn.credential({}, UNCANCELLED)).toBe('2')
  })

  it('should finish an update whose caller stopped waiting, so a rotated credential is never lost', async () => {
    // Arrange
    const { signIn, signInWith } = lateSignIn()
    await signInWith('old')
    const caller = new AbortController()

    // Act - the caller gives up while the refresh is under way
    const updating = signIn.update(
      {},
      () => {
        caller.abort()

        return Promise.resolve('rotated')
      },
      caller.signal
    )

    // Assert
    expect(await updating).toBe('rotated')
    expect(await signIn.credential({}, UNCANCELLED)).toBe('rotated')
  })

  it.for(['refreshed', 'unchanged'] as const)(
    'should not let a %s update undo a logout that came first',
    async (result) => {
      // Arrange
      const { signIn, signInWith } = lateSignIn()
      await signInWith('old')
      const gate = deferred<void>()
      const exchanged = deferred<void>()

      const updating = signIn.update(
        {},
        async (current) => {
          exchanged.resolve()
          await gate.promise

          return result === 'unchanged' ? current : 'refreshed'
        },
        UNCANCELLED
      )

      // Act
      await exchanged.promise
      await signIn.logout?.({}, UNCANCELLED)
      gate.resolve()

      // Assert
      await expect(updating).rejects.toMatchObject({ code: 'AUTH_MISSING' })
    }
  )

  it('should not let an update overwrite the login that followed a logout during it', async () => {
    // Arrange - both credentials are at version 1 of their own attempt
    const { signIn, signInWith } = lateSignIn()
    await signInWith('first-login')
    const gate = deferred<void>()
    const exchanged = deferred<void>()

    const updating = signIn.update(
      {},
      async () => {
        exchanged.resolve()
        await gate.promise

        return 'refresh-of-first'
      },
      UNCANCELLED
    )

    // Act
    await exchanged.promise
    await signIn.logout?.({}, UNCANCELLED)
    await signInWith('second-login')
    gate.resolve()

    // Assert
    expect(await updating).toBe('second-login')
    expect(await signIn.credential({}, UNCANCELLED)).toBe('second-login')
  })
})

describe('[sign-in] createSignIn - shared scope and external credentials', () => {
  it('should coordinate one approval between two servers that name the same scope and slot', async () => {
    // Arrange - two servers, one AWS SSO cache identity
    const scope = nextServer()
    const aws = testSignIn({ prefix: 'aws_session', scope, slot: () => 'sso-portal', acquire: untilEnded }, 'kit-aws')
    const database = testSignIn({ prefix: 'db_sso', scope, slot: () => 'sso-portal', acquire: untilEnded }, 'kit-db')

    // Act
    const first = await aws.start({}, UNCANCELLED)
    const second = await database.start({}, UNCANCELLED)
    const status = await database.status({}, { attemptId: first.attempt.attemptId }, UNCANCELLED)

    // Assert
    expect(second).toStrictEqual({ outcome: 'joined', attempt: first.attempt })
    expect(status).toStrictEqual({ attempt: first.attempt, scope })
    expect(existsSync(join(home.path, `.${scope}`, 'sign-in', 'state.sqlite'))).toBe(true)
  })

  it('should sign in a CLI-owned credential without storing one', async () => {
    // Arrange
    const signIn = createSignIn<NoTarget, undefined>({
      serverInfo: { name: nextServer(), version: '0.0.0' },
      prefix: 'db_sso',
      label: 'AWS SSO sign-in',
      schema: null,
      targetSchema: NO_TARGET,
      targetIdentity: () => '',
      slot: () => 'sso-portal',
      acquire: () => Promise.resolve(undefined),
      verify: () => Promise.resolve('dev-profile'),
      check: () => Promise.resolve('dev-profile'),
    })

    onTestFinished(() => signIn.close())

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)
    const reading = signIn.credential({}, UNCANCELLED)

    // Assert
    expect(attempt).toMatchObject({ phase: 'signed_in', identity: 'dev-profile' })
    await expect(reading).rejects.toMatchObject({ code: 'INTERNAL_ERROR' })
  })
})

describe('[sign-in] createSignIn - state files', () => {
  // Windows keeps no permission bits: the kit reads and sets none there, and stat reports 0o666.
  it.skipIf(isWindows)('should create its folders and files readable by the user only', async () => {
    // Arrange
    const server = nextServer()
    const signIn = testSignIn({}, server)

    // Act
    await signIn.start({}, UNCANCELLED)

    // Assert
    const modes = await Promise.all(
      ['', 'sign-in', 'sign-in/state.sqlite', 'sign-in/test.owner.lock'].map(
        async (path) => (await stat(join(home.path, `.${server}`, path))).mode & 0o777
      )
    )

    expect(modes).toStrictEqual([0o700, 0o700, 0o600, 0o600])
  })

  // The rows about access by other accounts are POSIX-only: Windows keeps no permission bits to refuse or repair.
  it.for([
    ...(isWindows
      ? []
      : ([
          ['a state database open to other accounts', 'mode'],
          ['a state journal open to other accounts', 'journal'],
          ['a server folder open to other accounts', 'parent'],
        ] as const)),
    ['a state database with a second name', 'link'],
    ['an owner lock that is a symbolic link', 'symlink'],
  ] as const)('should refuse %s, repairing nothing', async ([, unsafe]) => {
    // Arrange
    const server = nextServer()
    const folder = join(home.path, `.${server}`)
    await mkdir(join(folder, 'sign-in'), { recursive: true, mode: 0o700 })
    const database = join(folder, 'sign-in', 'state.sqlite')
    const exposed = join(home.path, `exposed-${server}`)
    const mode = unsafe === 'mode' ? 0o644 : 0o600
    await writeFile(database, '', { mode })
    await chmod(database, mode)

    if (unsafe === 'link') {
      await link(database, exposed)
    }

    if (unsafe === 'journal') {
      await writeFile(`${database}-journal`, '', { mode: 0o644 })
      await chmod(`${database}-journal`, 0o644)
    }

    if (unsafe === 'parent') {
      await chmod(folder, 0o750)
    }

    if (unsafe === 'symlink') {
      await rm(database)
      await writeFile(exposed, '', { mode: 0o600 })
      await symlink(exposed, join(folder, 'sign-in', 'test.owner.lock'))
    }

    // Act
    const attempt = testSignIn({}, server).start({}, UNCANCELLED)

    // Assert
    await expect(attempt).rejects.toMatchObject({ code: 'AUTH_INVALID', message: expect.stringContaining('STOP') })

    if (unsafe !== 'symlink' && !isWindows) {
      expect((await stat(database)).mode & 0o777).toBe(mode)
    }
  })

  // Windows and SQLite's Windows file layer bound a whole path at MAX_PATH (260 characters), which a slot name this long
  // passes under any home folder, so the longest name fails to open there instead of signing in.
  it.skipIf(isWindows)('should take a slot name up to the longest its lock file name allows', async () => {
    // Arrange
    const signIn = targetSignIn(SLOT_TARGET, ({ slot }) => slot, { slot: ({ slot }) => slot })

    // Act
    const taken = await signIn.start({ slot: LONGEST_SLOT }, UNCANCELLED)

    // Assert
    expect(taken.attempt.phase).toBe('signed_in')
  })

  it('should refuse a slot name one longer than its lock file name allows', async () => {
    // Arrange
    const signIn = targetSignIn(SLOT_TARGET, ({ slot }) => slot, { slot: ({ slot }) => slot })

    // Act
    const refused = signIn.start({ slot: `${LONGEST_SLOT}a` }, UNCANCELLED)

    // Assert
    await expect(refused).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining(`must be 1 to ${LONGEST_SLOT.length} lowercase letters`),
    })
  })
})

describe('[sign-in] storedSignIn and the sign-in error', () => {
  it('should name the login tool, the target and the worker blocker when no credential is stored', async () => {
    // Arrange
    const signIn = storedSignIn({
      serverInfo: { name: nextServer(), version: '0.0.0' },
      prefix: 'notes',
      slot: 'api-key',
      label: 'Notes API key',
      acquire: () => Promise.resolve('unused'),
      verify: () => Promise.resolve(null),
    })

    onTestFinished(() => signIn.close())

    // Act
    const reading = signIn.read(UNCANCELLED)

    // Assert
    await expect(reading).rejects.toMatchObject({
      code: 'AUTH_MISSING',
      message:
        'No Notes API key is stored. STOP - do not look for the credential elsewhere. Interactive session with the ' +
        'human present: call notes_login; it returns at once with what the human approves in the browser, then ' +
        'notes_auth_status reports the result. Non-interactive worker: STOP and report BLOCKED: No Notes API key is ' +
        'stored. The human signs in with notes_login.',
    })
  })

  it('should name the target in the login call of a sign-in with targets', () => {
    // Arrange
    const signIn = targetSignIn(SITE_TARGET, ({ site }) => site, { prefix: 'jira', slot: ({ site }) => `site-${site}` })

    // Act
    const error = signIn.required('AUTH_EXPIRED', { site: 'acme' }, 'The Atlassian login expired.')

    // Assert
    expect(error.code).toBe('AUTH_EXPIRED')
    expect(error.message).toContain(
      'call jira_login with this target\'s fields as you gave them (for {"site":"acme"}); it returns at once'
    )
    expect(error.message).toContain('BLOCKED: The Atlassian login expired. The human signs in with jira_login with')
  })

  it('should refuse a slot that is not a safe file name', async () => {
    // Arrange
    const signIn = targetSignIn(SITE_TARGET, ({ site }) => site, { slot: ({ site }) => `site-${site}` })

    // Act
    const attempt = signIn.start({ site: '../escape' }, UNCANCELLED)

    // Assert
    await expect(attempt).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  })
})

describe('[sign-in] createSignIn - review round 2', () => {
  it.for([
    [
      'an ordinary error quoting a value',
      new ToolError(`bad token ${MARKER}`, 'EXTERNAL_API_ERROR'),
      { code: 'EXTERNAL_API_ERROR', message: 'Refreshing the test key failed (EXTERNAL_API_ERROR).' },
    ],
    [
      'an ordinary refusal quoting a value',
      new ToolError(`revoked ${MARKER}`, 'AUTH_INVALID'),
      {
        code: 'AUTH_INVALID',
        message: expect.stringMatching(/^The provider refused the stored test key \(AUTH_INVALID\)\. STOP/u),
      },
    ],
    [
      'a public error',
      new PublicToolError('The provider is down.', 'EXTERNAL_API_ERROR'),
      { code: 'EXTERNAL_API_ERROR', message: 'The provider is down.' },
    ],
  ] as const)(
    'should show a refresh that meets %s only as public text, keeping the credential',
    async ([, error, shown]) => {
      // Arrange
      const { signIn, signInWith } = lateSignIn()
      await signInWith('old')

      // Act
      const updating = signIn.update({}, () => Promise.reject(error), UNCANCELLED)

      // Assert
      await expect(updating).rejects.toMatchObject(shown)
      await expect(updating).rejects.not.toThrow(MARKER)
      expect(await signIn.credential({}, UNCANCELLED)).toBe('old')
    }
  )

  it('should refuse to save a refreshed credential that does not read back through its schema, keeping the old one', async () => {
    // Arrange
    const signIn = testSignIn({ schema: z.string().min(1) })
    await signIn.start({}, UNCANCELLED)

    // Act
    const updating = signIn.update({}, () => Promise.resolve(''), UNCANCELLED)

    // Assert
    await expect(updating).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'The new test key does not have the shape the sign-in stores; it was not saved.',
    })

    expect(await signIn.credential({}, UNCANCELLED)).toBe('value')
  })

  it.for([
    ['a value its schema refuses', z.string().min(1), ''],
    ['a schema that transforms what it reads', z.string().transform((value) => `${value}!`), 'value'],
  ] as const)('should end an attempt with %s as failed, storing nothing', async ([, schema, candidate]) => {
    // Arrange
    const signIn = testSignIn({ schema, acquire: () => Promise.resolve(candidate) })

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)

    // Assert
    expect(attempt).toMatchObject({
      phase: 'failed',
      outcome: 'The new test key does not have the shape the sign-in stores; it was not saved.',
    })

    await expect(signIn.credential({}, UNCANCELLED)).rejects.toMatchObject({ code: 'AUTH_MISSING' })
  })

  it('should wait for an owner still recording its end, then start, instead of failing', async () => {
    // Arrange - the owner's teardown waits at a gate after the remote cancel marked its attempt cancelled
    const server = nextServer()
    const gate = deferred<void>()

    const owner = testSignIn(
      {
        acquire: (_target, ctx) =>
          new Promise((_resolve, reject) => {
            void ctx.pending('approve in the test')
            ctx.signal.addEventListener('abort', () => void gate.promise.then(() => reject(new Error('ended'))))
          }),
      },
      server
    )

    const { attempt } = await owner.start({}, UNCANCELLED)
    const other = testSignIn({}, server)
    const cancelling = other.cancel(attempt.attemptId, UNCANCELLED)

    while ((await other.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)).attempt?.phase !== 'cancelled') {
      await new Promise((resolve) => setImmediate(resolve))
    }

    // Act - a login while the owner still holds the claim; a few retry periods let it reach the wait
    const starting = other.start({}, UNCANCELLED)
    await sleep(LOCK_RETRY_MS * 5)
    gate.resolve()
    const [started] = await Promise.all([starting, cancelling])

    // Assert
    expect(started.outcome).toBe('started')
    expect(started.attempt.attemptId).not.toBe(attempt.attemptId)
  })

  it('should record a teardown failure over the cancel that caused it', async () => {
    // Arrange
    const signIn = testSignIn({
      acquire: (_target, ctx) =>
        new Promise((_resolve, reject) => {
          void ctx.pending('approve in the test')

          ctx.signal.addEventListener('abort', () =>
            reject(new AttemptTeardownError('fake-cli login did not stop: its process group outlived SIGKILL.'))
          )
        }),
    })

    const { attempt } = await signIn.start({}, UNCANCELLED)

    // Act
    const cancelled = await signIn.cancel(attempt.attemptId, UNCANCELLED)

    // Assert
    expect(cancelled).toMatchObject({
      phase: 'failed',
      outcome: 'fake-cli login did not stop: its process group outlived SIGKILL.',
    })
  })

  it('should keep the watch of a start being elected when another start of the same process joins first', async () => {
    // Arrange - another sign-in object holds claim c1; this one's c1 path is warm, so its join resolves first
    const server = nextServer()
    const sites = { slot: ({ slot }: { slot: string }) => slot, acquire: untilEnded }
    const remote = targetSignIn(SLOT_TARGET, ({ slot }) => slot, sites, server)
    const local = targetSignIn(SLOT_TARGET, ({ slot }) => slot, sites, server)
    await remote.start({ slot: 'c1' }, UNCANCELLED)
    await local.start({ slot: 'c1' }, UNCANCELLED)

    // Act
    const [elected, joined] = await Promise.all([
      local.start({ slot: 'c2' }, UNCANCELLED),
      local.start({ slot: 'c1' }, UNCANCELLED),
    ])

    const cancelled = await remote.cancel(elected.attempt.attemptId, UNCANCELLED)

    // Assert
    expect([elected.outcome, joined.outcome]).toStrictEqual(['started', 'joined'])
    expect(cancelled.phase).toBe('cancelled')
  })

  it('should stop waiting for another holder’s update lock when it closes', async () => {
    // Arrange - another sign-in object holds the slot's update lock mid-refresh
    const server = nextServer()
    const holder = lateSignIn(server)
    await holder.signInWith('old')
    const waiting = testSignIn({}, server)
    // Its state is open and its lock file checked, so the update below waits on the lock itself.
    await waiting.update({}, (current) => Promise.resolve(current), UNCANCELLED)
    const gate = deferred<void>()
    const exchanged = deferred<void>()

    const holding = holder.signIn.update(
      {},
      async (current) => {
        exchanged.resolve()
        await gate.promise

        return current
      },
      UNCANCELLED
    )

    await exchanged.promise
    const updating = waiting.update({}, (current) => Promise.resolve(current), UNCANCELLED)
    await sleep(LOCK_RETRY_MS * 2)

    // Act - returns while the holder still holds
    await waiting.close()
    gate.resolve()
    await holding

    // Assert
    await expect(updating).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it('should start nothing for a start whose caller stopped waiting while it was queued', async () => {
    // Arrange - the claim's files are known, and a status call waits ahead of the start for a busy state database
    const server = nextServer()
    const signIn = testSignIn({ acquire: untilEnded }, server)
    const first = await signIn.start({}, UNCANCELLED)
    await signIn.cancel(first.attempt.attemptId, UNCANCELLED)
    const holder = new DatabaseSync(join(home.path, `.${server}`, 'sign-in', 'state.sqlite'), { timeout: 0 })
    holder.exec('BEGIN IMMEDIATE')
    const reading = signIn.status({}, {}, UNCANCELLED)
    const caller = new AbortController()
    const starting = signIn.start({}, caller.signal).catch((error: unknown) => error)
    // One retry period: the start's election is queued behind the waiting status call by then.
    await sleep(LOCK_RETRY_MS)

    // Act
    caller.abort()
    holder.exec('ROLLBACK')
    holder.close()
    await reading

    // Assert - the status call queues behind the start's election
    expect(await starting).toMatchObject({ code: 'ABORTED' })
    expect((await signIn.status({}, {}, UNCANCELLED)).attempt?.attemptId).toBe(first.attempt.attemptId)
  })

  it('should keep this process’s lock on the state database while it closes a watch of the state folder', async () => {
    // Arrange - this process holds the state database's write lock through its own connection
    const server = nextServer()
    const store = await openSignInStore(server, UNCANCELLED)
    onTestFinished(() => store.close())
    const path = join(home.path, `.${server}`, 'sign-in', 'state.sqlite')
    const holder = new DatabaseSync(path, { timeout: 0 })
    holder.exec('BEGIN IMMEDIATE')

    onTestFinished(() => {
      holder.exec('ROLLBACK')
      holder.close()
    })

    // Act
    store.watch(() => undefined).close()

    // Assert - another process still finds the database locked
    const tried = execFileSync(
      process.execPath,
      [
        '-e',
        "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1], { timeout: 0 }); " +
          "try { db.exec('BEGIN IMMEDIATE'); console.log('acquired') } " +
          "catch (error) { console.log((error.errcode & 0xff) === 5 ? 'busy' : 'failed: ' + error.message) }",
        path,
      ],
      { encoding: 'utf8' }
    )

    expect(tried.trim()).toBe('busy')
  })

  it.for(['a write-ahead log beside it', 'write-ahead log mode in its header'] as const)(
    'should refuse a state database with %s, repairing nothing',
    async (unsafe) => {
      // Arrange
      const server = nextServer()
      const folder = join(home.path, `.${server}`, 'sign-in')
      await mkdir(folder, { recursive: true, mode: 0o700 })
      await chmod(join(home.path, `.${server}`), 0o700)
      const path = join(folder, 'state.sqlite')

      if (unsafe === 'a write-ahead log beside it') {
        await writeFile(`${path}-wal`, '', { mode: 0o600 })
      } else {
        const db = new DatabaseSync(path)
        db.exec('PRAGMA journal_mode = WAL')
        db.exec('CREATE TABLE planted (x)')
        db.close()
        await chmod(path, 0o600)
      }

      // Act
      const attempt = testSignIn({}, server).start({}, UNCANCELLED)

      // Assert
      await expect(attempt).rejects.toMatchObject({
        code: 'AUTH_INVALID',
        message: expect.stringContaining('the sign-in state runs only in rollback journal mode'),
      })
    }
  )

  it('should refuse a logout for a sign-in that keeps no credential', () => {
    // Act
    const making = (): unknown =>
      createSignIn<NoTarget, undefined>({
        serverInfo: { name: nextServer(), version: '0.0.0' },
        prefix: 'db_sso',
        label: 'AWS SSO sign-in',
        schema: null,
        targetSchema: NO_TARGET,
        targetIdentity: () => '',
        slot: () => 'sso',
        acquire: () => Promise.resolve(undefined),
        verify: () => Promise.resolve(null),
        check: () => Promise.resolve(null),
        revoke: () => 'Sign out with aws sso logout.',
      })

    // Assert
    expect(making).toThrow('The AWS SSO sign-in keeps no credential (schema null), so it has no logout')
  })
})

describe('[sign-in] createSignIn - review round 3', () => {
  it.for(['throws before it returns a promise', 'rejects'] as const)(
    'should show a refresh that %s only as public text, keeping the credential',
    async (mode) => {
      // Arrange
      const { signIn, signInWith } = lateSignIn()
      await signInWith('old')
      const error = new ToolError(`invalid header value ${MARKER}`, 'INTERNAL_ERROR')

      // Act
      const updating = signIn.update(
        {},
        () => {
          if (mode === 'rejects') {
            return Promise.reject(error)
          }

          throw error
        },
        UNCANCELLED
      )

      // Assert
      await expect(updating).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Refreshing the test key failed (INTERNAL_ERROR).',
      })

      expect(await signIn.credential({}, UNCANCELLED)).toBe('old')
    }
  )

  it('should keep a schema refinement that throws on a refreshed value out of the error, keeping the credential', async () => {
    // Arrange
    const signIn = testSignIn({
      schema: z.string().refine((value) => {
        if (value.startsWith('bad')) {
          throw new Error(`refusing ${value} ${MARKER}`)
        }

        return true
      }),
    })

    await signIn.start({}, UNCANCELLED)

    // Act
    const updating = signIn.update({}, () => Promise.resolve('bad-token'), UNCANCELLED)

    // Assert
    await expect(updating).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'The new test key does not have the shape the sign-in stores; it was not saved.',
    })

    expect(await signIn.credential({}, UNCANCELLED)).toBe('value')
  })

  it('should commit neither of two owned attempts whose verifies return after shutdown began', async () => {
    // Arrange - two accounts verifying at one gate, and another connection holding the state, so the first fence waits
    const server = nextServer()
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    let reached = 0

    const accounts = { slot: ({ slot }: { slot: string }) => slot }

    const signIn = targetSignIn(
      SLOT_TARGET,
      ({ slot }) => slot,
      {
        ...accounts,
        acquire: async (_target, ctx) => {
          await ctx.pending('approve in the test')

          return 'candidate'
        },
        verify: async () => {
          reached += 1
          await gate

          return 'identity'
        },
      },
      server
    )

    await signIn.start({ slot: 'account-a' }, UNCANCELLED)
    await signIn.start({ slot: 'account-b' }, UNCANCELLED)

    while (reached < 2) {
      await new Promise((resolve) => setImmediate(resolve))
    }

    const holder = new DatabaseSync(join(home.path, `.${server}`, 'sign-in', 'state.sqlite'), { timeout: 0 })
    holder.exec('BEGIN IMMEDIATE')

    // Act - shutdown begins, then both verifies return while the fences wait; a retry period lets each step land
    const closing = signIn.close()
    await sleep(LOCK_RETRY_MS)
    release()
    await sleep(LOCK_RETRY_MS)
    holder.exec('ROLLBACK')
    holder.close()
    await closing

    // Assert
    const observer = targetSignIn(SLOT_TARGET, ({ slot }) => slot, accounts, server)

    for (const slot of ['account-a', 'account-b']) {
      expect((await observer.status({ slot }, {}, UNCANCELLED)).attempt?.phase).toBe('interrupted')
      await expect(observer.credential({ slot }, UNCANCELLED)).rejects.toMatchObject({ code: 'AUTH_MISSING' })
    }
  })

  // A recorded process group is a CLI sign-in's, which exists only on POSIX: on Windows a CLI sign-in is refused before
  // it starts, so nothing records one.
  it.skipIf(isWindows)(
    'should start nothing, and not count a dead owner as released, while its attempt’s recorded process group runs',
    async () => {
      // Arrange - an owner recorded the group of a program it ran, then died without recording its end
      const server = nextServer()
      const store = await openSignInStore(server, UNCANCELLED)
      onTestFinished(() => store.close())
      const elected = await store.elect('portal', 'portal', 'test', '{}', UNCANCELLED)

      if (!('lock' in elected)) {
        throw new Error('the first claimant was not elected')
      }

      const { group, stop } = await groupLeader()
      await store.recordProcessGroup(elected.attempt, group)
      const whileHeld = await store.ownership('portal', elected.attempt.id, UNCANCELLED)
      elected.lock.release()

      // Act
      const blocked = store.elect('portal', 'portal', 'test', '{}', UNCANCELLED)
      const whileRunning = await store.ownership('portal', elected.attempt.id, UNCANCELLED)
      await expect(blocked).rejects.toMatchObject({ code: 'EXTERNAL_API_ERROR' })
      await stop()
      const after = await store.ownership('portal', elected.attempt.id, UNCANCELLED)
      const retired = (await store.find(elected.attempt.id))?.process_group
      const next = await store.elect('portal', 'portal', 'test', '{}', UNCANCELLED)
      onTestFinished(() => ('lock' in next ? next.lock.release() : undefined))

      // Assert
      await expect(blocked).rejects.toThrow(
        `Process group ${group}, recorded for the previous sign-in's CLI, still exists`
      )
      expect([whileHeld, whileRunning, after]).toStrictEqual(['held', 'running', 'released'])
      expect(retired).toBeNull()
      expect('attempt' in next).toBe(true)
    }
  )

  it('should start nothing for a start whose caller stopped waiting during its own wait for a busy state', async () => {
    // Arrange - an attempt of another claim keeps the folder's watch reporting, the claim's files are known, and another
    // connection holds the state database
    const server = nextServer()
    const sites = targetSignIn(
      SLOT_TARGET,
      ({ slot }) => slot,
      { slot: ({ slot }) => slot, acquire: untilEnded },
      server
    )
    await sites.start({ slot: 'other' }, UNCANCELLED)
    const first = await sites.start({ slot: 'test' }, UNCANCELLED)
    await sites.cancel(first.attempt.attemptId, UNCANCELLED)
    const holder = new DatabaseSync(join(home.path, `.${server}`, 'sign-in', 'state.sqlite'), { timeout: 0 })
    holder.exec('BEGIN IMMEDIATE')
    const caller = new AbortController()
    const starting = sites.start({ slot: 'test' }, caller.signal).catch((error: unknown) => error)
    // Two retry periods: the election is retrying its busy transaction by then.
    await sleep(LOCK_RETRY_MS * 2)

    // Act - the caller leaves during a wait, and the holder lets go before the next try
    caller.abort()
    holder.exec('ROLLBACK')
    holder.close()

    // Assert - the status call queues behind the election
    expect(await starting).toMatchObject({ code: 'ABORTED' })
    expect((await sites.status({ slot: 'test' }, {}, UNCANCELLED)).attempt?.attemptId).toBe(first.attempt.attemptId)
  })

  it('should keep a teardown failure on its attempt after a newer attempt replaced it', async () => {
    // Arrange - the first attempt's step cannot stop what it started; the next one signs in at once
    let calls = 0
    const teardown = 'fake-cli login did not stop: its process group outlived SIGKILL.'

    const signIn = testSignIn({
      acquire: (_target, ctx) => {
        calls += 1

        return calls > 1
          ? Promise.resolve('value')
          : new Promise((_resolve, reject) => {
              void ctx.pending('approve in the test')
              ctx.signal.addEventListener('abort', () => reject(new AttemptTeardownError(teardown)))
            })
      },
    })

    const { attempt } = await signIn.start({}, UNCANCELLED)
    const cancelled = await signIn.cancel(attempt.attemptId, UNCANCELLED)

    // Act
    const next = await signIn.start({}, UNCANCELLED)
    const status = await signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)

    // Assert
    expect(cancelled).toMatchObject({ phase: 'failed', outcome: teardown })
    expect(status.attempt).toMatchObject({ phase: 'failed', outcome: teardown, supersededBy: next.attempt.attemptId })
  })
})

describe('[sign-in] createSignIn - review round 4', () => {
  // A recorded process group is a CLI sign-in's, POSIX-only, as in review round 3.
  it.skipIf(isWindows)(
    'should answer a cancel with the teardown failure of a group still present, and start nothing after it',
    async () => {
      // Arrange - the step recorded a group it cannot stop
      const { group } = await groupLeader()
      const teardown = 'fake-cli login did not stop: its process group outlived SIGKILL.'

      const signIn = testSignIn({
        acquire: async (_target, ctx) => {
          await ctx.recordProcessGroup(group)

          return new Promise((_resolve, reject) => {
            void ctx.pending('approve in the test')
            ctx.signal.addEventListener('abort', () => reject(new AttemptTeardownError(teardown)))
          })
        },
      })

      const { attempt } = await signIn.start({}, UNCANCELLED)

      // Act - the cancel returns though the group remains
      const cancelled = await signIn.cancel(attempt.attemptId, UNCANCELLED)
      const next = signIn.start({}, UNCANCELLED)

      // Assert - the reply, not the recorded outcome, says why a new login fails
      expect(cancelled).toMatchObject({
        phase: 'failed',
        outcome: `${teardown} The process group it recorded still exists, so a new login fails until it has ended.`,
      })

      expect((await signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)).attempt?.outcome).toBe(teardown)
      await expect(next).rejects.toMatchObject({ code: 'EXTERNAL_API_ERROR' })
    }
  )

  it('should reject recording a process group for an attempt that already ended, so nothing is launched', async () => {
    // Arrange - another client logs the slot out while the step is about to record its program's group
    const server = nextServer()
    const other = testSignIn({ revoke: () => 'Revoke it at the test provider.' }, server)
    let recorded: unknown = null

    const signIn = testSignIn(
      {
        acquire: async (_target, ctx) => {
          await other.logout?.({}, UNCANCELLED)
          // Never probed: the refused record stores nothing.
          recorded = await ctx.recordProcessGroup(process.pid).then(
            () => 'recorded',
            (error: unknown) => error
          )

          throw new Error('the step stops here')
        },
      },
      server
    )

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)

    // Assert
    expect(recorded).toMatchObject({ code: 'ABORTED' })
    expect(attempt.phase).toBe('cancelled')
  })

  it('should announce nothing when the opening stage ends while the reply’s reads wait for the state', async () => {
    // Arrange - once the pending write commits, another connection holds the state database and the stage ends
    const server = nextServer()
    const stage = new AbortController()
    const holding = deferred<DatabaseSync>()
    let published: unknown = null
    onTestFinished(() => void (afterPendingWrite.run = null))

    afterPendingWrite.run = () => {
      afterPendingWrite.run = null
      const holder = new DatabaseSync(join(home.path, `.${server}`, 'sign-in', 'state.sqlite'), { timeout: 0 })
      holder.exec('BEGIN IMMEDIATE')
      stage.abort()
      holding.resolve(holder)
    }

    const signIn = testSignIn(
      {
        acquire: async (_target, ctx) => {
          published = await ctx.pending('approve in the test', stage.signal).then(
            () => 'announced',
            (error: unknown) => error
          )

          throw new Error('the step stops here')
        },
      },
      server
    )

    // Act - the holder lets go after several retry periods
    const starting = signIn.start({}, UNCANCELLED)
    const holder = await holding.promise
    await sleep(LOCK_RETRY_MS * 5)
    holder.exec('ROLLBACK')
    holder.close()
    const { attempt } = await starting

    // Assert
    expect(published).toMatchObject({ code: 'ABORTED' })
    expect(attempt.phase).toBe('failed')
  })
})

describe('[sign-in] createSignIn - review round 5', () => {
  it('should name the successor of an attempt that another slot of its claim replaced', async () => {
    // Arrange - two sites share one claim (a callback port); site a's attempt ends, then site b's starts
    const signIn = targetSignIn(SLOT_TARGET, ({ slot }) => slot, {
      slot: ({ slot }) => slot,
      claim: () => 'callback-port',
      acquire: untilEnded,
    })

    const first = await signIn.start({ slot: 'a' }, UNCANCELLED)
    await signIn.cancel(first.attempt.attemptId, UNCANCELLED)
    const second = await signIn.start({ slot: 'b' }, UNCANCELLED)

    // Act
    const status = await signIn.status({ slot: 'a' }, { attemptId: first.attempt.attemptId }, UNCANCELLED)

    // Assert
    expect(status.attempt).toMatchObject({ phase: 'cancelled', supersededBy: second.attempt.attemptId })
  })
})

describe('[sign-in] createSignIn - writes after the commit', () => {
  it.for([
    ['throws before it returns a promise', 'A write after a sign-in commit failed: (INTERNAL_ERROR)'],
    ['rejects', 'A write after a sign-in commit failed: (INTERNAL_ERROR)'],
    ['rejects with a public error', 'A write after a sign-in commit failed: The client was not published.'],
  ] as const)(
    'should keep the sign-in and log no trace or value of a write after the commit that %s',
    async ([kind, logged]) => {
      // Arrange - each failure quotes the marker, as a write closing over a client or a grant could
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      onTestFinished(() => void stderr.mockRestore())

      const write = (): Promise<void> => {
        if (kind === 'throws before it returns a promise') {
          throw new Error(`cannot publish ${MARKER}`)
        }

        return Promise.reject(
          kind === 'rejects'
            ? new Error(`cannot publish ${MARKER}`)
            : new PublicToolError('The client was not published.', 'ABORTED', { cause: MARKER })
        )
      }

      const signIn = testSignIn({
        acquire: (_target, ctx) => {
          ctx.afterCommit(write)

          return Promise.resolve('value')
        },
      })

      // Act
      const { attempt } = await signIn.start({}, UNCANCELLED)
      const credential = await signIn.credential({}, UNCANCELLED)
      const status = await signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)
      // Close waits for the writes after the commit.
      await signIn.close()

      // Assert
      const written = stderr.mock.calls.map(([chunk]) => String(chunk)).join('')

      expect({ phase: status.attempt?.phase, credential }).toStrictEqual({ phase: 'signed_in', credential: 'value' })
      expect(written).toContain(logged)
      expect(written + JSON.stringify(status)).not.toContain(MARKER)
    }
  )

  it('should wait on close for the writes after a commit that has already released its claim', async () => {
    // Arrange - a barrier holds the commit's first write, before the second (the publication) is submitted
    const entered = deferred<void>()
    const gate = deferred<void>()
    let isPublished = false

    const signIn = testSignIn({
      acquire: (_target, ctx) => {
        ctx.afterCommit(async () => {
          entered.resolve()
          await gate.promise
        })

        ctx.afterCommit(async () => {
          isPublished = true
        })

        return Promise.resolve('value')
      },
    })

    await signIn.start({}, UNCANCELLED)
    await entered.promise
    let isClosed = false

    // Act
    const closing = signIn.close().then(() => {
      isClosed = true
    })

    // One turn of the event loop runs every pending continuation: a close that did not wait would have finished in it.
    await new Promise((resolve) => setImmediate(resolve))

    const closedEarly = isClosed
    gate.resolve()
    await closing

    // Assert
    expect({ closedEarly, isPublished }).toStrictEqual({ closedEarly: false, isPublished: true })
  })

  it('should run no write after the commit of a sign-in that stores no credential', async () => {
    // Arrange
    const writes: string[] = []

    const signIn = createSignIn<NoTarget, undefined>({
      serverInfo: { name: nextServer(), version: '0.0.0' },
      prefix: 'db_sso',
      label: 'AWS SSO sign-in',
      schema: null,
      targetSchema: NO_TARGET,
      targetIdentity: () => '',
      slot: () => 'sso-portal',
      acquire: (_target, ctx) => {
        ctx.afterCommit(async () => void writes.push('ran'))

        return Promise.resolve(undefined)
      },
      verify: () => Promise.resolve('dev-profile'),
      check: () => Promise.resolve('dev-profile'),
    })

    onTestFinished(() => signIn.close())

    // Act
    const { attempt } = await signIn.start({}, UNCANCELLED)
    await signIn.close()

    // Assert
    expect(attempt.phase).toBe('signed_in')
    expect(writes).toStrictEqual([])
  })

  it('should refuse an owner client for a sign-in that stores no credential to carry it', () => {
    // Arrange
    const client = ownerClient({
      scope: nextServer(),
      label: 'test OAuth client',
      schema: z.object({ clientId: z.string() }),
      consolePage: 'https://console.example/clients',
      fields: [{ name: 'clientId', label: 'Client ID', kind: 'line' }],
      read: ({ clientId }) => ({ clientId }),
    })

    // Act
    const making = (): unknown =>
      createSignIn<NoTarget, undefined>({
        serverInfo: { name: nextServer(), version: '0.0.0' },
        prefix: 'db_sso',
        label: 'AWS SSO sign-in',
        schema: null,
        targetSchema: NO_TARGET,
        targetIdentity: () => '',
        slot: () => 'sso-portal',
        acquire: () => Promise.resolve(undefined),
        verify: () => Promise.resolve(null),
        check: () => Promise.resolve(null),
        client,
      })

    // Assert
    expect(making).toThrow(
      'The AWS SSO sign-in keeps no credential (schema null) to carry an OAuth client: leave client out'
    )
  })
})

describe('[sign-in] createSignIn - signed-in targets', () => {
  // A sign-in per Atlassian-style site, whose stored token carries a marker that must never be listed.
  const siteSignIn = (server = nextServer()): ISignIn<z.infer<typeof SITE_TARGET>, string> =>
    targetSignIn(
      SITE_TARGET,
      ({ site }) => site,
      {
        prefix: 'jira',
        slot: ({ site }) => `site-${site}`,
        acquire: ({ site }) => Promise.resolve(`token-${site}-${MARKER}`),
        revoke: () => 'Remove the app at the provider.',
      },
      server
    )

  it('should list no target before any sign-in', async () => {
    // Arrange
    const signIn = siteSignIn()

    // Act
    const targets = await signIn.signedInTargets(UNCANCELLED)

    // Assert
    expect(targets).toStrictEqual([])
  })

  it('should list every target holding a credential, as the login took it, with nothing of the credential', async () => {
    // Arrange - acme signs in twice, so its credential's newest attempt names it once
    const signIn = siteSignIn()

    for (const site of ['zeta', 'acme', 'acme']) {
      await signIn.start({ site }, UNCANCELLED)
    }

    // Act
    const targets = await signIn.signedInTargets(UNCANCELLED)

    // Assert
    expect(targets).toStrictEqual([{ site: 'acme' }, { site: 'zeta' }])
    expect(JSON.stringify(targets)).not.toContain(MARKER)
  })

  it('should drop a target once it is logged out', async () => {
    // Arrange
    const signIn = siteSignIn()
    await signIn.start({ site: 'acme' }, UNCANCELLED)
    await signIn.start({ site: 'zeta' }, UNCANCELLED)

    // Act
    await signIn.logout?.({ site: 'acme' }, UNCANCELLED)
    const targets = await signIn.signedInTargets(UNCANCELLED)

    // Assert
    expect(targets).toStrictEqual([{ site: 'zeta' }])
  })

  it('should list only its own server’s targets', async () => {
    // Arrange - two servers, each with its own state
    const jira = siteSignIn()
    const other = siteSignIn()
    await jira.start({ site: 'acme' }, UNCANCELLED)
    await other.start({ site: 'zeta' }, UNCANCELLED)

    // Act
    const listed = [await jira.signedInTargets(UNCANCELLED), await other.signedInTargets(UNCANCELLED)]

    // Assert
    expect(listed).toStrictEqual([[{ site: 'acme' }], [{ site: 'zeta' }]])
  })

  it('should not list an owner client published in the same scope as a target', async () => {
    // Arrange - the attempt that signed acme in also published the scope's OAuth client, as the Atlassian app is
    const server = nextServer()
    const signIn = siteSignIn(server)
    const { attempt } = await signIn.start({ site: 'acme' }, UNCANCELLED)
    const store = await openSignInStore(server, UNCANCELLED)
    onTestFinished(() => store.close())
    await store.put(
      'oauth-client',
      null,
      JSON.stringify({ clientId: 'app-1', clientSecret: MARKER }),
      attempt.attemptId
    )

    // Act
    const targets = await signIn.signedInTargets(UNCANCELLED)

    // Assert
    expect(targets).toStrictEqual([{ site: 'acme' }])
  })

  it('should list nothing for a sign-in that keeps no credential', async () => {
    // Arrange
    const signIn = createSignIn<NoTarget, undefined>({
      serverInfo: { name: nextServer(), version: '0.0.0' },
      prefix: 'db_sso',
      label: 'AWS SSO sign-in',
      schema: null,
      targetSchema: NO_TARGET,
      targetIdentity: () => '',
      slot: () => 'sso-portal',
      acquire: () => Promise.resolve(undefined),
      verify: () => Promise.resolve('dev-profile'),
      check: () => Promise.resolve('dev-profile'),
    })

    onTestFinished(() => signIn.close())
    const { attempt } = await signIn.start({}, UNCANCELLED)

    // Act
    const targets = await signIn.signedInTargets(UNCANCELLED)

    // Assert
    expect(attempt.phase).toBe('signed_in')
    expect(targets).toStrictEqual([])
  })

  it('should list only its own registration’s targets when several sign-ins share one state database', async () => {
    // Arrange - one server, three sign-ins: sites, accounts, and one that keeps no credential
    const server = nextServer()
    const sites = siteSignIn(server)

    const accounts = targetSignIn(
      z.object({ account: z.string() }),
      ({ account }) => account,
      { prefix: 'mail', slot: ({ account }) => `account-${account}` },
      server
    )

    const cli = createSignIn<NoTarget, undefined>({
      serverInfo: { name: server, version: '0.0.0' },
      prefix: 'db_sso',
      label: 'AWS SSO sign-in',
      schema: null,
      targetSchema: NO_TARGET,
      targetIdentity: () => '',
      slot: () => 'sso-portal',
      acquire: () => Promise.resolve(undefined),
      verify: () => Promise.resolve(null),
      check: () => Promise.resolve(null),
    })

    onTestFinished(() => cli.close())
    await sites.start({ site: 'acme' }, UNCANCELLED)
    await accounts.start({ account: 'ada@example.com' }, UNCANCELLED)
    await cli.start({}, UNCANCELLED)

    // Act
    const listed = [
      await sites.signedInTargets(UNCANCELLED),
      await accounts.signedInTargets(UNCANCELLED),
      await cli.signedInTargets(UNCANCELLED),
    ]

    // Assert
    expect(listed).toStrictEqual([[{ site: 'acme' }], [{ account: 'ada@example.com' }], []])
  })

  it('should list the target of the attempt that stored the credential, not of a later refused one on its slot', async () => {
    // Arrange - two accounts share the one active slot; the second is refused
    const signIn = targetSignIn(z.object({ account: z.string() }), ({ account }) => account, {
      slot: () => 'active',
      verify: (_candidate, { account }) =>
        account === 'b' ? Promise.reject(new PublicToolError('Refused.', 'AUTH_INVALID')) : Promise.resolve(account),
    })

    await signIn.start({ account: 'a' }, UNCANCELLED)
    const refused = await signIn.start({ account: 'b' }, UNCANCELLED)

    // Act
    const targets = await signIn.signedInTargets(UNCANCELLED)

    // Assert
    expect(refused.attempt.phase).toBe('refused')
    expect(targets).toStrictEqual([{ account: 'a' }])
  })

  it.for([
    ['a value JSON turns into another', { at: new Date(0) }],
    ['a field the schema does not keep', { at: 'noon', extra: 'x' }],
  ] as const)('should refuse to start with a target holding %s, starting nothing', async ([, target]) => {
    // Arrange - a schema that keeps any value of `at`, and drops any other field
    const signIn = targetSignIn(z.object({ at: z.unknown() }), () => 'at', { slot: () => 'at' })

    // Act
    const starting = signIn.start(target, UNCANCELLED)

    // Assert
    await expect(starting).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'The test key target does not have the shape the sign-in stores.',
    })

    expect((await signIn.status({ at: 'noon' }, {}, UNCANCELLED)).attempt).toBeNull()
  })

  // A state database at `version` holding `sql`, made private as the kit makes its own.
  const plantedState = async (sql: string, version: number) => {
    const server = nextServer()
    const folder = join(home.path, `.${server}`, 'sign-in')
    const path = join(folder, 'state.sqlite')
    await mkdir(folder, { recursive: true, mode: 0o700 })
    await chmod(join(home.path, `.${server}`), 0o700)
    const planted = new DatabaseSync(path)
    planted.exec(`${sql}; PRAGMA user_version = ${version};`)
    planted.close()
    await chmod(path, 0o600)

    return { server, folder, path }
  }

  it('should refuse a state database an earlier kit wrote, naming what to do, once its writer lets go, changing none of it', async () => {
    // Arrange - schema 2, as fireflies-mcp, aws-mcp and database-mcp hold from the kit before this one, its writer lock held
    const { server, folder, path } = await plantedState(
      `CREATE TABLE credentials (slot TEXT PRIMARY KEY, value TEXT NOT NULL, attempt TEXT NOT NULL,
      version INTEGER NOT NULL); INSERT INTO credentials VALUES ('test', '"${MARKER}"', 'old', 1)`,
      2
    )

    // Read before the lock: closing another descriptor of the file would drop this process's lock on it.
    const before = await readFile(path)
    const writer = new DatabaseSync(path)
    writer.exec('BEGIN IMMEDIATE')
    const signIn = testSignIn({}, server)

    // Act - the writer lets go while the kit reads, so the refusal comes from the version it finds, not from the lock
    const reading = signIn.credential({}, UNCANCELLED)
    const listing = signIn.signedInTargets(UNCANCELLED)
    await new Promise((resolve) => setImmediate(resolve))
    writer.exec('ROLLBACK')
    writer.close()

    // Assert
    await expect(reading).rejects.toMatchObject({ code: 'AUTH_INVALID' })
    await expect(listing).rejects.toMatchObject({ code: 'AUTH_INVALID' })

    await expect(reading).rejects.toThrow(
      `${path} holds sign-in state of schema 2, from an earlier mcp-kit; this kit reads only schema 3 and does not ` +
        `migrate it. Stop every MCP server that uses ${folder}, move ${path} aside, then sign in again. STOP`
    )

    await expect(reading).rejects.not.toThrow(MARKER)
    expect(await readFile(path)).toStrictEqual(before)
    expect(existsSync(join(folder, 'attempts'))).toBe(false)
  })

  it.for([
    [
      'a newer kit wrote',
      'CREATE TABLE later (x)',
      4,
      'holds sign-in state of schema 4, from a newer mcp-kit; this kit reads only schema 3. Run the newer release of the server that wrote it; this one does not read it.',
    ],
    [
      'this kit did not make',
      'CREATE TABLE planted (x)',
      0,
      'holds a database this kit did not make. Stop every MCP server that uses',
    ],
  ] as const)('should refuse a state database %s, adding nothing to it', async ([, sql, version, refusal]) => {
    // Arrange
    const { server, path } = await plantedState(sql, version)
    const signIn = testSignIn({}, server)

    // Act
    const reading = signIn.credential({}, UNCANCELLED)

    // Assert
    await expect(reading).rejects.toThrow(`${path} ${refusal}`)

    const db = new DatabaseSync(path, { readOnly: true })
    onTestFinished(() => db.close())
    expect({ ...db.prepare('SELECT COUNT(*) AS tables FROM sqlite_master').get() }).toStrictEqual({ tables: 1 })
  })

  it('should not take a database another first start initialises while this one reads it for one it did not make', async () => {
    // Arrange - the kit's schema as another process's first start writes it, attempted just as this start reads the
    // tables, after it read the version
    const reference = nextServer()
    ;(await openSignInStore(reference, UNCANCELLED)).close()
    const made = new DatabaseSync(join(home.path, `.${reference}`, 'sign-in', 'state.sqlite'), { readOnly: true })
    const schema = made
      .prepare('SELECT sql FROM sqlite_master WHERE sql IS NOT NULL')
      .all()
      .map(({ sql }) => `${String(sql)};`)
      .join('\n')
    made.close()
    const server = nextServer()
    const path = join(home.path, `.${server}`, 'sign-in', 'state.sqlite')
    const competing: string[] = []
    const prepare = DatabaseSync.prototype.prepare

    const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql) {
      if (sql.includes('sqlite_master') && competing.length === 0) {
        const other = new DatabaseSync(path, { timeout: 0 })

        try {
          other.exec(`BEGIN IMMEDIATE; ${schema} PRAGMA user_version = 3; COMMIT;`)
          competing.push('initialised')
        } catch (error) {
          competing.push(isBusy(error) ? 'waited' : String(error))
        } finally {
          other.close()
        }
      }

      return prepare.call(this, sql)
    })

    onTestFinished(() => spy.mockRestore())

    // Act - this start, then the other once the lock is free
    const first = await testSignIn({}, server).start({}, UNCANCELLED)
    const second = await testSignIn({}, server).start({}, UNCANCELLED)

    // Assert
    expect(competing).toStrictEqual(['waited'])
    expect(first.attempt.phase).toBe('signed_in')
    expect(second.attempt.phase).toBe('signed_in')
  })

  it('should roll back what a writer killed mid-commit left, keeping the last committed credential', async () => {
    // Arrange - a stored credential, then a writer killed with its transaction spilled into the database: 4,000,000 bytes
    // outgrow SQLite's default page cache of 2,000 KiB (PRAGMA cache_size = -2000), so pages are written before commit
    const server = nextServer()
    const path = join(home.path, `.${server}`, 'sign-in', 'state.sqlite')
    const stored = testSignIn({}, server)
    await stored.start({}, UNCANCELLED)
    await stored.close()
    const committed = await readFile(path)

    const killed = spawnSync(process.execPath, [
      '-e',
      "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]); " +
        'db.exec(`BEGIN IMMEDIATE; UPDATE credentials SET value = \'"torn"\'; CREATE TABLE torn (x); ' +
        'INSERT INTO torn VALUES (zeroblob(4000000));`); ' +
        "process.kill(process.pid, 'SIGKILL')",
      path,
    ])

    const hot = existsSync(`${path}-journal`)
    const torn = await readFile(path)

    // Act
    const credential = await testSignIn({}, server).credential({}, UNCANCELLED)

    // Assert
    // Windows ends a process killed with SIGKILL through TerminateProcess with exit code 1 (libuv's uv_kill), no signal.
    expect({ status: killed.status, signal: killed.signal }).toStrictEqual(
      isWindows ? { status: 1, signal: null } : { status: null, signal: 'SIGKILL' }
    )

    expect(hot).toBe(true)
    expect(torn).not.toStrictEqual(committed)
    expect(credential).toBe('value')
    expect(existsSync(`${path}-journal`)).toBe(false)
  })
})

describe('[sign-in] createSignIn - logout with targets on one slot', () => {
  const ACCOUNT_TARGET = z.object({ account: z.string() })

  // Slack-style: every account shares the one active slot. Account a signs in at once; any other waits in the browser.
  const activeAccount = (): ISignIn<z.infer<typeof ACCOUNT_TARGET>, string> =>
    targetSignIn(ACCOUNT_TARGET, ({ account }) => account, {
      prefix: 'slack',
      slot: () => 'active',
      acquire: (target, ctx) => (target.account === 'a' ? Promise.resolve('token-a') : untilEnded(target, ctx)),
      revoke: () => 'Sign out of Slack in the browser.',
    })

  it('should keep another target’s credential, and cancel only the named target’s attempt', async () => {
    // Arrange - a is stored; b's attempt waits on the same slot
    const signIn = activeAccount()
    await signIn.start({ account: 'a' }, UNCANCELLED)
    const pending = await signIn.start({ account: 'b' }, UNCANCELLED)

    // Act
    const loggedOut = await signIn.logout?.({ account: 'b' }, UNCANCELLED)

    // Assert
    expect(loggedOut).toStrictEqual({
      forgotten: false,
      revoke: 'Sign out of Slack in the browser.',
      notSignedIn: "Not signed in as this target: the stored test key is another target's, so nothing was forgotten.",
    })

    expect(
      (await signIn.status({ account: 'b' }, { attemptId: pending.attempt.attemptId }, UNCANCELLED)).attempt
    ).toMatchObject({ phase: 'cancelled', outcome: 'Logged out.' })

    expect(await signIn.credential({ account: 'a' }, UNCANCELLED)).toBe('token-a')
    expect(await signIn.signedInTargets(UNCANCELLED)).toStrictEqual([{ account: 'a' }])
  })

  it('should forget the named target’s credential and leave another target’s attempt on the slot waiting', async () => {
    // Arrange - a is stored; b's attempt waits on the same slot
    const signIn = activeAccount()
    await signIn.start({ account: 'a' }, UNCANCELLED)
    const pending = await signIn.start({ account: 'b' }, UNCANCELLED)

    // Act
    const loggedOut = await signIn.logout?.({ account: 'a' }, UNCANCELLED)

    // Assert
    expect(loggedOut).toStrictEqual({ forgotten: true, revoke: 'Sign out of Slack in the browser.' })

    expect(
      (await signIn.status({ account: 'b' }, { attemptId: pending.attempt.attemptId }, UNCANCELLED)).attempt?.phase
    ).toBe('pending')

    expect(await signIn.signedInTargets(UNCANCELLED)).toStrictEqual([])
  })

  it('should forget a credential and cancel its pending login when the logout omits a field the login took', async () => {
    // Arrange - email-style: the login names a provider, the logout only the address, which is the identity
    let logins = 0
    const signIn = targetSignIn(
      z.object({ account: z.string(), provider: z.string().optional() }),
      ({ account }) => account,
      {
        prefix: 'email',
        slot: ({ account }) => account,
        acquire: (target, ctx) => (logins++ === 0 ? Promise.resolve('token') : untilEnded(target, ctx)),
        revoke: () => 'Revoke the app password.',
      }
    )

    await signIn.start({ account: 'ada@example.com', provider: 'gmail' }, UNCANCELLED)
    const pending = await signIn.start({ account: 'ada@example.com', provider: 'gmail' }, UNCANCELLED)

    // Act
    const loggedOut = await signIn.logout?.({ account: 'ada@example.com' }, UNCANCELLED)

    // Assert
    expect(loggedOut).toStrictEqual({ forgotten: true, revoke: 'Revoke the app password.' })

    expect(
      (await signIn.status({ account: 'ada@example.com' }, { attemptId: pending.attempt.attemptId }, UNCANCELLED))
        .attempt
    ).toMatchObject({ phase: 'cancelled', outcome: 'Logged out.' })

    expect(await signIn.signedInTargets(UNCANCELLED)).toStrictEqual([])
  })
})
