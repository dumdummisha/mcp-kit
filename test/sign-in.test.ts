import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { z } from 'zod'
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { ToolError } from '../src/errors.js'
import { createSignIn, type IAttemptContext, type ISignIn, type NoTarget, storedSignIn } from '../src/sign-in.js'
import { openSignInStore } from '../src/sign-in-store.js'

// The module reads the home folder through node:os; this file's home is a private temporary folder, so no test touches
// the user's own state.
const { home } = vi.hoisted(() => ({ home: { path: '' } }))

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()

  return { ...os, homedir: () => home.path }
})

home.path = await mkdtemp(join(tmpdir(), 'mcp-kit-sign-in-'))

afterAll(() => rm(home.path, { recursive: true, force: true }))

const UNCANCELLED = new AbortController().signal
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

const nextServer = (): string => {
  serverCount += 1

  return `kit-sign-in-${serverCount}`
}

// A sign-in whose candidate arrives when the test says. With a verify gate set, verifying the candidate waits for it
// without heeding a cancel, as a provider call already sent does, so its commit can arrive after the attempt ended.
const lateSignIn = (server = nextServer()) => {
  const candidates: IDeferred<string>[] = []
  const contexts: IAttemptContext[] = []
  const verifying = deferred<void>()
  let verifyGate: Promise<void> | null = null

  const signIn: ISignIn<NoTarget, string> = createSignIn<NoTarget, string>({
    serverInfo: { name: server, version: '0.0.0' },
    prefix: 'test',
    label: 'test key',
    schema: z.string(),
    slot: () => 'test',
    // Like the kit's acquire steps, it ends when the attempt is cancelled.
    acquire: (_target, ctx) => {
      const candidate = deferred<string>()
      candidates.push(candidate)
      contexts.push(ctx)
      ctx.pending('approve in the test')

      return new Promise((resolve, reject) => {
        void candidate.promise.then(resolve)
        ctx.signal.addEventListener('abort', () => reject(new Error('the attempt ended')))
      })
    },
    verify: async (candidate) => {
      verifying.resolve()
      await verifyGate

      return `identity-${candidate}`
    },
    check: async (target, signal) => `checked-${await signIn.credential(target, signal)}`,
    revoke: () => 'Revoke it at the test provider.',
  })

  onTestFinished(() => signIn.close())

  const holdVerify = (gate: Promise<void>): Promise<void> => {
    verifyGate = gate

    return verifying.promise
  }

  // Signs in with `value`, start to commit.
  const signInWith = async (value: string): Promise<void> => {
    await signIn.start({}, UNCANCELLED)
    candidates.at(-1)?.resolve(value)
    await settled(contexts.length - 1)
  }

  // Resolves once the attempt numbered `index` has ended: its state shows no live phase.
  const settled = async (index: number): Promise<void> => {
    const id = contexts[index]?.attemptId

    while ((await signIn.status({}, id, UNCANCELLED)).attempt?.phase === 'pending') {
      await new Promise((resolve) => setImmediate(resolve))
    }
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

    // Assert
    expect(started).toStrictEqual({
      outcome: 'started',
      attempt: { attemptId: contexts[0]?.attemptId, target: '{}', phase: 'pending', approve: 'approve in the test' },
    })

    expect(await signIn.status({}, undefined, UNCANCELLED)).toStrictEqual({
      attempt: {
        attemptId: contexts[0]?.attemptId,
        target: '{}',
        phase: 'signed_in',
        approve: 'approve in the test',
        identity: 'identity-first',
      },
      credential: { state: 'works', identity: 'checked-first' },
    })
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
    // Arrange - the second attempt's candidate is being verified
    const { signIn, candidates, contexts, signInWith, settled, holdVerify } = lateSignIn()
    await signInWith('old')
    await signIn.start({}, UNCANCELLED)
    const attemptId = contexts[1]?.attemptId ?? ''
    const gate = deferred<void>()
    const verifying = holdVerify(gate.promise)
    candidates[1]?.resolve('late')
    await verifying

    // Act - the verified candidate arrives after the attempt ended
    const ended = ending === 'cancel' ? signIn.cancel(attemptId, UNCANCELLED) : signIn.logout?.({}, UNCANCELLED)
    await new Promise((resolve) => setImmediate(resolve))
    gate.resolve()
    await ended
    await settled(1)

    // Assert
    const status = await signIn.status({}, attemptId, UNCANCELLED)
    expect(status.attempt?.phase).toBe('cancelled')

    expect(status.credential).toStrictEqual(
      ending === 'cancel'
        ? { state: 'works', identity: 'checked-old' }
        : { state: 'missing', detail: 'No test key is stored.' }
    )
  })

  it('should refuse a commit of an attempt a newer attempt of the claim replaced', async () => {
    // Arrange - the old owner lost its lock, and a new claimant published after it
    const store = await openSignInStore(nextServer(), UNCANCELLED)
    onTestFinished(() => store.close())
    const old = store.publish('test', 'test', '{}')
    const newer = store.publish('test', 'test', '{}')

    // Act
    const isCommitted = store.commit(old, '"late"', null)

    // Assert
    expect(isCommitted).toBe(false)
    expect(store.read('test')).toBeNull()
    expect(store.find(old.id)?.phase).toBe('interrupted')
    expect(store.find(newer.id)?.phase).toBe('starting')
  })

  it('should show an older attempt of the target as superseded and an unknown id as not found', async () => {
    // Arrange
    const { signIn, contexts, signInWith } = lateSignIn()
    await signInWith('one')
    await signInWith('two')

    // Act
    const older = await signIn.status({}, contexts[0]?.attemptId, UNCANCELLED)
    const unknown = signIn.status({}, 'no-such-attempt', UNCANCELLED)

    // Assert
    expect(older.attempt).toMatchObject({
      phase: 'superseded',
      outcome: `replaced by attempt ${contexts[1]?.attemptId}`,
    })
    await expect(unknown).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('should end an attempt it owns as interrupted when it closes', async () => {
    // Arrange
    const server = nextServer()
    const { signIn, contexts } = lateSignIn(server)
    await signIn.start({}, UNCANCELLED)
    const observer = lateSignIn(server).signIn

    // Act
    await signIn.close()
    const status = await observer.status({}, contexts[0]?.attemptId, UNCANCELLED)

    // Assert
    expect(contexts[0]?.signal.aborted).toBe(true)
    expect(status.attempt).toMatchObject({ phase: 'interrupted' })
  })

  it.for([
    ['a refusal', new ToolError('the provider said no', 'AUTH_INVALID'), 'refused'],
    ['a local failure', new Error('the disk is full'), 'failed'],
  ] as const)('should end an attempt whose acquire step meets %s as %s', async ([, error, phase]) => {
    // Arrange
    const signIn = createSignIn<NoTarget, string>({
      serverInfo: { name: nextServer(), version: '0.0.0' },
      prefix: 'test',
      label: 'test key',
      schema: z.string(),
      slot: () => 'test',
      acquire: () => Promise.reject(error),
      verify: () => Promise.resolve(null),
      check: () => Promise.resolve(null),
    })

    onTestFinished(() => signIn.close())

    // Act
    const started = await signIn.start({}, UNCANCELLED)

    // Assert
    expect(started.attempt).toMatchObject({ phase, outcome: error.message })
  })
})

describe('[sign-in] createSignIn - update', () => {
  it('should serialize two updates of one credential, each seeing the other’s result', async () => {
    // Arrange
    const { signIn, signInWith } = lateSignIn()
    await signInWith('0')
    const gate = deferred<void>()

    // Act
    const first = signIn.update(
      {},
      async (current) => {
        await gate.promise

        return String(Number(current) + 1)
      },
      UNCANCELLED
    )

    const second = signIn.update({}, (current) => Promise.resolve(String(Number(current) + 1)), UNCANCELLED)
    await new Promise((resolve) => setTimeout(resolve))
    gate.resolve()

    // Assert
    expect(await Promise.all([first, second])).toStrictEqual(['1', '2'])
    expect(await signIn.credential({}, UNCANCELLED)).toBe('2')
  })

  it('should finish an update whose caller stopped waiting, so a rotated credential is never lost', async () => {
    // Arrange
    const { signIn, signInWith } = lateSignIn()
    await signInWith('old')
    const gate = deferred<void>()
    const caller = new AbortController()

    // Act - the caller gives up while the refresh is under way
    const updating = signIn.update(
      {},
      async () => {
        caller.abort()
        await gate.promise

        return 'rotated'
      },
      caller.signal
    )

    gate.resolve()

    // Assert
    expect(await updating).toBe('rotated')
    expect(await signIn.credential({}, UNCANCELLED)).toBe('rotated')
  })

  it('should not let an update undo a logout that came first', async () => {
    // Arrange
    const { signIn, signInWith } = lateSignIn()
    await signInWith('old')
    const gate = deferred<void>()

    const updating = signIn.update(
      {},
      async () => {
        await gate.promise

        return 'refreshed'
      },
      UNCANCELLED
    )

    // Act
    await new Promise((resolve) => setTimeout(resolve))
    await signIn.logout?.({}, UNCANCELLED)
    gate.resolve()

    // Assert
    await expect(updating).rejects.toMatchObject({ code: 'AUTH_MISSING' })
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
    const signIn = createSignIn<{ site: string }, string>({
      serverInfo: { name: nextServer(), version: '0.0.0' },
      prefix: 'jira',
      label: 'Atlassian sign-in',
      schema: z.string(),
      slot: ({ site }) => `site-${site}`,
      acquire: () => Promise.resolve(''),
      verify: () => Promise.resolve(null),
      check: () => Promise.resolve(null),
    })

    // Act
    const error = signIn.required('AUTH_EXPIRED', { site: 'acme' }, 'The Atlassian login expired.')

    // Assert
    expect(error.code).toBe('AUTH_EXPIRED')
    expect(error.message).toContain('call jira_login with {"site":"acme"}; it returns at once')
    expect(error.message).toContain('BLOCKED: The Atlassian login expired. The human signs in with jira_login with')
  })

  it('should report an unreachable provider as unknown, apart from the attempt', async () => {
    // Arrange - the provider answers the sign-in, then stops answering
    let isReachable = true

    const signIn = storedSignIn({
      serverInfo: { name: nextServer(), version: '0.0.0' },
      prefix: 'notes',
      slot: 'api-key',
      label: 'Notes API key',
      acquire: () => Promise.resolve('key-1'),
      verify: () =>
        isReachable
          ? Promise.resolve('ada')
          : Promise.reject(new ToolError('Notes API timed out after 30s.', 'TIMEOUT')),
    })

    onTestFinished(() => signIn.close())
    await signIn.start({}, UNCANCELLED)
    isReachable = false

    // Act
    const status = await signIn.status({}, undefined, UNCANCELLED)

    // Assert
    expect(status.attempt).toMatchObject({ phase: 'signed_in', identity: 'ada' })
    expect(status.credential).toStrictEqual({ state: 'unknown', detail: 'Notes API timed out after 30s.' })
  })

  it('should refuse a slot that is not a safe file name', async () => {
    // Arrange
    const signIn = createSignIn<{ site: string }, string>({
      serverInfo: { name: nextServer(), version: '0.0.0' },
      prefix: 'jira',
      label: 'Atlassian sign-in',
      schema: z.string(),
      slot: ({ site }) => `site-${site}`,
      acquire: () => Promise.resolve(''),
      verify: () => Promise.resolve(null),
      check: () => Promise.resolve(null),
    })

    onTestFinished(() => signIn.close())

    // Act
    const attempt = signIn.start({ site: '../escape' }, UNCANCELLED)

    // Assert
    await expect(attempt).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  })
})
