export declare const recordPidSource: (pidFile: string) => string;
export declare const recordedPid: (pidFile: string, running: Promise<unknown>) => Promise<number>;
export declare const isProcessRunning: (pid: number) => boolean;
export declare const killRecorded: (pidFile: string) => void;
export declare const writeDeafScript: (script: string, pidFile: string) => void;
export declare const writeUnspawnableProgram: (path: string) => string;
