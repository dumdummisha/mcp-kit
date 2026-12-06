import { type IncomingMessage, type ServerResponse } from 'node:http';
export declare const LOGIN_TIMEOUT_MS: number;
export declare const BROWSER_COMMAND: string;
export type LoopbackHandler<TResult> = (request: IncomingMessage, response: ServerResponse, origin: string) => TResult | undefined | Promise<TResult | undefined>;
export interface IBrowserLogin<TResult> {
    readonly label: string;
    readonly port: number;
    readonly startUrl: (origin: string) => string;
    readonly handle: LoopbackHandler<TResult>;
    readonly progress: (title: string) => void;
    readonly opened: () => void;
    readonly signal: AbortSignal;
}
export declare const runBrowserLogin: <TResult>({ label, port, startUrl, handle, progress, opened, signal, }: IBrowserLogin<TResult>) => Promise<TResult>;
