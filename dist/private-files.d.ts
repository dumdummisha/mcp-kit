export declare const PRIVATE_DIRECTORY_MODE = 448;
export declare const PRIVATE_FILE_MODE = 384;
export interface IPrivateFileOptions {
    signal: AbortSignal;
    recovery?: string;
}
export declare const stateDirectory: (serverName: string) => string;
export declare class UnsafePrivateFileError extends Error {
    readonly path: string;
    constructor(path: string, problem: string, recovery: string | undefined);
}
export declare const readPrivateFile: (path: string, options: IPrivateFileOptions) => Promise<string | null>;
export declare const writePrivateFile: (path: string, content: string, options: IPrivateFileOptions) => Promise<void>;
export declare const createPrivateFile: (path: string, content: string, options: IPrivateFileOptions) => Promise<string>;
