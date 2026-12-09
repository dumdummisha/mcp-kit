import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { hasErrorCode } from './errors.js';
import { sleep } from './format.js';
import { PRIVATE_FILE_MODE } from './private-files.js';
import { rollBackOpenTransaction } from './sqlite-migrations.js';
// SQLite's result code for a lock another connection holds (https://sqlite.org/rescode.html#busy).
const SQLITE_BUSY = 5;
// How often a busy lock or state transaction is tried again. One try of a held lock costs 6.6 µs (measured on an Apple
// M-series laptop with a second process holding it), so waiting costs under 0.1% of one core, and the wait adds at most
// this much once the holder's short transaction ends.
export const LOCK_RETRY_MS = 10;
// Created private and empty, before any SQLite handle of this process can hold it: the exclusive open fails on a file
// that exists, which then keeps the mode its own check accepted.
export const createIfMissing = (path) => {
    try {
        closeSync(openSync(path, 'wx', PRIVATE_FILE_MODE));
    }
    catch (error) {
        if (!hasErrorCode(error, 'EEXIST')) {
            throw error;
        }
    }
};
// The primary result code is the low byte of an extended one (https://sqlite.org/rescode.html#pve).
export const isBusy = (error) => typeof error === 'object' &&
    error !== null &&
    'errcode' in error &&
    typeof error.errcode === 'number' &&
    (error.errcode & 0xff) === SQLITE_BUSY;
// Runs `run` while holding the lock file at `path`, in a folder the caller made private: the connection holds the
// file's writer lock in BEGIN IMMEDIATE, as the sign-in owner lock does, so the operating system releases it when the
// process dies, however it dies. The lock is tried again at LOCK_RETRY_MS while another connection, in this process or
// another, holds it, and released once `run` settles.
export const withFileLock = async (path, run) => {
    createIfMissing(path);
    const lock = new DatabaseSync(path, { timeout: 0 });
    try {
        for (;;) {
            try {
                lock.exec('BEGIN IMMEDIATE');
                break;
            }
            catch (error) {
                if (!isBusy(error)) {
                    throw error;
                }
            }
            await sleep(LOCK_RETRY_MS);
        }
        return await run();
    }
    finally {
        rollBackOpenTransaction(lock);
        lock.close();
    }
};
