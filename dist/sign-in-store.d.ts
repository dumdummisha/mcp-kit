import { type FSWatcher } from 'node:fs';
import { z } from 'zod';
export declare const LIVE_PHASES: readonly ['starting', 'pending'];
declare const STORED_PHASES: readonly ["starting", "pending", "signed_in", "refused", "cancelled", "interrupted", "failed"];
export type StoredPhase = (typeof STORED_PHASES)[number];
declare const AttemptRowSchema: z.ZodObject<{
    id: z.ZodString;
    claim: z.ZodString;
    generation: z.ZodNumber;
    slot: z.ZodString;
    registration: z.ZodString;
    target: z.ZodString;
    phase: z.ZodEnum<{
        cancelled: "cancelled";
        failed: "failed";
        interrupted: "interrupted";
        pending: "pending";
        refused: "refused";
        signed_in: "signed_in";
        starting: "starting";
    }>;
    approve: z.ZodNullable<z.ZodString>;
    outcome: z.ZodNullable<z.ZodString>;
    identity: z.ZodNullable<z.ZodString>;
    process_group: z.ZodNullable<z.ZodNumber>;
}, z.core.$strip>;
export type IAttempt = z.infer<typeof AttemptRowSchema>;
declare const CredentialRowSchema: z.ZodObject<{
    value: z.ZodString;
    attempt: z.ZodString;
    version: z.ZodNumber;
}, z.core.$strip>;
export type IStoredCredential = z.infer<typeof CredentialRowSchema>;
export interface ILock {
    readonly release: () => void;
}
export type AttemptEnd = {
    readonly phase: 'signed_in';
    readonly value: string | null;
    readonly identity: string | null;
} | {
    readonly phase: Exclude<StoredPhase, 'signed_in'>;
    readonly outcome: string;
    readonly unfenced?: boolean;
};
export type Election = {
    readonly attempt: IAttempt;
    readonly lock: ILock;
} | {
    readonly holder: IAttempt;
};
export interface ISignInStore {
    readonly attemptFolder: (claim: string) => Promise<string>;
    readonly elect: (claim: string, slot: string, registration: string, target: string, signal: AbortSignal) => Promise<Election>;
    readonly classify: (claim: string, signal: AbortSignal) => Promise<void>;
    readonly ownership: (claim: string, attemptId: string, signal: AbortSignal) => Promise<'held' | 'running' | 'released'>;
    readonly find: (id: string, signal?: AbortSignal) => Promise<IAttempt | null>;
    readonly latest: (claim: string, slot?: string, signal?: AbortSignal) => Promise<IAttempt | null>;
    readonly pending: (attempt: IAttempt, approve: string, signal?: AbortSignal) => Promise<boolean>;
    readonly recordProcessGroup: (attempt: IAttempt, group: number) => Promise<boolean>;
    readonly settle: (attempt: IAttempt, phase: StoredPhase, outcome: string) => Promise<boolean>;
    readonly finish: (attempt: IAttempt, end: AttemptEnd | (() => AttemptEnd), lock: ILock) => Promise<boolean>;
    readonly cancel: (id: string, outcome: string, signal: AbortSignal) => Promise<IAttempt | null>;
    readonly logout: (slot: string, registration: string, isTarget: (json: string) => boolean, signal: AbortSignal) => Promise<'forgotten' | 'absent' | 'other'>;
    readonly signedIn: (registration: string, signal: AbortSignal) => Promise<string[]>;
    readonly read: (slot: string, signal: AbortSignal) => Promise<IStoredCredential | null>;
    readonly replace: (slot: string, read: IStoredCredential, value: string) => Promise<boolean>;
    readonly put: (slot: string, read: IStoredCredential | null, value: string, attempt: string, signal?: AbortSignal) => Promise<boolean>;
    readonly updateLock: (slot: string, signal: AbortSignal) => Promise<ILock>;
    readonly probeWatch: () => Promise<void>;
    readonly watch: (listener: () => void) => FSWatcher;
    readonly close: () => void;
}
export declare const assertSignInName: (name: string, what: string) => string;
export declare const openSignInStore: (scope: string, signal: AbortSignal) => Promise<ISignInStore>;
export declare const isLivePhase: (phase: string | undefined) => boolean;
export {};
