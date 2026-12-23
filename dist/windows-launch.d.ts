import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';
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
export interface IWindowsTiming {
    readonly pollMs: number;
    readonly graceMs: number;
}
export declare const WINDOWS_COMMAND_LINE_LIMIT = 32767;
export declare const MAX_FD = 2147483647;
export declare const ownedTree: (pid: number) => WindowsChild | undefined;
export declare class WindowsChild extends EventEmitter {
    readonly pid: number;
    readonly spawnfile: string;
    readonly stdin: Writable | null;
    readonly stdout: Readable | null;
    readonly stderr: Readable | null;
    readonly start: string;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    endProblem: string | null;
    private processHandle;
    private threadHandle;
    private jobHandle;
    private readonly timing;
    private readonly outputsClosed;
    private end;
    private isForced;
    private hasExited;
    private isWatchFailed;
    private isRetired;
    constructor(info: IProcessInformation, job: number, start: string, spawnfile: string, streams: {
        stdin: Writable | null;
        stdout: Readable | null;
        stderr: Readable | null;
    }, timing: IWindowsTiming);
    endFirst(): boolean;
    resume(): void;
    kill(_signal?: NodeJS.Signals): boolean;
    endTree(onGone?: () => void): Promise<boolean>;
    checkExit(): boolean;
    private startEnd;
    private runEnd;
    private terminate;
    private activeProcesses;
    private retire;
    private recordExit;
    private tellExit;
    private failWatch;
    private closeProcessIfDone;
}
export declare const launchWindows: (launch: IWindowsLaunch, timing: IWindowsTiming) => WindowsChild;
export declare const launchDetachedWindows: (launch: IWindowsLaunch, graceMs: number) => {
    readonly identity: {
        readonly pid: number;
        readonly start: string;
    };
    readonly stdin: Socket | null;
    readonly isInJob: boolean;
};
export declare const commandLineLength: (program: string, args: readonly string[]) => number;
export declare const assertCommandLine: (program: string, args: readonly string[]) => string;
export declare const commandLineOf: (program: string, args: readonly string[]) => Buffer;
export declare const quoteArgument: (argument: string) => string;
export declare const environmentBlock: (env: NodeJS.ProcessEnv) => Buffer;
