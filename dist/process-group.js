import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { errorMessage, hasErrorCode, ToolError } from './errors.js';
import { sleep } from './format.js';
import { Logger } from './logger.js';
const logger = new Logger('ProcessGroup');
// How long a process group gets after SIGTERM before SIGKILL. Carried over unchanged from the code this was extracted
// from, where check runs and database tunnels use it; no measurement is recorded behind it.
export const KILL_GRACE_MS = 2_000;
// How often a terminating process group is checked for members still alive. Carried over unchanged from the code this
// was extracted from: it bounds how late an ended group is noticed, and no measurement is recorded behind it.
export const GROUP_POLL_MS = 50;
// The program leads its own process group. A timeout, an abort or a stop sends the group SIGTERM, then SIGKILL after
// the grace; the group is also killed once the leader exits, so a process it left in the background does not outlive
// the call. One path settles the call, whichever comes first, the leader's exit or a stop, and every wait on it is
// bounded: the call fails when the leader or a group member survives SIGKILL, and a pipe still held open past the grace
// by a process that left the group is destroyed. An abort counts until the call settles; a timeout only while the
// leader runs.
export const spawnGroup = ({ program, args, cwd, env, stdio, timeoutMs, killGraceMs }, signal) => {
    const child = spawn(program, args, { cwd, env, stdio, detached: true });
    let stopReason = null;
    let finishing = null;
    let triggerFinish = () => undefined;
    const isStopped = new Promise((resolve) => {
        triggerFinish = resolve;
    });
    const stop = (reason) => {
        if (stopReason !== null) {
            return;
        }
        stopReason = reason;
        triggerFinish();
    };
    const onAbort = () => stop('abort');
    const timer = setTimeout(() => stop('timeout'), Math.max(timeoutMs, 0));
    signal.addEventListener('abort', onAbort);
    const exited = new Promise((resolve) => {
        child.once('exit', (code, signalName) => {
            clearTimeout(timer);
            resolve({ code, signalName });
        });
    });
    const streamsClosed = new Promise((resolve) => child.once('close', () => resolve()));
    const spawnFailed = new Promise((_, reject) => child.once('error', reject));
    const finish = () => {
        finishing ??= (async () => {
            await endGroup({ child, exited, streamsClosed }, killGraceMs);
            return { ...(await exited), stopReason };
        })();
        return finishing;
    };
    const closed = Promise.race([spawnFailed, Promise.race([exited, isStopped]).then(finish)]).finally(() => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
    });
    if (signal.aborted) {
        stop('abort');
    }
    return { child, closed, stop, issuedStop: () => stopReason };
};
// Ends the group the leader leads, whether the leader still runs or has exited and left members behind: SIGTERM, then
// SIGKILL after the grace. Resolves once the leader has exited, the group is gone and the pipes have closed, and every
// wait is bounded by the grace: it fails when the leader or a group member survives SIGKILL, and a pipe still held open
// past the grace by a process that left the group is destroyed.
const endGroup = async (leader, killGraceMs) => {
    const { pid } = leader.child;
    let isGone = pid === undefined;
    if (pid !== undefined) {
        await terminateGroup(pid, killGraceMs, () => {
            isGone = true;
        });
    }
    await confirmGroupEnded(leader, isGone, killGraceMs);
};
// SIGTERM, then SIGKILL for whatever is still in the group once the grace has passed. Calls onGone once the group is
// observed gone: a signal or an existence check found no process with that group id (ESRCH). The id is only a number:
// from that observation on, it can name another group, so the caller must not signal it again. onGone runs
// synchronously at the observation, before anything else does (a signal listener later in the same dispatch, the
// host's exit), so a caller with other paths that signal the group retires them in it, not after this promise settles.
export const terminateGroup = async (pid, killGraceMs, onGone) => {
    for (const signalName of ['SIGTERM', 'SIGKILL']) {
        if (!signalGroup(pid, signalName)) {
            onGone();
            return;
        }
        if (await waitForGroupExit(pid, killGraceMs, onGone)) {
            return;
        }
    }
};
// The rest of ending a group once terminateGroup has answered whether it is gone. Resolves once the leader has exited
// and the pipes have closed, and every wait is bounded by the grace: it fails when the leader did not exit, or when the
// group was not gone (a member survived SIGKILL), and a pipe still held open past the grace by a process that left the
// group is destroyed. It sends no signal.
export const confirmGroupEnded = async ({ child, exited, streamsClosed }, isGone, killGraceMs) => {
    if (!(await within(exited, killGraceMs))) {
        throw new ToolError(`The process ${child.spawnfile} (pid ${child.pid}) did not exit after SIGTERM and SIGKILL.`, 'INTERNAL_ERROR');
    }
    if (!isGone) {
        throw new ToolError(`Process group ${child.pid} still has members after SIGKILL.`, 'INTERNAL_ERROR');
    }
    if (!(await within(streamsClosed, killGraceMs))) {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        await within(streamsClosed, killGraceMs);
    }
};
// True when the promise settled within the time, false when the time ran out first.
const within = async (promise, timeoutMs) => {
    let timer;
    const expired = new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
        return await Promise.race([promise.then(() => true), expired]);
    }
    finally {
        clearTimeout(timer);
    }
};
// True once the group is gone, with onGone called at the check that found it gone; false when the time ran out first.
const waitForGroupExit = async (pid, timeoutMs, onGone) => {
    const deadline = performance.now() + timeoutMs;
    while (isGroupAlive(pid)) {
        if (performance.now() >= deadline) {
            return false;
        }
        await sleep(GROUP_POLL_MS);
    }
    onGone();
    return true;
};
// Signal 0 checks for existence; EPERM means a member exists that this process may not signal.
const isGroupAlive = (pid) => {
    if (pid <= 1) {
        return false;
    }
    try {
        process.kill(-pid, 0);
        return true;
    }
    catch (error) {
        if (hasErrorCode(error, 'ESRCH')) {
            return false;
        }
        if (hasErrorCode(error, 'EPERM')) {
            return true;
        }
        throw error;
    }
};
// A negative pid addresses the process group. False when there is no such group (ESRCH), or no pid that can lead one,
// which isGroupAlive reports as gone too; true when the signal was sent or failed otherwise.
const signalGroup = (pid, signalName) => {
    if (pid <= 1) {
        return false;
    }
    try {
        process.kill(-pid, signalName);
    }
    catch (error) {
        if (hasErrorCode(error, 'ESRCH')) {
            return false;
        }
        logger.warn(`Failed to send ${signalName} to process group ${pid}: ${errorMessage(error)}`);
    }
    return true;
};
