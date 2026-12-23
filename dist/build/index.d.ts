export declare const ENTRY_SOURCE = "src/cli.ts";
export declare const ENTRY_OUTPUT = "dist/cli.js";
export declare const LAUNCH_OUTPUT = "dist/launch.json";
export declare const HOOKS_OUTPUT = "dist/hooks.json";
declare const HOOK_EVENTS: readonly ['PreCompact', 'SessionStart', 'Stop'];
export declare const KIT_NATIVE_PACKAGE = "koffi";
export declare const SINGLE_COPY_PACKAGES: readonly ['@modelcontextprotocol/server', '@modelcontextprotocol/core', 'zod'];
export interface ILaunchDescriptor {
    readonly name: string;
    readonly command: string;
    readonly args: string[];
    readonly env: Record<string, string>;
    readonly tools: string[];
}
export interface IClaudeCodeHook {
    readonly event: (typeof HOOK_EVENTS)[number];
    readonly matcher: string | null;
    readonly file: string;
    readonly args: string[];
    readonly timeoutSeconds: number | null;
}
export interface IHooksManifest {
    readonly claudeCode: IClaudeCodeHook[];
    readonly opencodePlugin: string | null;
}
export declare const buildPackage: (root: string) => Promise<void>;
export declare const writeLaunchDescriptor: (root: string) => Promise<void>;
export {};
