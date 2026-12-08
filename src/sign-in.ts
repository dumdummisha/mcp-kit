import { type FSWatcher } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { z } from 'zod'

import { PublicToolError, ToolError } from './errors.js'
import { loadOnce } from './load-once.js'
import { Logger } from './logger.js'
import { UnsafePrivateFileError, writePrivateFile } from './private-files.js'
import { type IServerInfo } from './results.js'
import {
  type AttemptEnd,
  assertSignInName,
  type IAttempt,
  isLivePhase,
  type ISignInStore,
  LOCK_RETRY_MS,
  openSignInStore,
  type StoredPhase,
} from './sign-in-store.js'
import { sleep } from './format.js'
import { runSubprocess } from './subprocess.js'

// A sign-in runs as an attempt, owned by the process that started it and seen by every other: `start` claims the
// target's slot, publishes the attempt and returns once the browser is open, while the attempt goes on until the human
// finishes in the browser, someone cancels it or logs out, or its process ends. There is no kit deadline on it: nothing
// measured or documented gives one, and `cancel` is the way out of an abandoned attempt.
//
// What an attempt records and shows is public by construction: an outcome is the message of a PublicToolError or a
// fixed text for its phase and code, never another error's message, which can quote a pasted value or a provider's
// reply. Identity and approval texts are public outputs of the package's own steps.

export const BROWSER_COMMAND = process.platform === 'darwin' ? 'open' : 'xdg-open'

// How long opening the browser may take, for the kit's opener and a CLI's alike. The login call waits for it before it
// returns, and the shortest tool-call limit measured among the clients is Antigravity's 180 s (develop-mcp-servers,
// clients.md): an outer bound, so a hung opener fails the attempt no later than the client stops waiting.
export const BROWSER_OPEN_TIMEOUT_MS = 180_000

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
  // started: this call started it; joined: the attempt in flight for the same target; busy: another target's attempt
  // holds what this one needs.
  readonly outcome: 'started' | 'joined' | 'busy'
  readonly attempt: IAttemptView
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
  // The shared approval namespace, for a sign-in that declares one.
  readonly scope?: string
  // Present only when asked for: it calls the provider.
  readonly credential?: ICredentialCheck
}

export interface IStatusQuery {
  // An attempt of the target; the target's latest without it.
  readonly attemptId?: string
  // Runs the provider check of the stored credential; without it status reads only local state.
  readonly checkCredential?: boolean
}

// What an attempt's acquire step gets from the lifecycle. An acquire step ends when `signal` aborts (its listener
// closed, its child ended): a cancel returns once it has.
export interface IAttemptContext {
  readonly attemptId: string
  // Aborts when the attempt is cancelled (from any process), logged out, or its process shuts down.
  readonly signal: AbortSignal
  // Writes the page to a private launch file of the attempt and opens the browser on the file's path, so no process
  // argument carries what the page holds. The file goes when the attempt ends.
  readonly launch: (html: string) => Promise<void>
  // A private path for a helper file of the attempt, removed when the attempt ends and at the claim's next start.
  readonly attemptFile: (kind: 'opener') => string
  // Publishes what the human approves (public text); the login call returns with it.
  readonly pending: (approve: string) => Promise<void>
}

export interface ISignInOptions<TTarget, TCredential> {
  readonly serverInfo: IServerInfo
  // The tools' prefix, for example "jira": <prefix>_login, <prefix>_auth_status, <prefix>_login_cancel, <prefix>_logout.
  readonly prefix: string
  // What is signed in, as the human knows it, for example "Fireflies API key" or "Atlassian sign-in".
  readonly label: string
  // The namespace whose folder ~/.<scope>/ holds the attempts and credentials, for an approval two servers share (two
  // servers on one AWS SSO cache identity name the same scope and slot); the server's name without it.
  readonly scope?: string
  // The stored credential's shape, checked on every read; null when the credential lives outside the kit (an external
  // CLI's cache), and the attempt records its phase only.
  readonly schema: z.ZodType<TCredential> | null
  // The credential's slot for a target, for example "site-acme".
  readonly slot: (target: TTarget) => string
  // What an attempt for the target claims, when targets share it (a fixed callback port); the slot otherwise.
  readonly claim?: (target: TTarget) => string
  // Gets a candidate credential with the human in the browser.
  readonly acquire: (target: TTarget, ctx: IAttemptContext) => Promise<TCredential>
  // Checks a candidate before it replaces the stored credential: the public identity it signs in (an account, never the
  // credential), or null when the check proves access without one. Throws a ToolError with an AUTH_ code to refuse it.
  readonly verify: (candidate: TCredential, target: TTarget, signal: AbortSignal) => Promise<string | null>
  // Checks the stored credential now with the provider, for status, in the same terms.
  readonly check: (target: TTarget, signal: AbortSignal) => Promise<string | null>
  // Where the human revokes the grant at the provider. A sign-in with a local grant to forget gets a logout.
  readonly revoke?: (target: TTarget) => string
}

export interface ISignIn<TTarget, TCredential> {
  readonly serverInfo: IServerInfo
  readonly prefix: string
  readonly label: string
  readonly start: (target: TTarget, signal: AbortSignal) => Promise<IStartResult>
  readonly status: (target: TTarget, query: IStatusQuery, signal: AbortSignal) => Promise<ISignInStatus>
  // Returns once the owner has ended the attempt: its listener closed and its child gone, or the owner dead.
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
  // Graceful shutdown, for serveOverStdio's close: admits no more work, records the attempts this process owns as
  // interrupted before ending them (so a late commit is fenced), and waits for every call in flight, a refresh between
  // its exchange and its save included. A process killed outright gets none of this: its locks go with it, its attempts
  // read as interrupted, and a refresh it had exchanged but not saved is lost.
  readonly close: () => Promise<void>
}

// The one sign-in error: a problem (public), then what an interactive session and a non-interactive worker each do.
export class SignInRequiredError extends PublicToolError {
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

// Why the lifecycle ended an attempt it owns.
type EndReason = 'cancelled' | 'closed' | 'unwatched'

const OUTCOMES: Record<EndReason, string> = {
  cancelled: 'The attempt was cancelled.',
  closed: 'The server process that owned it shut down.',
  unwatched: 'Watching for a cancel from another client failed, so the attempt ended. Start a new login.',
}

interface IOwned {
  readonly attempt: IAttempt
  readonly controller: AbortController
  readonly done: Promise<void>
}

export const createSignIn = <TTarget, TCredential>({
  serverInfo,
  prefix,
  label,
  scope,
  schema,
  slot: slotOf,
  claim: claimOf = slotOf,
  acquire,
  verify,
  check,
  revoke,
}: ISignInOptions<TTarget, TCredential>): ISignIn<TTarget, TCredential> => {
  const folder = assertSignInName(scope ?? serverInfo.name, 'scope')
  // Opened once, whichever caller comes first; a caller's signal only stops its own wait.
  const store = loadOnce(() => openSignInStore(folder, new AbortController().signal))
  const owned = new Map<string, IOwned>()
  const inFlight = new Set<Promise<unknown>>()
  let isClosing = false
  let watcher: FSWatcher | null = null

  const names = (target: TTarget): { slot: string; claim: string } => ({
    slot: assertSignInName(slotOf(target), 'slot'),
    claim: assertSignInName(claimOf(target), 'claim'),
  })

  const loginCall = (target: TTarget | undefined): string => {
    const shown = JSON.stringify(target ?? {})

    return shown === '{}' ? `${prefix}_login` : `${prefix}_login with ${shown}`
  }

  const required = (code: AuthErrorCode, target: TTarget | undefined, problem: string): SignInRequiredError =>
    new SignInRequiredError(code, problem, loginCall(target), `${prefix}_auth_status`)

  // Every call that uses the state, tracked from its entry so close waits for it; none is admitted once closing.
  const admit = <T>(
    target: TTarget | undefined,
    signal: AbortSignal,
    work: (state: ISignInStore) => Promise<T>
  ): Promise<T> => {
    if (isClosing) {
      return Promise.reject(new ToolError(`The ${label} is shutting down.`, 'ABORTED'))
    }

    // A state file found unsafe, at open or at a lock's first use, is the sign-in error with the file's recovery.
    const running = (async () => work(await untilAborted(store.load(), signal)))().catch((error: unknown) => {
      throw error instanceof UnsafePrivateFileError ? required('AUTH_INVALID', target, error.message) : error
    })

    const forget = (): void => void inFlight.delete(running)
    inFlight.add(running)
    running.then(forget, forget)

    return running
  }

  const view = async (state: ISignInStore, attempt: IAttempt): Promise<IAttemptView> => {
    const newest = await state.latest(attempt.claim, attempt.slot)
    const isSuperseded = newest !== null && newest.id !== attempt.id

    return {
      attemptId: attempt.id,
      target: attempt.target,
      phase: isSuperseded ? 'superseded' : attempt.phase,
      ...optional('approve', attempt.approve),
      ...(isSuperseded ? { outcome: `Replaced by attempt ${newest.id}.` } : optional('outcome', attempt.outcome)),
      ...optional('identity', attempt.identity),
    }
  }

  const endAll = (reason: EndReason): void => {
    for (const { controller } of owned.values()) {
      controller.abort(reason)
    }
  }

  // An attempt this process owns ends once the state says it is no longer live: another process cancelled it or logged
  // its slot out. Losing this watch loses the only way another client can end an attempt, so it ends them all.
  const checkOwned = (state: ISignInStore): void => {
    void (async () => {
      for (const [id, { controller }] of owned) {
        if (!isLivePhase((await state.find(id))?.phase)) {
          controller.abort('cancelled')
        }
      }
    })().catch(() => endAll('unwatched'))
  }

  const parse = (target: TTarget, value: string, shape: z.ZodType<TCredential>): TCredential => {
    try {
      return shape.parse(JSON.parse(value))
    } catch {
      throw required('AUTH_INVALID', target, `The stored ${label} is unreadable.`)
    }
  }

  const storedShape = (): z.ZodType<TCredential> => {
    if (schema === null) {
      throw new ToolError(
        `The ${label} keeps no credential of its own; its provider's tools hold it.`,
        'INTERNAL_ERROR'
      )
    }

    return schema
  }

  const credentialIn = async (state: ISignInStore, target: TTarget, signal: AbortSignal): Promise<TCredential> => {
    const shape = storedShape()
    const stored = await state.read(names(target).slot, signal)

    if (stored === null) {
      throw required('AUTH_MISSING', target, `No ${label} is stored.`)
    }

    return parse(target, stored.value, shape)
  }

  const begin = async (state: ISignInStore, target: TTarget, signal: AbortSignal): Promise<IStartResult> => {
    const { slot, claim } = names(target)

    // Subscribed before the attempt exists, so no cancel of it goes unseen; a failure here leaves no attempt behind.
    watcher ??= state.watch(() => checkOwned(state)).on('error', () => endAll('unwatched'))

    const elected = await state.elect(claim, slot, JSON.stringify(target), signal).catch((error: unknown) => {
      closeIdleWatcher()
      throw error
    })

    if ('holder' in elected) {
      closeIdleWatcher()

      return { outcome: elected.holder.slot === slot ? 'joined' : 'busy', attempt: await view(state, elected.holder) }
    }

    const { attempt, lock } = elected

    // Published after close began, so close never saw it: it ends at once. From here to owned.set nothing awaits.
    if (isClosing) {
      await state.finish(attempt, { phase: 'interrupted', outcome: OUTCOMES.closed }, lock)
      closeIdleWatcher()

      return { outcome: 'started', attempt: await view(state, (await state.find(attempt.id)) ?? attempt) }
    }

    const controller = new AbortController()
    let attemptFolder = ''
    let report = (_view: IAttemptView): void => undefined
    let fail = (_error: unknown): void => undefined

    const reported = new Promise<IAttemptView>((resolve, reject) => {
      report = resolve
      fail = reject
    })

    const ctx: IAttemptContext = {
      attemptId: attempt.id,
      signal: controller.signal,
      launch: async (html) => {
        const path = join(attemptFolder, `launch-${attempt.id}.html`)
        await writePrivateFile(path, html, { signal: controller.signal })

        const { exitCode } = await runSubprocess({
          command: BROWSER_COMMAND,
          args: [path],
          timeoutMs: BROWSER_OPEN_TIMEOUT_MS,
          label: BROWSER_COMMAND,
          signal: controller.signal,
        })

        if (exitCode !== 0) {
          throw new PublicToolError(
            `The ${label} needs a desktop browser on this machine; ${BROWSER_COMMAND} exited with code ${exitCode}.`,
            'INTERNAL_ERROR'
          )
        }
      },
      attemptFile: (kind) => join(attemptFolder, `${kind}-${attempt.id}`),
      pending: async (approve) => {
        // A fence that refuses means the attempt was cancelled first: it ends now, whether or not a watch event came.
        if (await state.pending(attempt, approve)) {
          report(await view(state, (await state.find(attempt.id)) ?? attempt))
        } else {
          controller.abort('cancelled')
        }
      },
    }

    const done = (async () => {
      let end: AttemptEnd

      try {
        attemptFolder = await state.attemptFolder(claim)
        const candidate = await acquire(target, ctx)
        const identity = await verify(candidate, target, controller.signal)
        end = { phase: 'signed_in', value: schema === null ? null : JSON.stringify(candidate), identity }
      } catch (error) {
        end = ending(error, controller.signal)
      }

      if (attemptFolder !== '') {
        await rm(attemptFolder, { recursive: true, force: true }).catch((error: unknown) =>
          logger.warn('Removing the files of a sign-in attempt failed', error)
        )
      }

      // A commit after a cancel, a logout, a shutdown or a newer attempt changes nothing: the fence refuses it.
      await state.finish(attempt, end, lock)
      owned.delete(attempt.id)
      closeIdleWatcher()
      report(await view(state, (await state.find(attempt.id)) ?? attempt))
    })().catch((error: unknown) => {
      lock.release()
      owned.delete(attempt.id)
      closeIdleWatcher()
      logger.error('Recording the end of a sign-in attempt failed', error)
      fail(error)
    })

    owned.set(attempt.id, { attempt, controller, done })
    // Read again once subscribed: a cancel that landed between publication and here ends the attempt now.
    checkOwned(state)

    return { outcome: 'started', attempt: await reported }
  }

  const closeIdleWatcher = (): void => {
    if (owned.size === 0) {
      watcher?.close()
      watcher = null
    }
  }

  return {
    serverInfo,
    prefix,
    label,
    // The caller stops waiting when its signal aborts; the attempt goes on and close still waits for its start.
    start: (target, signal) =>
      untilAborted(
        admit(target, signal, (state) => begin(state, target, signal)),
        signal
      ),
    status: (target, { attemptId, checkCredential = false }, signal) =>
      admit(target, signal, async (state) => {
        const { slot, claim } = names(target)

        if (attemptId !== undefined) {
          const found = await state.find(attemptId, signal)

          if (found === null) {
            throw new ToolError(`There is no sign-in attempt ${attemptId}.`, 'NOT_FOUND')
          }

          if (found.slot !== slot || found.claim !== claim) {
            throw new ToolError(`The attempt ${attemptId} is for ${found.target}, not this target.`, 'VALIDATION_ERROR')
          }
        }

        await state.classify(claim, signal)
        const attempt = attemptId === undefined ? await state.latest(claim, slot, signal) : await state.find(attemptId)

        return {
          attempt: attempt === null ? null : await view(state, attempt),
          ...(scope === undefined ? {} : { scope }),
          ...(checkCredential ? { credential: await liveCheck(check, target, signal) } : {}),
        }
      }),
    cancel: (attemptId, signal) =>
      admit(undefined, signal, async (state) => {
        const cancelled = await state.cancel(attemptId, `Cancelled with ${prefix}_login_cancel.`, signal)

        if (cancelled === null) {
          throw new ToolError(`There is no sign-in attempt ${attemptId}.`, 'NOT_FOUND')
        }

        const local = owned.get(attemptId)

        if (local !== undefined) {
          local.controller.abort('cancelled')
          await local.done
        }

        // Another process owns it: done once that process let go of the claim, by ending the attempt or by dying.
        while (!(await state.released(cancelled.claim, attemptId, signal))) {
          if (signal.aborted) {
            throw new PublicToolError(
              `The attempt ${attemptId} is cancelled, but the process that owns it has not ended it yet; check it ` +
                `with ${prefix}_auth_status.`,
              'ABORTED'
            )
          }

          await sleep(LOCK_RETRY_MS)
        }

        return view(state, (await state.find(attemptId)) ?? cancelled)
      }),
    logout:
      revoke === undefined
        ? undefined
        : (target, signal) =>
            admit(target, signal, async (state) => {
              storedShape()
              const forgotten = await state.logout(names(target).slot, signal)
              checkOwned(state)

              return { forgotten, revoke: revoke(target) }
            }),
    credential: (target, signal) => admit(target, signal, (state) => credentialIn(state, target, signal)),
    update: (target, refresh, signal) =>
      admit(target, signal, async (state) => {
        const shape = storedShape()
        const { slot } = names(target)
        const lock = await state.updateLock(slot, signal)

        try {
          const stored = await state.read(slot, signal)

          if (stored === null) {
            throw required('AUTH_MISSING', target, `No ${label} is stored.`)
          }

          const next = await refresh(parse(target, stored.value, shape))

          // Written even when unchanged: the fence is what tells a refresh from one a logout or a new login overtook.
          if (await state.replace(slot, stored, JSON.stringify(next))) {
            return next
          }

          return await credentialIn(state, target, signal)
        } finally {
          lock.release()
        }
      }),
    required,
    close: async () => {
      isClosing = true
      const state = await store.current?.catch(() => null)

      // Fenced first, so an attempt whose verify resolves despite the abort cannot commit.
      for (const { attempt } of owned.values()) {
        await state?.settle(attempt, 'interrupted', OUTCOMES.closed)
      }

      endAll('closed')
      await Promise.allSettled([...[...owned.values()].map(({ done }) => done), ...inFlight])
      watcher?.close()
      watcher = null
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
  // Checks a secret with the cheapest call it authorizes: the public identity it signs in, or null for proof of access
  // alone.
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

const optional = <TKey extends string>(key: TKey, value: string | null): { [key in TKey]?: string } =>
  (value === null ? {} : { [key]: value }) as { [key in TKey]?: string }

// How an attempt that threw ends, with an outcome safe to record and show.
const ending = (error: unknown, signal: AbortSignal): AttemptEnd => {
  if (signal.aborted) {
    const reason = signal.reason as EndReason
    const phase = { cancelled: 'cancelled', closed: 'interrupted', unwatched: 'failed' } as const

    return { phase: phase[reason], outcome: OUTCOMES[reason] }
  }

  const code = error instanceof ToolError ? error.code : 'INTERNAL_ERROR'
  const isRefusal = code.startsWith('AUTH_')

  if (error instanceof PublicToolError) {
    return { phase: isRefusal ? 'refused' : 'failed', outcome: error.message }
  }

  return isRefusal
    ? { phase: 'refused', outcome: `The provider or the human refused the sign-in (${code}).` }
    : { phase: 'failed', outcome: `The sign-in failed (${code}).` }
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
    const code = error instanceof ToolError ? error.code : 'INTERNAL_ERROR'
    const states = { AUTH_MISSING: 'missing', AUTH_EXPIRED: 'expired', AUTH_INVALID: 'refused' } as const
    const state = Object.hasOwn(states, code) ? states[code as AuthErrorCode] : 'unknown'

    if (error instanceof SignInRequiredError) {
      return { state, detail: error.problem }
    }

    return { state, detail: error instanceof PublicToolError ? error.message : `The check failed (${code}).` }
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
