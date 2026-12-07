import childProcess from 'node:child_process';
import { type CleanupRegistrar } from './in-memory.js';
type ExecFile = typeof childProcess.execFile;
export interface IExecFileFake {
    readonly answers: (command: unknown) => boolean;
    readonly run: (call: unknown[], execFile: ExecFile) => childProcess.ChildProcess;
    readonly runPromisified: (call: unknown[], execFile: ExecFile) => Promise<unknown>;
}
export declare const installExecFileFake: (onCleanup: CleanupRegistrar, fake: IExecFileFake) => void;
export {};
