import { type Stats } from 'node:fs';
export declare const statIfPresent: (path: string) => Promise<Stats | undefined>;
