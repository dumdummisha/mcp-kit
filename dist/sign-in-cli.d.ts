import { type IAttemptContext } from './sign-in.js';
export interface ISignInCliOptions {
    readonly command: string;
    readonly args: readonly string[];
    readonly env: NodeJS.ProcessEnv;
    readonly label: string;
    readonly approve: string;
}
export declare const runSignInCli: (ctx: IAttemptContext, { command, args, env, label, approve }: ISignInCliOptions) => Promise<void>;
