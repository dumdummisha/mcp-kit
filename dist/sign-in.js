import { join } from 'node:path';
import { z } from 'zod';
import { errorMessage, ToolError } from './errors.js';
import { sleep } from './format.js';
import { loadOnce } from './load-once.js';
import { Logger } from './logger.js';
import { writePrivateFile } from './private-files.js';
import { assertSignInName, LIVE_PHASES, openSignInStore, removeFile, } from './sign-in-store.js';
import { runSubprocess } from './subprocess.js';
// A sign-in runs as an attempt, owned by the process that started it and seen by every other: `start` claims the
// target's slot, publishes the attempt and returns once the browser is open, while the attempt goes on until the human
// finishes in the browser, someone cancels it or logs out, or its process ends. There is no kit deadline on it: nothing
// measured or documented gives one, and `cancel` is the way out of an abandoned attempt.
export const BROWSER_COMMAND = process.platform === 'darwin' ? 'open' : 'xdg-open';
// How long the browser command has to hand a page to the browser. The login call waits for it before it returns, and
// the shortest tool-call limit measured among the clients is Antigravity's 180 s (develop-mcp-servers, clients.md), so a
// hung opener fails the attempt no later than the client stops waiting for the login.
const BROWSER_OPEN_TIMEOUT_MS = 180_000;
// How often a refresh waiting for another's update lock tries it again. One try costs 6.6 µs (measured on an Apple
// M-series laptop with a second process holding the lock), so waiting costs under 0.1% of one core, and the wait adds at
// most this much to a refresh that is itself a provider round trip.
const UPDATE_RETRY_MS = 10;
const logger = new Logger('SignIn');
export const NO_TARGET = z.object({});
// The one sign-in error: a problem, then what an interactive session and a non-interactive worker each do.
export class SignInRequiredError extends ToolError {
    problem;
    constructor(code, problem, login, status) {
        super(`${problem} STOP - do not look for the credential elsewhere. Interactive session with the human present: call ` +
            `${login}; it returns at once with what the human approves in the browser, then ${status} reports the ` +
            `result. Non-interactive worker: STOP and report BLOCKED: ${problem} The human signs in with ${login}.`, code);
        this.problem = problem;
        this.name = 'SignInRequiredError';
    }
}
export const createSignIn = ({ serverInfo, prefix, label, schema, slot: slotOf, claim: claimOf = slotOf, acquire, verify, check, revoke, }) => {
    // Opened once, whichever caller comes first; a caller's signal only stops its own wait.
    const store = loadOnce(() => openSignInStore(serverInfo.name, new AbortController().signal));
    const owned = new Map();
    let watcher = null;
    const names = (target) => ({
        slot: assertSignInName(slotOf(target), 'slot'),
        claim: assertSignInName(claimOf(target), 'claim'),
    });
    const loginCall = (target) => {
        const shown = JSON.stringify(target);
        return shown === '{}' ? `${prefix}_login` : `${prefix}_login with ${shown}`;
    };
    const required = (code, target, problem) => new SignInRequiredError(code, problem, loginCall(target), `${prefix}_auth_status`);
    const view = (state, attempt) => {
        const newest = state.latest(attempt.claim, attempt.slot);
        const isSuperseded = newest !== null && newest.id !== attempt.id;
        return {
            attemptId: attempt.id,
            target: attempt.target,
            phase: isSuperseded ? 'superseded' : attempt.phase,
            ...(attempt.approve === null ? {} : { approve: attempt.approve }),
            ...(isSuperseded ? { outcome: `replaced by attempt ${newest.id}` } : optional('outcome', attempt.outcome)),
            ...optional('identity', attempt.identity),
        };
    };
    // An attempt this process owns ends once the state says it is no longer live: another process cancelled it or logged
    // its slot out.
    const checkOwned = (state) => {
        for (const [id, { controller }] of owned) {
            if (!isLive(state.find(id))) {
                controller.abort('cancelled');
            }
        }
    };
    const parse = (target, value) => {
        try {
            return schema.parse(JSON.parse(value));
        }
        catch {
            throw required('AUTH_INVALID', target, `The stored ${label} is unreadable.`);
        }
    };
    // Run with the claim's owner lock held: the attempt keeps it until it ends.
    const begin = async (state, target, { slot, claim }, release) => {
        let attempt;
        try {
            await state.removeLeftovers(claim);
            attempt = state.publish(claim, slot, JSON.stringify(target));
        }
        catch (error) {
            release();
            throw error;
        }
        const controller = new AbortController();
        const files = [];
        let report = (_view) => undefined;
        const reported = new Promise((resolve) => (report = resolve));
        const attemptFile = (kind, extension = '') => {
            const path = join(state.directory, `${kind}-${claim}-${attempt.id}${extension}`);
            files.push(path);
            return path;
        };
        const ctx = {
            attemptId: attempt.id,
            signal: controller.signal,
            launch: async (html) => {
                const path = attemptFile('launch', '.html');
                await writePrivateFile(path, html, { signal: controller.signal });
                const { exitCode } = await runSubprocess({
                    command: BROWSER_COMMAND,
                    args: [path],
                    timeoutMs: BROWSER_OPEN_TIMEOUT_MS,
                    label: BROWSER_COMMAND,
                    signal: controller.signal,
                });
                if (exitCode !== 0) {
                    throw new ToolError(`The ${label} needs a desktop browser on this machine; ${BROWSER_COMMAND} exited with code ${exitCode}.`, 'INTERNAL_ERROR');
                }
            },
            attemptFile: (kind) => attemptFile(kind),
            pending: (approve) => {
                if (state.pending(attempt, approve)) {
                    report(view(state, state.find(attempt.id) ?? attempt));
                }
            },
        };
        const done = (async () => {
            try {
                // An acquire step ends on ctx.signal (its listener closed, its CLI reaped), so a cancel returns once it has.
                const candidate = await acquire(target, ctx);
                const identity = await verify(candidate, target, controller.signal);
                // A commit after a cancel, a logout or a newer attempt changes nothing: the fence refuses it.
                state.commit(attempt, JSON.stringify(candidate), identity);
            }
            catch (error) {
                state.settle(attempt, endPhase(error, controller.signal), errorMessage(error));
            }
            finally {
                await Promise.all(files.map(removeFile)).catch((error) => logger.warn('Removing the files of a sign-in attempt failed', error));
                // After an await, so the entry set below is always there to delete.
                owned.delete(attempt.id);
                if (owned.size === 0) {
                    watcher?.close();
                    watcher = null;
                }
                release();
                report(view(state, state.find(attempt.id) ?? attempt));
            }
        })().catch((error) => logger.error('Recording the end of a sign-in attempt failed', error));
        owned.set(attempt.id, { controller, done });
        watcher ??= state
            .watch(() => checkOwned(state))
            .on('error', (error) => {
            logger.error('Watching the sign-in state failed; a cancel from another process is not seen', error);
        });
        return reported;
    };
    // Only the holder of the owner lock decides that a live attempt lost its owner: a contender's BEGIN IMMEDIATE fails
    // while the owner lives, however long it waits for the human.
    const classify = (state, claim) => {
        const newest = state.latest(claim);
        if (newest === null || !isLive(newest) || owned.has(newest.id)) {
            return;
        }
        const lock = state.tryLock(ownerLock(claim));
        if (lock !== null) {
            try {
                state.interrupt(claim);
            }
            finally {
                lock.release();
            }
        }
    };
    const credential = async (target, signal) => {
        const state = await openWith(store, signal);
        const stored = state.read(names(target).slot);
        if (stored === null) {
            throw required('AUTH_MISSING', target, `No ${label} is stored.`);
        }
        return parse(target, stored.value);
    };
    return {
        serverInfo,
        prefix,
        label,
        start: async (target, signal) => {
            const state = await openWith(store, signal);
            const slots = names(target);
            const lock = state.tryLock(ownerLock(slots.claim));
            if (lock === null) {
                const holder = state.latest(slots.claim);
                if (!isLive(holder)) {
                    return { outcome: 'starting', attempt: null };
                }
                return { outcome: holder.slot === slots.slot ? 'joined' : 'busy', attempt: view(state, holder) };
            }
            return { outcome: 'started', attempt: await untilAborted(begin(state, target, slots, lock.release), signal) };
        },
        status: async (target, attemptId, signal) => {
            const state = await openWith(store, signal);
            const slots = names(target);
            const found = attemptId === undefined ? state.latest(slots.claim, slots.slot) : state.find(attemptId);
            if (attemptId !== undefined && found === null) {
                throw new ToolError(`There is no sign-in attempt ${attemptId}.`, 'NOT_FOUND');
            }
            if (found !== null) {
                classify(state, found.claim);
            }
            const attempt = found === null ? null : state.find(found.id);
            return {
                attempt: attempt === null ? null : view(state, attempt),
                credential: await liveCheck(check, target, signal),
            };
        },
        cancel: async (attemptId, signal) => {
            const state = await openWith(store, signal);
            const cancelled = state.cancel(attemptId, `cancelled with ${prefix}_login_cancel`);
            if (cancelled === null) {
                throw new ToolError(`There is no sign-in attempt ${attemptId}.`, 'NOT_FOUND');
            }
            checkOwned(state);
            // An attempt this process owns has closed its listener and ended its child once this returns.
            await owned.get(attemptId)?.done;
            return view(state, state.find(attemptId) ?? cancelled);
        },
        logout: revoke === undefined
            ? undefined
            : async (target, signal) => {
                const state = await openWith(store, signal);
                const forgotten = state.logout(names(target).slot);
                checkOwned(state);
                return { forgotten, revoke: revoke(target) };
            },
        credential,
        update: async (target, refresh, signal) => {
            const state = await openWith(store, signal);
            const { slot } = names(target);
            let lock = state.tryLock(`${slot}.update.lock`);
            while (lock === null) {
                if (signal.aborted) {
                    throw new ToolError(`Waiting to refresh the ${label} was aborted.`, 'ABORTED');
                }
                await sleep(UPDATE_RETRY_MS);
                lock = state.tryLock(`${slot}.update.lock`);
            }
            try {
                const stored = state.read(slot);
                if (stored === null) {
                    throw required('AUTH_MISSING', target, `No ${label} is stored.`);
                }
                const current = parse(target, stored.value);
                const next = await refresh(current);
                if (next === current || state.replace(slot, stored.version, JSON.stringify(next))) {
                    return next;
                }
                // A commit or a logout came first: what it left stands.
                return await credential(target, signal);
            }
            finally {
                lock.release();
            }
        },
        required,
        close: async () => {
            for (const { controller } of owned.values()) {
                controller.abort('closed');
            }
            await Promise.all([...owned.values()].map(({ done }) => done));
            watcher?.close();
            watcher = null;
            const state = await store.current?.catch(() => null);
            // Forgotten once closed, so a second close does nothing and a later call opens the state again.
            store.reset();
            state?.close();
        },
    };
};
// A secret the human pastes (an API key, a personal access token), stored once verified.
export const storedSignIn = ({ serverInfo, prefix, slot, label, acquire, verify, revoke, }) => {
    const signIn = createSignIn({
        serverInfo,
        prefix,
        label,
        schema: z.string(),
        slot: () => slot,
        acquire: (_target, ctx) => acquire(ctx),
        verify: (secret, _target, signal) => verify(secret, signal),
        check: async (target, signal) => verify(await signIn.credential(target, signal), signal),
        ...(revoke === undefined ? {} : { revoke: () => revoke }),
    });
    return { ...signIn, read: (signal) => signIn.credential({}, signal) };
};
const ownerLock = (claim) => `${claim}.owner.lock`;
const isLive = (attempt) => attempt !== null && LIVE_PHASES.includes(attempt.phase);
const optional = (key, value) => (value === null ? {} : { [key]: value });
const openWith = (store, signal) => untilAborted(store.load(), signal);
// How an attempt that threw ends: a refusal by the provider or the human, or a failure here.
const endPhase = (error, signal) => {
    if (signal.aborted) {
        return signal.reason === 'closed' ? 'interrupted' : 'cancelled';
    }
    return error instanceof ToolError && error.code.startsWith('AUTH_') ? 'refused' : 'failed';
};
const liveCheck = async (check, target, signal) => {
    try {
        const identity = await check(target, signal);
        return { state: 'works', ...optional('identity', identity) };
    }
    catch (error) {
        const detail = error instanceof SignInRequiredError ? error.problem : errorMessage(error);
        const states = { AUTH_MISSING: 'missing', AUTH_EXPIRED: 'expired', AUTH_INVALID: 'refused' };
        const state = error instanceof ToolError && Object.hasOwn(states, error.code) ? states[error.code] : 'unknown';
        return { state, detail };
    }
};
// The caller stops waiting when its signal aborts; the work goes on.
const untilAborted = (work, signal) => new Promise((resolve, reject) => {
    const onAbort = () => reject(new ToolError('Stopped waiting; the sign-in goes on.', 'ABORTED'));
    if (signal.aborted) {
        onAbort();
        return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
});
