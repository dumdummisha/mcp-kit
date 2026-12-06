import { type DatabaseSync } from 'node:sqlite';
export interface ISqliteMigration {
    readonly version: number;
    readonly sql: string;
}
export declare const assertMigrationsNumbered: (migrations: readonly ISqliteMigration[], label: string) => void;
export declare const rollBackOpenTransaction: (db: DatabaseSync) => void;
export declare const assertSupportedSchema: (db: DatabaseSync, path: string, latestVersion: number) => void;
export declare const migrateSqlite: (db: DatabaseSync, path: string, migrations: readonly ISqliteMigration[]) => void;
