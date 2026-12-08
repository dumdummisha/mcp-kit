import { type FSWatcher } from 'node:fs'
import { join } from 'node:path'

import { z } from 'zod'

import { errorMessage, ToolError } from './errors.js'
import { sleep } from './format.js'
import { loadOnce } from './load-once.js'
import { Logger } from './logger.js'
import { writePrivateFile } from './private-files.js'
import { type IServerInfo } from './results.js'
import {
  assertSignInName,
  type IAttempt,
  type ISignInStore,
  LIVE_PHASES,
  openSignInStore,
  removeFile,
  type StoredPhase,
} from './sign-in-store.js'
import { runSubprocess } from './subprocess.js'

// A sign-in runs as an attempt, owned by the process that started it and seen by every other: `start` claims the
// target's slot, publishes the attempt and returns once the browser is open, while the attempt goes on until the human
// finishes in the browser, someone cancels it or logs out, or its process ends. There is no kit deadline on it: nothing
// measured or documented gives one, and `cancel` is the way out of an abandoned attempt.

export const BROWSER_COMMAND = process.platform === 'darwin' ? 'open' : 'xdg-open'

// How long the browser command has to hand a page to the browser. The login call waits for it before it returns, and
// the shortest tool-call limit measured among the clients is Antigravity's 180 s (develop-mcp-servers, clients.md), so a
// hung opener fails the attempt no later than the client stops waiting for the login.
const BROWSER_OPEN_TIMEOUT_MS = 180_000

// How often a refresh waiting for another's update lock tries it again. One try costs 6.6 µs (measured on an Apple
// M-series laptop with a second process holding the lock), so waiting costs under 0.1% of one core, and the wait adds at
// most this much to a refresh that is itself a provider round trip.
const UPDATE_RETRY_MS = 10

const logger = new Logger('SignIn')

export const NO_TARGET = z.object({})

export type NoTarget = z.infer<typeof NO_TARGET>

export type AttemptPhase = StoredPhase | 'superseded'

export type AuthErrorCode = 'AUTH_MISSING' | 'AUTH_EXPIRED' | 'AUTH_INVALID'

export interface IAttemptView {
  readonly attemptId: string
  // The target as JSON, as the login tool took it.
  readonly target: string
  readonly phase: AttemptPhase
  // What the human approves in the browser, once the attempt is pending.
  readonly approve?: string
  readonly outcome?: string
  readonly identity?: string
}

export interface IStartResult {
  // started: this call started it; joined: the attempt already in flight for the same target; busy: another target's
  // attempt holds what this one needs; starting: another process claimed it this moment and has not published it yet.
  readonly outcome: 'started' | 'joined' | 'busy' | 'starting'
  readonly attempt: IAttemptView | null
}

// Whether the stored credential works now, apart from any attempt: unknown when the check could not reach a verdict,
// such as when the provider is unreachable.
export interface ICredentialCheck {
  readonly state: 'works' | 'missing' | 'expired' | 'refused' | 'unknown'
  readonly identity?: string
  readonly detail?: string
}

export interface ISignInStatus {
  readonly attempt: IAttemptView | null
  readonly credential: ICredentialCheck
}

// What an attempt's acquire step gets from the lifecycle.
export interface IAttemptContext {
  readonly attemptId: string
  // Aborts when the attempt is cancelled (from any process), logged out, or its process shuts down.
  readonly signal: AbortSignal
  // Writes the page to a private launch file of the attempt and opens the browser on the file's path, so no process
  // argument carries what the page holds. The file goes when the attempt ends.
  readonly launch: (html: string) => Promise<void>
  // A private path for a helper file of the attempt, removed when the attempt ends and at the claim's next start.
  readonly attemptFile: (kind: 'opener') => string
  // Publishes what the human approves; the login call returns with it.
  readonly pending: (approve: string) => void
}

export interface ISignInOptions<TTarget, TCredential> {
  readonly serverInfo: IServerInfo
  // The tools' prefix, for example "jira": <prefix>_login, <prefix>_auth_status, <prefix>_login_cancel, <prefix>_logout.
  readonly prefix: string
  // What is signed in, as the human knows it, for example "Fireflies API key" or "Atlassian sign-in".
  readonly label: string
  // The stored credential's shape, checked on every read.
  readonly schema: z.ZodType<TCredential>
  // The credential's slot for a target, for example "site-acme".
  readonly slot: (target: TTarget) => string
  // What an attempt for the target claims, when targets share it (a fixed callback port); the slot otherwise.
  readonly claim?: (target: TTarget) => string
  // Gets a candidate credential with the human in the browser.
  readonly acquire: (target: TTarget, ctx: IAttemptContext) => Promise<TCredential>
  // Checks a candidate before it replaces the stored credential: the identity it signs in, or null when the check proves
  // access without one. Throws a ToolError with an AUTH_ code to refuse it.
  readonly verify: (candidate: TCredential, target: TTarget, signal: AbortSignal) => Promise<string | null>
  // Checks the stored credential now, for status, in the same terms.
  readonly check: (target: TTarget, signal: AbortSignal) => Promise<string | null>
  // Where the human revokes the grant at the provider. A sign-in with a local grant to forget gets a logout.
  readonly revoke?: (target: TTarget) => string
}

export interface ISignIn<TTarget, TCredential> {
  readonly serverInfo: IServerInfo
  readonly prefix: string
  readonly label: string
  readonly start: (target: TTarget, signal: AbortSignal) => Promise<IStartResult>
  readonly status: (target: TTarget, attemptId: string | undefined, signal: AbortSignal) => Promise<ISignInStatus>
  readonly cancel: (attemptId: string, signal: AbortSignal) => Promise<IAttemptView>
  readonly logout:
    | ((target: TTarget, signal: AbortSignal) => Promise<{ readonly forgotten: boolean; readonly revoke: string }>)
    | undefined
  // The stored credential, read on every call so a new sign-in takes effect at once. Throws the sign-in error when none
  // is stored.
  readonly credential: (target: TTarget, signal: AbortSignal) => Promise<TCredential>
  // Replaces the stored credential with what `refresh` makes of it, serialized with every other update of the slot
  // across processes. Once it holds the slot the work runs to the end whatever the caller's signal does, which only
  // stops the wait for the slot, so a rotated token is never lost half way. A commit or logout that came first wins.
  readonly update: (
    target: TTarget,
    refresh: (current: TCredential) => Promise<TCredential>,
    signal: AbortSignal
  ) => Promise<TCredential>
  // The sign-in error for the target, naming its login tool.
  readonly required: (code: AuthErrorCode, target: TTarget, problem: string) => SignInRequiredError
  // Ends the attempts this process owns, as interrupted, and closes the state. For serveOverStdio's close.
  readonly close: () => Promise<void>
}

// The one sign-in error: a problem, then what an interactive session and a non-interactive worker each do.
export class SignInRequiredError extends ToolError {
  constructor(
    code: AuthErrorCode,
    public readonly problem: string,
    login: string,
    status: string
  ) {
    super(
      `${problem} STOP - do not look for the credential elsewhere. Interactive session with the human present: call ` +
        `${login}; it returns at once with what the human approves in the browser, then ${status} reports the ` +
        `result. Non-interactive worker: STOP and report BLOCKED: ${problem} The human signs in with ${login}.`,
      code
    )

    this.name = 'SignInRequiredError'
  }
}

interface IOwned {
  readonly controller: AbortController
  readonly done: Promise<void>
}

export const createSignIn = <TTarget, TCredential>({
  serverInfo,
  prefix,
  label,
  schema,
  slot: slotOf,
  claim: claimOf = slotOf,
  acquire,
  verify,
  check,
  revoke,
}: ISignInOptions<TTarget, TCredential>): ISignIn<TTarget, TCredential> => {
  // Opened once, whichever caller comes first; a caller's signal only stops its own wait.
  const store = loadOnce(() => openSignInStore(serverInfo.name, new AbortController().signal))
  const owned = new Map<string, IOwned>()
  let watcher: FSWatcher | null = null

  const names = (target: TTarget): { slot: string; claim: string } => ({
    slot: assertSignInName(slotOf(target), 'slot'),
    claim: assertSignInName(claimOf(target), 'claim'),
  })

  const loginCall = (target: TTarget): string => {
    const shown = JSON.stringify(target)

    return shown === '{}' ? `${prefix}_login` : `${prefix}_login with ${shown}`
  }

  const required = (code: AuthErrorCode, target: TTarget, problem: string): SignInRequiredError =>
    new SignInRequiredError(code, problem, loginCall(target), `${prefix}_auth_status`)

  const view = (state: ISignInStore, attempt: IAttempt): IAttemptView => {
    const newest = state.latest(attempt.claim, attempt.slot)
    const isSuperseded = newest !== null && newest.id !== attempt.id

    return {
      attemptId: attempt.id,
      target: attempt.target,
      phase: isSuperseded ? 'superseded' : attempt.phase,
      ...(attempt.approve === null ? {} : { approve: attempt.approve }),
      ...(isSuperseded ? { outcome: `replaced by attempt ${newest.id}` } : optional('outcome', attempt.outcome)),
      ...optional('identity', attempt.identity),
    }
  }

  // An attempt this process owns ends once the state says it is no longer live: another process cancelled it or logged
  // its slot out.
  const checkOwned = (state: ISignInStore): void => {
    for (const [id, { controller }] of owned) {
      if (!isLive(state.find(id))) {
        controller.abort('cancelled')
      }
    }
  }

  const parse = (target: TTarget, value: string): TCredential => {
    try {
      return schema.parse(JSON.parse(value))
    } catch {
      throw required('AUTH_INVALID', target, `The stored ${label} is unreadable.`)
    }
  }

  // Run with the claim's owner lock held: the attempt keeps it until it ends.
  const begin = async (
    state: ISignInStore,
    target: TTarget,
    { slot, claim }: { slot: string; claim: string },
    release: () => void
  ): Promise<IAttemptView> => {
    let attempt: IAttempt

    try {
      await state.removeLeftovers(claim)
      attempt = state.publish(claim, slot, JSON.stringify(target))
    } catch (error) {
      release()
      throw error
    }

    const controller = new AbortController()
    const files: string[] = []
    let report = (_view: IAttemptView): void => undefined
    const reported = new Promise<IAttemptView>((resolve) => (report = resolve))

    const attemptFile = (kind: string, extension = ''): string => {
      const path = join(state.directory, `${kind}-${claim}-${attempt.id}${extension}`)
      files.push(path)

      return path
    }

    const ctx: IAttemptContext = {
      attemptId: attempt.id,
      signal: controller.signal,
      launch: async (html) => {
        const path = attemptFile('launch', '.html')
        await writePrivateFile(path, html, { signal: controller.signal })

        const { exitCode } = await runSubprocess({
          command: BROWSER_COMMAND,
          args: [path],
          timeoutMs: BROWSER_OPEN_TIMEOUT_MS,
          label: BROWSER_COMMAND,
          signal: controller.signal,
        })

        if (exitCode !== 0) {
          throw new ToolError(
            `The ${label} needs a desktop browser on this machine; ${BROWSER_COMMAND} exited with code ${exitCode}.`,
            'INTERNAL_ERROR'
          )
        }
      },
      attemptFile: (kind) => attemptFile(kind),
      pending: (approve) => {
        if (state.pending(attempt, approve)) {
          report(view(state, state.find(attempt.id) ?? attempt))
        }
      },
    }

    const done = (async () => {
      try {
        // An acquire step ends on ctx.signal (its listener closed, its CLI reaped), so a cancel returns once it has.
        const candidate = await acquire(target, ctx)
        const identity = await verify(candidate, target, controller.signal)
        // A commit after a cancel, a logout or a newer attempt changes nothing: the fence refuses it.
        state.commit(attempt, JSON.stringify(candidate), identity)
      } catch (error) {
        state.settle(attempt, endPhase(error, controller.signal), errorMessage(error))
      } finally {
        await Promise.all(files.map(removeFile)).catch((error: unknown) =>
          logger.warn('Removing the files of a sign-in attempt failed', error)
        )

        // After an await, so the entry set below is always there to delete.
        owned.delete(attempt.id)

        if (owned.size === 0) {
          watcher?.close()
          watcher = null
        }

        release()
        report(view(state, state.find(attempt.id) ?? attempt))
      }
    })().catch((error: unknown) => logger.error('Recording the end of a sign-in attempt failed', error))

    owned.set(attempt.id, { controller, done })

    watcher ??= state
      .watch(() => checkOwned(state))
      .on('error', (error) => {
        logger.error('Watching the sign-in state failed; a cancel from another process is not seen', error)
      })

    return reported
  }

  // Only the holder of the owner lock decides that a live attempt lost its owner: a contender's BEGIN IMMEDIATE fails
  // while the owner lives, however long it waits for the human.
  const classify = (state: ISignInStore, claim: string): void => {
    const newest = state.latest(claim)

    if (newest === null || !isLive(newest) || owned.has(newest.id)) {
      return
    }

    const lock = state.tryLock(ownerLock(claim))

    if (lock !== null) {
      try {
        state.interrupt(claim)
      } finally {
        lock.release()
      }
    }
  }

  const credential = async (target: TTarget, signal: AbortSignal): Promise<TCredential> => {
    const state = await openWith(store, signal)
    const stored = state.read(names(target).slot)

    if (stored === null) {
      throw required('AUTH_MISSING', target, `No ${label} is stored.`)
    }

    return parse(target, stored.value)
  }

  return {
    serverInfo,
    prefix,
    label,
    start: async (target, signal) => {
      const state = await openWith(store, signal)
      const slots = names(target)
      const lock = state.tryLock(ownerLock(slots.claim))

      if (lock === null) {
        const holder = state.latest(slots.claim)

        if (!isLive(holder)) {
          return { outcome: 'starting', attempt: null }
        }

        return { outcome: holder.slot === slots.slot ? 'joined' : 'busy', attempt: view(state, holder) }
      }

      return { outcome: 'started', attempt: await untilAborted(begin(state, target, slots, lock.release), signal) }
    },
    status: async (target, attemptId, signal) => {
      const state = await openWith(store, signal)
      const slots = names(target)
      const found = attemptId === undefined ? state.latest(slots.claim, slots.slot) : state.find(attemptId)

      if (attemptId !== undefined && found === null) {
        throw new ToolError(`There is no sign-in attempt ${attemptId}.`, 'NOT_FOUND')
      }

      if (found !== null) {
        classify(state, found.claim)
      }

      const attempt = found === null ? null : state.find(found.id)

      return {
        attempt: attempt === null ? null : view(state, attempt),
        credential: await liveCheck(check, target, signal),
      }
    },
    cancel: async (attemptId, signal) => {
      const state = await openWith(store, signal)
      const cancelled = state.cancel(attemptId, `cancelled with ${prefix}_login_cancel`)

      if (cancelled === null) {
        throw new ToolError(`There is no sign-in attempt ${attemptId}.`, 'NOT_FOUND')
      }

      checkOwned(state)
      // An attempt this process owns has closed its listener and ended its child once this returns.
      await owned.get(attemptId)?.done

      return view(state, state.find(attemptId) ?? cancelled)
    },
    logout:
      revoke === undefined
        ? undefined
        : async (target, signal) => {
            const state = await openWith(store, signal)
            const forgotten = state.logout(names(target).slot)
            checkOwned(state)

            return { forgotten, revoke: revoke(target) }
          },
    credential,
    update: async (target, refresh, signal) => {
      const state = await openWith(store, signal)
      const { slot } = names(target)
      let lock = state.tryLock(`${slot}.update.lock`)

      while (lock === null) {
        if (signal.aborted) {
          throw new ToolError(`Waiting to refresh the ${label} was aborted.`, 'ABORTED')
        }

        await sleep(UPDATE_RETRY_MS)
        lock = state.tryLock(`${slot}.update.lock`)
      }

      try {
        const stored = state.read(slot)

        if (stored === null) {
          throw required('AUTH_MISSING', target, `No ${label} is stored.`)
        }

        const current = parse(target, stored.value)
        const next = await refresh(current)

        if (next === current || state.replace(slot, stored.version, JSON.stringify(next))) {
          return next
        }

        // A commit or a logout came first: what it left stands.
        return await credential(target, signal)
      } finally {
        lock.release()
      }
    },
    required,
    close: async () => {
      for (const { controller } of owned.values()) {
        controller.abort('closed')
      }

      await Promise.all([...owned.values()].map(({ done }) => done))
      watcher?.close()
      watcher = null
      const state = await store.current?.catch(() => null)
      // Forgotten once closed, so a second close does nothing and a later call opens the state again.
      store.reset()
      state?.close()
    },
  }
}

export interface IStoredSignInOptions {
  readonly serverInfo: IServerInfo
  readonly prefix: string
  // The credential's slot, for example "api-key".
  readonly slot: string
  readonly label: string
  readonly acquire: (ctx: IAttemptContext) => Promise<string>
  // Checks a secret with the cheapest call it authorizes: the identity it signs in, or null for proof of access alone.
  readonly verify: (secret: string, signal: AbortSignal) => Promise<string | null>
  readonly revoke?: string
}

export interface IStoredSignIn extends ISignIn<NoTarget, string> {
  // The stored secret, for the server's API code.
  readonly read: (signal: AbortSignal) => Promise<string>
}

// A secret the human pastes (an API key, a personal access token), stored once verified.
export const storedSignIn = ({
  serverInfo,
  prefix,
  slot,
  label,
  acquire,
  verify,
  revoke,
}: IStoredSignInOptions): IStoredSignIn => {
  const signIn: ISignIn<NoTarget, string> = createSignIn<NoTarget, string>({
    serverInfo,
    prefix,
    label,
    schema: z.string(),
    slot: () => slot,
    acquire: (_target, ctx) => acquire(ctx),
    verify: (secret, _target, signal) => verify(secret, signal),
    check: async (target, signal) => verify(await signIn.credential(target, signal), signal),
    ...(revoke === undefined ? {} : { revoke: () => revoke }),
  })

  return { ...signIn, read: (signal) => signIn.credential({}, signal) }
}

const ownerLock = (claim: string): string => `${claim}.owner.lock`

const isLive = (attempt: IAttempt | null): attempt is IAttempt =>
  attempt !== null && (LIVE_PHASES as readonly string[]).includes(attempt.phase)

const optional = <TKey extends string>(key: TKey, value: string | null): { [key in TKey]?: string } =>
  (value === null ? {} : { [key]: value }) as { [key in TKey]?: string }

const openWith = (store: { load: () => Promise<ISignInStore> }, signal: AbortSignal): Promise<ISignInStore> =>
  untilAborted(store.load(), signal)

// How an attempt that threw ends: a refusal by the provider or the human, or a failure here.
const endPhase = (error: unknown, signal: AbortSignal): StoredPhase => {
  if (signal.aborted) {
    return signal.reason === 'closed' ? 'interrupted' : 'cancelled'
  }

  return error instanceof ToolError && error.code.startsWith('AUTH_') ? 'refused' : 'failed'
}

const liveCheck = async <TTarget>(
  check: (target: TTarget, signal: AbortSignal) => Promise<string | null>,
  target: TTarget,
  signal: AbortSignal
): Promise<ICredentialCheck> => {
  try {
    const identity = await check(target, signal)

    return { state: 'works', ...optional('identity', identity) }
  } catch (error) {
    const detail = error instanceof SignInRequiredError ? error.problem : errorMessage(error)
    const states = { AUTH_MISSING: 'missing', AUTH_EXPIRED: 'expired', AUTH_INVALID: 'refused' } as const
    const state =
      error instanceof ToolError && Object.hasOwn(states, error.code) ? states[error.code as AuthErrorCode] : 'unknown'

    return { state, detail }
  }
}

// The caller stops waiting when its signal aborts; the work goes on.
const untilAborted = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise((resolve, reject) => {
    const onAbort = (): void => reject(new ToolError('Stopped waiting; the sign-in goes on.', 'ABORTED'))

    if (signal.aborted) {
      onAbort()

      return
    }

    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
