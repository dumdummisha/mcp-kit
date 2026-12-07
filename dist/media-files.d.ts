declare const DOWNLOAD_TIMEOUT_MS: {
    Image: number;
    Video: number;
};
export declare const HTTP_URL: RegExp;
export declare const FFMPEG_PROGRAM = "ffmpeg";
export declare const FFMPEG_NOT_FOUND_HINT = "Install ffmpeg (https://ffmpeg.org) and put it on the PATH.";
export type MediaKind = keyof typeof DOWNLOAD_TIMEOUT_MS;
export declare const resolveLocalPath: (path: string, directory: string | undefined) => string;
export declare const download: (url: string, kind: MediaKind, signal: AbortSignal | undefined, toExtension: (url: string, contentType: string | null) => string) => Promise<{
    buffer: Buffer;
    extension: string;
}>;
export declare const createWorkDir: (prefix: string) => string;
export {};
