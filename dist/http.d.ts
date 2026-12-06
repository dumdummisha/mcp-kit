import { type ErrorCode } from './errors.js';
export interface IDeadline {
    readonly label: string;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
}
export declare const fetchWithDeadline: <TResult>(url: string | URL, init: RequestInit, { label, timeoutMs, signal }: IDeadline, read: (response: Response) => Promise<TResult>) => Promise<TResult>;
export declare const statusErrorCode: (status: number) => ErrorCode;
export declare const readErrorJson: (response: Response) => Promise<unknown>;
