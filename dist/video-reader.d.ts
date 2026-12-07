import { type IMediaSource, type IVisionRequest } from './image-reader.js';
export declare const MAX_FRAMES = 100;
export declare const MAX_FRAMES_PER_SECOND = 10;
export declare const MAX_VIDEO_DURATION_SECONDS: number;
export declare const DEFAULT_VIDEO_PROMPT: string;
export interface IVideoReading {
    readonly source: string;
    readonly durationSeconds: number;
    readonly frameCount: number;
    readonly model: string;
    readonly reply: string;
}
export declare const readVideo: ({ source, directory, ...request }: IVisionRequest & IMediaSource) => Promise<IVideoReading>;
export declare const readVideoBytes: (bytes: Uint8Array, extension: string, { source, ...request }: IVisionRequest & {
    readonly source: string;
}) => Promise<IVideoReading>;
