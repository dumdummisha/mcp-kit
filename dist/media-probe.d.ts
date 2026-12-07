import { z } from 'zod';
declare const MediaProbeSchema: z.ZodObject<{
    streams: z.ZodArray<z.ZodObject<{
        codec_type: z.ZodOptional<z.ZodString>;
        codec_name: z.ZodOptional<z.ZodString>;
        width: z.ZodOptional<z.ZodNumber>;
        height: z.ZodOptional<z.ZodNumber>;
        pix_fmt: z.ZodOptional<z.ZodString>;
        color_range: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>>;
    format: z.ZodObject<{
        duration: z.ZodOptional<z.ZodString>;
        format_name: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>;
}, z.core.$strip>;
export type IMediaProbe = z.infer<typeof MediaProbeSchema>;
export declare const probeMedia: (path: string, timeoutMs: number, signal?: AbortSignal) => Promise<IMediaProbe>;
export declare const firstVideoStream: ({ streams }: IMediaProbe) => IMediaProbe['streams'][number] | undefined;
export {};
