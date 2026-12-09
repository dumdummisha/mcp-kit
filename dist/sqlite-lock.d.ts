export declare const LOCK_RETRY_MS = 10;
export declare const createIfMissing: (path: string) => void;
export declare const isBusy: (error: unknown) => boolean;
export declare const withFileLock: <T>(path: string, run: () => Promise<T>) => Promise<T>;
