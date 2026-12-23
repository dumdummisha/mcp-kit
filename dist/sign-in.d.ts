import { z } from 'zod';
import { PublicToolError } from './errors.js';
import { type IOwnerClient } from './owner-client.js';
import { type IServerInfo } from './results.js';
import { type StoredPhase } from './sign-in-store.js';
export declare const BROWSER_COMMAND: string;
export declare const browserArguments: (path: string) => string[];
export declare const BROWSER_OPEN_TIMEOUT_MS = 180000;
export declare const NO_TARGET: z.ZodObject<{}, z.core.$strip>;
export type NoTarget = z.infer<typeof NO_TARGET>;
export type AttemptPhase = StoredPhase;
export type AuthErrorCode = 'AUTH_MISSING' | 'AUTH_EXPIRED' | 'AUTH_INVALID';
export interface IAttemptView {
    readonly attemptId: string;
    readonly target: string;
    readonly phase: AttemptPhase;
    readonly approve?: string;
    readonly outcome?: string;
    readonly identity?: string;
    readonly supersededBy?: string;
}
export interface IStartResult {
    readonly outcome: 'started' | 'joined' | 'busy';
    readonly attempt: IAttemptView;
}
export interface ICredentialCheck {
    readonly state: 'works' | 'missing' | 'expired' | 'refused' | 'unknown';
    readonly identity?: string;
    readonly detail?: string;
}
export interface ISignInStatus {
    readonly attempt: IAttemptView | null;
    readonly scope?: string;
    readonly credential?: ICredentialCheck;
}
export interface IStatusQuery {
    readonly attemptId?: string;
    readonly checkCredential?: boolean;
}
export interface IStartOptions {
    readonly replaceClient?: boolean;
}
export interface IAttemptContext {
    readonly attemptId: string;
    readonly signal: AbortSignal;
    readonly launch: (html: string) => Promise<void>;
    readonly attemptFile: (kind: 'opener') => string;
    readonly pending: (approve: string, signal?: AbortSignal) => Promise<void>;
    readonly recordProcessGroup: (group: number) => Promise<void>;
    readonly replaceClient: boolean;
    readonly afterCommit: (write: () => Promise<void>) => void;
}
export interface ISignInOptions<TTarget, TCredential> {
    readonly serverInfo: IServerInfo;
    readonly prefix: string;
    readonly label: string;
    readonly scope?: string;
    readonly schema: z.ZodType<TCredential> | null;
    readonly targetSchema: z.ZodType<TTarget>;
    readonly targetIdentity: (target: TTarget) => string;
    readonly slot: (target: TTarget) => string;
    readonly claim?: (target: TTarget) => string;
    readonly acquire: (target: TTarget, ctx: IAttemptContext) => Promise<TCredential>;
    readonly verify: (candidate: TCredential, target: TTarget, signal: AbortSignal) => Promise<string | null>;
    readonly check: (target: TTarget, signal: AbortSignal) => Promise<string | null>;
    readonly revoke?: (target: TTarget) => string;
    readonly client?: IOwnerClient<unknown>;
}
export interface ISignIn<TTarget, TCredential> {
    readonly serverInfo: IServerInfo;
    readonly prefix: string;
    readonly label: string;
    readonly client: IOwnerClient<unknown> | undefined;
    readonly start: (target: TTarget, signal: AbortSignal, options?: IStartOptions) => Promise<IStartResult>;
    readonly status: (target: TTarget, query: IStatusQuery, signal: AbortSignal) => Promise<ISignInStatus>;
    readonly cancel: (attemptId: string, signal: AbortSignal) => Promise<IAttemptView>;
    readonly logout: ((target: TTarget, signal: AbortSignal) => Promise<{
        readonly forgotten: boolean;
        readonly revoke: string;
        readonly notSignedIn?: string;
    }>) | undefined;
    readonly signedInTargets: (signal: AbortSignal) => Promise<TTarget[]>;
    readonly credential: (target: TTarget, signal: AbortSignal) => Promise<TCredential>;
    readonly update: (target: TTarget, refresh: (current: TCredential) => Promise<TCredential>, signal: AbortSignal) => Promise<TCredential>;
    readonly required: (code: AuthErrorCode, target: TTarget, problem: string) => SignInRequiredError;
    readonly close: () => Promise<void>;
}
export declare class SignInRequiredError extends PublicToolError {
    readonly problem: string;
    constructor(code: AuthErrorCode, problem: string, login: string, status: string);
}
export declare class AttemptTeardownError extends PublicToolError {
    constructor(message: string);
}
export declare const createSignIn: <TTarget, TCredential>({ serverInfo, prefix, label, scope, schema, targetSchema, targetIdentity, slot: slotOf, claim: claimOf, acquire, verify, check, revoke, client, }: ISignInOptions<TTarget, TCredential>) => ISignIn<TTarget, TCredential>;
export interface IStoredSignInOptions {
    readonly serverInfo: IServerInfo;
    readonly prefix: string;
    readonly slot: string;
    readonly label: string;
    readonly acquire: (ctx: IAttemptContext) => Promise<string>;
    readonly verify: (secret: string, signal: AbortSignal) => Promise<string | null>;
    readonly revoke?: string;
}
export interface IStoredSignIn extends ISignIn<NoTarget, string> {
    readonly read: (signal: AbortSignal) => Promise<string>;
}
export declare const storedSignIn: ({ serverInfo, prefix, slot, label, acquire, verify, revoke, }: IStoredSignInOptions) => IStoredSignIn;
