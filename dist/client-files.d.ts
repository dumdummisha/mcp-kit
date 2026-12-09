export declare const CLIENT_FOLDER_VARIABLES: readonly ['CLAUDE_CONFIG_DIR', 'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME'];
export interface ISyncContext {
    packageRoot: string;
    home: string;
    env: NodeJS.ProcessEnv;
    onLocked?: () => Promise<void>;
}
export interface IClientFileConflict {
    path: string;
    found: string;
    wanted: string;
}
export interface ISyncResult {
    linked: string[];
    replaced: string[];
    removed: string[];
    conflicts: IClientFileConflict[];
    failures: string[];
}
export declare const processSyncContext: () => Promise<ISyncContext>;
export declare const syncClientFiles: ({ packageRoot, home, env, onLocked }: ISyncContext) => Promise<ISyncResult>;
