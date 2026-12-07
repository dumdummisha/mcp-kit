import { type ServerContext } from '@modelcontextprotocol/server';
export interface IVisionModel {
    readonly model: string;
    readonly variant: string;
}
export declare const VISION_VARIANT = "medium";
export declare const VISION_DEFAULTS_DESCRIPTION: string;
export declare const clientName: (ctx: ServerContext) => string | undefined;
export declare const visionModel: ({ model, variant }: {
    readonly model?: string;
    readonly variant?: string;
}, client: string | undefined) => IVisionModel;
