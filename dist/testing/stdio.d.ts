import { type Readable, type Writable } from 'node:stream';
import { Client } from '@modelcontextprotocol/client';
import { type IOwnedChild } from '../process-group.js';
import { type CleanupRegistrar } from './in-memory.js';
export interface IStdioServerOptions {
    executable: string;
    args?: string[];
    cwd: string;
    env?: Record<string, string>;
}
export interface IStdioServer {
    child: IOwnedChild & {
        readonly stdin: Writable;
        readonly stdout: Readable;
    };
    client: Client;
    exited: Promise<[number | null, NodeJS.Signals | null]>;
    home: string;
    strayOutput: Promise<never>;
}
export declare const startStdioServer: ({ executable, args, cwd, env }: IStdioServerOptions, onCleanup: CleanupRegistrar) => Promise<IStdioServer>;
export declare const stagePackage: (root: string, onCleanup: CleanupRegistrar) => Promise<string>;
