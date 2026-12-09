import { z } from 'zod';
import { type ISecretField } from './secret-page.js';
import { type IAttemptContext, type ISignIn } from './sign-in.js';
export interface IOwnerClientOptions<TClient extends {
    readonly clientId: string;
}, TName extends string> {
    readonly scope: string;
    readonly label: string;
    readonly schema: z.ZodType<TClient>;
    readonly consolePage: string;
    readonly redirectUri?: string;
    readonly details?: readonly string[];
    readonly fields: readonly ISecretField<TName>[];
    readonly read: (values: Readonly<Record<TName, string>>) => TClient;
}
export interface IOwnerClient<TClient> {
    readonly label: string;
    readonly scope: string;
    readonly current: <TTarget>(signIn: Pick<ISignIn<TTarget, unknown>, 'required'>, target: TTarget, signal: AbortSignal) => Promise<TClient>;
    readonly forAttempt: (ctx: IAttemptContext) => Promise<TClient>;
    readonly close: () => Promise<void>;
}
export declare const ownerClient: <TClient extends {
    readonly clientId: string;
}, TName extends string>({ scope, label, schema, consolePage, redirectUri, details, fields, read, }: IOwnerClientOptions<TClient, TName>) => IOwnerClient<TClient>;
