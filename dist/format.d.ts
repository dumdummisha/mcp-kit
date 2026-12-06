export declare const shownPath: (path: string, userHome: string) => string;
export declare const formatBytes: (bytes: number) => string;
export declare const sleep: (ms: number) => Promise<void>;
export declare const fillTemplate: (template: string, vars: Readonly<Record<string, string>>) => string;
