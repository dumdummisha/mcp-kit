export interface IKeySignInOptions {
    serverName: string;
    keyLabel: string;
    fileName: string;
    verify?: (key: string) => Promise<void>;
}
export interface IKeyInput extends AsyncIterable<Buffer | string> {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => unknown;
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
    off(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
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
export declare const createKeySignIn: ({ serverName, keyLabel, fileName, verify }: IKeySignInOptions) => IKeySignIn;
