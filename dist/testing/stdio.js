import { once } from 'node:events';
import { cp, mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { deserializeMessage } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { STATE_FOLDER_VARIABLE, SYNC_VARIABLES } from '../client-files.js';
import { hasErrorCode } from '../errors.js';
import { isPackagePath, statIfPresent } from '../fs.js';
import { KILL_GRACE_MS, spawnGroup } from '../process-group.js';
import { environmentKey, environmentValue, EXECUTABLE_EXTENSIONS, mergeEnvironment, SHIM_EXTENSIONS, } from '../program.js';
// How much of a stray stdout line an error quotes: one 80-column terminal line, so the message stays readable.
const LINE_START_CHARS = 80;
// Starts a built server over real stdio and connects an SDK client with 'auto' negotiation, which catches startup errors
// and, where the bin starts as an executable of its own, a missing shebang or mode; a line on stdout that is not a
// protocol message before the client connects
// rejects the start, and one after it rejects strayOutput. The child gets a private home, so it never reads or writes
// the user's own state. A child that cannot be started rejects at once. The child runs as an owned process tree of the
// kit (spawnGroup): the tree is ended when the child exits or at the teardown, whichever comes first; the teardown,
// registered before the folder exists, waits for that and for the exit, and then always removes the home. On POSIX
// ending the tree ends its members only: a program the server starts through startDetached can outlive the tree and
// still be using the home, so a test that has the server start one stops it by its identity (endProcess) before this
// teardown runs, in a cleanup that runs first, and the home is removed only after it has stopped (on Windows such a
// program stays in the tree's Job and ends with it). Which bins run through this process's executable: Windows runs no
// shebang, so there a bin that is not a .exe or .com runs through it, as a client there runs it, and a .cmd or .bat shim
// is refused. On macOS and Linux every bin starts as an executable of its own, except on Electron (run as Node, as a
// client on it runs its servers), whose executable no shebang names: there a Node script bin, a file whose #! line runs
// node (isNodeScript), runs through that executable, so the server runs on this same Electron, and every other program
// (a native one, the runtime itself under any path, a bare name found on PATH) starts as it does on plain Node. On
// Electron the server also gets ELECTRON_RUN_AS_NODE=1, laid over the caller's environment, without which that
// executable starts as an app rather than as Node.
export const startStdioServer = async ({ executable, args = [], cwd, env = {} }, onCleanup) => {
    for (const name of PRIVATE_HOME_VARIABLES) {
        if (Object.keys(env).some((key) => environmentKey(key) === environmentKey(name))) {
            throw new Error(`${name} is the helper's private folder; arrange files under the home it returns instead`);
        }
    }
    const extension = extname(executable).toLowerCase();
    if (isWindows && SHIM_EXTENSIONS.has(extension)) {
        throw new Error(`${executable} is a ${extension} shim that only cmd.exe runs; start the server's own bin instead`);
    }
    let home;
    let group;
    // A child that never started reported its spawn error at the start, and has nothing to end.
    onCleanup(async () => {
        try {
            if (group?.child.pid !== undefined) {
                group.stop('release');
                await group.closed;
            }
        }
        finally {
            if (home !== undefined) {
                await rm(home, { recursive: true, force: true });
            }
        }
    });
    home = await mkdtemp(join(tmpdir(), 'mcp-kit-home-'));
    const onElectron = isElectron();
    const isScript = isWindows
        ? !EXECUTABLE_EXTENSIONS.has(extension)
        : onElectron && (await isNodeScript(executable, cwd));
    const privateHome = home;
    group = spawnGroup({
        program: isScript ? process.execPath : executable,
        args: isScript ? [executable, ...args] : args,
        cwd,
        // The sync variables are dropped from the caller's in every spelling, and the private folders, with
        // ELECTRON_RUN_AS_NODE=1 on Electron, laid over last, so no spelling of them from the caller reaches the child.
        env: mergeEnvironment(mergeEnvironment(baseEnvironment(), env, SYNC_VARIABLES), {
            [STATE_FOLDER_VARIABLE]: join(privateHome, '.mcp-kit'),
            ...Object.fromEntries(PRIVATE_HOME_VARIABLES.map((name) => [name, privateHome])),
            ...(onElectron ? { [RUN_AS_NODE_VARIABLE]: '1' } : {}),
        }),
        stdio: ['pipe', 'pipe', 'inherit'],
        timeoutMs: null,
        killGraceMs: KILL_GRACE_MS,
    }, NEVER_ABORTED);
    // The teardown awaits closed and reports its failure; until then a rejection is not unhandled.
    group.closed.catch(() => undefined);
    const { child } = group;
    const exited = new Promise((resolve) => {
        child.once('exit', (code, signal) => resolve([code, signal]));
    });
    // A child that cannot be started (a missing executable or cwd, no execute permission) emits error instead of spawn.
    await Promise.race([once(child, 'spawn'), group.closed]);
    if (child.stdin === null || child.stdout === null) {
        throw new Error('The server was started without its stdin and stdout pipes');
    }
    const protocolChild = Object.assign(child, { stdin: child.stdin, stdout: child.stdout });
    // The SDK's stdio framing is the same in both directions, so its stdio transport over the child's pipes connects
    // the client while the test keeps the child process and its exit status.
    // Watched from the same tick the client starts reading, so both see every line.
    const strayOutput = watchProtocolOutput(protocolChild.stdout);
    // A test that never reads strayOutput leaves it unread; its rejection is still there for one that reads it.
    void strayOutput.catch(() => undefined);
    const client = new Client({ name: 'smoke', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    await Promise.race([client.connect(new StdioServerTransport(protocolChild.stdout, protocolChild.stdin)), strayOutput]);
    return { child: protocolChild, client, exited, home, strayOutput };
};
const isWindows = process.platform === 'win32';
// The variables that name the home: HOME on every system, and USERPROFILE, which os.homedir() reads on Windows.
const PRIVATE_HOME_VARIABLES = isWindows ? ['HOME', 'USERPROFILE'] : ['HOME'];
// The server runs until its teardown; nothing aborts it.
const NEVER_ABORTED = new AbortController().signal;
// The variable that makes Electron's executable run a script as Node instead of starting as an app (Electron's
// documentation, "Environment variables").
const RUN_AS_NODE_VARIABLE = 'ELECTRON_RUN_AS_NODE';
// Whether this process runs on Electron's executable, which reports its version beside Node's, run as Node or not. Test
// seam: read at each start rather than once, so a test can make this process report an Electron version.
const isElectron = () => process.versions.electron !== undefined;
// The most of a file's #! line a kernel reads: 256 bytes on Linux (BINPRM_BUF_SIZE, include/uapi/linux/binfmts.h, since
// Linux 5.1) and 512 on macOS (IMG_SHSIZE, bsd/sys/imgact.h in XNU). A first line that does not end within it is not one
// this reads as a Node script's.
const SHEBANG_LINE_BYTES = 512;
// The failures of reading a path that mean it is no file this process can read: the spawn then fails, or starts it, as it
// would on plain Node.
const UNREADABLE_CODES = ['ENOENT', 'EACCES', 'EISDIR'];
// Whether the bin at `executable`, a path from `cwd`, is a Node script: a file whose #! line runs node, named directly
// (`#!/usr/local/bin/node`) or through env (`#!/usr/bin/env node`, as the kit's build writes), with no argument of its
// own. Running a #! line that passes node options through this executable would drop them, so it does not count. A bare
// name is left to the system's search of PATH, as on plain Node, and so is a path this process cannot read.
const isNodeScript = async (executable, cwd) => {
    if (!executable.includes('/')) {
        return false;
    }
    let start;
    try {
        start = await readStart(resolve(cwd, executable));
    }
    catch (error) {
        if (UNREADABLE_CODES.some((code) => hasErrorCode(error, code))) {
            return false;
        }
        throw error;
    }
    const end = start.indexOf('\n');
    if (start.toString('latin1', 0, 2) !== '#!' || end === -1) {
        return false;
    }
    // The words of the #! line, which a kernel separates with spaces and tabs.
    const words = start
        .toString('utf8', 2, end)
        .split(/[ \t]+/u)
        .filter((word) => word !== '');
    const command = basename(words[0] ?? '') === 'env' ? words.slice(1) : words;
    return command.length === 1 && basename(command[0] ?? '') === 'node';
};
// The first SHEBANG_LINE_BYTES of a file, or all of a shorter one.
const readStart = async (path) => {
    const file = await open(path, 'r');
    try {
        const { buffer, bytesRead } = await file.read(Buffer.alloc(SHEBANG_LINE_BYTES), 0, SHEBANG_LINE_BYTES, 0);
        return buffer.subarray(0, bytesRead);
    }
    finally {
        await file.close();
    }
};
// What the child gets of this process's environment: PATH, and on Windows PATHEXT, which the kit's program search reads.
const baseEnvironment = () => ({
    PATH: environmentValue(process.env, 'PATH') ?? '',
    ...(isWindows ? { PATHEXT: environmentValue(process.env, 'PATHEXT') } : {}),
});
// Splits stdout into lines as the SDK's stdio framing does (newline-delimited, a trailing carriage return dropped) and
// rejects at the first line that does not parse as a JSON-RPC message. Bytes left without a newline when stdout ends
// count as a last line: the SDK drops them, and they are output that is not a protocol message.
const watchProtocolOutput = (stdout) => new Promise((_, reject) => {
    let pending = Buffer.alloc(0);
    const check = (line) => {
        try {
            deserializeMessage(line);
        }
        catch {
            reject(new Error(`The server wrote a line to stdout that is not a JSON-RPC message, starting ` +
                `${JSON.stringify(line.slice(0, LINE_START_CHARS))}; stdout carries only MCP messages, so log to stderr`));
        }
    };
    stdout.on('data', (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        for (let end = pending.indexOf('\n'); end !== -1; end = pending.indexOf('\n')) {
            check(pending.toString('utf8', 0, end).replace(/\r$/u, ''));
            pending = pending.subarray(end + 1);
        }
    });
    stdout.once('end', () => {
        if (pending.length > 0) {
            check(pending.toString('utf8').replace(/\r$/u, ''));
        }
    });
});
// The parts of the layout (C1) a package without package.json files ships, each optional: a package with no server and
// no bundle has no dist/.
const LAYOUT_PARTS = ['dist', 'skills', 'commands', 'hooks', 'mcp.json'];
// A files entry npm expands as a pattern (a glob, or a negation that starts with !), which a plain copy cannot follow.
const PATTERN_CHARACTERS = /[*?[\]{}!]/u;
const PackageFilesSchema = z.object({ files: z.array(z.string()).optional() });
// What a package runs from: what it ships, copied without the sources or node_modules into a temporary folder that the
// teardown removes. A package ships its package.json, as npm always does, and the entries of its package.json files, so
// a run-time folder it adds there is staged too; without files, the parts of the layout it has. Returns the staged
// folder.
export const stagePackage = async (root, onCleanup) => {
    const parts = await shippedParts(root);
    const staged = await mkdtemp(join(tmpdir(), 'mcp-kit-staged-'));
    onCleanup(() => rm(staged, { recursive: true, force: true }));
    for (const part of ['package.json', ...parts]) {
        await cp(join(root, part), join(staged, part), { recursive: true });
    }
    return staged;
};
// Each files entry is a plain path the package has: a pattern or a missing path would stage something other than what
// the package ships, so either fails before anything is copied.
const shippedParts = async (root) => {
    const { files } = PackageFilesSchema.parse(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')));
    if (files === undefined) {
        const present = [];
        for (const part of LAYOUT_PARTS) {
            if ((await statIfPresent(join(root, part))) !== undefined) {
                present.push(part);
            }
        }
        return present;
    }
    for (const entry of files) {
        if (!isPackagePath(entry) || PATTERN_CHARACTERS.test(entry)) {
            throw new Error(`package.json files lists ${entry}; stagePackage copies plain paths inside the package, so list each file or ` +
                'folder itself');
        }
        if ((await statIfPresent(join(root, entry))) === undefined) {
            throw new Error(`package.json files lists ${entry}, which the package does not have; build it before staging`);
        }
    }
    return files;
};
