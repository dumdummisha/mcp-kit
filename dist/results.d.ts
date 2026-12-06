import { type CallToolResult, type ServerContext } from '@modelcontextprotocol/server';
export interface IServerInfo {
    name: string;
    version: string;
}
export declare const MAX_LINE_BYTES: number;
export declare const textResult: (value: unknown, isError?: boolean) => CallToolResult;
export declare const errorResult: (message: string, details?: Record<string, unknown>) => CallToolResult;
export declare const stamp: (result: CallToolResult, serverInfo: IServerInfo) => CallToolResult;
export declare const fitted: <TArguments>(serverInfo: IServerInfo, tooLarge: (isError: boolean) => string, handler: (args: TArguments, ctx: ServerContext) => Promise<CallToolResult>) => (args: TArguments, ctx: ServerContext) => Promise<CallToolResult>;
