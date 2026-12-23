import { isDeepStrictEqual } from 'node:util';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { PublicToolError, ToolError } from './errors.js';
import { loadOnce } from './load-once.js';
import { Logger } from './logger.js';
import { UnsafePrivateFileError, writePrivateFile } from './private-files.js';
import { assertSignInName, isLivePhase, openSignInStore, } from './sign-in-store.js';
import { LOCK_RETRY_MS } from './sqlite-lock.js';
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
// The program that opens a launch page in the person's default browser, and its arguments for a page's path. macOS's
// open and the desktop's xdg-open take the path. Windows has no such program: rundll32 runs the shell's own URL handler,
// url.dll's FileProtocolHandler, which opens the page's file URL with the default browser. The URL holds no space or
// quote, so the handler gets it as given; rundll32 exits 0 whatever the handler does, and Windows shows its own dialog
// when nothing opens the page.
const browserCommand = () => {
    switch (process.platform) {
        case 'darwin':
            return 'open';
        case 'win32':
            return 'rundll32';
        default:
            return 'xdg-open';
    }
};
export const BROWSER_COMMAND = browserCommand();
export const browserArguments = (path) => process.platform === 'win32' ? ['url.dll,FileProtocolHandler', pathToFileURL(path).href] : [path];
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
// Thrown by an acquire step that could not stop what it started (a CLI's process group that outlived SIGKILL): the
// attempt records it as failed, even when a cancel or a shutdown ended it, so a cancel never reports a clean end.
export class AttemptTeardownError extends PublicToolError {
    constructor(message) {
        super(message, 'INTERNAL_ERROR');
        this.name = 'AttemptTeardownError';
    }
}
const PHASES = { cancelled: 'cancelled', closed: 'interrupted', unwatched: 'failed' };
const OUTCOMES = {
    cancelled: 'The attempt was cancelled.',
    closed: 'The server process that owned it shut down.',
    unwatched: 'Watching for a cancel from another client failed, so the attempt ended. Start a new login.',
};
const AUTH_STATES = { AUTH_MISSING: 'missing', AUTH_EXPIRED: 'expired', AUTH_INVALID: 'refused' };
const authCode = (code) => Object.hasOwn(AUTH_STATES, code) ? code : null;
export const createSignIn = ({ serverInfo, prefix, label, scope, schema, targetSchema, targetIdentity, slot: slotOf, claim: claimOf = slotOf, acquire, verify, check, revoke, client, }) => {
    const folder = assertSignInName(scope ?? serverInfo.name, 'scope');
    if (schema === null && revoke !== undefined) {
        throw new Error(`The ${label} keeps no credential (schema null), so it has no logout: leave revoke out`);
    }
    if (schema === null && client !== undefined) {
        throw new Error(`The ${label} keeps no credential (schema null) to carry an OAuth client: leave client out`);
    }
    // Aborted when close begins: every wait before a lock or an exchange stops, so nothing holds shutdown open.
    const shutdown = new AbortController();
    const whileOpen = (signal) => AbortSignal.any([signal, shutdown.signal]);
    // Opened once, whichever caller comes first; a caller's signal only stops its own wait.
    const store = loadOnce(() => openSignInStore(folder, shutdown.signal));
    const owned = new Map();
    const inFlight = new Set();
    let isClosing = false;
    let watching = null;
    const names = (target) => ({
        slot: assertSignInName(slotOf(target), 'slot'),
        claim: assertSignInName(claimOf(target), 'claim'),
    });
    // The parsed target describes which sign-in; the call itself takes the fields as the caller gave them, which a
    // transforming target schema can have changed.
    const loginCall = (target) => {
        const shown = JSON.stringify(target ?? {});
        return shown === '{}'
            ? `${prefix}_login`
            : `${prefix}_login with this target's fields as you gave them (for ${shown})`;
    };
    const required = (code, target, problem) => new SignInRequiredError(code, problem, loginCall(target), `${prefix}_auth_status`);
    // Every call that uses the state, tracked from its entry so close waits for it; none is admitted once closing.
    const admit = (target, signal, work) => {
        const shuttingDown = () => new ToolError(`The ${label} is shutting down.`, 'ABORTED');
        if (isClosing) {
            return Promise.reject(shuttingDown());
        }
        // A load that close stopped is the shutdown, whatever step it was in.
        const loaded = store.load().catch((error) => {
            throw shutdown.signal.aborted ? shuttingDown() : error;
        });
        // A state file found unsafe, at open or at a lock's first use, is the sign-in error with the file's recovery.
        const running = (async () => work(await untilAborted(loaded, signal)))().catch((error) => {
            throw error instanceof UnsafePrivateFileError ? required('AUTH_INVALID', target, error.message) : error;
        });
        const forget = () => void inFlight.delete(running);
        inFlight.add(running);
        running.then(forget, forget);
        return running;
    };
    const view = async (state, attempt, signal) => {
        // The claim's newest attempt, of whichever slot: a claim two slots share is replaced by either.
        const newest = await state.latest(attempt.claim, undefined, signal);
        return {
            attemptId: attempt.id,
            target: attempt.target,
            phase: attempt.phase,
            ...optional('approve', attempt.approve),
            ...optional('outcome', attempt.outcome),
            ...optional('identity', attempt.identity),
            ...(newest !== null && newest.id !== attempt.id ? { supersededBy: newest.id } : {}),
        };
    };
    // Ends the attempts this process owns (those elected under `watching`, when given). Each is aborted before anything
    // awaits, and its commit decides at the write whether it was aborted, so no success can land after this begins; the
    // durable fences then go out together.
    const endOwned = async (state, reason, watching) => {
        const ending = [...owned.values()].filter((entry) => watching === undefined || entry.watching === watching);
        for (const { controller } of ending) {
            controller.abort(reason);
        }
        await Promise.all(ending.map(({ attempt }) => state?.settle(attempt, PHASES[reason], OUTCOMES[reason]).catch(() => false)));
    };
    // An attempt this process owns ends once the state says it is no longer live: another process cancelled it or logged
    // its slot out. Losing the watch or this read loses the only way another client can end an attempt, so it ends the
    // attempts that watch served.
    const checkOwned = (state, watching) => {
        void (async () => {
            for (const [id, { controller }] of owned) {
                if (!isLivePhase((await state.find(id))?.phase)) {
                    controller.abort('cancelled');
                }
            }
        })().catch(() => endOwned(state, 'unwatched', watching));
    };
    // The folder's watch, shared by every start from before its election until its attempt has ended, and replaced once
    // it fails. A start waits until the watch has reported a change, probing the folder until it does, so no change after
    // the election goes unseen.
    const subscribe = async (state, signal) => {
        let probe = () => undefined;
        if (watching === null || watching.isLost) {
            let isReady = false;
            let markReady = () => undefined;
            const ready = new Promise((resolve) => (markReady = resolve));
            const watcher = state.watch(() => {
                isReady = true;
                markReady();
                checkOwned(state, fresh);
            });
            const fresh = { watcher, ready, users: 0, isLost: false };
            watcher.on('error', () => {
                fresh.isLost = true;
                watcher.close();
                markReady();
                void endOwned(state, 'unwatched', fresh);
            });
            watching = fresh;
            // At the kit's retry cadence (LOCK_RETRY_MS); one probe is a create and an unlink, and it stops at the first report.
            probe = () => void (async () => {
                while (!isReady && !fresh.isLost && fresh.users > 0) {
                    await state.probeWatch();
                    await sleep(LOCK_RETRY_MS);
                }
            })().catch(() => watcher.emit('error', new Error('Probing the state folder failed')));
        }
        const held = watching;
        let isReleased = false;
        held.users += 1;
        probe();
        const subscription = {
            watching: held,
            isLost: () => held.isLost,
            release: () => {
                if (isReleased) {
                    return;
                }
                isReleased = true;
                held.users -= 1;
                if (held.users === 0) {
                    held.watcher.close();
                    watching = watching === held ? null : watching;
                }
            },
        };
        try {
            await untilAborted(held.ready, signal, 'Waiting for the sign-in state was aborted.');
        }
        catch (error) {
            subscription.release();
            throw error;
        }
        return subscription;
    };
    // The JSON a write stores, checked to read back unchanged before it replaces anything; the schema's own words stay
    // private.
    const serialize = (value, shape) => {
        const refused = () => new PublicToolError(`The new ${label} does not have the shape the sign-in stores; it was not saved.`, 'INTERNAL_ERROR');
        // A serializer or a schema refinement that throws says no more than one that refuses: its text can quote the value.
        try {
            const json = JSON.stringify(value);
            const stored = json === undefined ? undefined : JSON.parse(json);
            const read = shape.safeParse(stored);
            if (json === undefined || !read.success || !isDeepStrictEqual(read.data, stored)) {
                throw refused();
            }
            return json;
        }
        catch {
            throw refused();
        }
    };
    // What a refresh error may show: a PublicToolError as written, anything else as its code; an AUTH_ code is the
    // sign-in error, which names the login tool.
    const refreshFailure = (target, error) => {
        if (error instanceof SignInRequiredError) {
            return error;
        }
        const code = error instanceof ToolError ? error.code : 'INTERNAL_ERROR';
        const refusal = authCode(code);
        const isPublic = error instanceof PublicToolError;
        if (refusal !== null) {
            return required(refusal, target, isPublic ? error.message : `The provider refused the stored ${label} (${code}).`);
        }
        return isPublic ? error : new PublicToolError(`Refreshing the ${label} failed (${code}).`, code);
    };
    // The target's JSON as the attempt records it, checked to read back through the target schema as the very target.
    const storedTarget = (target) => {
        try {
            const json = JSON.stringify(target);
            const stored = JSON.parse(json);
            const read = targetSchema.safeParse(stored);
            // The target itself must come back: a Date or a class instance would come back as something else, a field the
            // schema drops not at all.
            if (read.success && isDeepStrictEqual(read.data, target)) {
                return json;
            }
        }
        catch {
            // Not JSON at all: refused below like any other shape.
        }
        throw new ToolError(`The ${label} target does not have the shape the sign-in stores.`, 'VALIDATION_ERROR');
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
    const begin = async (state, target, signal, replaceClient) => {
        // Checked first, so a refused target holds nothing.
        const json = storedTarget(target);
        const { slot, claim } = names(target);
        // Subscribed before the attempt exists, so no cancel of it goes unseen; a failure here leaves no attempt behind.
        const subscription = await subscribe(state, whileOpen(signal));
        const elected = await state.elect(claim, slot, prefix, json, whileOpen(signal)).catch((error) => {
            subscription.release();
            throw error;
        });
        if ('holder' in elected) {
            subscription.release();
            return {
                outcome: elected.holder.slot === slot ? 'joined' : 'busy',
                attempt: await view(state, elected.holder, whileOpen(signal)),
            };
        }
        const { attempt, lock } = elected;
        const lost = isClosing
            ? 'closed'
            : subscription.isLost()
                ? 'unwatched'
                : null;
        // Published after close began, or under a watch that failed meanwhile: no one would see its cancel, so it ends at
        // once. From here to owned.set nothing awaits.
        if (lost !== null) {
            await state.finish(attempt, { phase: PHASES[lost], outcome: OUTCOMES[lost] }, lock);
            subscription.release();
            return { outcome: 'started', attempt: await view(state, (await state.find(attempt.id)) ?? attempt) };
        }
        const controller = new AbortController();
        const afterCommit = [];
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
                    args: browserArguments(path),
                    timeoutMs: BROWSER_OPEN_TIMEOUT_MS,
                    label: BROWSER_COMMAND,
                    signal: controller.signal,
                });
                if (exitCode !== 0) {
                    throw new PublicToolError(`The ${label} needs a desktop browser on this machine; ${BROWSER_COMMAND} exited with code ${exitCode}.`, 'INTERNAL_ERROR');
                }
            },
            attemptFile: (kind) => join(attemptFolder, `${kind}-${attempt.id}`),
            recordProcessGroup: async (group) => {
                // Refused, the attempt already ended: the program must not start, so this rejects.
                if (!(await state.recordProcessGroup(attempt, group))) {
                    controller.abort('cancelled');
                    throw new ToolError('The attempt ended before its process group was recorded.', 'ABORTED');
                }
            },
            pending: async (approve, publishing) => {
                // A fence that refuses means the attempt was cancelled first: it ends now, whether or not a watch event came.
                if (!(await state.pending(attempt, approve, publishing))) {
                    controller.abort('cancelled');
                    return;
                }
                // The reply's own reads stop with the same signal, and nothing is announced once it has aborted.
                const shown = await view(state, (await state.find(attempt.id, publishing)) ?? attempt, publishing);
                if (publishing?.aborted === true) {
                    throw new ToolError('The step ended before what to approve was announced.', 'ABORTED');
                }
                report(shown);
            },
            replaceClient,
            afterCommit: (write) => void afterCommit.push(write),
        };
        const done = (async () => {
            let end;
            try {
                attemptFolder = await state.attemptFolder(claim);
                const candidate = await acquire(target, ctx);
                const value = schema === null ? null : serialize(candidate, schema);
                const identity = await verify(candidate, target, controller.signal);
                end = { phase: 'signed_in', value, identity };
            }
            catch (error) {
                end = ending(error, controller.signal);
            }
            if (attemptFolder !== '') {
                await rm(attemptFolder, { recursive: true, force: true }).catch((error) => logger.warn('Removing the files of a sign-in attempt failed', error));
            }
            // A commit after a cancel, a logout, a shutdown or a newer attempt changes nothing: the fence refuses it. Whether
            // the attempt was ended locally (a cancel, a shutdown, a lost watch) is decided inside the write's transaction, so a
            // success queued before the end began still commits nothing once it has.
            const decided = end;
            const isCommitted = await state.finish(attempt, () => (decided.phase === 'signed_in' && controller.signal.aborted ? ending(null, controller.signal) : decided), lock);
            owned.delete(attempt.id);
            subscription.release();
            report(await view(state, (await state.find(attempt.id)) ?? attempt));
            // Only once a credential is stored, whatever the attempt's signal says since: close waits for these, since `done`
            // stays in inFlight until they settle. A failure is logged by its public message or its code alone: its trace or
            // value can quote what the write held.
            for (const write of isCommitted && schema !== null ? afterCommit : []) {
                try {
                    await write();
                }
                catch (error) {
                    const shown = error instanceof PublicToolError
                        ? error.message
                        : `(${error instanceof ToolError ? error.code : 'INTERNAL_ERROR'})`;
                    logger.warn(`A write after a sign-in commit failed: ${shown}`);
                }
            }
        })().catch((error) => {
            lock.release();
            owned.delete(attempt.id);
            subscription.release();
            logger.error('Recording the end of a sign-in attempt failed', error);
            fail(error);
        });
        owned.set(attempt.id, { attempt, controller, done, watching: subscription.watching });
        // Tracked past its ownership, which ends at the commit, until the writes after the commit settle.
        inFlight.add(done);
        void done.finally(() => inFlight.delete(done));
        // Read again once subscribed: a cancel that landed between publication and here ends the attempt now.
        checkOwned(state);
        return { outcome: 'started', attempt: await reported };
    };
    return {
        serverInfo,
        prefix,
        label,
        client,
        // The caller stops waiting when its signal aborts; the attempt goes on and close still waits for its start.
        start: (target, signal, { replaceClient = false } = {}) => {
            if (replaceClient && client === undefined) {
                return Promise.reject(new ToolError(`The ${label} sets up no OAuth client, so there is none to replace.`, 'VALIDATION_ERROR'));
            }
            return untilAborted(admit(target, signal, (state) => begin(state, target, signal, replaceClient)), signal);
        },
        status: (target, { attemptId, checkCredential = false }, signal) => admit(target, signal, async (state) => {
            const { slot, claim } = names(target);
            const open = whileOpen(signal);
            if (attemptId !== undefined) {
                const found = await state.find(attemptId, open);
                if (found === null) {
                    throw new ToolError(`There is no sign-in attempt ${attemptId}.`, 'NOT_FOUND');
                }
                if (found.slot !== slot || found.claim !== claim) {
                    throw new ToolError(`The attempt ${attemptId} is for ${found.target}, not this target.`, 'VALIDATION_ERROR');
                }
            }
            await state.classify(claim, open);
            const attempt = attemptId === undefined ? await state.latest(claim, slot, open) : await state.find(attemptId, open);
            return {
                attempt: attempt === null ? null : await view(state, attempt, open),
                ...(scope === undefined ? {} : { scope }),
                ...(checkCredential ? { credential: await liveCheck(check, target, signal) } : {}),
            };
        }),
        cancel: (attemptId, signal) => admit(undefined, signal, async (state) => {
            const open = whileOpen(signal);
            const cancelled = await state.cancel(attemptId, `Cancelled with ${prefix}_login_cancel.`, open);
            if (cancelled === null) {
                throw new ToolError(`There is no sign-in attempt ${attemptId}.`, 'NOT_FOUND');
            }
            const local = owned.get(attemptId);
            if (local !== undefined) {
                local.controller.abort('cancelled');
                await local.done;
            }
            // Done once the owner let go of the claim (ending the attempt or dying) and no program the attempt recorded still
            // runs, or, once it let go of an attempt that ended failed, with that failure while the group exists (a teardown
            // failure): new attempts stay refused until it is gone.
            let isRunning = false;
            const isAnswered = async () => {
                const ownership = await state.ownership(cancelled.claim, attemptId, open);
                isRunning = ownership === 'running';
                return ownership === 'released' || (isRunning && (await state.find(attemptId, open))?.phase === 'failed');
            };
            while (!(await isAnswered())) {
                if (open.aborted) {
                    throw new PublicToolError(`The attempt ${attemptId} is cancelled, but the process that owns it has not ended it yet; check it ` +
                        `with ${prefix}_auth_status.`, 'ABORTED');
                }
                await sleep(LOCK_RETRY_MS);
            }
            const shown = await view(state, (await state.find(attemptId, open)) ?? cancelled, open);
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
                : shown;
        }),
        logout: revoke === undefined
            ? undefined
            : (target, signal) => admit(target, signal, async (state) => {
                const identity = targetIdentity(target);
                const isTarget = (json) => {
                    try {
                        const read = targetSchema.safeParse(JSON.parse(json));
                        return read.success && targetIdentity(read.data) === identity;
                    }
                    catch {
                        return false;
                    }
                };
                const ended = await state.logout(names(target).slot, prefix, isTarget, whileOpen(signal));
                checkOwned(state);
                return ended === 'other'
                    ? {
                        forgotten: false,
                        revoke: revoke(target),
                        notSignedIn: `Not signed in as this target: the stored ${label} is another target's, so nothing was forgotten.`,
                    }
                    : { forgotten: ended === 'forgotten', revoke: revoke(target) };
            }),
        signedInTargets: (signal) => admit(undefined, signal, async (state) => {
            if (schema === null) {
                return [];
            }
            return (await state.signedIn(prefix, whileOpen(signal))).map((json) => {
                const read = targetSchema.safeParse(JSON.parse(json));
                if (!read.success) {
                    throw new ToolError(`A stored ${label} target does not have the shape the sign-in stores.`, 'INTERNAL_ERROR');
                }
                return read.data;
            });
        }),
        credential: (target, signal) => admit(target, signal, (state) => credentialIn(state, target, signal)),
        update: (target, refresh, signal) => admit(target, signal, async (state) => {
            const shape = storedShape();
            const { slot } = names(target);
            const open = whileOpen(signal);
            const lock = await state.updateLock(slot, open);
            try {
                const stored = await state.read(slot, open);
                if (stored === null) {
                    throw required('AUTH_MISSING', target, `No ${label} is stored.`);
                }
                let next;
                // The callback's own throw (before it returns a promise) and its rejection alike; the writes stay outside.
                try {
                    next = await refresh(parse(target, stored.value, shape));
                }
                catch (error) {
                    throw refreshFailure(target, error);
                }
                const json = serialize(next, shape);
                // Written even when unchanged: the fence is what tells a refresh from one a logout or a new login overtook.
                if (await state.replace(slot, stored, json)) {
                    return parse(target, json, shape);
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
            shutdown.abort();
            const state = (await store.current?.catch(() => null)) ?? null;
            await endOwned(state, 'closed');
            await Promise.allSettled([...[...owned.values()].map(({ done }) => done), ...inFlight]);
            watching?.watcher.close();
            watching = null;
            store.reset();
            state?.close();
            await client?.close();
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
        targetSchema: NO_TARGET,
        // Its one target has one identity.
        targetIdentity: () => '',
        slot: () => slot,
        acquire: (_target, ctx) => acquire(ctx),
        verify: (secret, _target, signal) => verify(secret, signal),
        check: async (target, signal) => verify(await signIn.credential(target, signal), signal),
        ...(revoke === undefined ? {} : { revoke: () => revoke }),
    });
    return { ...signIn, read: (signal) => signIn.credential({}, signal) };
};
const optional = (key, value) => (value === null ? {} : { [key]: value });
// How an attempt that threw (or was ended while it verified) ends, with an outcome safe to record and show.
const ending = (error, signal) => {
    if (error instanceof AttemptTeardownError) {
        return { phase: 'failed', outcome: error.message, unfenced: true };
    }
    if (signal.aborted) {
        const reason = signal.reason;
        return { phase: PHASES[reason], outcome: OUTCOMES[reason] };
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
        const refusal = authCode(code);
        const state = refusal === null ? 'unknown' : AUTH_STATES[refusal];
        if (error instanceof SignInRequiredError) {
            return { state, detail: error.problem };
        }
        return { state, detail: error instanceof PublicToolError ? error.message : `The check failed (${code}).` };
    }
};
// The caller stops waiting when its signal aborts; the work goes on.
const untilAborted = (work, signal, message = 'Stopped waiting; the sign-in goes on.') => new Promise((resolve, reject) => {
    const onAbort = () => reject(new ToolError(message, 'ABORTED'));
    if (signal.aborted) {
        // Still observed, so its failure is never an unhandled rejection.
        void work.catch(() => undefined);
        onAbort();
        return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
});
