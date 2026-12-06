import { type CleanupRegistrar } from './in-memory.js';
export declare const OPEN_WATCHDOG_MS = 120000;
export interface IOwnedStart {
    readonly opened: Promise<string>;
    readonly result: Promise<unknown>;
    readonly stop: () => Promise<unknown>;
}
export declare const ownStart: (onCleanup: CleanupRegistrar, start: (signal: AbortSignal, opened: (started: string) => void) => Promise<unknown>) => IOwnedStart;
