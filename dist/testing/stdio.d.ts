import { type ChildProcessByStdio } from 'node:child_process';
import { type Readable, type Writable } from 'node:stream';
import { Client } from '@modelcontextprotocol/client';
import { type CleanupRegistrar } from './in-memory.js';
export interface IStdioServerOptions {
    executable: string;
    args?: string[];
    cwd: string;
    env?: Record<string, string>;
}
export interface IStdioServer {
    child: ChildProcessByStdio<Writable, Readable, null>;
    client: Client;
    exited: Promise<[number | null, NodeJS.Signals | null]>;
    home: string;
    strayOutput: Promise<never>;
}
export declare const startStdioServer: ({ executable, args, cwd, env }: IStdioServerOptions, onCleanup: CleanupRegistrar) => Promise<IStdioServer>;
export declare const stagePackage: (root: string, onCleanup: CleanupRegistrar) => Promise<string>;
