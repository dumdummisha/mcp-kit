export declare const ENTRY_SOURCE = "src/cli.ts";
export declare const ENTRY_OUTPUT = "dist/cli.js";
export declare const LAUNCH_OUTPUT = "dist/launch.json";
export declare const SINGLE_COPY_PACKAGES: readonly ['@modelcontextprotocol/server', '@modelcontextprotocol/core', 'zod'];
export interface ILaunchDescriptor {
    readonly name: string;
    readonly command: string;
    readonly args: string[];
    readonly env: Record<string, string>;
    readonly tools: string[];
}
export declare const buildPackage: (root: string) => Promise<void>;
export declare const writeLaunchDescriptor: (root: string) => Promise<void>;
