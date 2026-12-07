import { type IVisionModel } from './vision-model.js';
export declare const DEFAULT_IMAGE_PROMPT: string;
export declare const IMAGE_MIME_TO_EXTENSION: Readonly<Record<string, string>>;
export interface IVisionRequest extends IVisionModel {
    readonly prompt: string;
    readonly signal?: AbortSignal;
    readonly onProgress?: (message: string) => void;
}
export interface IMediaSource {
    readonly source: string;
    readonly directory?: string;
}
export interface IImageReading {
    readonly source: string;
    readonly model: string;
    readonly reply: string;
}
export declare const readImage: (request: IVisionRequest & IMediaSource) => Promise<IImageReading>;
export declare const readImageBytes: (bytes: Uint8Array, extension: string, request: IVisionRequest & {
    readonly source: string;
}) => Promise<IImageReading>;
export declare const readImages: (paths: readonly string[], request: IVisionRequest) => Promise<string>;
export declare const describeImages: (paths: readonly string[], { prompt, model, variant, signal, onProgress }: IVisionRequest, workDir: string) => Promise<string>;
