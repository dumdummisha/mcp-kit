import { type IAttemptContext } from './sign-in.js';
export interface IConsentRequest {
    readonly redirectUri: string;
    readonly state: string;
    readonly challenge: string;
}
export interface IConsentOptions {
    readonly port: number;
    readonly redirectUri: (port: number) => string;
    readonly authorizationUrl: (request: IConsentRequest) => string;
    readonly approve: string;
}
export interface IConsentCode {
    readonly code: string;
    readonly redirectUri: string;
    readonly verifier: string;
}
export declare const browserConsent: (ctx: IAttemptContext, { port, redirectUri: redirectFor, authorizationUrl, approve }: IConsentOptions) => Promise<IConsentCode>;
