import { type Stats } from 'node:fs';
export declare const isPackagePath: (path: string) => boolean;
export declare const statIfPresent: (path: string) => Promise<Stats | undefined>;
