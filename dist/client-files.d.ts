export interface ISyncContext {
    packageRoot: string;
    home: string;
    env: NodeJS.ProcessEnv;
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
export declare const syncClientFiles: ({ packageRoot, home, env }: ISyncContext) => Promise<ISyncResult>;
