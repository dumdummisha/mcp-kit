import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { errorMessage } from './errors.js';
import { skipKillGrace } from './process-group.js';
// Modern protocol only: a client that offers only the 2025 initialize handshake is refused.
export const SERVE_OPTIONS = { legacy: 'reject' };
// Serves over stdin and stdout, calling `createServer` once per client connection, and shuts the process down once on
// SIGINT, SIGTERM, SIGHUP, stdin's end or close, a stdout write error or a read buffer overflow: Claude Code and Codex
// signal without closing stdin, OpenCode and Antigravity close stdin first, and a terminal that goes away sends SIGHUP,
// whose default would end the process without releasing what it holds. Call it before any slow setup, so discovery never
// waits on it.
export const serveOverStdio = (createServer, { close } = {}) => {
    const transport = new StdioServerTransport();
    const handle = serveStdio(createServer, { ...SERVE_OPTIONS, transport });
    let isShuttingDown = false;
    const shutdown = () => {
        if (isShuttingDown) {
            return;
        }
        isShuttingDown = true;
        // The client kills the server within about 500 ms of asking it to stop, so the groups close releases get no grace.
        skipKillGrace();
        // Both closes settle before the exit, a synchronous throw included, and a failed one still ends the process: with
        // status 1 and one line on stderr.
        void Promise.allSettled([(async () => handle.close())(), (async () => close?.())()]).then((outcomes) => {
            const failures = outcomes.flatMap((outcome) => outcome.status === 'rejected' ? [errorMessage(outcome.reason).replaceAll('\n', ' ')] : []);
            if (failures.length > 0) {
                process.stderr.write(`Shutdown failed: ${failures.join('; ')}\n`);
            }
            process.exit(failures.length > 0 ? 1 : 0);
        });
    };
    // The transport closes itself on stdin's end or close, a stdout write error and a read buffer overflow; serveStdio
    // sets onclose for its own teardown, so the process shutdown is chained after it.
    const closeConnection = transport.onclose;
    transport.onclose = () => {
        closeConnection?.();
        shutdown();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    process.on('SIGHUP', shutdown);
};
// The server's command line: no arguments serves MCP over stdio; a known subcommand runs and exits; anything else is
// refused with the usage on stderr and exit status 2, so a mistyped command never starts a server that waits on stdin.
// A refusal never repeats what was typed, since a person may have pasted a credential as an argument.
export const runCli = async ({ serve, commands = {} }, args = process.argv.slice(2)) => {
    const [name, ...rest] = args;
    if (name === undefined) {
        await serve();
        return;
    }
    // Only the caller's own entries are commands: an inherited name such as toString or __proto__ is unknown.
    const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
    const refuse = (reason) => {
        const usage = [
            '(no arguments) serve MCP over stdio',
            ...Object.entries(commands).map(([known, entry]) => typeof entry === 'function' ? known : `${known} ${entry.usage}`),
        ].join('; ');
        process.stderr.write(`${reason} Usage: ${usage}\n`);
        process.exitCode = 2;
    };
    if (command === undefined) {
        refuse('Unknown command.');
        return;
    }
    if (typeof command === 'function' && rest.length > 0) {
        refuse(`The ${name} command takes no arguments.`);
        return;
    }
    // A command a person runs reports its failure as one line, not a stack trace.
    try {
        await (typeof command === 'function' ? command() : command.run(rest));
    }
    catch (error) {
        process.stderr.write(`${errorMessage(error)}\n`);
        process.exitCode = 1;
    }
};
