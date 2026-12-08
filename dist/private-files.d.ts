export declare const PRIVATE_DIRECTORY_MODE = 448;
export declare const PRIVATE_FILE_MODE = 384;
export interface IRefusedObject {
    path: string;
    kind: 'directory' | 'file';
}
export interface IPrivateFileOptions {
    signal: AbortSignal;
    recovery?: (refused: IRefusedObject) => string;
}
export declare const stateDirectory: (serverName: string) => string;
export declare class UnsafePrivateFileError extends Error {
    readonly refused: IRefusedObject;
    readonly problem: string;
    constructor(refused: IRefusedObject, problem: string, recovery: IPrivateFileOptions['recovery']);
}
export declare const readPrivateFile: (path: string, options: IPrivateFileOptions) => Promise<string | null>;
export declare const writePrivateFile: (path: string, content: string, options: IPrivateFileOptions) => Promise<UnsafePrivateFileError | null>;
export declare const createPrivateFile: (path: string, content: string, options: IPrivateFileOptions) => Promise<string>;
export declare const ensurePrivateDirectory: (directory: string, options: IPrivateFileOptions) => Promise<void>;
export declare const assertPrivateIfPresent: (path: string, options: IPrivateFileOptions) => Promise<void>;
