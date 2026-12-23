import { type StdioOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { type Readable, type Writable } from 'node:stream';
import { WindowsChild } from './windows-launch.js';
export declare const KILL_GRACE_MS = 2000;
export declare const GROUP_POLL_MS = 50;
export declare const skipKillGrace: () => void;
export interface IOwnedChild extends EventEmitter {
    readonly pid?: number | undefined;
    readonly spawnfile: string;
    readonly stdin: Writable | null;
    readonly stdout: Readable | null;
    readonly stderr: Readable | null;
    readonly exitCode: number | null;
    readonly signalCode: NodeJS.Signals | null;
    kill(signal?: NodeJS.Signals): boolean;
}
export interface IGroupSpawn {
    readonly program: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly stdio: StdioOptions;
    readonly timeoutMs: number | null;
    readonly killGraceMs: number;
}
export type StopReason = 'timeout' | 'abort' | 'overflow' | 'release';
export interface IGroupExit {
    readonly code: number | null;
    readonly signalName: NodeJS.Signals | null;
    readonly stopReason: StopReason | null;
}
export interface IGroupProcess {
    readonly child: IOwnedChild;
    readonly closed: Promise<IGroupExit>;
    readonly stop: (reason: StopReason) => void;
    readonly issuedStop: () => StopReason | null;
}
export declare const spawnGroup: ({ program, args, cwd, env, stdio, timeoutMs, killGraceMs }: IGroupSpawn, signal: AbortSignal) => IGroupProcess;
export interface IGroupLeader {
    readonly child: IOwnedChild;
    readonly exited: Promise<unknown>;
    readonly streamsClosed: Promise<void>;
}
export declare const terminateGroup: (pid: number, killGraceMs: number, onGone: () => void) => Promise<void>;
export declare const confirmGroupEnded: ({ child, exited, streamsClosed }: IGroupLeader, isGone: boolean, killGraceMs: number) => Promise<void>;
export declare const within: (promise: Promise<unknown>, timeoutMs: number) => Promise<boolean>;
export declare const ownWindowsTree: (child: WindowsChild) => void;
