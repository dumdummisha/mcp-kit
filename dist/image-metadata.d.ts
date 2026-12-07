export interface IImageMetadata {
    width: number;
    height: number;
    format: 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp';
    isAnimated: boolean;
}
export declare const readImageMetadata: (path: string) => IImageMetadata;
