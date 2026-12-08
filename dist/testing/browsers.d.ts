import { type CleanupRegistrar } from './in-memory.js';
export declare const mockOpeningBrowser: (onCleanup: CleanupRegistrar) => {
    readonly opened: string[];
};
export interface IGoogleBrowser {
    readonly opened: string[];
    readonly finished: Promise<{
        readonly status: number;
        readonly body: string;
    }>;
}
export declare const mockGoogleBrowser: (onCleanup: CleanupRegistrar, mode?: 'success' | 'denied' | 'mismatch') => IGoogleBrowser;
export interface ISecretEnvelope {
    readonly attempt: string;
    readonly iv: string;
    readonly ciphertext: string;
}
export interface ISecretPage {
    readonly url: string;
    readonly seal: (secret: string) => Promise<ISecretEnvelope>;
}
export declare const readSecretPage: (html: string) => ISecretPage;
export declare const submitSecretPage: (html: string, secret: string, url?: string) => Promise<{
    readonly status: number;
    readonly envelope: ISecretEnvelope;
}>;
