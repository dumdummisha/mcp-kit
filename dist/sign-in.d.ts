export interface IKeySignInOptions {
    serverName: string;
    keyLabel: string;
    fileName: string;
    verify?: (key: string) => Promise<void>;
    keySource?: string;
}
export interface IKeyInput extends AsyncIterable<Buffer | string> {
    isTTY?: boolean;
    isRaw?: boolean;
    setRawMode?: (mode: boolean) => unknown;
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
    on(event: 'end' | 'close', listener: () => void): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
    off(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
    off(event: 'end' | 'close', listener: () => void): unknown;
    off(event: 'error', listener: (error: Error) => void): unknown;
    resume(): unknown;
    pause(): unknown;
}
export interface IKeyOutput {
    write(text: string): unknown;
}
export interface IKeySignIn {
    readonly path: string;
    readKey: (signal: AbortSignal) => Promise<string>;
    login: (input?: IKeyInput, output?: IKeyOutput) => Promise<void>;
}
export declare const loginCommand: () => string;
export declare const createKeySignIn: ({ serverName, keyLabel, fileName, verify, keySource, }: IKeySignInOptions) => IKeySignIn;
