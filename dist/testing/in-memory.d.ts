import { Client } from '@modelcontextprotocol/client';
import { type McpServer } from '@modelcontextprotocol/server';
export type CleanupRegistrar = (cleanup: () => Promise<void>) => void;
export interface IInMemoryOptions {
    mode?: 'auto' | 'legacy';
    sent?: string[];
}
export declare const connectInMemory: (createServer: () => McpServer, onCleanup: CleanupRegistrar, { mode, sent }?: IInMemoryOptions) => Promise<Client>;
