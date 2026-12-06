export declare class Logger {
    private readonly context;
    constructor(context: string);
    readonly log: (message: string) => void;
    readonly warn: (message: string, trace?: unknown) => void;
    readonly error: (message: string, trace?: unknown) => void;
    private readonly emit;
}
