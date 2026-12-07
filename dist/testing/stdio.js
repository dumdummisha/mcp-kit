import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { statIfPresent } from '../fs.js';
// Starts a built server over real stdio and connects an SDK client with 'auto' negotiation, which catches stdout
// pollution, a missing shebang or mode and startup errors. The child gets a private HOME, so it never reads or writes
// the user's own state. A child that cannot be started rejects at once. The teardown, registered before the folder
// exists, kills a child still running and then always removes HOME.
export const startStdioServer = async ({ executable, args = [], cwd, env = {} }, onCleanup) => {
    if (Object.hasOwn(env, 'HOME')) {
        throw new Error("HOME is the helper's private folder; arrange files under the home it returns instead");
    }
    let home;
    let child;
    let exited;
    onCleanup(async () => {
        try {
            if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL');
                await exited;
            }
        }
        finally {
            if (home !== undefined) {
                await rm(home, { recursive: true, force: true });
            }
        }
    });
    home = await mkdtemp(join(tmpdir(), 'mcp-kit-home-'));
    child = spawn(executable, args, {
        cwd,
        env: { PATH: process.env.PATH ?? '', ...env, HOME: home },
        stdio: ['pipe', 'pipe', 'inherit'],
    });
    const started = child;
    exited = new Promise((resolve) => {
        started.once('exit', (code, signal) => resolve([code, signal]));
    });
    // A child that cannot be started (a missing executable or cwd, no execute permission) emits error instead of spawn.
    await once(child, 'spawn');
    // The SDK's stdio framing is the same in both directions, so its stdio transport over the child's pipes connects
    // the client while the test keeps the child process and its exit status.
    const client = new Client({ name: 'smoke', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(new StdioServerTransport(child.stdout, child.stdin));
    return { child, client, exited, home };
};
// The parts of the layout (C1) a package ships, each optional: a package with no server and no bundle has no dist/.
const SHIPPED_PARTS = ['dist', 'skills', 'hooks', 'mcp.json'];
// What a package runs from: the shipped parts it has, copied without the sources or node_modules into a temporary
// folder that the teardown removes. Returns the staged folder.
export const stagePackage = async (root, onCleanup) => {
    const staged = await mkdtemp(join(tmpdir(), 'mcp-kit-staged-'));
    onCleanup(() => rm(staged, { recursive: true, force: true }));
    for (const part of SHIPPED_PARTS) {
        if ((await statIfPresent(join(root, part))) !== undefined) {
            await cp(join(root, part), join(staged, part), { recursive: true });
        }
    }
    return staged;
};
