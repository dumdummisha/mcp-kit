import { z } from 'zod';
import { type IBrowserLogin } from './browser-login.js';
export declare const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export declare const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export declare const GOOGLE_TOKEN_TIMEOUT_MS = 30000;
export declare const GOOGLE_CALLBACK_PATH = "/callback";
export declare const GoogleClientSchema: z.ZodObject<{
    clientId: z.ZodString;
    clientSecret: z.ZodString;
}, z.core.$strip>;
export type IGoogleClient = z.infer<typeof GoogleClientSchema>;
export interface IGoogleTokens {
    readonly access: string;
    readonly refresh: string;
    readonly expires: number;
}
export interface IGoogleChallenge {
    readonly state: string;
    readonly verifier: string;
}
export declare const createGoogleChallenge: () => IGoogleChallenge;
export declare const googleAuthorizationUrl: (clientId: string, redirectUri: string, scopes: readonly string[], challenge: IGoogleChallenge, address?: string) => string;
export declare const googleCallbackCode: (address: string, redirectUri: string, state: string) => string;
export declare const exchangeGoogleCode: (code: string, client: IGoogleClient, redirectUri: string, verifier: string, signal?: AbortSignal) => Promise<IGoogleTokens & {
    readonly scopes: string[];
    readonly email: string;
}>;
export declare const requireGoogleClient: (clientPath: string) => Promise<IGoogleClient>;
export declare const signInWithGoogle: (address: string | undefined, client: IGoogleClient, { progress, opened }: Pick<IBrowserLogin<unknown>, 'progress' | 'opened'>, signal: AbortSignal, scopes: readonly string[]) => Promise<IGoogleTokens & {
    readonly scopes: string[];
    readonly email: string;
}>;
export declare const refreshGoogleToken: (refresh: string, client: IGoogleClient, signal?: AbortSignal) => Promise<Pick<IGoogleTokens, 'access' | 'expires'> & {
    readonly scopes?: string[];
}>;
