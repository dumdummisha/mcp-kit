import { EventEmitter } from 'node:events';
import { type Readable, type Writable } from 'node:stream';
import { type IProcessInformation } from './win32.js';
export type StdioSlot = 'pipe' | 'ignore' | 'inherit' | number;
export interface IWindowsLaunch {
    readonly program: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly stdio: readonly [StdioSlot, StdioSlot, StdioSlot];
}
export declare class WindowsChild extends EventEmitter {
    readonly pid: number;
    readonly spawnfile: string;
    readonly stdin: Writable | null;
    readonly stdout: Readable | null;
    readonly stderr: Readable | null;
    readonly start: string;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    private processHandle;
    private threadHandle;
    private jobHandle;
    private isTerminatedByKit;
    private hasExited;
    constructor(info: IProcessInformation, job: number, start: string, spawnfile: string, streams: {
        stdin: Writable | null;
        stdout: Readable | null;
        stderr: Readable | null;
    });
    resume(): boolean;
    kill(_signal?: NodeJS.Signals): boolean;
    activeProcesses(): number | null;
    release(): void;
    checkExit(): boolean;
    private emitCloseAfterStreams;
}
export declare const launchWindows: (launch: IWindowsLaunch, pollMs: number) => WindowsChild;
export declare const commandLineOf: (program: string, args: readonly string[]) => Buffer;
export declare const quoteArgument: (argument: string) => string;
export declare const environmentBlock: (env: NodeJS.ProcessEnv) => Buffer;
