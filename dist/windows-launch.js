// Starting a program on Windows with its whole tree owned from its first instruction: CreateProcessW creates it
// suspended, directly inside a new Job Object (PROC_THREAD_ATTRIBUTE_JOB_LIST), inheriting only its own stdio handles
// (PROC_THREAD_ATTRIBUTE_HANDLE_LIST), with a hidden console its descendants share (CREATE_NO_WINDOW). The Job ends
// every member when its last handle closes (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) and allows no breakaway, explicit or
// silent, so no member can leave it (Microsoft, "Job Objects"): none outlives this process, and a Job that holds no
// process proves the owned tree has stopped, ordinary descendants and startDetached programs included. A process an
// outside service starts for a member (WMI's Win32_Process.Create) never joins the Job. Breakaway stays off because a
// POSIX-emulation runtime (Cygwin, MSYS2, Git for Windows' bash) asks to leave (CREATE_BREAKAWAY_FROM_JOB) for every
// program it starts whenever the Job it runs in allows that, so such a Job would lose everything the shell starts. The
// caller resumes the program at once (an owned tree) or after it has registered the identity (a gated launch).
//
// Streams: each piped slot is a pair from the runtime's own libuv (uv_pipe, exported by the running executable): the
// host end overlapped and wrapped in a net.Socket, the child end blocking, duplicated as the one inheritable handle of
// that slot and closed here once the child holds it. No listener of ours ever accepts a connection, so no other process
// can take an end.
import { EventEmitter } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import { errorMessage, ToolError } from './errors.js';
import { sleep } from './format.js';
import { environmentKey } from './program.js';
import { CREATE_BREAKAWAY_FROM_JOB, CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, DUPLICATE_SAME_ACCESS, ERROR_INSUFFICIENT_BUFFER, errnoOf, EXTENDED_STARTUPINFO_PRESENT, fileTimeText, INVALID_HANDLE_VALUE, JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST, STARTF_USESHOWWINDOW, STARTF_USESTDHANDLES, SW_HIDE, UV_NONBLOCK_PIPE, WAIT_OBJECT_0, WAIT_TIMEOUT, Win32Error, win32, } from './win32.js';
import { FORCED_EXIT_CODE } from './windows-identity.js';
// The variables libuv adds from the parent when a child's environment lacks them, as Node's spawn does on Windows
// (libuv 1.52.1, src/win/process.c, required_vars).
const REQUIRED_VARIABLES = [
    'HOMEDRIVE',
    'HOMEPATH',
    'LOGONSERVER',
    'PATH',
    'SYSTEMDRIVE',
    'SYSTEMROOT',
    'TEMP',
    'USERDOMAIN',
    'USERNAME',
    'USERPROFILE',
    'WINDIR',
];
// The most UTF-16 units a Windows command line may hold, its terminating NUL included (Microsoft's CreateProcessW
// documentation, lpCommandLine).
export const WINDOWS_COMMAND_LINE_LIMIT = 32_767;
// A HANDLE in an attribute value is pointer-sized: 8 bytes on x64, the one architecture the kit supports on Windows.
const HANDLE_BYTES = 8;
// What ResumeThread returns on failure ((DWORD) -1), and the suspend count CREATE_SUSPENDED leaves: resuming a thread so
// created finds exactly 1 (Microsoft, ResumeThread).
const RESUME_FAILED = 0xffff_ffff;
const CREATED_SUSPEND_COUNT = 1;
// The handle values uv_get_osfhandle gives for a descriptor that names no handle: INVALID_HANDLE_VALUE, NULL, and -2,
// which the C runtime returns for an unattached standard descriptor and which DuplicateHandle would take as the current
// thread's pseudo-handle (libuv 1.52.1, src/win/process-stdio.c, uv__duplicate_handle).
const NO_HANDLE = new Set([INVALID_HANDLE_VALUE, 0, -2]);
// The largest descriptor uv_get_osfhandle takes: it takes a C int. A detached start holds every system to it.
export const MAX_FD = 0x7fff_ffff;
// The trees this process owns, by the pid of the program that leads each, so terminateGroup finds a Job by the id POSIX
// would signal. A tree leaves the map when its registration retires, and only that tree's entry is removed. Its leader's
// process handle stays open until then (and until its exit is recorded), so the pid cannot name another process while
// it is registered.
const ownedTrees = new Map();
export const ownedTree = (pid) => ownedTrees.get(pid);
const watched = new Set();
let poller;
// One Windows program and the Job that holds its tree. It has the shape of a Node ChildProcess where the kit's callers
// use one: pid, spawnfile, the three streams, exitCode and signalCode, and the spawn, error, exit and close events.
export class WindowsChild extends EventEmitter {
    pid;
    spawnfile;
    stdin;
    stdout;
    stderr;
    // The program's identity token: its creation time as a full FILETIME in decimal text.
    start;
    exitCode = null;
    signalCode = null;
    // Why ending the tree proved nothing, once it did not: a termination or an accounting query that failed, or members
    // left after the grace.
    endProblem = null;
    processHandle;
    threadHandle;
    jobHandle;
    timing;
    // Taken at creation, so a stream that closes before anyone looks is still seen closing.
    outputsClosed;
    // The tree's one end, with its one termination, which kill() shares. Published before any callback can run, so every
    // later stop, kill() or exit listener joins it instead of starting a second.
    end;
    isForced = false;
    hasExited = false;
    isWatchFailed = false;
    isRetired = false;
    constructor(info, job, start, spawnfile, streams, timing) {
        super();
        this.pid = info.dwProcessId;
        this.processHandle = info.hProcess;
        this.threadHandle = info.hThread;
        this.jobHandle = job;
        this.start = start;
        this.spawnfile = spawnfile;
        this.stdin = streams.stdin;
        this.stdout = streams.stdout;
        this.stderr = streams.stderr;
        this.timing = timing;
        this.outputsClosed = Promise.all([closedOf(this.stdout), closedOf(this.stderr)]).then(() => undefined);
    }
    // Starts the tree's end when none has started, and says whether that end's termination ended a leader that was still
    // running: TerminateProcess succeeds only on a process that has not exited (Microsoft, TerminateProcess), so a leader
    // that ended on its own is never taken for one this call ended. False when an end had started already: its
    // termination was another caller's.
    endFirst() {
        return this.end === undefined && this.startEnd().termination.isLeaderEnded;
    }
    // Lets the suspended program run. Once; throws when ResumeThread fails, or finds a suspend count other than the one
    // CREATE_SUSPENDED left (0: it was not suspended; more: it still is).
    resume() {
        if (this.threadHandle === 0) {
            throw new Error(`The program ${this.spawnfile} (pid ${this.pid}) has been resumed already or has exited.`);
        }
        const api = win32();
        const previous = api.ResumeThread(this.threadHandle);
        const code = previous === RESUME_FAILED ? api.GetLastError() : 0;
        api.CloseHandle(this.threadHandle);
        this.threadHandle = 0;
        if (previous !== CREATED_SUSPEND_COUNT) {
            throw new Error(`The program ${this.spawnfile} (pid ${this.pid}) could not be resumed: ` +
                (previous === RESUME_FAILED
                    ? `ResumeThread failed with Windows error ${code}.`
                    : `ResumeThread found the suspend count ${previous}, not ${CREATED_SUSPEND_COUNT}.`));
        }
    }
    // Ends the leader, if it still runs, and every other member of the tree at once, by starting the tree's one end or
    // joining it. The signal is ignored: Windows has no polite stop for an arbitrary console tree. True when that end's
    // termination told the leader or the Job to end.
    kill(_signal) {
        const { isLeaderEnded, jobError } = (this.end ?? this.startEnd()).termination;
        return isLeaderEnded || jobError === null;
    }
    // Ends the tree and waits up to the grace for its Job to hold no process: once per tree, so every stop, kill(), the
    // exit handler and a direct terminateGroup join the same end. Resolves true once the Job was seen empty, false when
    // that was not proven: the accounting could not be read, or members were left after the grace. Either way the
    // registration retires and the Job's handle closes, which ends anything still in it (kill on close), so a failed stop
    // never keeps a tree alive. onGone runs for this caller alone once the end is proven: one that throws rejects this
    // caller's promise, never the end or another caller's.
    endTree(onGone) {
        const ending = (this.end ?? this.startEnd()).promise;
        if (onGone === undefined) {
            return ending;
        }
        return ending.then((isGone) => {
            if (isGone) {
                onGone();
            }
            return isGone;
        });
    }
    // Called by the poller: true once the child no longer needs watching (its exit is recorded, or it could not be
    // observed, which ends the tree and becomes its error).
    checkExit() {
        if (this.hasExited || this.isWatchFailed) {
            return true;
        }
        const api = win32();
        const waited = api.WaitForSingleObject(this.processHandle, 0);
        if (waited === WAIT_TIMEOUT) {
            return false;
        }
        if (waited !== WAIT_OBJECT_0) {
            this.failWatch(new Win32Error('WaitForSingleObject', api.GetLastError()));
            return true;
        }
        const code = [0];
        if (api.GetExitCodeProcess(this.processHandle, code) === 0) {
            this.failWatch(new Win32Error('GetExitCodeProcess', api.GetLastError()));
            return true;
        }
        this.recordExit(code[0] ?? null);
        return true;
    }
    // Terminates the tree once (no callback runs meanwhile), publishes the end, and only then runs the rest of it. A
    // rejection is its awaiters' to see; kill() awaits none.
    startEnd() {
        const termination = this.terminate();
        let settle = (_ended) => undefined;
        const promise = new Promise((resolve) => {
            settle = resolve;
        });
        promise.catch(() => undefined);
        const end = { promise, termination };
        this.end = end;
        settle(this.runEnd(termination));
        return end;
    }
    async runEnd({ jobError }) {
        try {
            const api = win32();
            const deadline = performance.now() + this.timing.graceMs;
            let active = this.activeProcesses();
            while (active !== 0 && active !== null && performance.now() < deadline) {
                await sleep(this.timing.pollMs);
                active = this.activeProcesses();
            }
            if (active !== 0) {
                this.endProblem =
                    active === null
                        ? `its accounting could not be read (QueryInformationJobObject failed with Windows error ${api.GetLastError()})`
                        : `${active} of its processes were left after ${this.timing.graceMs} ms` +
                            (jobError === null ? '' : ` (TerminateJobObject failed with Windows error ${jobError})`);
            }
            return active === 0;
        }
        finally {
            this.retire();
        }
    }
    // Terminates the leader while it still runs, then the Job. The Windows error of a failed Job termination, or null.
    terminate() {
        const api = win32();
        const isLeaderEnded = !this.hasExited && this.processHandle !== 0 && api.TerminateProcess(this.processHandle, FORCED_EXIT_CODE) !== 0;
        if (isLeaderEnded) {
            this.isForced = true;
        }
        if (this.jobHandle === 0 || api.TerminateJobObject(this.jobHandle, FORCED_EXIT_CODE) !== 0) {
            return { isLeaderEnded, jobError: null };
        }
        return { isLeaderEnded, jobError: api.GetLastError() };
    }
    // How many processes the Job holds; 0 once the tree is gone. Null when it cannot be read.
    activeProcesses() {
        const api = win32();
        const accounting = {};
        const isRead = api.QueryInformationJobObject(this.jobHandle, JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION, accounting, api.sizes.accounting, null) !== 0;
        return isRead ? (accounting.ActiveProcesses ?? null) : null;
    }
    // Retires the registration: the map forgets this tree first, so nothing looked up from here on reaches a handle being
    // closed; the Job's handle closes, ending anything left in it; an exit the leader's handle already shows and the
    // watch has not polled yet is recorded (and told on a later tick); and the leader's handle closes once its exit is
    // recorded, here or later by the watch.
    retire() {
        this.isRetired = true;
        if (ownedTrees.get(this.pid) === this) {
            ownedTrees.delete(this.pid);
        }
        const job = this.jobHandle;
        this.jobHandle = 0;
        try {
            win32().CloseHandle(job);
            this.checkExit();
        }
        finally {
            this.closeProcessIfDone();
        }
    }
    recordExit(code) {
        const api = win32();
        this.hasExited = true;
        if (this.threadHandle !== 0) {
            api.CloseHandle(this.threadHandle);
            this.threadHandle = 0;
        }
        this.closeProcessIfDone();
        // As Node reports a child it ended with child.kill on Windows: a signal, no code.
        if (this.isForced) {
            this.signalCode = 'SIGKILL';
        }
        else {
            this.exitCode = code;
        }
        // The exit is told on a later tick, never inside the call that observed it: that call can be a stop whose caller
        // records its reason once it returns, or a kill right after the launch, whose spawn is queued already. Told apart
        // from the retirement and the tree's end, a listener that throws is an uncaught exception, as Node reports one, and
        // fails no waiter's proof.
        process.nextTick(() => this.tellExit());
    }
    // As Node's ChildProcess does at an exit: the writer is destroyed, since nothing reads it any more, and once the exit
    // listeners have had their turn to attach readers, an output nobody reads is drained so that it can end and close.
    // The drain and the close follow whatever an exit listener throws.
    tellExit() {
        this.stdin?.destroy();
        try {
            this.emit('exit', this.exitCode, this.signalCode);
        }
        finally {
            process.nextTick(() => {
                for (const output of [this.stdout, this.stderr]) {
                    if (output?.readable === true && output.readableFlowing === null) {
                        output.resume();
                    }
                }
            });
            void this.outputsClosed.then(() => process.nextTick(() => this.emit('close', this.exitCode, this.signalCode)));
        }
    }
    // The exit could not be observed: no status is made up and the watch stops; the tree is ended (bounded by the grace),
    // and then the failure is the child's error event. No exit event follows.
    failWatch(error) {
        this.isWatchFailed = true;
        void this.endTree().then(() => this.emit('error', error));
    }
    closeProcessIfDone() {
        if (this.isRetired && (this.hasExited || this.isWatchFailed) && this.processHandle !== 0) {
            win32().CloseHandle(this.processHandle);
            this.processHandle = 0;
        }
    }
}
const closedOf = (stream) => stream === null ? Promise.resolve() : new Promise((resolve) => stream.once('close', () => resolve()));
const releaseHeld = (api, held) => {
    const releases = [
        () => {
            if (held.info !== null) {
                api.TerminateProcess(held.info.hProcess, FORCED_EXIT_CODE);
                if (held.job !== 0) {
                    api.TerminateJobObject(held.job, FORCED_EXIT_CODE);
                }
                api.CloseHandle(held.info.hThread);
                api.CloseHandle(held.info.hProcess);
            }
        },
        ...held.sockets.map((socket) => () => socket.destroy()),
        ...[...held.fds].map((fd) => () => closeSync(fd)),
        () => {
            if (held.job !== 0) {
                api.CloseHandle(held.job);
            }
        },
    ];
    for (const release of releases) {
        try {
            release();
        }
        catch {
            // The launch already failed with its own error, which the caller gets; a release that fails too cannot be undone.
        }
    }
};
// Starts the program suspended inside a new Job and registers its tree. The caller resumes it. Throws a ToolError for
// arguments Windows cannot carry, Node's kind of spawn error when Windows refuses to start the program, a Win32Error
// when another call fails, and leaves nothing behind either way.
export const launchWindows = (launch, timing) => {
    const api = win32();
    const commandLine = commandLineOf(launch.program, launch.args);
    const environment = environmentBlock(launch.env);
    assertCarried(launch.cwd, 'The working folder');
    const held = { job: 0, fds: new Set(), sockets: [], info: null };
    try {
        held.job = createJob(api);
        const slots = openSlots(api, launch.stdio, held);
        const streams = {
            stdin: adoptHostEnd(slots[0], 'write', held),
            stdout: adoptHostEnd(slots[1], 'read', held),
            stderr: adoptHostEnd(slots[2], 'read', held),
        };
        held.info = createProcess(api, launch, commandLine, environment, { job: held.job, slots, flags: CREATE_SUSPENDED });
        const start = creationTime(api, held.info.hProcess);
        closeChildEnds(slots, held);
        const child = new WindowsChild(held.info, held.job, start, launch.program, streams, timing);
        ownedTrees.set(child.pid, child);
        watch(child, timing.pollMs);
        process.nextTick(() => child.emit('spawn'));
        return child;
    }
    catch (error) {
        releaseHeld(api, held);
        throw error;
    }
};
// Starts a program meant to outlive this process: created running and hidden, in no new Job, inheriting only its stdio
// handles, and asking to leave the Jobs this process is in (CREATE_BREAKAWAY_FROM_JOB) whenever the Job it sits in
// directly allows that, or it is in none. Windows then takes the program out of that Job and out of each Job above it
// that allows breakaway, up to the first that does not (Microsoft, "Nested Jobs"). A Job that allows no breakaway keeps
// the program: an environment's, such as a CI runner's, and the kit's own, so a start made from inside a tree the kit
// owns ends with that tree. The start goes ahead either way; isInJob says whether the program was in some Job when the
// start looked, just after creating it. The identity is read from the process handle the create returned, which pins
// the pid, before that handle closes; this process keeps no handle to the program. A start that fails after the program
// was created ends it once, through that handle, and says whether its end was proven within graceMs.
export const launchDetachedWindows = (launch, graceMs) => {
    const api = win32();
    const commandLine = commandLineOf(launch.program, launch.args);
    const environment = environmentBlock(launch.env);
    assertCarried(launch.cwd, 'The working folder');
    const held = { job: 0, fds: new Set(), sockets: [], info: null };
    try {
        const slots = openSlots(api, launch.stdio, held);
        const stdin = adoptHostEnd(slots[0], 'write', held);
        const flags = mayBreakAway(api) ? CREATE_BREAKAWAY_FROM_JOB : 0;
        const { hProcess, hThread, dwProcessId } = createProcess(api, launch, commandLine, environment, {
            job: null,
            slots,
            flags,
        });
        try {
            closeChildEnds(slots, held);
            const identity = { pid: dwProcessId, start: creationTime(api, hProcess) };
            return { identity, stdin, isInJob: isInAnyJob(api, hProcess) };
        }
        catch (error) {
            throw new ToolError(`${launch.program} was started as process ${dwProcessId}, but ${errorMessage(error)}; ` +
                `${endStarted(api, hProcess, graceMs)}.`, 'INTERNAL_ERROR', { cause: error });
        }
        finally {
            api.CloseHandle(hThread);
            api.CloseHandle(hProcess);
        }
    }
    catch (error) {
        releaseHeld(api, held);
        throw error;
    }
};
// Whether a program started from here may ask to leave this process's Jobs: when this process is in no Job, where the
// request changes nothing, or when the Job it sits in directly sets JOB_OBJECT_LIMIT_BREAKAWAY_OK, which
// CREATE_BREAKAWAY_FROM_JOB requires (Microsoft, "Process Creation Flags"). That Job's limits are read without a handle
// to it: QueryInformationJobObject with no Job named reads the immediate Job of the calling process.
const mayBreakAway = (api) => {
    if (!isInAnyJob(api, api.GetCurrentProcess())) {
        return true;
    }
    const limits = { BasicLimitInformation: { LimitFlags: 0 } };
    if (api.QueryJobObjectLimits(0, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, limits, api.sizes.extendedLimit, null) === 0) {
        throw new Win32Error('QueryInformationJobObject', api.GetLastError());
    }
    return (limits.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_BREAKAWAY_OK) !== 0;
};
// Whether the process is in any Job (IsProcessInJob with no Job named).
const isInAnyJob = (api, process) => {
    const result = [0];
    if (api.IsProcessInJob(process, 0, result) === 0) {
        throw new Win32Error('IsProcessInJob', api.GetLastError());
    }
    return result[0] !== 0;
};
// Ends a started program once and says whether its end was proven: a wait on its own handle, bounded by graceMs.
const endStarted = (api, process, graceMs) => {
    api.TerminateProcess(process, FORCED_EXIT_CODE);
    const waited = api.WaitForSingleObject(process, graceMs);
    return waited === WAIT_OBJECT_0
        ? 'it was ended'
        : `it was told to end, which was not proven within ${graceMs} ms (WaitForSingleObject returned ${waited})`;
};
// The three slots. A caller's descriptor and an inherited standard one are resolved to their handles first, before the
// launch opens any descriptor of its own: one it opened could take the number of a descriptor the caller had just
// closed, and that slot would then pass the launch's own NUL or pipe end in the caller's place.
const openSlots = (api, stdio, held) => stdio
    .map((slot, index) => slot === 'pipe' || slot === 'ignore'
    ? slot
    : { source: handleOf(api, slot === 'inherit' ? index : slot), childFd: null, hostFd: null })
    .map((slot, index) => (typeof slot === 'string' ? openSlot(api, slot, index, held) : slot));
const openSlot = (api, slot, index, held) => {
    if (slot === 'pipe') {
        const fds = new Int32Array(2);
        // stdin: the child reads (the read end, fds[0]); stdout and stderr: the child writes (the write end, fds[1]). The
        // host's end is overlapped, the child's blocking, as a program expects of its standard handles.
        const isChildReading = index === 0;
        const status = api.uv_pipe(fds, isChildReading ? 0 : UV_NONBLOCK_PIPE, isChildReading ? UV_NONBLOCK_PIPE : 0);
        if (status !== 0) {
            throw new Error(`uv_pipe failed with libuv error ${status}`);
        }
        const [readFd = -1, writeFd = -1] = fds;
        held.fds.add(readFd).add(writeFd);
        const [childFd, hostFd] = isChildReading ? [readFd, writeFd] : [writeFd, readFd];
        return { source: handleOf(api, childFd), childFd, hostFd };
    }
    const nul = openSync('\\\\.\\NUL', 'r+');
    held.fds.add(nul);
    return { source: handleOf(api, nul), childFd: nul, hostFd: null };
};
// The handle behind a descriptor, refused when the descriptor is no C int or names no handle.
const handleOf = (api, fd) => {
    if (!Number.isInteger(fd) || fd < 0 || fd > MAX_FD) {
        throw new ToolError(`The stdio entry ${String(fd)} is not a file descriptor.`, 'VALIDATION_ERROR');
    }
    const handle = api.uv_get_osfhandle(fd);
    if (NO_HANDLE.has(handle)) {
        throw new ToolError(`The stdio entry ${fd} names a descriptor this process does not have open.`, 'VALIDATION_ERROR');
    }
    return handle;
};
// The host end as a socket. From here the socket owns the descriptor: it is closed by destroying the socket, never by
// closing the descriptor, which the socket would close again later.
const adoptHostEnd = (slot, direction, held) => {
    if (slot?.hostFd === null || slot?.hostFd === undefined) {
        return null;
    }
    const socket = new Socket({ fd: slot.hostFd, readable: direction === 'read', writable: direction === 'write' });
    held.fds.delete(slot.hostFd);
    held.sockets.push(socket);
    return socket;
};
const closeChildEnds = (slots, held) => {
    for (const { childFd } of slots) {
        if (childFd !== null) {
            closeSync(childFd);
            held.fds.delete(childFd);
        }
    }
};
const creationTime = (api, process) => {
    const creation = {};
    if (api.GetProcessTimes(process, creation, {}, {}, {}) === 0) {
        throw new Win32Error('GetProcessTimes', api.GetLastError());
    }
    return fileTimeText({ dwLowDateTime: creation.dwLowDateTime ?? 0, dwHighDateTime: creation.dwHighDateTime ?? 0 });
};
// A Job that ends its members once its last handle closes and sets no breakaway limit, so nothing a member starts can
// leave it (see the top of this file).
const createJob = (api) => {
    const job = api.CreateJobObjectW(null, null);
    if (job === 0) {
        throw new Win32Error('CreateJobObjectW', api.GetLastError());
    }
    const isLimited = api.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, { BasicLimitInformation: { LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE } }, api.sizes.extendedLimit) !== 0;
    if (!isLimited) {
        const code = api.GetLastError();
        api.CloseHandle(job);
        throw new Win32Error('SetInformationJobObject', code);
    }
    return job;
};
// Creates the program; a start Windows refuses is Node's kind of spawn error. The handles it inherits are made
// inheritable here and closed again before this returns, in one synchronous stretch: no other JavaScript of this
// process runs meanwhile, so no spawn of its can inherit them (Node's own spawn passes every inheritable handle). A
// spawn from another thread of this process can inherit them; the kit spawns from one thread only. The attribute list
// and the arrays it points to are Koffi's own memory, which Windows reads until the list is deleted and no garbage
// collection moves or frees; each is freed after the list is deleted.
const createProcess = (api, launch, commandLine, environment, { job, slots, flags }) => {
    const inheritable = [];
    const memory = [];
    const attributes = job === null ? 1 : 2;
    let list = null;
    try {
        for (const { source } of slots) {
            inheritable.push(inheritableCopy(api, source));
        }
        const size = [0];
        api.InitializeProcThreadAttributeList(null, attributes, 0, size);
        if (api.GetLastError() !== ERROR_INSUFFICIENT_BUFFER) {
            throw new Win32Error('InitializeProcThreadAttributeList', api.GetLastError());
        }
        const storage = api.alloc(size[0] ?? 0);
        memory.push(storage);
        if (api.InitializeProcThreadAttributeList(storage, attributes, 0, size) === 0) {
            throw new Win32Error('InitializeProcThreadAttributeList', api.GetLastError());
        }
        list = storage;
        const handles = api.allocHandles(inheritable);
        memory.push(handles);
        const values = [
            [PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, HANDLE_BYTES * inheritable.length],
        ];
        if (job !== null) {
            const jobs = api.allocHandles([job]);
            memory.push(jobs);
            values.push([PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, HANDLE_BYTES]);
        }
        for (const [attribute, value, bytes] of values) {
            if (api.UpdateProcThreadAttribute(list, 0, attribute, value, bytes, null, null) === 0) {
                throw new Win32Error('UpdateProcThreadAttribute', api.GetLastError());
            }
        }
        const info = {};
        const isCreated = api.CreateProcessW(launch.program, commandLine, null, null, 1, CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | flags, environment, launch.cwd, {
            cb: api.sizes.startupInfoEx,
            dwFlags: STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW,
            wShowWindow: SW_HIDE,
            hStdInput: inheritable[0] ?? 0,
            hStdOutput: inheritable[1] ?? 0,
            hStdError: inheritable[2] ?? 0,
            lpAttributeList: list,
        }, info) !== 0;
        if (!isCreated || info.hProcess === undefined || info.hThread === undefined || info.dwProcessId === undefined) {
            throw spawnError(launch, api.GetLastError());
        }
        return { hProcess: info.hProcess, hThread: info.hThread, dwProcessId: info.dwProcessId };
    }
    finally {
        if (list !== null) {
            api.DeleteProcThreadAttributeList(list);
        }
        for (const allocated of memory) {
            api.free(allocated);
        }
        for (const handle of inheritable) {
            api.CloseHandle(handle);
        }
    }
};
const inheritableCopy = (api, source) => {
    const self = api.GetCurrentProcess();
    const copy = [0];
    if (api.DuplicateHandle(self, source, self, copy, 0, 1, DUPLICATE_SAME_ACCESS) === 0) {
        throw new Win32Error('DuplicateHandle', api.GetLastError());
    }
    return copy[0] ?? 0;
};
// A start Windows refused, reported as Node's spawn reports one: `spawn <program> <code>`, with the errno libuv gives
// the same Windows error, so a missing working folder (ERROR_DIRECTORY) reads ENOENT, as from spawn.
const spawnError = (launch, windowsCode) => {
    const { errno, code } = errnoOf(windowsCode);
    return Object.assign(new Error(`spawn ${launch.program} ${code}`), {
        errno,
        code,
        syscall: `spawn ${launch.program}`,
        path: launch.program,
        spawnargs: [...launch.args],
    });
};
// The length of the Windows command line for `program` with `args`, in UTF-16 units with its terminating NUL: the one
// string spawnGroup, launchGated and startDetached hand CreateProcessW, and the one Node's execFile builds for
// runSubprocess (libuv quotes the same way). `program` is measured as it stands first in that line: the resolved
// program, resolveProgram's answer. A launch whose length passes WINDOWS_COMMAND_LINE_LIMIT is refused before anything
// starts, so a caller's own check against the same limit agrees with the kit's at every length.
export const commandLineLength = (program, args) => commandLineText(program, args).length + 1;
// The command line, refused when an argument holds a NUL or the line passes the limit.
export const assertCommandLine = (program, args) => {
    for (const word of [program, ...args]) {
        assertCarried(word, 'An argument');
    }
    const line = commandLineText(program, args);
    if (line.length + 1 > WINDOWS_COMMAND_LINE_LIMIT) {
        throw new ToolError(`The command line is ${line.length + 1} UTF-16 units, past the ${WINDOWS_COMMAND_LINE_LIMIT} Windows allows; ` +
            'pass less in the arguments.', 'VALIDATION_ERROR');
    }
    return line;
};
export const commandLineOf = (program, args) => Buffer.from(`${assertCommandLine(program, args)}\0`, 'utf16le');
const commandLineText = (program, args) => [program, ...args].map(quoteArgument).join(' ');
// One argument as libuv quotes it for CreateProcessW (1.52.1, src/win/process.c, quote_cmd_arg), which the C runtime's
// parser reads back whole (Microsoft, "Parsing C command-line arguments"): an empty one as "", one without a space, tab
// or quote as it is, any other in quotes with each quote escaped and the backslashes before a quote, or before the
// closing quote, doubled.
export const quoteArgument = (argument) => {
    if (argument !== '' && !/[ \t"]/u.test(argument)) {
        return argument;
    }
    let quoted = '"';
    let backslashes = 0;
    for (const character of argument) {
        if (character === '\\') {
            backslashes += 1;
            continue;
        }
        quoted += character === '"' ? `${'\\'.repeat(backslashes * 2 + 1)}"` : `${'\\'.repeat(backslashes)}${character}`;
        backslashes = 0;
    }
    return `${quoted}${'\\'.repeat(backslashes * 2)}"`;
};
// The environment block CreateProcessW takes with CREATE_UNICODE_ENVIRONMENT: NAME=value entries, each NUL-terminated,
// sorted by name without regard to case, the block ended by one more NUL; libuv's required variables are added from this
// process when the given environment lacks them, as Node's spawn adds them.
const environmentBlock = (env) => {
    const entries = new Map();
    for (const [name, value] of Object.entries(env)) {
        if (value === undefined) {
            continue;
        }
        assertCarried(name, 'An environment name');
        assertCarried(value, `The value of ${name}`);
        entries.set(environmentKey(name), [name, value]);
    }
    for (const name of REQUIRED_VARIABLES) {
        const value = process.env[name];
        if (!entries.has(name) && value !== undefined) {
            entries.set(name, [name, value]);
        }
    }
    const sorted = [...entries.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const block = sorted.map(([, [name, value]]) => `${name}=${value}\0`).join('');
    return Buffer.from(`${block}\0`, 'utf16le');
};
const assertCarried = (text, what) => {
    if (text.includes('\0')) {
        throw new ToolError(`${what} holds a NUL character, which a Windows command line cannot carry.`, 'VALIDATION_ERROR');
    }
};
const watch = (child, pollMs) => {
    watched.add(child);
    poller ??= setInterval(() => {
        for (const each of watched) {
            if (each.checkExit()) {
                watched.delete(each);
            }
        }
        if (watched.size === 0) {
            clearInterval(poller);
            poller = undefined;
        }
    }, pollMs);
};
