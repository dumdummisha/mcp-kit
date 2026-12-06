import { z } from 'zod';
export declare const readJsonConfig: <TSchema extends z.ZodType>(path: string, schema: TSchema) => Promise<z.infer<TSchema> | null>;
