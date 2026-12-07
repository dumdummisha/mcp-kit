import { type McpServer } from '@modelcontextprotocol/server';
export declare const SERVE_OPTIONS: {
    readonly legacy: 'reject';
};
export interface IServeOptions {
    close?: () => Promise<void>;
}
export declare const serveOverStdio: (createServer: () => McpServer, { close }?: IServeOptions) => void;
export interface ICliCommandWithArguments {
    usage: string;
    run: (args: string[]) => Promise<void>;
}
export interface ICliOptions {
    serve: () => void | Promise<void>;
    commands?: Record<string, (() => Promise<void>) | ICliCommandWithArguments>;
}
export declare const runCli: ({ serve, commands }: ICliOptions, args?: string[]) => Promise<void>;
