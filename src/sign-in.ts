import { type FSWatcher } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { z } from 'zod'

import { PublicToolError, ToolError } from './errors.js'
import { loadOnce } from './load-once.js'
import { Logger } from './logger.js'
import { type IOwnerClient } from './owner-client.js'
import { UnsafePrivateFileError, writePrivateFile } from './private-files.js'
import { type IServerInfo } from './results.js'
import {
  type AttemptEnd,
  assertSignInName,
  type IAttempt,
  isLivePhase,
  type ISignInStore,
  openSignInStore,
  type StoredPhase,
} from './sign-in-store.js'
import { LOCK_RETRY_MS } from './sqlite-lock.js'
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

// The program that opens a launch page in the person's default browser, and its arguments for a page's path. macOS's
// open and the desktop's xdg-open take the path. Windows has no such program: rundll32 runs the shell's own URL handler,
// url.dll's FileProtocolHandler, which opens the page's file URL with the default browser. The URL holds no space or
// quote, so the handler gets it as given; rundll32 exits 0 whatever the handler does, and Windows shows its own dialog
// when nothing opens the page.
const browserCommand = (): string => {
  switch (process.platform) {
    case 'darwin':
      return 'open'
    case 'win32':
      return 'rundll32'
    default:
      return 'xdg-open'
  }
}

export const BROWSER_COMMAND = browserCommand()

export const browserArguments = (path: string): string[] =>
  process.platform === 'win32' ? ['url.dll,FileProtocolHandler', pathToFileURL(path).href] : [path]

// How long opening the browser may take, for the kit's opener and a CLI's alike. The login call waits for it before it
// returns, and the shortest tool-call limit measured among the clients is Antigravity's 180 s (develop-mcp-servers,
// clients.md): an outer bound, so a hung opener fails the attempt no later than the client stops waiting.
export const BROWSER_OPEN_TIMEOUT_MS = 180_000

const logger = new Logger('SignIn')

export const NO_TARGET = z.object({})

export type NoTarget = z.infer<typeof NO_TARGET>

export type AttemptPhase = StoredPhase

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
  // The newer attempt of the same claim that replaced this one; the attempt's own phase and outcome stay as recorded.
  readonly supersededBy?: string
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

export interface IStartOptions {
  // Sets up a new OAuth client of the owner's for an attempt this call starts, replacing the stored one only once the
  // attempt signs in with it. Only for a sign-in that declares its client.
  readonly replaceClient?: boolean
}

// What an attempt's acquire step gets from the lifecycle. An acquire step ends when `signal` aborts (its listener
// closed, its child ended): a cancel returns once it has. A step that could not stop what it started throws an
// AttemptTeardownError, which the attempt records even over a cancel.
export interface IAttemptContext {
  readonly attemptId: string
  // Aborts when the attempt is cancelled (from any process), logged out, or its process shuts down.
  readonly signal: AbortSignal
  // Writes the page to a private launch file of the attempt and opens the browser on the file's path, so no process
  // argument carries what the page holds. The file goes when the attempt ends.
  readonly launch: (html: string) => Promise<void>
  // A private path for a helper file of the attempt, removed when the attempt ends and at the claim's next start.
  readonly attemptFile: (kind: 'opener') => string
  // Publishes what the human approves (public text); the login call returns with it. Once `signal` aborts while the
  // write or the reply's reads still wait for the state, nothing is published.
  readonly pending: (approve: string, signal?: AbortSignal) => Promise<void>
  // Records the process group of an external program the step runs that can outlive this process (a CLI under its
  // guard), rejecting when the attempt already ended, so the step starts nothing. Until the operating system says that
  // group is gone, no new attempt starts, and a cancel returns only with the attempt's failure.
  readonly recordProcessGroup: (group: number) => Promise<void>
  // The login asked to set up a new OAuth client of the owner's (IOwnerClient.forAttempt reads it).
  readonly replaceClient: boolean
  // Registers a write that runs only once the attempt's credential is committed and stored, such as publishing the OAuth
  // client the attempt set up to the store other sign-ins start from; a graceful close waits for it. It is no part of
  // the sign-in: a failure is logged by its public message or its code alone, and a process that dies before it runs
  // leaves the committed credential as it is.
  readonly afterCommit: (write: () => Promise<void>) => void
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
  // The stored credential's shape. Before every write the JSON must read back through it unchanged (no transform, no
  // stripped key), so what is stored is what every read returns; null when the credential lives outside the kit (an
  // external CLI's cache): the attempt records its phase only, and there is no logout (no revoke).
  readonly schema: z.ZodType<TCredential> | null
  // The target as the sign-in stores and lists it: the login's parsed target (an output shape, never an input transform),
  // whose JSON must read back through this schema unchanged; start refuses any other. NO_TARGET for a sign-in without
  // targets.
  readonly targetSchema: z.ZodType<TTarget>
  // The target's public identity, which logout compares to tell whose a stored credential or a live attempt is: the
  // normalized address for email, the account id for Slack. Fields outside it (a provider the first login took) do not
  // count. No default: every registration states it.
  readonly targetIdentity: (target: TTarget) => string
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
  // The owner's OAuth client its acquire step starts from (IOwnerClient.forAttempt): the login tool then takes
  // replaceClient, and the sign-in's close closes the client. The credential carries the client it was issued with.
  readonly client?: IOwnerClient<unknown>
}

export interface ISignIn<TTarget, TCredential> {
  readonly serverInfo: IServerInfo
  readonly prefix: string
  readonly label: string
  readonly client: IOwnerClient<unknown> | undefined
  readonly start: (target: TTarget, signal: AbortSignal, options?: IStartOptions) => Promise<IStartResult>
  readonly status: (target: TTarget, query: IStatusQuery, signal: AbortSignal) => Promise<ISignInStatus>
  // Returns once the owner has ended the attempt (its listener closed and its child gone), or once the owner is dead and
  // any process group the attempt recorded is gone; either establishes that the CLI no longer runs (a guard that never
  // started it can briefly outlive an owner that died before recording its group). Or it returns, once the owner has
  // let go, an attempt that ended failed while its recorded group still exists (its owner recorded a teardown failure,
  // or died after the attempt failed), saying so in the reply's outcome: the group was not confirmed gone, and no new
  // attempt of the claim starts while that group exists. Neither establishes what an external program left in its own
  // cache (a CLI killed mid-write can leave it unreadable), which the kit neither checks nor restores.
  readonly cancel: (attemptId: string, signal: AbortSignal) => Promise<IAttemptView>
  // Forgets the target's credential and cancels its attempt in flight, both only when they are this target's (by
  // targetIdentity): with several targets on one slot, another target's are left as they are and `notSignedIn` says so.
  readonly logout:
    | ((
        target: TTarget,
        signal: AbortSignal
      ) => Promise<{ readonly forgotten: boolean; readonly revoke: string; readonly notSignedIn?: string }>)
    | undefined
  // The targets of this sign-in (its prefix) holding a stored credential, read through its target schema, ordered by
  // slot, from local state alone and with nothing of the credentials; none for a sign-in that keeps no credential
  // (schema null). A logout removes its target.
  readonly signedInTargets: (signal: AbortSignal) => Promise<TTarget[]>
  // The stored credential, read on every call so a new sign-in takes effect at once. Throws the sign-in error when none
  // is stored.
  readonly credential: (target: TTarget, signal: AbortSignal) => Promise<TCredential>
  // Replaces the stored credential with what `refresh` makes of it, serialized with every other update of the slot
  // across processes. Once it holds the slot the work runs to the end whatever the caller's signal does, which only
  // stops the wait for the slot, so a rotated token is never lost half way. A commit or logout that came first wins.
  // A refresh error is public only as a PublicToolError; any other becomes a fixed text with its code, and an AUTH_
  // code becomes the sign-in error. Returns the credential as a read would.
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

// Thrown by an acquire step that could not stop what it started (a CLI's process group that outlived SIGKILL): the
// attempt records it as failed, even when a cancel or a shutdown ended it, so a cancel never reports a clean end.
export class AttemptTeardownError extends PublicToolError {
  constructor(message: string) {
    super(message, 'INTERNAL_ERROR')
    this.name = 'AttemptTeardownError'
  }
}

// Why the lifecycle ended an attempt it owns.
type EndReason = 'cancelled' | 'closed' | 'unwatched'

const PHASES = { cancelled: 'cancelled', closed: 'interrupted', unwatched: 'failed' } as const

const OUTCOMES: Record<EndReason, string> = {
  cancelled: 'The attempt was cancelled.',
  closed: 'The server process that owned it shut down.',
  unwatched: 'Watching for a cancel from another client failed, so the attempt ended. Start a new login.',
}

interface IOwned {
  readonly attempt: IAttempt
  readonly controller: AbortController
  readonly done: Promise<void>
  // The watch it was elected under: losing that watch ends it, a later watch's loss does not.
  readonly watching: IWatching
}

// One start's hold on the state folder's watch, from before its election until its attempt has ended.
interface ISubscription {
  readonly watching: IWatching
  // True once the watch it holds failed: an attempt elected under it would miss a cancel.
  readonly isLost: () => boolean
  readonly release: () => void
}

interface IWatching {
  readonly watcher: FSWatcher
  // Resolves at the watch's first report: from then on it sees every change (a watch can start reporting later than it
  // was made, as macOS's FSEvents does).
  readonly ready: Promise<void>
  users: number
  isLost: boolean
}

const AUTH_STATES = { AUTH_MISSING: 'missing', AUTH_EXPIRED: 'expired', AUTH_INVALID: 'refused' } as const

const authCode = (code: string): AuthErrorCode | null =>
  Object.hasOwn(AUTH_STATES, code) ? (code as AuthErrorCode) : null

export const createSignIn = <TTarget, TCredential>({
  serverInfo,
  prefix,
  label,
  scope,
  schema,
  targetSchema,
  targetIdentity,
  slot: slotOf,
  claim: claimOf = slotOf,
  acquire,
  verify,
  check,
  revoke,
  client,
}: ISignInOptions<TTarget, TCredential>): ISignIn<TTarget, TCredential> => {
  const folder = assertSignInName(scope ?? serverInfo.name, 'scope')

  if (schema === null && revoke !== undefined) {
    throw new Error(`The ${label} keeps no credential (schema null), so it has no logout: leave revoke out`)
  }

  if (schema === null && client !== undefined) {
    throw new Error(`The ${label} keeps no credential (schema null) to carry an OAuth client: leave client out`)
  }

  // Aborted when close begins: every wait before a lock or an exchange stops, so nothing holds shutdown open.
  const shutdown = new AbortController()
  const whileOpen = (signal: AbortSignal): AbortSignal => AbortSignal.any([signal, shutdown.signal])
  // Opened once, whichever caller comes first; a caller's signal only stops its own wait.
  const store = loadOnce(() => openSignInStore(folder, shutdown.signal))
  const owned = new Map<string, IOwned>()
  const inFlight = new Set<Promise<unknown>>()
  let isClosing = false
  let watching: IWatching | null = null

  const names = (target: TTarget): { slot: string; claim: string } => ({
    slot: assertSignInName(slotOf(target), 'slot'),
    claim: assertSignInName(claimOf(target), 'claim'),
  })

  // The parsed target describes which sign-in; the call itself takes the fields as the caller gave them, which a
  // transforming target schema can have changed.
  const loginCall = (target: TTarget | undefined): string => {
    const shown = JSON.stringify(target ?? {})

    return shown === '{}'
      ? `${prefix}_login`
      : `${prefix}_login with this target's fields as you gave them (for ${shown})`
  }

  const required = (code: AuthErrorCode, target: TTarget | undefined, problem: string): SignInRequiredError =>
    new SignInRequiredError(code, problem, loginCall(target), `${prefix}_auth_status`)

  // Every call that uses the state, tracked from its entry so close waits for it; none is admitted once closing.
  const admit = <T>(
    target: TTarget | undefined,
    signal: AbortSignal,
    work: (state: ISignInStore) => Promise<T>
  ): Promise<T> => {
    const shuttingDown = (): ToolError => new ToolError(`The ${label} is shutting down.`, 'ABORTED')

    if (isClosing) {
      return Promise.reject(shuttingDown())
    }

    // A load that close stopped is the shutdown, whatever step it was in.
    const loaded = store.load().catch((error: unknown) => {
      throw shutdown.signal.aborted ? shuttingDown() : error
    })

    // A state file found unsafe, at open or at a lock's first use, is the sign-in error with the file's recovery.
    const running = (async () => work(await untilAborted(loaded, signal)))().catch((error: unknown) => {
      throw error instanceof UnsafePrivateFileError ? required('AUTH_INVALID', target, error.message) : error
    })

    const forget = (): void => void inFlight.delete(running)
    inFlight.add(running)
    running.then(forget, forget)

    return running
  }

  const view = async (state: ISignInStore, attempt: IAttempt, signal?: AbortSignal): Promise<IAttemptView> => {
    // The claim's newest attempt, of whichever slot: a claim two slots share is replaced by either.
    const newest = await state.latest(attempt.claim, undefined, signal)

    return {
      attemptId: attempt.id,
      target: attempt.target,
      phase: attempt.phase,
      ...optional('approve', attempt.approve),
      ...optional('outcome', attempt.outcome),
      ...optional('identity', attempt.identity),
      ...(newest !== null && newest.id !== attempt.id ? { supersededBy: newest.id } : {}),
    }
  }

  // Ends the attempts this process owns (those elected under `watching`, when given). Each is aborted before anything
  // awaits, and its commit decides at the write whether it was aborted, so no success can land after this begins; the
  // durable fences then go out together.
  const endOwned = async (
    state: ISignInStore | null,
    reason: Exclude<EndReason, 'cancelled'>,
    watching?: IWatching
  ): Promise<void> => {
    const ending = [...owned.values()].filter((entry) => watching === undefined || entry.watching === watching)

    for (const { controller } of ending) {
      controller.abort(reason)
    }

    await Promise.all(
      ending.map(({ attempt }) => state?.settle(attempt, PHASES[reason], OUTCOMES[reason]).catch(() => false))
    )
  }

  // An attempt this process owns ends once the state says it is no longer live: another process cancelled it or logged
  // its slot out. Losing the watch or this read loses the only way another client can end an attempt, so it ends the
  // attempts that watch served.
  const checkOwned = (state: ISignInStore, watching?: IWatching): void => {
    void (async () => {
      for (const [id, { controller }] of owned) {
        if (!isLivePhase((await state.find(id))?.phase)) {
          controller.abort('cancelled')
        }
      }
    })().catch(() => endOwned(state, 'unwatched', watching))
  }

  // The folder's watch, shared by every start from before its election until its attempt has ended, and replaced once
  // it fails. A start waits until the watch has reported a change, probing the folder until it does, so no change after
  // the election goes unseen.
  const subscribe = async (state: ISignInStore, signal: AbortSignal): Promise<ISubscription> => {
    let probe = (): void => undefined

    if (watching === null || watching.isLost) {
      let isReady = false
      let markReady = (): void => undefined
      const ready = new Promise<void>((resolve) => (markReady = resolve))

      const watcher = state.watch(() => {
        isReady = true
        markReady()
        checkOwned(state, fresh)
      })

      const fresh: IWatching = { watcher, ready, users: 0, isLost: false }

      watcher.on('error', () => {
        fresh.isLost = true
        watcher.close()
        markReady()
        void endOwned(state, 'unwatched', fresh)
      })

      watching = fresh

      // At the kit's retry cadence (LOCK_RETRY_MS); one probe is a create and an unlink, and it stops at the first report.
      probe = () =>
        void (async () => {
          while (!isReady && !fresh.isLost && fresh.users > 0) {
            await state.probeWatch()
            await sleep(LOCK_RETRY_MS)
          }
        })().catch(() => watcher.emit('error', new Error('Probing the state folder failed')))
    }

    const held = watching
    let isReleased = false
    held.users += 1
    probe()

    const subscription: ISubscription = {
      watching: held,
      isLost: () => held.isLost,
      release: () => {
        if (isReleased) {
          return
        }

        isReleased = true
        held.users -= 1

        if (held.users === 0) {
          held.watcher.close()
          watching = watching === held ? null : watching
        }
      },
    }

    try {
      await untilAborted(held.ready, signal, 'Waiting for the sign-in state was aborted.')
    } catch (error) {
      subscription.release()
      throw error
    }

    return subscription
  }

  // The JSON a write stores, checked to read back unchanged before it replaces anything; the schema's own words stay
  // private.
  const serialize = (value: TCredential, shape: z.ZodType<TCredential>): string => {
    const refused = (): PublicToolError =>
      new PublicToolError(
        `The new ${label} does not have the shape the sign-in stores; it was not saved.`,
        'INTERNAL_ERROR'
      )

    // A serializer or a schema refinement that throws says no more than one that refuses: its text can quote the value.
    try {
      const json = JSON.stringify(value) as string | undefined
      const stored: unknown = json === undefined ? undefined : JSON.parse(json)
      const read = shape.safeParse(stored)

      if (json === undefined || !read.success || !isDeepStrictEqual(read.data, stored)) {
        throw refused()
      }

      return json
    } catch {
      throw refused()
    }
  }

  // What a refresh error may show: a PublicToolError as written, anything else as its code; an AUTH_ code is the
  // sign-in error, which names the login tool.
  const refreshFailure = (target: TTarget, error: unknown): Error => {
    if (error instanceof SignInRequiredError) {
      return error
    }

    const code = error instanceof ToolError ? error.code : 'INTERNAL_ERROR'
    const refusal = authCode(code)
    const isPublic = error instanceof PublicToolError

    if (refusal !== null) {
      return required(refusal, target, isPublic ? error.message : `The provider refused the stored ${label} (${code}).`)
    }

    return isPublic ? error : new PublicToolError(`Refreshing the ${label} failed (${code}).`, code)
  }

  // The target's JSON as the attempt records it, checked to read back through the target schema as the very target.
  const storedTarget = (target: TTarget): string => {
    try {
      const json = JSON.stringify(target)
      const stored: unknown = JSON.parse(json)
      const read = targetSchema.safeParse(stored)

      // The target itself must come back: a Date or a class instance would come back as something else, a field the
      // schema drops not at all.
      if (read.success && isDeepStrictEqual(read.data, target)) {
        return json
      }
    } catch {
      // Not JSON at all: refused below like any other shape.
    }

    throw new ToolError(`The ${label} target does not have the shape the sign-in stores.`, 'VALIDATION_ERROR')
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

  const begin = async (
    state: ISignInStore,
    target: TTarget,
    signal: AbortSignal,
    replaceClient: boolean
  ): Promise<IStartResult> => {
    // Checked first, so a refused target holds nothing.
    const json = storedTarget(target)
    const { slot, claim } = names(target)

    // Subscribed before the attempt exists, so no cancel of it goes unseen; a failure here leaves no attempt behind.
    const subscription = await subscribe(state, whileOpen(signal))

    const elected = await state.elect(claim, slot, prefix, json, whileOpen(signal)).catch((error: unknown) => {
      subscription.release()
      throw error
    })

    if ('holder' in elected) {
      subscription.release()

      return {
        outcome: elected.holder.slot === slot ? 'joined' : 'busy',
        attempt: await view(state, elected.holder, whileOpen(signal)),
      }
    }

    const { attempt, lock } = elected
    const lost: Exclude<EndReason, 'cancelled'> | null = isClosing
      ? 'closed'
      : subscription.isLost()
        ? 'unwatched'
        : null

    // Published after close began, or under a watch that failed meanwhile: no one would see its cancel, so it ends at
    // once. From here to owned.set nothing awaits.
    if (lost !== null) {
      await state.finish(attempt, { phase: PHASES[lost], outcome: OUTCOMES[lost] }, lock)
      subscription.release()

      return { outcome: 'started', attempt: await view(state, (await state.find(attempt.id)) ?? attempt) }
    }

    const controller = new AbortController()
    const afterCommit: (() => Promise<void>)[] = []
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
          args: browserArguments(path),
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
      recordProcessGroup: async (group) => {
        // Refused, the attempt already ended: the program must not start, so this rejects.
        if (!(await state.recordProcessGroup(attempt, group))) {
          controller.abort('cancelled')
          throw new ToolError('The attempt ended before its process group was recorded.', 'ABORTED')
        }
      },
      pending: async (approve, publishing) => {
        // A fence that refuses means the attempt was cancelled first: it ends now, whether or not a watch event came.
        if (!(await state.pending(attempt, approve, publishing))) {
          controller.abort('cancelled')

          return
        }

        // The reply's own reads stop with the same signal, and nothing is announced once it has aborted.
        const shown = await view(state, (await state.find(attempt.id, publishing)) ?? attempt, publishing)

        if (publishing?.aborted === true) {
          throw new ToolError('The step ended before what to approve was announced.', 'ABORTED')
        }

        report(shown)
      },
      replaceClient,
      afterCommit: (write) => void afterCommit.push(write),
    }

    const done = (async () => {
      let end: AttemptEnd

      try {
        attemptFolder = await state.attemptFolder(claim)
        const candidate = await acquire(target, ctx)
        const value = schema === null ? null : serialize(candidate, schema)
        const identity = await verify(candidate, target, controller.signal)
        end = { phase: 'signed_in', value, identity }
      } catch (error) {
        end = ending(error, controller.signal)
      }

      if (attemptFolder !== '') {
        await rm(attemptFolder, { recursive: true, force: true }).catch((error: unknown) =>
          logger.warn('Removing the files of a sign-in attempt failed', error)
        )
      }

      // A commit after a cancel, a logout, a shutdown or a newer attempt changes nothing: the fence refuses it. Whether
      // the attempt was ended locally (a cancel, a shutdown, a lost watch) is decided inside the write's transaction, so a
      // success queued before the end began still commits nothing once it has.
      const decided = end

      const isCommitted = await state.finish(
        attempt,
        () => (decided.phase === 'signed_in' && controller.signal.aborted ? ending(null, controller.signal) : decided),
        lock
      )

      owned.delete(attempt.id)
      subscription.release()
      report(await view(state, (await state.find(attempt.id)) ?? attempt))

      // Only once a credential is stored, whatever the attempt's signal says since: close waits for these, since `done`
      // stays in inFlight until they settle. A failure is logged by its public message or its code alone: its trace or
      // value can quote what the write held.
      for (const write of isCommitted && schema !== null ? afterCommit : []) {
        try {
          await write()
        } catch (error) {
          const shown =
            error instanceof PublicToolError
              ? error.message
              : `(${error instanceof ToolError ? error.code : 'INTERNAL_ERROR'})`

          logger.warn(`A write after a sign-in commit failed: ${shown}`)
        }
      }
    })().catch((error: unknown) => {
      lock.release()
      owned.delete(attempt.id)
      subscription.release()
      logger.error('Recording the end of a sign-in attempt failed', error)
      fail(error)
    })

    owned.set(attempt.id, { attempt, controller, done, watching: subscription.watching })
    // Tracked past its ownership, which ends at the commit, until the writes after the commit settle.
    inFlight.add(done)
    void done.finally(() => inFlight.delete(done))
    // Read again once subscribed: a cancel that landed between publication and here ends the attempt now.
    checkOwned(state)

    return { outcome: 'started', attempt: await reported }
  }

  return {
    serverInfo,
    prefix,
    label,
    client,
    // The caller stops waiting when its signal aborts; the attempt goes on and close still waits for its start.
    start: (target, signal, { replaceClient = false } = {}) => {
      if (replaceClient && client === undefined) {
        return Promise.reject(
          new ToolError(`The ${label} sets up no OAuth client, so there is none to replace.`, 'VALIDATION_ERROR')
        )
      }

      return untilAborted(
        admit(target, signal, (state) => begin(state, target, signal, replaceClient)),
        signal
      )
    },
    status: (target, { attemptId, checkCredential = false }, signal) =>
      admit(target, signal, async (state) => {
        const { slot, claim } = names(target)
        const open = whileOpen(signal)

        if (attemptId !== undefined) {
          const found = await state.find(attemptId, open)

          if (found === null) {
            throw new ToolError(`There is no sign-in attempt ${attemptId}.`, 'NOT_FOUND')
          }

          if (found.slot !== slot || found.claim !== claim) {
            throw new ToolError(`The attempt ${attemptId} is for ${found.target}, not this target.`, 'VALIDATION_ERROR')
          }
        }

        await state.classify(claim, open)
        const attempt =
          attemptId === undefined ? await state.latest(claim, slot, open) : await state.find(attemptId, open)

        return {
          attempt: attempt === null ? null : await view(state, attempt, open),
          ...(scope === undefined ? {} : { scope }),
          ...(checkCredential ? { credential: await liveCheck(check, target, signal) } : {}),
        }
      }),
    cancel: (attemptId, signal) =>
      admit(undefined, signal, async (state) => {
        const open = whileOpen(signal)
        const cancelled = await state.cancel(attemptId, `Cancelled with ${prefix}_login_cancel.`, open)

        if (cancelled === null) {
          throw new ToolError(`There is no sign-in attempt ${attemptId}.`, 'NOT_FOUND')
        }

        const local = owned.get(attemptId)

        if (local !== undefined) {
          local.controller.abort('cancelled')
          await local.done
        }

        // Done once the owner let go of the claim (ending the attempt or dying) and no program the attempt recorded still
        // runs, or, once it let go of an attempt that ended failed, with that failure while the group exists (a teardown
        // failure): new attempts stay refused until it is gone.
        let isRunning = false

        const isAnswered = async (): Promise<boolean> => {
          const ownership = await state.ownership(cancelled.claim, attemptId, open)
          isRunning = ownership === 'running'

          return ownership === 'released' || (isRunning && (await state.find(attemptId, open))?.phase === 'failed')
        }

        while (!(await isAnswered())) {
          if (open.aborted) {
            throw new PublicToolError(
              `The attempt ${attemptId} is cancelled, but the process that owns it has not ended it yet; check it ` +
                `with ${prefix}_auth_status.`,
              'ABORTED'
            )
          }

          await sleep(LOCK_RETRY_MS)
        }

        const shown = await view(state, (await state.find(attemptId, open)) ?? cancelled, open)

        // The reply, not the recorded outcome, says why a new login fails now.
        return isRunning
          ? {
              ...shown,
              outcome: [
                shown.outcome,
                'The process group it recorded still exists, so a new login fails until it has ended.',
              ]
                .join(' ')
                .trim(),
            }
          : shown
      }),
    logout:
      revoke === undefined
        ? undefined
        : (target, signal) =>
            admit(target, signal, async (state) => {
              const identity = targetIdentity(target)

              const isTarget = (json: string): boolean => {
                try {
                  const read = targetSchema.safeParse(JSON.parse(json))

                  return read.success && targetIdentity(read.data) === identity
                } catch {
                  return false
                }
              }

              const ended = await state.logout(names(target).slot, prefix, isTarget, whileOpen(signal))
              checkOwned(state)

              return ended === 'other'
                ? {
                    forgotten: false,
                    revoke: revoke(target),
                    notSignedIn: `Not signed in as this target: the stored ${label} is another target's, so nothing was forgotten.`,
                  }
                : { forgotten: ended === 'forgotten', revoke: revoke(target) }
            }),
    signedInTargets: (signal) =>
      admit(undefined, signal, async (state) => {
        if (schema === null) {
          return []
        }

        return (await state.signedIn(prefix, whileOpen(signal))).map((json) => {
          const read = targetSchema.safeParse(JSON.parse(json))

          if (!read.success) {
            throw new ToolError(
              `A stored ${label} target does not have the shape the sign-in stores.`,
              'INTERNAL_ERROR'
            )
          }

          return read.data
        })
      }),
    credential: (target, signal) => admit(target, signal, (state) => credentialIn(state, target, signal)),
    update: (target, refresh, signal) =>
      admit(target, signal, async (state) => {
        const shape = storedShape()
        const { slot } = names(target)
        const open = whileOpen(signal)
        const lock = await state.updateLock(slot, open)

        try {
          const stored = await state.read(slot, open)

          if (stored === null) {
            throw required('AUTH_MISSING', target, `No ${label} is stored.`)
          }

          let next: TCredential

          // The callback's own throw (before it returns a promise) and its rejection alike; the writes stay outside.
          try {
            next = await refresh(parse(target, stored.value, shape))
          } catch (error) {
            throw refreshFailure(target, error)
          }

          const json = serialize(next, shape)

          // Written even when unchanged: the fence is what tells a refresh from one a logout or a new login overtook.
          if (await state.replace(slot, stored, json)) {
            return parse(target, json, shape)
          }

          return await credentialIn(state, target, signal)
        } finally {
          lock.release()
        }
      }),
    required,
    close: async () => {
      isClosing = true
      shutdown.abort()
      const state = (await store.current?.catch(() => null)) ?? null
      await endOwned(state, 'closed')
      await Promise.allSettled([...[...owned.values()].map(({ done }) => done), ...inFlight])
      watching?.watcher.close()
      watching = null
      store.reset()
      state?.close()
      await client?.close()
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
    targetSchema: NO_TARGET,
    // Its one target has one identity.
    targetIdentity: () => '',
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

// How an attempt that threw (or was ended while it verified) ends, with an outcome safe to record and show.
const ending = (error: unknown, signal: AbortSignal): AttemptEnd => {
  if (error instanceof AttemptTeardownError) {
    return { phase: 'failed', outcome: error.message, unfenced: true }
  }

  if (signal.aborted) {
    const reason = signal.reason as EndReason

    return { phase: PHASES[reason], outcome: OUTCOMES[reason] }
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
    const refusal = authCode(code)
    const state = refusal === null ? 'unknown' : AUTH_STATES[refusal]

    if (error instanceof SignInRequiredError) {
      return { state, detail: error.problem }
    }

    return { state, detail: error instanceof PublicToolError ? error.message : `The check failed (${code}).` }
  }
}

// The caller stops waiting when its signal aborts; the work goes on.
const untilAborted = <T>(
  work: Promise<T>,
  signal: AbortSignal,
  message = 'Stopped waiting; the sign-in goes on.'
): Promise<T> =>
  new Promise((resolve, reject) => {
    const onAbort = (): void => reject(new ToolError(message, 'ABORTED'))

    if (signal.aborted) {
      // Still observed, so its failure is never an unhandled rejection.
      void work.catch(() => undefined)
      onAbort()

      return
    }

    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
