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
