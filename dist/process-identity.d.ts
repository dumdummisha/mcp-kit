export interface IProcessIdentity {
    readonly pid: number;
    readonly start: string;
}
export type ProcessState = 'alive' | 'gone' | 'unverifiable';
export interface IProcessEntry {
    readonly pid: number;
    readonly ppid: number | null;
    readonly pgid: number | null;
    readonly isZombie: boolean;
    readonly start: string | null;
}
export type ProcessTable = ReadonlyMap<number, IProcessEntry>;
export type ProcessInspection = {
    readonly kind: 'present';
    readonly entry: IProcessEntry;
} | {
    readonly kind: 'absent';
} | {
    readonly kind: 'unreadable';
    readonly reason: string;
};
export type ProcessInspector = (pid: number) => ProcessInspection;
export type ProcessProbe = (identity: IProcessIdentity) => ProcessState;
export type EndOutcome = 'ended' | 'gone' | 'unverifiable' | 'survived';
export declare const parseProcessTable: (output: string) => ProcessTable | null;
export declare const readProcessTable: () => ProcessTable | null;
export interface IPsResult {
    readonly status: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly error?: Error;
}
export type PsRunner = (args: readonly string[]) => IPsResult;
export type AsyncPsRunner = (args: readonly string[], signal: AbortSignal | undefined) => Promise<IPsResult>;
export type PidPresence = (pid: number) => 'present' | 'absent' | 'unknown';
export declare const createProcessInspector: (run?: PsRunner, presence?: PidPresence) => ProcessInspector;
export declare const inspectProcess: ProcessInspector;
export declare const stateOf: (inspection: ProcessInspection, identity: IProcessIdentity) => ProcessState;
export declare const probeWith: (inspect: ProcessInspector) => ProcessProbe;
export declare const probeProcess: ProcessProbe;
export declare const processStateIn: (table: ProcessTable | null, identity: IProcessIdentity) => ProcessState;
export declare const describeProcess: (pid: number) => IProcessIdentity | null;
export type IdentityReader = (pid: number, signal?: AbortSignal) => Promise<IProcessIdentity | null>;
export declare const createIdentityReader: (run?: AsyncPsRunner, presence?: PidPresence) => IdentityReader;
export declare const readProcessIdentity: IdentityReader;
export declare const ownProcessIdentity: () => IProcessIdentity;
export declare const endProcess: (identity: IProcessIdentity, waitMs: number) => Promise<EndOutcome>;
