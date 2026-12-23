import { type Writable } from 'node:stream';
import { type IProcessIdentity } from './process-identity.js';
export interface IDetachedLaunch {
    readonly program: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly stdio: readonly ['pipe' | 'ignore' | number, 'ignore' | number, 'ignore' | number];
}
export interface IDetachedProcess {
    readonly identity: IProcessIdentity;
    readonly stdin: Writable | null;
    readonly isInJob: boolean;
}
export declare const startDetached: ({ program, args, cwd, env, stdio }: IDetachedLaunch) => Promise<IDetachedProcess>;
