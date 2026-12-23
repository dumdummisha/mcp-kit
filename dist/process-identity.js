// Process identity: a process by pid and a start token, since the OS reuses pids and a pid whose token differs is
// another process. A verdict is read at the moment it is needed, and only a proven absence, a proven exit or a proven
// different process counts as gone; anything else is unverifiable, which is neither safe to kill nor safe to forget.
//
// POSIX: `ps` in the C locale, the token is `ps -o lstart=` trimmed. Windows: one process handle per operation, the
// token is the creation time as a full FILETIME in decimal text (windows-identity.ts).
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { sleep } from './format.js';
import { GROUP_POLL_MS } from './process-group.js';
import { endWindowsProcess, inspectWindowsProcess, isCompleteFileTime, readWindowsTable } from './windows-identity.js';
const isWindows = process.platform === 'win32';
// `lstart` is last because its value holds spaces ("Mon Dec  7 09:00:00 2026"); everything after the fourth column is
// the start time, trimmed as `ps -o lstart= -p <pid>` prints it.
const TABLE_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/u;
// `lstart` prints the start time through the locale's date format, so every `ps` here runs in the C locale: a process
// that records an identity and one that judges it may run under different locales, and their tokens must compare.
const PS_ENVIRONMENT = { ...process.env, LC_ALL: 'C' };
// A complete C-locale `lstart` ("Mon Dec  7 09:00:00 2026", strftime's "%a %b %e %H:%M:%S %Y"): only two of these that
// differ prove a reused pid. A placeholder, a truncated or a localized field proves nothing, and neither does a start of
// C's width in another language ("Mon Dez  7") or with a zero-padded day: C's weekday and month names, a space-padded
// day, and each field within C's range (`tm_sec` reaches 60).
const C_WEEKDAYS = 'Sun|Mon|Tue|Wed|Thu|Fri|Sat';
const C_MONTHS = 'Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec';
const LSTART = new RegExp(`^(?:${C_WEEKDAYS}) (?:${C_MONTHS}) (?: [1-9]|[12]\\d|3[01]) (?:[01]\\d|2[0-3]):[0-5]\\d:(?:[0-5]\\d|60) \\d{4}$`, 'u');
// `ps -p` exits 1 with no output when no process has the pid.
const PS_NO_MATCH_STATUS = 1;
const isCompleteStart = (start) => (isWindows ? isCompleteFileTime(start) : LSTART.test(start));
export const parseProcessTable = (output) => {
    const table = new Map();
    for (const line of output.split('\n')) {
        const match = TABLE_LINE.exec(line);
        if (match === null) {
            continue;
        }
        const [, pid, ppid, pgid, stat, start] = match;
        table.set(Number(pid), {
            pid: Number(pid),
            ppid: Number(ppid),
            pgid: Number(pgid),
            isZombie: stat?.startsWith('Z') ?? false,
            start: start ?? '',
        });
    }
    return table;
};
// Null when the table could not be read: every identity is then unverifiable.
export const readProcessTable = () => (isWindows ? readTableWindows() : readTablePosix());
const readTablePosix = () => {
    try {
        return parseProcessTable(execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,pgid=,stat=,lstart='], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            env: PS_ENVIRONMENT,
            windowsHide: true,
        }));
    }
    catch {
        return null;
    }
};
const readTableWindows = () => {
    const listed = readWindowsTable();
    if (listed === null) {
        return null;
    }
    return new Map(listed.map(({ pid, ppid, read }) => [
        pid,
        { pid, ppid, pgid: null, isZombie: read?.isExited ?? false, start: read?.start ?? null },
    ]));
};
const runPs = (args) => {
    const result = spawnSync('ps', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: PS_ENVIRONMENT,
        windowsHide: true,
    });
    return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        ...(result.error === undefined ? {} : { error: result.error }),
    };
};
// kill 0: ESRCH means no process has the pid; EPERM means one does, which this process may not signal.
const pidPresence = (pid) => {
    try {
        process.kill(pid, 0);
        return 'present';
    }
    catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : null;
        if (code === 'ESRCH') {
            return 'absent';
        }
        return code === 'EPERM' ? 'present' : 'unknown';
    }
};
// The POSIX inspector over a `ps` runner and a presence check, both replaceable so the verdict rules can be tested
// against every answer `ps` gives.
export const createProcessInspector = (run = runPs, presence = pidPresence) => (pid) => {
    const result = run(['-ww', '-o', 'pid=,ppid=,pgid=,stat=,lstart=', '-p', String(pid)]);
    if (result.error !== undefined) {
        return { kind: 'unreadable', reason: `ps could not run: ${result.error.message}` };
    }
    const isSilent = result.stdout.trim() === '' && result.stderr.trim() === '';
    if (result.status === PS_NO_MATCH_STATUS && isSilent) {
        return presence(pid) === 'absent'
            ? { kind: 'absent' }
            : { kind: 'unreadable', reason: `ps listed no process ${String(pid)}, but the pid is not proven free` };
    }
    if (result.status !== 0) {
        return { kind: 'unreadable', reason: `ps exited ${String(result.status)}: ${result.stderr.trim()}` };
    }
    const entry = parseProcessTable(result.stdout).get(pid);
    if (entry === undefined) {
        return { kind: 'unreadable', reason: `ps answered for pid ${String(pid)} in a form that does not parse` };
    }
    return entry.start !== null && isCompleteStart(entry.start)
        ? { kind: 'present', entry }
        : { kind: 'unreadable', reason: `ps answered for pid ${String(pid)} with the start time "${entry.start}"` };
};
const inspectWindows = (pid) => {
    const inspection = inspectWindowsProcess(pid);
    if (inspection.kind !== 'present') {
        return inspection;
    }
    const { ppid, isExited, start } = inspection.entry;
    return { kind: 'present', entry: { pid, ppid, pgid: null, isZombie: isExited, start } };
};
export const inspectProcess = isWindows ? inspectWindows : createProcessInspector();
// The verdict on a present process: an exited one is gone; the recorded token is it; another complete token is a reused
// pid. A token that could not be read, or a recorded token that is not complete (written by an older reader, or in
// another locale), proves no reuse, so the live pid stays unverifiable and keeps whatever it holds.
const presentState = (entry, identity) => {
    if (entry.isZombie) {
        return 'gone';
    }
    if (entry.start === null) {
        return 'unverifiable';
    }
    if (entry.start === identity.start) {
        return 'alive';
    }
    return isCompleteStart(identity.start) ? 'gone' : 'unverifiable';
};
// The verdict on one identity from one inspection.
export const stateOf = (inspection, identity) => {
    switch (inspection.kind) {
        case 'unreadable':
            return 'unverifiable';
        case 'absent':
            return 'gone';
        case 'present':
            return presentState(inspection.entry, identity);
    }
};
export const probeWith = (inspect) => (identity) => stateOf(inspect(identity.pid), identity);
export const probeProcess = probeWith(inspectProcess);
// The verdict from a table read earlier. A pid the table does not list is gone; a failed read proves nothing.
export const processStateIn = (table, identity) => {
    if (table === null) {
        return 'unverifiable';
    }
    const entry = table.get(identity.pid);
    return entry === undefined ? 'gone' : presentState(entry, identity);
};
// The identity of a running process, or null when its token cannot be read completely (it has exited, or the read
// failed).
export const describeProcess = (pid) => {
    if (isWindows) {
        const inspection = inspectWindowsProcess(pid);
        return inspection.kind === 'present' ? { pid, start: inspection.entry.start } : null;
    }
    try {
        const start = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            env: PS_ENVIRONMENT,
            windowsHide: true,
        }).trim();
        return isCompleteStart(start) ? { pid, start } : null;
    }
    catch {
        return null;
    }
};
const execFileAsync = promisify(execFile);
// The identity of a process, read as every reader judges it, for a process a caller is about to record: null when no
// process has the pid. A token that is not complete throws rather than being recorded, since no reader could judge it.
export const readProcessIdentity = async (pid, signal) => {
    if (isWindows) {
        signal?.throwIfAborted();
        const inspection = inspectWindowsProcess(pid);
        switch (inspection.kind) {
            case 'absent':
                return null;
            case 'unreadable':
                throw new Error(`The identity of pid ${String(pid)} could not be read: ${inspection.reason}`);
            case 'present':
                return { pid, start: inspection.entry.start };
        }
    }
    let stdout;
    try {
        ;
        ({ stdout } = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)], {
            encoding: 'utf8',
            env: PS_ENVIRONMENT,
            windowsHide: true,
            ...(signal === undefined ? {} : { signal }),
        }));
    }
    catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === PS_NO_MATCH_STATUS) {
            return null;
        }
        throw error;
    }
    const start = stdout.trim();
    if (!isCompleteStart(start)) {
        throw new Error(`ps answered for pid ${String(pid)} with the start time "${start}", which no reader could judge`);
    }
    return { pid, start };
};
// This process's own identity.
export const ownProcessIdentity = () => {
    const identity = describeProcess(process.pid);
    if (identity === null) {
        throw new Error(`The identity of this process (pid ${String(process.pid)}) could not be read`);
    }
    return identity;
};
// Ends the identified process forcibly once it is proven to be that process, and waits up to waitMs for proof of its
// exit. Windows compares, terminates and waits on one handle. POSIX inspects, sends SIGKILL to the pid only while it is
// still that process, and polls the verdict.
export const endProcess = async (identity, waitMs) => {
    if (isWindows) {
        return endWindowsProcess(identity, waitMs, GROUP_POLL_MS);
    }
    const before = probeProcess(identity);
    if (before !== 'alive') {
        return before;
    }
    try {
        process.kill(identity.pid, 'SIGKILL');
    }
    catch (error) {
        // ESRCH: it exited between the look and the signal.
        if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
            return 'gone';
        }
        throw error;
    }
    const deadline = performance.now() + waitMs;
    for (;;) {
        if (probeProcess(identity) === 'gone') {
            return 'ended';
        }
        if (performance.now() >= deadline) {
            return 'survived';
        }
        await sleep(GROUP_POLL_MS);
    }
};
