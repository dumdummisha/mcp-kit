import { type Stats } from 'node:fs';
export declare const isPackagePath: (path: string) => boolean;
export declare const ifPresent: <TValue>(read: Promise<TValue>) => Promise<TValue | undefined>;
export declare const statIfPresent: (path: string) => Promise<Stats | undefined>;
