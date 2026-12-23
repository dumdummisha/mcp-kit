export declare const HEADLESS_SPAWN: {
    readonly windowsHide: true;
};
export declare const environmentValue: (env: NodeJS.ProcessEnv, name: string) => string | undefined;
export declare const mergeEnvironment: (base: NodeJS.ProcessEnv, overrides: Readonly<Record<string, string | undefined>>, remove?: readonly string[]) => Record<string, string>;
export declare const resolveProgram: (program: string, env: NodeJS.ProcessEnv) => string;
