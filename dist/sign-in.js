import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { PublicToolError, ToolError } from './errors.js';
import { loadOnce } from './load-once.js';
import { Logger } from './logger.js';
import { UnsafePrivateFileError, writePrivateFile } from './private-files.js';
import { assertSignInName, isLivePhase, LOCK_RETRY_MS, openSignInStore, } from './sign-in-store.js';
import { sleep } from './format.js';
import { runSubprocess } from './subprocess.js';
// A sign-in runs as an attempt, owned by the process that started it and seen by every other: `start` claims the
// target's slot, publishes the attempt and returns once the browser is open, while the attempt goes on until the human
// finishes in the browser, someone cancels it or logs out, or its process ends. There is no kit deadline on it: nothing
// measured or documented gives one, and `cancel` is the way out of an abandoned attempt.
//
// What an attempt records and shows is public by construction: an outcome is the message of a PublicToolError or a
// fixed text for its phase and code, never another error's message, which can quote a pasted value or a provider's
// reply. Identity and approval texts are public outputs of the package's own steps.
export const BROWSER_COMMAND = process.platform === 'darwin' ? 'open' : 'xdg-open';
// How long opening the browser may take, for the kit's opener and a CLI's alike. The login call waits for it before it
// returns, and the shortest tool-call limit measured among the clients is Antigravity's 180 s (develop-mcp-servers,
// clients.md): an outer bound, so a hung opener fails the attempt no later than the client stops waiting.
export const BROWSER_OPEN_TIMEOUT_MS = 180_000;
const logger = new Logger('SignIn');
export const NO_TARGET = z.object({});
// The one sign-in error: a problem (public), then what an interactive session and a non-interactive worker each do.
export class SignInRequiredError extends PublicToolError {
    problem;
    constructor(code, problem, login, status) {
        super(`${problem} STOP - do not look for the credential elsewhere. Interactive session with the human present: call ` +
            `${login}; it returns at once with what the human approves in the browser, then ${status} reports the ` +
            `result. Non-interactive worker: STOP and report BLOCKED: ${problem} The human signs in with ${login}.`, code);
        this.problem = problem;
        this.name = 'SignInRequiredError';
    }
}
const OUTCOMES = {
    cancelled: 'The attempt was cancelled.',
    closed: 'The server process that owned it shut down.',
    unwatched: 'Watching for a cancel from another client failed, so the attempt ended. Start a new login.',
};
export const createSignIn = ({ serverInfo, prefix, label, scope, schema, slot: slotOf, claim: claimOf = slotOf, acquire, verify, check, revoke, }) => {
    const folder = assertSignInName(scope ?? serverInfo.name, 'scope');
    // Opened once, whichever caller comes first; a caller's signal only stops its own wait.
    const store = loadOnce(() => openSignInStore(folder, new AbortController().signal));
    const owned = new Map();
    const inFlight = new Set();
    let isClosing = false;
    let watcher = null;
    const names = (target) => ({
        slot: assertSignInName(slotOf(target), 'slot'),
        claim: assertSignInName(claimOf(target), 'claim'),
    });
    const loginCall = (target) => {
        const shown = JSON.stringify(target ?? {});
        return shown === '{}' ? `${prefix}_login` : `${prefix}_login with ${shown}`;
    };
    const required = (code, target, problem) => new SignInRequiredError(code, problem, loginCall(target), `${prefix}_auth_status`);
    // Every call that uses the state, tracked from its entry so close waits for it; none is admitted once closing.
    const admit = (target, signal, work) => {
        if (isClosing) {
            return Promise.reject(new ToolError(`The ${label} is shutting down.`, 'ABORTED'));
        }
        // A state file found unsafe, at open or at a lock's first use, is the sign-in error with the file's recovery.
        const running = (async () => work(await untilAborted(store.load(), signal)))().catch((error) => {
            throw error instanceof UnsafePrivateFileError ? required('AUTH_INVALID', target, error.message) : error;
        });
        const forget = () => void inFlight.delete(running);
        inFlight.add(running);
        running.then(forget, forget);
        return running;
    };
    const view = async (state, attempt) => {
        const newest = await state.latest(attempt.claim, attempt.slot);
        const isSuperseded = newest !== null && newest.id !== attempt.id;
        return {
            attemptId: attempt.id,
            target: attempt.target,
            phase: isSuperseded ? 'superseded' : attempt.phase,
            ...optional('approve', attempt.approve),
            ...(isSuperseded ? { outcome: `Replaced by attempt ${newest.id}.` } : optional('outcome', attempt.outcome)),
            ...optional('identity', attempt.identity),
        };
    };
    const endAll = (reason) => {
        for (const { controller } of owned.values()) {
            controller.abort(reason);
        }
    };
    // An attempt this process owns ends once the state says it is no longer live: another process cancelled it or logged
    // its slot out. Losing this watch loses the only way another client can end an attempt, so it ends them all.
    const checkOwned = (state) => {
        void (async () => {
            for (const [id, { controller }] of owned) {
                if (!isLivePhase((await state.find(id))?.phase)) {
                    controller.abort('cancelled');
                }
            }
        })().catch(() => endAll('unwatched'));
    };
    const parse = (target, value, shape) => {
        try {
            return shape.parse(JSON.parse(value));
        }
        catch {
            throw required('AUTH_INVALID', target, `The stored ${label} is unreadable.`);
        }
    };
    const storedShape = () => {
        if (schema === null) {
            throw new ToolError(`The ${label} keeps no credential of its own; its provider's tools hold it.`, 'INTERNAL_ERROR');
        }
        return schema;
    };
    const credentialIn = async (state, target, signal) => {
        const shape = storedShape();
        const stored = await state.read(names(target).slot, signal);
        if (stored === null) {
            throw required('AUTH_MISSING', target, `No ${label} is stored.`);
        }
        return parse(target, stored.value, shape);
    };
    const begin = async (state, target, signal) => {
        const { slot, claim } = names(target);
        // Subscribed before the attempt exists, so no cancel of it goes unseen; a failure here leaves no attempt behind.
        watcher ??= state.watch(() => checkOwned(state)).on('error', () => endAll('unwatched'));
        const elected = await state.elect(claim, slot, JSON.stringify(target), signal).catch((error) => {
            closeIdleWatcher();
            throw error;
        });
        if ('holder' in elected) {
            closeIdleWatcher();
            return { outcome: elected.holder.slot === slot ? 'joined' : 'busy', attempt: await view(state, elected.holder) };
        }
        const { attempt, lock } = elected;
        // Published after close began, so close never saw it: it ends at once. From here to owned.set nothing awaits.
        if (isClosing) {
            await state.finish(attempt, { phase: 'interrupted', outcome: OUTCOMES.closed }, lock);
            closeIdleWatcher();
            return { outcome: 'started', attempt: await view(state, (await state.find(attempt.id)) ?? attempt) };
        }
        const controller = new AbortController();
        let attemptFolder = '';
        let report = (_view) => undefined;
        let fail = (_error) => undefined;
        const reported = new Promise((resolve, reject) => {
            report = resolve;
            fail = reject;
        });
        const ctx = {
            attemptId: attempt.id,
            signal: controller.signal,
            launch: async (html) => {
                const path = join(attemptFolder, `launch-${attempt.id}.html`);
                await writePrivateFile(path, html, { signal: controller.signal });
                const { exitCode } = await runSubprocess({
                    command: BROWSER_COMMAND,
                    args: [path],
                    timeoutMs: BROWSER_OPEN_TIMEOUT_MS,
                    label: BROWSER_COMMAND,
                    signal: controller.signal,
                });
                if (exitCode !== 0) {
                    throw new PublicToolError(`The ${label} needs a desktop browser on this machine; ${BROWSER_COMMAND} exited with code ${exitCode}.`, 'INTERNAL_ERROR');
                }
            },
            attemptFile: (kind) => join(attemptFolder, `${kind}-${attempt.id}`),
            pending: async (approve) => {
                // A fence that refuses means the attempt was cancelled first: it ends now, whether or not a watch event came.
                if (await state.pending(attempt, approve)) {
                    report(await view(state, (await state.find(attempt.id)) ?? attempt));
                }
                else {
                    controller.abort('cancelled');
                }
            },
        };
        const done = (async () => {
            let end;
            try {
                attemptFolder = await state.attemptFolder(claim);
                const candidate = await acquire(target, ctx);
                const identity = await verify(candidate, target, controller.signal);
                end = { phase: 'signed_in', value: schema === null ? null : JSON.stringify(candidate), identity };
            }
            catch (error) {
                end = ending(error, controller.signal);
            }
            if (attemptFolder !== '') {
                await rm(attemptFolder, { recursive: true, force: true }).catch((error) => logger.warn('Removing the files of a sign-in attempt failed', error));
            }
            // A commit after a cancel, a logout, a shutdown or a newer attempt changes nothing: the fence refuses it.
            await state.finish(attempt, end, lock);
            owned.delete(attempt.id);
            closeIdleWatcher();
            report(await view(state, (await state.find(attempt.id)) ?? attempt));
        })().catch((error) => {
            lock.release();
            owned.delete(attempt.id);
            closeIdleWatcher();
            logger.error('Recording the end of a sign-in attempt failed', error);
            fail(error);
        });
        owned.set(attempt.id, { attempt, controller, done });
        // Read again once subscribed: a cancel that landed between publication and here ends the attempt now.
        checkOwned(state);
        return { outcome: 'started', attempt: await reported };
    };
    const closeIdleWatcher = () => {
        if (owned.size === 0) {
            watcher?.close();
            watcher = null;
        }
    };
    return {
        serverInfo,
        prefix,
        label,
        // The caller stops waiting when its signal aborts; the attempt goes on and close still waits for its start.
        start: (target, signal) => untilAborted(admit(target, signal, (state) => begin(state, target, signal)), signal),
        status: (target, { attemptId, checkCredential = false }, signal) => admit(target, signal, async (state) => {
            const { slot, claim } = names(target);
            if (attemptId !== undefined) {
                const found = await state.find(attemptId, signal);
                if (found === null) {
                    throw new ToolError(`There is no sign-in attempt ${attemptId}.`, 'NOT_FOUND');
                }
                if (found.slot !== slot || found.claim !== claim) {
                    throw new ToolError(`The attempt ${attemptId} is for ${found.target}, not this target.`, 'VALIDATION_ERROR');
                }
            }
            await state.classify(claim, signal);
            const attempt = attemptId === undefined ? await state.latest(claim, slot, signal) : await state.find(attemptId);
            return {
                attempt: attempt === null ? null : await view(state, attempt),
                ...(scope === undefined ? {} : { scope }),
                ...(checkCredential ? { credential: await liveCheck(check, target, signal) } : {}),
            };
        }),
        cancel: (attemptId, signal) => admit(undefined, signal, async (state) => {
            const cancelled = await state.cancel(attemptId, `Cancelled with ${prefix}_login_cancel.`, signal);
            if (cancelled === null) {
                throw new ToolError(`There is no sign-in attempt ${attemptId}.`, 'NOT_FOUND');
            }
            const local = owned.get(attemptId);
            if (local !== undefined) {
                local.controller.abort('cancelled');
                await local.done;
            }
            // Another process owns it: done once that process let go of the claim, by ending the attempt or by dying.
            while (!(await state.released(cancelled.claim, attemptId, signal))) {
                if (signal.aborted) {
                    throw new PublicToolError(`The attempt ${attemptId} is cancelled, but the process that owns it has not ended it yet; check it ` +
                        `with ${prefix}_auth_status.`, 'ABORTED');
                }
                await sleep(LOCK_RETRY_MS);
            }
            return view(state, (await state.find(attemptId)) ?? cancelled);
        }),
        logout: revoke === undefined
            ? undefined
            : (target, signal) => admit(target, signal, async (state) => {
                storedShape();
                const forgotten = await state.logout(names(target).slot, signal);
                checkOwned(state);
                return { forgotten, revoke: revoke(target) };
            }),
        credential: (target, signal) => admit(target, signal, (state) => credentialIn(state, target, signal)),
        update: (target, refresh, signal) => admit(target, signal, async (state) => {
            const shape = storedShape();
            const { slot } = names(target);
            const lock = await state.updateLock(slot, signal);
            try {
                const stored = await state.read(slot, signal);
                if (stored === null) {
                    throw required('AUTH_MISSING', target, `No ${label} is stored.`);
                }
                const next = await refresh(parse(target, stored.value, shape));
                // Written even when unchanged: the fence is what tells a refresh from one a logout or a new login overtook.
                if (await state.replace(slot, stored, JSON.stringify(next))) {
                    return next;
                }
                return await credentialIn(state, target, signal);
            }
            finally {
                lock.release();
            }
        }),
        required,
        close: async () => {
            isClosing = true;
            const state = await store.current?.catch(() => null);
            // Fenced first, so an attempt whose verify resolves despite the abort cannot commit.
            for (const { attempt } of owned.values()) {
                await state?.settle(attempt, 'interrupted', OUTCOMES.closed);
            }
            endAll('closed');
            await Promise.allSettled([...[...owned.values()].map(({ done }) => done), ...inFlight]);
            watcher?.close();
            watcher = null;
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
const optional = (key, value) => (value === null ? {} : { [key]: value });
// How an attempt that threw ends, with an outcome safe to record and show.
const ending = (error, signal) => {
    if (signal.aborted) {
        const reason = signal.reason;
        const phase = { cancelled: 'cancelled', closed: 'interrupted', unwatched: 'failed' };
        return { phase: phase[reason], outcome: OUTCOMES[reason] };
    }
    const code = error instanceof ToolError ? error.code : 'INTERNAL_ERROR';
    const isRefusal = code.startsWith('AUTH_');
    if (error instanceof PublicToolError) {
        return { phase: isRefusal ? 'refused' : 'failed', outcome: error.message };
    }
    return isRefusal
        ? { phase: 'refused', outcome: `The provider or the human refused the sign-in (${code}).` }
        : { phase: 'failed', outcome: `The sign-in failed (${code}).` };
};
const liveCheck = async (check, target, signal) => {
    try {
        const identity = await check(target, signal);
        return { state: 'works', ...optional('identity', identity) };
    }
    catch (error) {
        const code = error instanceof ToolError ? error.code : 'INTERNAL_ERROR';
        const states = { AUTH_MISSING: 'missing', AUTH_EXPIRED: 'expired', AUTH_INVALID: 'refused' };
        const state = Object.hasOwn(states, code) ? states[code] : 'unknown';
        if (error instanceof SignInRequiredError) {
            return { state, detail: error.problem };
        }
        return { state, detail: error instanceof PublicToolError ? error.message : `The check failed (${code}).` };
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
