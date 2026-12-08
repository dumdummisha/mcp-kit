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
}, z.core.$strip>;
export type IAttempt = z.infer<typeof AttemptRowSchema>;
declare const CredentialRowSchema: z.ZodObject<{
    value: z.ZodString;
    version: z.ZodNumber;
}, z.core.$strip>;
export type IStoredCredential = z.infer<typeof CredentialRowSchema>;
export interface ILock {
    readonly release: () => void;
}
export interface ISignInStore {
    readonly directory: string;
    readonly tryLock: (file: string) => ILock | null;
    readonly publish: (claim: string, slot: string, target: string) => IAttempt;
    readonly interrupt: (claim: string) => void;
    readonly find: (id: string) => IAttempt | null;
    readonly latest: (claim: string, slot?: string) => IAttempt | null;
    readonly pending: (attempt: IAttempt, approve: string) => boolean;
    readonly settle: (attempt: IAttempt, phase: StoredPhase, outcome: string) => boolean;
    readonly commit: (attempt: IAttempt, value: string, identity: string | null) => boolean;
    readonly cancel: (id: string, outcome: string) => IAttempt | null;
    readonly logout: (slot: string) => boolean;
    readonly read: (slot: string) => IStoredCredential | null;
    readonly replace: (slot: string, version: number, value: string) => boolean;
    readonly watch: (listener: () => void) => FSWatcher;
    readonly removeLeftovers: (claim: string) => Promise<void>;
    readonly close: () => void;
}
export declare const assertSignInName: (name: string, what: string) => string;
export declare const openSignInStore: (server: string, signal: AbortSignal) => Promise<ISignInStore>;
export declare const removeFile: (path: string) => Promise<void>;
export {};
