export declare const SECRET_PATTERNS: readonly [{
    readonly name: 'Slack token';
    readonly pattern: RegExp;
}, {
    readonly name: 'Slack app-level token';
    readonly pattern: RegExp;
}, {
    readonly name: 'GitHub token';
    readonly pattern: RegExp;
}, {
    readonly name: 'GitHub fine-grained token';
    readonly pattern: RegExp;
}, {
    readonly name: 'AWS access key id';
    readonly pattern: RegExp;
}, {
    readonly name: 'private key';
    readonly pattern: RegExp;
}, {
    readonly name: 'Anthropic API key';
    readonly pattern: RegExp;
}, {
    readonly name: 'OpenAI API key';
    readonly pattern: RegExp;
}, {
    readonly name: 'Google API key';
    readonly pattern: RegExp;
}, {
    readonly name: 'Google OAuth access token';
    readonly pattern: RegExp;
}, {
    readonly name: 'JSON Web Token';
    readonly pattern: RegExp;
}];
export declare const REDACTED = "[redacted]";
export declare const PRIVATE_KEY_WITHHELD = "[private key withheld]";
export type StreamEnd = 'eof' | 'abort';
export declare class LineRedactor {
    private readonly maxLineBytes;
    private readonly emit;
    private readonly decoder;
    private readonly marker;
    private pending;
    private isDiscarding;
    private isInPrivateKey;
    constructor(maxLineBytes: number, emit: (text: string) => void);
    push(chunk: Buffer): void;
    end(reason: StreamEnd): void;
    private take;
    private keyword;
    private followMarkers;
    private discardNote;
    private filterLine;
}
export declare const redactText: (text: string, maxLineBytes: number) => string;
export declare const redactError: (error: unknown) => Error;
