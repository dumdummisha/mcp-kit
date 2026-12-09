import { z } from 'zod';
import { type IOwnerClient } from './owner-client.js';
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
    client: z.ZodObject<{
        clientId: z.ZodString;
        clientSecret: z.ZodString;
    }, z.core.$strip>;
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
export declare const exchangeGoogleCode: (code: string, client: IGoogleClient, redirectUri: string, verifier: string, request: ITokenRequest) => Promise<Omit<IGoogleGrant, 'client'>>;
export declare const GOOGLE_CLIENT_CONSOLE = "https://console.cloud.google.com/auth/clients/create";
export declare const readGoogleClientExport: (text: string) => IGoogleClient;
export declare const googleOwnerClient: (scope: string) => IOwnerClient<IGoogleClient>;
export interface IGoogleSignInOptions extends Omit<ITokenRequest, 'signal'> {
    readonly client: IGoogleClient;
    readonly scopes: readonly string[];
    readonly address?: string;
}
export declare const signInWithGoogle: (ctx: IAttemptContext, { client, scopes, address, timeoutMs }: IGoogleSignInOptions) => Promise<IGoogleGrant>;
export interface IGoogleRefreshOptions extends Omit<ITokenRequest, 'signal'> {
    readonly validForMs: number;
}
export declare const refreshGoogleToken: <TTarget>(signIn: ISignIn<TTarget, IGoogleGrant>, target: TTarget, { validForMs, timeoutMs }: IGoogleRefreshOptions, signal: AbortSignal) => Promise<IGoogleGrant>;
