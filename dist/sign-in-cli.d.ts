import { type IAttemptContext } from './sign-in.js';
export interface ISignInCliOptions {
    readonly command: string;
    readonly args: readonly string[];
    readonly env: NodeJS.ProcessEnv;
    readonly label: string;
    readonly approve: string;
    readonly killGraceMs: number;
}
export declare const runSignInCli: (ctx: IAttemptContext, { command, args, env, label, approve, killGraceMs }: ISignInCliOptions) => Promise<void>;
