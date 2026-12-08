import { type IncomingMessage } from 'node:http';
export declare const IPV4_LOOPBACK = "127.0.0.1";
export declare const IPV6_LOOPBACK = "::1";
export interface ILoopbackAnswer<TResult> {
    readonly status: number;
    readonly text?: string;
    readonly result?: TResult;
    readonly error?: unknown;
}
export interface ILoopbackOptions<TResult> {
    readonly port: number;
    readonly addresses: readonly string[];
    readonly host: (port: number) => string;
    readonly maxBufferedBytes: number;
    readonly signal: AbortSignal;
    readonly answer: (request: IncomingMessage, body: Buffer) => ILoopbackAnswer<TResult> | Promise<ILoopbackAnswer<TResult>>;
}
export interface ILoopback<TResult> {
    readonly port: number;
    readonly result: Promise<TResult>;
}
export declare const serveLoopback: <TResult>({ port, addresses, host, maxBufferedBytes, signal, answer, }: ILoopbackOptions<TResult>) => Promise<ILoopback<TResult>>;
export declare const openAndWait: <TResult>(listener: ILoopback<TResult>, stop: AbortController, open: () => Promise<void>) => Promise<TResult>;
export declare const escapeHtml: (text: string) => string;
