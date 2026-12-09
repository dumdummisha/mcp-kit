export declare const STATE_FOLDER_VARIABLE = "MCP_KIT_STATE_DIR";
export declare const SYNC_VARIABLES: readonly ['CLAUDE_CONFIG_DIR', 'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME', "MCP_KIT_STATE_DIR"];
export interface ISyncContext {
    packageRoot: string;
    home: string;
    env: NodeJS.ProcessEnv;
    stateFolder: string;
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
}
export declare const processSyncContext: () => Promise<ISyncContext>;
export declare const syncClientFiles: ({ packageRoot, home, env, stateFolder }: ISyncContext) => Promise<ISyncResult>;
