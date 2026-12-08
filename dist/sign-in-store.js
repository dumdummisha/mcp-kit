import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, watch } from 'node:fs';
import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { hasErrorCode, ToolError } from './errors.js';
import { ensurePrivateDirectory, PRIVATE_FILE_MODE, stateDirectory } from './private-files.js';
import { migrateSqlite, rollBackOpenTransaction } from './sqlite-migrations.js';
// The sign-in state of one server, kept in ~/.<server>/sign-in/. Two kinds of SQLite file share it:
// - one owner lock per claimable slot (<claim>.owner.lock) and one update lock per credential (<slot>.update.lock): a
//   connection holds the file's writer lock in BEGIN IMMEDIATE for as long as it owns the slot, and the operating
//   system releases it when the process dies, however it dies. A lock file is never unlinked or renamed, since a second
//   inode under the same name would admit a second owner, and never opened except through SQLite, since closing any
//   other descriptor of the file drops the process's locks on it.
// - one state database (state.sqlite) holding every attempt and every stored credential, changed only in short
//   transactions, so a cancel or a logout from another process never waits for an owner that waits for a person.
// SQLite's result code for a lock another connection holds (https://sqlite.org/rescode.html#busy).
const SQLITE_BUSY = 5;
// How long a state transaction waits for another process's. The longest any process holds the state database is one
// short transaction, measured at 0.52 ms on an Apple M-series laptop; one second is about 2,000 times that, so only a
// suspended or hung process meets it. It also bounds how long a blocked call stalls this process's event loop.
const STATE_BUSY_TIMEOUT_MS = 1_000;
// 16 random bytes, a version 4 UUID's worth of randomness (RFC 9562: 122 random bits), so two attempts never share an
// id. An attempt id is no secret.
const ATTEMPT_ID_BYTES = 16;
// An attempt id is its bytes in unpadded base64url: four characters for every three bytes.
const ATTEMPT_ID_LENGTH = Math.ceil((ATTEMPT_ID_BYTES * 4) / 3);
// File names on APFS, ext4 and the other local filesystems are at most 255 bytes (NAME_MAX). The longest name the kit
// derives from a slot or claim is its launch page, "launch-<claim>-<attempt id>.html".
const MAX_NAME_LENGTH = 255 - 'launch--.html'.length - ATTEMPT_ID_LENGTH;
// Lowercase, so two spellings never name two files on a case-insensitive filesystem, and nothing that leaves the folder.
const NAME_PATTERN = /^[a-z0-9][a-z0-9@._+-]*$/u;
export const LIVE_PHASES = ['starting', 'pending'];
const STORED_PHASES = [...LIVE_PHASES, 'signed_in', 'refused', 'cancelled', 'interrupted', 'failed'];
const AttemptRowSchema = z.object({
    id: z.string(),
    claim: z.string(),
    generation: z.number(),
    slot: z.string(),
    target: z.string(),
    phase: z.enum(STORED_PHASES),
    approve: z.string().nullable(),
    outcome: z.string().nullable(),
    identity: z.string().nullable(),
});
const CredentialRowSchema = z.object({ value: z.string(), version: z.number() });
const MIGRATIONS = [
    {
        version: 1,
        sql: `
      CREATE TABLE attempts (
        id TEXT PRIMARY KEY,
        claim TEXT NOT NULL,
        generation INTEGER NOT NULL,
        slot TEXT NOT NULL,
        target TEXT NOT NULL,
        phase TEXT NOT NULL,
        approve TEXT,
        outcome TEXT,
        identity TEXT,
        UNIQUE (claim, generation)
      );
      CREATE TABLE credentials (
        slot TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        attempt TEXT NOT NULL,
        version INTEGER NOT NULL
      );
    `,
    },
];
// The write only an attempt that is still live and still the newest of its claim may make: the generation check and the
// write run in one statement, inside the caller's transaction.
const FENCE = `id = :id AND phase IN ('starting', 'pending')
  AND generation = (SELECT MAX(generation) FROM attempts WHERE claim = :claim)`;
export const assertSignInName = (name, what) => {
    if (!NAME_PATTERN.test(name) || name.length > MAX_NAME_LENGTH) {
        throw new ToolError(`The sign-in ${what} "${name}" must be 1 to ${MAX_NAME_LENGTH} lowercase letters, digits and @._+-, starting ` +
            'with a letter or digit', 'VALIDATION_ERROR');
    }
    return name;
};
export const openSignInStore = async (server, signal) => {
    const directory = join(stateDirectory(server), 'sign-in');
    await ensurePrivateDirectory(directory, {
        signal,
        recovery: ({ path }) => `Move the folder ${path} aside (if it is a link, rename the link), revoke at each provider any credential it ` +
            'held, then sign in again.',
    });
    const statePath = join(directory, 'state.sqlite');
    const db = openPrivate(statePath, STATE_BUSY_TIMEOUT_MS);
    migrateSqlite(db, statePath, MIGRATIONS);
    const transaction = (run) => {
        db.exec('BEGIN IMMEDIATE');
        try {
            const result = run();
            db.exec('COMMIT');
            return result;
        }
        catch (error) {
            rollBackOpenTransaction(db);
            throw error;
        }
    };
    const row = (sql, ...values) => {
        const found = db.prepare(sql).get(...values);
        return found === undefined ? null : AttemptRowSchema.parse(found);
    };
    const find = (id) => row('SELECT * FROM attempts WHERE id = ?', id);
    const latest = (claim, slot) => slot === undefined
        ? row('SELECT * FROM attempts WHERE claim = ? ORDER BY generation DESC LIMIT 1', claim)
        : row('SELECT * FROM attempts WHERE claim = ? AND slot = ? ORDER BY generation DESC LIMIT 1', claim, slot);
    const interruptLive = (claim) => {
        db.prepare(`UPDATE attempts SET phase = 'interrupted', outcome = 'the server process that owned it ended'
        WHERE claim = ? AND phase IN ('starting', 'pending')`).run(claim);
    };
    const fenced = (attempt, set, values) => db.prepare(`UPDATE attempts SET ${set} WHERE ${FENCE}`).run({ ...values, id: attempt.id, claim: attempt.claim })
        .changes === 1;
    return {
        directory,
        tryLock: (file) => {
            const path = join(directory, file);
            const lock = openPrivate(path, 0);
            try {
                lock.exec('BEGIN IMMEDIATE');
            }
            catch (error) {
                lock.close();
                if (isBusy(error)) {
                    return null;
                }
                throw error;
            }
            return {
                release: () => {
                    rollBackOpenTransaction(lock);
                    lock.close();
                },
            };
        },
        publish: (claim, slot, target) => transaction(() => {
            interruptLive(claim);
            const { next } = z
                .object({ next: z.number() })
                .parse(db.prepare('SELECT COALESCE(MAX(generation), 0) + 1 AS next FROM attempts WHERE claim = ?').get(claim));
            const id = randomBytes(ATTEMPT_ID_BYTES).toString('base64url');
            db.prepare(`INSERT INTO attempts (id, claim, generation, slot, target, phase) VALUES (?, ?, ?, ?, ?, 'starting')`).run(id, claim, next, slot, target);
            return AttemptRowSchema.parse(find(id));
        }),
        interrupt: (claim) => transaction(() => interruptLive(claim)),
        find,
        latest,
        pending: (attempt, approve) => transaction(() => fenced(attempt, "phase = 'pending', approve = :approve", { approve })),
        settle: (attempt, phase, outcome) => transaction(() => fenced(attempt, 'phase = :phase, outcome = :outcome', { phase, outcome })),
        commit: (attempt, value, identity) => transaction(() => {
            if (!fenced(attempt, "phase = 'signed_in', identity = :identity", { identity })) {
                return false;
            }
            db.prepare(`INSERT INTO credentials (slot, value, attempt, version) VALUES (?, ?, ?, 1)
            ON CONFLICT (slot) DO UPDATE SET value = excluded.value, attempt = excluded.attempt,
              version = credentials.version + 1`).run(attempt.slot, value, attempt.id);
            return true;
        }),
        cancel: (id, outcome) => transaction(() => {
            db.prepare(`UPDATE attempts SET phase = 'cancelled', outcome = ? WHERE id = ? AND phase IN ('starting', 'pending')`).run(outcome, id);
            return find(id);
        }),
        logout: (slot) => transaction(() => {
            db.prepare(`UPDATE attempts SET phase = 'cancelled', outcome = 'logged out'
            WHERE slot = ? AND phase IN ('starting', 'pending')`).run(slot);
            return db.prepare('DELETE FROM credentials WHERE slot = ?').run(slot).changes === 1;
        }),
        read: (slot) => {
            const found = db.prepare('SELECT value, version FROM credentials WHERE slot = ?').get(slot);
            return found === undefined ? null : CredentialRowSchema.parse(found);
        },
        replace: (slot, version, value) => transaction(() => db
            .prepare('UPDATE credentials SET value = ?, version = version + 1 WHERE slot = ? AND version = ?')
            .run(value, slot, version).changes === 1),
        watch: (listener) => watch(statePath, listener),
        removeLeftovers: async (claim) => {
            const names = await readdir(directory);
            const prefixes = [`launch-${claim}-`, `opener-${claim}-`];
            await Promise.all(names
                .filter((name) => prefixes.some((prefix) => name.startsWith(prefix)))
                .map((name) => removeFile(join(directory, name))));
        },
        close: () => db.close(),
    };
};
export const removeFile = (path) => unlink(path).catch((error) => {
    if (!hasErrorCode(error, 'ENOENT')) {
        throw error;
    }
});
// Opens a SQLite file in the private folder, refusing a link in its place, and keeps it readable by the user only:
// SQLite creates a database with the umask's mode and gives its journal the database's mode. Only path calls touch the
// file besides SQLite (lstat, chmod), never a descriptor of its own.
const openPrivate = (path, busyTimeoutMs) => {
    if (lstatOrNull(path)?.isSymbolicLink() === true) {
        throw new ToolError(`${path} is a symbolic link; move it aside and sign in again.`, 'AUTH_INVALID');
    }
    const db = new DatabaseSync(path, { timeout: busyTimeoutMs });
    chmodSync(path, PRIVATE_FILE_MODE);
    const stats = lstatSync(path);
    if (!stats.isFile() || stats.uid !== process.getuid?.()) {
        db.close();
        throw new ToolError(`${path} is not a regular file of this account; move it aside and sign in again.`, 'AUTH_INVALID');
    }
    return db;
};
const lstatOrNull = (path) => {
    try {
        return lstatSync(path);
    }
    catch (error) {
        if (hasErrorCode(error, 'ENOENT')) {
            return null;
        }
        throw error;
    }
};
const isBusy = (error) => typeof error === 'object' && error !== null && 'errcode' in error && error.errcode === SQLITE_BUSY;
