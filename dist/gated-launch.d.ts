import { type Readable, type Writable } from 'node:stream';
import { type IOwnedChild } from './process-group.js';
import { type IProcessIdentity } from './process-identity.js';
export interface IGatedLaunch {
    readonly program: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
}
export interface IGatedProcess {
    readonly identity: IProcessIdentity;
    readonly child: IOwnedChild;
    readonly stdin: Writable;
    readonly stdout: Readable;
    readonly stderr: Readable;
    readonly release: () => void;
    readonly abort: () => Promise<void>;
}
export declare const launchGated: (launch: IGatedLaunch, signal: AbortSignal) => Promise<IGatedProcess>;
