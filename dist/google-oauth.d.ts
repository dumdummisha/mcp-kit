import { z } from 'zod';
import { type IAttemptContext, type ISignIn } from './sign-in.js';
export declare const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export declare const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export declare const GOOGLE_CALLBACK_PATH = "/callback";
export declare const GoogleClientSchema: z.ZodObject<{
    clientId: z.ZodString;
    clientSecret: z.ZodString;
}, z.core.$strip>;
export type IGoogleClient = z.infer<typeof GoogleClientSchema>;
export declare const GoogleGrantSchema: z.ZodObject<{
    access: z.ZodString;
    refresh: z.ZodString;
    expires: z.ZodNumber;
    scopes: z.ZodArray<z.ZodString>;
    email: z.ZodString;
    clientId: z.ZodString;
}, z.core.$strip>;
export type IGoogleGrant = z.infer<typeof GoogleGrantSchema>;
export declare const googleAuthorizationUrl: (clientId: string, redirectUri: string, scopes: readonly string[], { state, challenge }: {
    readonly state: string;
    readonly challenge: string;
}, address?: string) => string;
export interface ITokenRequest {
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
}
export declare const exchangeGoogleCode: (code: string, client: IGoogleClient, redirectUri: string, verifier: string, request: ITokenRequest) => Promise<Omit<IGoogleGrant, 'clientId'>>;
export declare const requireGoogleClient: <TTarget>(clientPath: string, signIn: Pick<ISignIn<TTarget, unknown>, 'required'>, target: TTarget) => Promise<IGoogleClient>;
export interface IGoogleSignInOptions extends Omit<ITokenRequest, 'signal'> {
    readonly client: IGoogleClient;
    readonly scopes: readonly string[];
    readonly address?: string;
}
export declare const signInWithGoogle: (ctx: IAttemptContext, { client, scopes, address, timeoutMs }: IGoogleSignInOptions) => Promise<IGoogleGrant>;
export interface IGoogleRefreshOptions extends Omit<ITokenRequest, 'signal'> {
    readonly client: IGoogleClient;
    readonly validForMs: number;
}
export declare const refreshGoogleToken: <TTarget>(signIn: ISignIn<TTarget, IGoogleGrant>, target: TTarget, { client, validForMs, timeoutMs }: IGoogleRefreshOptions, signal: AbortSignal) => Promise<IGoogleGrant>;
