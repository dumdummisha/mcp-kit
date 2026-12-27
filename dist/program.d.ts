export declare const EXECUTABLE_EXTENSIONS: ReadonlySet<string>;
export declare const SHIM_EXTENSIONS: ReadonlySet<string>;
export declare const HEADLESS_SPAWN: {
    readonly windowsHide: true;
};
export declare const environmentKey: (name: string) => string;
export declare const environmentValue: (env: NodeJS.ProcessEnv, name: string) => string | undefined;
export declare const mergeEnvironment: (base: NodeJS.ProcessEnv, overrides: Readonly<Record<string, string | undefined>>, remove?: readonly string[]) => Record<string, string>;
export declare const launchEnvironment: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
export declare const resolveProgram: (program: string, env: NodeJS.ProcessEnv, cwd: string) => string;
