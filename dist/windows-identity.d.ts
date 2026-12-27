export declare const FORCED_EXIT_CODE = 1;
export interface IWindowsEntry {
    readonly pid: number;
    readonly ppid: number;
    readonly isExited: boolean;
    readonly start: string;
}
export type WindowsInspection = {
    readonly kind: 'present';
    readonly entry: IWindowsEntry;
} | {
    readonly kind: 'absent';
} | {
    readonly kind: 'unreadable';
    readonly reason: string;
};
export interface IWindowsRow {
    readonly pid: number;
    readonly ppid: number | null;
    readonly isExited: boolean;
    readonly start: string | null;
}
export type EndOutcome = 'ended' | 'gone' | 'unverifiable' | 'survived';
export declare const isCompleteFileTime: (start: string) => boolean;
export declare const isWindowsPid: (pid: number) => boolean;
export declare const inspectWindowsProcess: (pid: number) => WindowsInspection;
export declare const readWindowsTable: () => IWindowsRow[] | null;
export declare const endWindowsProcess: (identity: {
    pid: number;
    start: string;
}, waitMs: number, pollMs: number) => Promise<EndOutcome>;
