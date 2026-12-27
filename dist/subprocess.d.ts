export interface IRunSubprocessOptions {
    command: string;
    args: string[];
    timeoutMs: number;
    label: string;
    signal?: AbortSignal;
    notFoundHint?: string;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    input?: string;
    maxOutputBytes?: number;
    onStdout?: (chunk: string) => void;
    onSpawn?: () => void;
}
export declare const answerCommandsByFakes: (answers: (command: string) => boolean) => void;
export interface ISubprocessResult {
    stdout: string;
    stderr: string;
    exitCode: number;
    isCut?: boolean;
}
export declare const runSubprocess: ({ command, args, timeoutMs, label, signal, notFoundHint, env, cwd, input, maxOutputBytes, onStdout, onSpawn, }: IRunSubprocessOptions) => Promise<ISubprocessResult>;
export declare const stderrDetail: (stderr: string) => string;
