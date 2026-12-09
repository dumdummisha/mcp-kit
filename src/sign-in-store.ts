import { randomBytes } from 'node:crypto'
import { closeSync, type FSWatcher, openSync, watch } from 'node:fs'
import { lstat, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { z } from 'zod'

import { hasErrorCode, PublicToolError, ToolError } from './errors.js'
import { sleep } from './format.js'
import {
  assertPrivateIfPresent,
  ensurePrivateDirectory,
  type IPrivateFileOptions,
  PRIVATE_FILE_MODE,
  stateDirectory,
  UnsafePrivateFileError,
} from './private-files.js'
import { createIfMissing, isBusy, LOCK_RETRY_MS } from './sqlite-lock.js'
import { rollBackOpenTransaction } from './sqlite-migrations.js'

// The sign-in state of one scope (a server, or a namespace servers share), kept in ~/.<scope>/sign-in/:
// - one owner lock per claimable slot (<claim>.owner.lock) and one update lock per credential (<slot>.update.lock): a
//   connection holds the file's writer lock in BEGIN IMMEDIATE for as long as it owns the slot, and the operating
//   system releases it when the process dies, however it dies. A lock file is never unlinked or renamed, since a second
//   inode under the same name would admit a second owner, and never opened except through SQLite, since closing any
//   other descriptor of the file drops the process's locks on it.
// - one state database (state.sqlite) holding every attempt and every stored credential, changed only in short
//   transactions, so a cancel or a logout from another process never waits for an owner that waits for a person.
// - attempts/<claim>/: the files of the claim's current attempt (launch page, opener), apart from the locks, so clearing
//   one claim's folder never reaches another claim's files.
// Every database runs in SQLite's rollback journal mode (DELETE), set on each connection; a database or sidecar in
// write-ahead log mode is refused. A committed write therefore creates and deletes the journal beside the database, and
// other processes learn of changes by watching the folder, never by opening a database file outside SQLite.
// Owner election and publication happen in one state transaction, and an owner releases its lock in the transaction
// that records its end, so inside a state transaction the owner lock is held exactly while the newest attempt is live.
// No transaction waits inside SQLite: a busy database is retried on the event loop, never blocking it.

// 16 random bytes, a version 4 UUID's worth of randomness (RFC 9562: 122 random bits), so two attempts never share an
// id. An attempt id is no secret.
const ATTEMPT_ID_BYTES = 16

// File names on APFS, ext4 and the other local filesystems are at most 255 bytes (NAME_MAX). The longest name the kit
// derives from a slot or claim is its lock file's rollback journal, "<name>.update.lock-journal" (SQLite's name for it,
// https://sqlite.org/tempfiles.html); an attempt's own files have fixed-length names.
const MAX_NAME_LENGTH = 255 - '.update.lock-journal'.length

// Lowercase, so two spellings never name two files on a case-insensitive filesystem, and nothing that leaves the folder.
const NAME_PATTERN = /^[a-z0-9][a-z0-9@._+-]*$/u

export const LIVE_PHASES = ['starting', 'pending'] as const

const STORED_PHASES = [...LIVE_PHASES, 'signed_in', 'refused', 'cancelled', 'interrupted', 'failed'] as const

export type StoredPhase = (typeof STORED_PHASES)[number]

const AttemptRowSchema = z.object({
  id: z.string(),
  claim: z.string(),
  generation: z.number(),
  slot: z.string(),
  // The sign-in that made it (its tool prefix): several sign-ins can share one state database.
  registration: z.string(),
  target: z.string(),
  phase: z.enum(STORED_PHASES),
  approve: z.string().nullable(),
  outcome: z.string().nullable(),
  identity: z.string().nullable(),
  // The process group of an external program the attempt ran (a CLI) that can outlive its owner, until the owner saw it
  // end; null when there is none or it ended.
  process_group: z.number().nullable(),
})

export type IAttempt = z.infer<typeof AttemptRowSchema>

const CredentialRowSchema = z.object({ value: z.string(), attempt: z.string(), version: z.number() })

export type IStoredCredential = z.infer<typeof CredentialRowSchema>

// The state's schema, in PRAGMA user_version. Schemas 1 and 2 were earlier kits', whose attempts did not record the
// sign-in that made them; there is no migration from them (no compatibility in this programme), so such a database is
// refused with what to do, never read: its rows would list another sign-in's targets.
const SCHEMA_VERSION = 3

const SCHEMA = `
  CREATE TABLE attempts (
    id TEXT PRIMARY KEY,
    claim TEXT NOT NULL,
    generation INTEGER NOT NULL,
    slot TEXT NOT NULL,
    registration TEXT NOT NULL,
    target TEXT NOT NULL,
    phase TEXT NOT NULL,
    approve TEXT,
    outcome TEXT,
    identity TEXT,
    process_group INTEGER,
    UNIQUE (claim, generation)
  );
  CREATE TABLE credentials (
    slot TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    attempt TEXT NOT NULL,
    version INTEGER NOT NULL
  );
`

// The write only an attempt that is still live and still the newest of its claim may make: the generation check and the
// write run in one statement, inside the caller's transaction.
const FENCE = `id = :id AND phase IN ('starting', 'pending')
  AND generation = (SELECT MAX(generation) FROM attempts WHERE claim = :claim)`

export interface ILock {
  // Idempotent: the owner releases in its last transaction, and again on the way out if that transaction failed.
  readonly release: () => void
}

// How an owned attempt ended: signed in with the value to store (null when the credential lives outside the kit), or
// another phase with its public outcome.
// A teardown failure (unfenced) is recorded even over a cancel, since the attempt did not end as the cancel says.
export type AttemptEnd =
  | { readonly phase: 'signed_in'; readonly value: string | null; readonly identity: string | null }
  | { readonly phase: Exclude<StoredPhase, 'signed_in'>; readonly outcome: string; readonly unfenced?: boolean }

export type Election = { readonly attempt: IAttempt; readonly lock: ILock } | { readonly holder: IAttempt }

export interface ISignInStore {
  // The claim's attempt folder, emptied and made private: run by its owner, which alone uses it.
  readonly attemptFolder: (claim: string) => Promise<string>
  // The owner lock and a published attempt, or the live attempt of the process that holds the lock; waits while the
  // holder has no live attempt (an owner recording its end, or a claimant about to publish) until the signal aborts.
  // Refuses, electing nothing, while the claim's previous attempt has a recorded process group that still runs.
  readonly elect: (
    claim: string,
    slot: string,
    registration: string,
    target: string,
    signal: AbortSignal
  ) => Promise<Election>
  // Interrupts the claim's live attempt when no process holds its owner lock: its owner died.
  readonly classify: (claim: string, signal: AbortSignal) => Promise<void>
  // Whether the owner of the attempt still holds the claim; once it let go (it released the lock or died, or a newer
  // attempt took it), whether a process group the attempt recorded still runs.
  readonly ownership: (
    claim: string,
    attemptId: string,
    signal: AbortSignal
  ) => Promise<'held' | 'running' | 'released'>
  readonly find: (id: string, signal?: AbortSignal) => Promise<IAttempt | null>
  // The newest attempt of the claim, or of one slot under it.
  readonly latest: (claim: string, slot?: string, signal?: AbortSignal) => Promise<IAttempt | null>
  // Fenced phase changes: false when the attempt was cancelled, logged out or replaced first. `pending` writes nothing
  // once its signal aborts while it waits for the state.
  readonly pending: (attempt: IAttempt, approve: string, signal?: AbortSignal) => Promise<boolean>
  // Records, fenced, the process group of an external program the attempt runs.
  readonly recordProcessGroup: (attempt: IAttempt, group: number) => Promise<boolean>
  readonly settle: (attempt: IAttempt, phase: StoredPhase, outcome: string) => Promise<boolean>
  // Records the end, fenced, storing the credential beside the attempt that made it, and releases the owner lock in the
  // same transaction: true when it recorded the attempt as signed in.
  readonly finish: (attempt: IAttempt, end: AttemptEnd | (() => AttemptEnd), lock: ILock) => Promise<boolean>
  // Cancels a live attempt whose owner still holds the claim; one whose owner died reads as interrupted instead.
  readonly cancel: (id: string, outcome: string, signal: AbortSignal) => Promise<IAttempt | null>
  // In one transaction: cancels the slot's live attempts of the registration whose target `isTarget` accepts, and
  // forgets the slot's credential only when the attempt that stored it is the registration's, for such a target.
  // Several targets can share one slot, so another target's credential or attempt is left as it is ('other').
  readonly logout: (
    slot: string,
    registration: string,
    isTarget: (json: string) => boolean,
    signal: AbortSignal
  ) => Promise<'forgotten' | 'absent' | 'other'>
  // The target JSON of every slot holding a credential the registration's attempt committed, ordered by slot. A row
  // another write put in a slot of no attempt of its own (an owner's OAuth client published in this scope) is none.
  readonly signedIn: (registration: string, signal: AbortSignal) => Promise<string[]>
  readonly read: (slot: string, signal: AbortSignal) => Promise<IStoredCredential | null>
  // Fenced on the attempt that made the credential and the version read: false when a commit, a logout or another update
  // came first.
  readonly replace: (slot: string, read: IStoredCredential, value: string) => Promise<boolean>
  // Writes the slot only while it still holds what was read (nothing, or that credential at that version), recording the
  // attempt that wrote it: false when another write came first.
  readonly put: (
    slot: string,
    read: IStoredCredential | null,
    value: string,
    attempt: string,
    signal?: AbortSignal
  ) => Promise<boolean>
  // The update lock of a slot, waiting while another holds it until the signal aborts.
  readonly updateLock: (slot: string, signal: AbortSignal) => Promise<ILock>
  // Writes and removes a probe file in the state folder, so a new watch can show it reports changes.
  readonly probeWatch: () => Promise<void>
  // Calls listener after any change in the state folder, a committed state write by any process among them.
  readonly watch: (listener: () => void) => FSWatcher
  readonly close: () => void
}

export const assertSignInName = (name: string, what: string): string => {
  if (!NAME_PATTERN.test(name) || name.length > MAX_NAME_LENGTH) {
    throw new ToolError(
      `The sign-in ${what} "${name}" must be 1 to ${MAX_NAME_LENGTH} lowercase letters, digits and @._+-, starting ` +
        'with a letter or digit',
      'VALIDATION_ERROR'
    )
  }

  return name
}

export const openSignInStore = async (scope: string, signal: AbortSignal): Promise<ISignInStore> => {
  const directory = join(stateDirectory(scope), 'sign-in')

  const options: IPrivateFileOptions = {
    signal,
    recovery: ({ path }) =>
      `Stop every MCP server that uses ${directory}, then move ${path} aside (if it is a link, rename the link), ` +
      `revoke at each provider any credential the folder held, and sign in again.`,
  }

  // The parent first: a folder another account can replace makes any check of what is inside it worthless.
  await ensurePrivateDirectory(stateDirectory(scope), options)
  await ensurePrivateDirectory(directory, options)

  const prepared = new Set<string>()

  // Refuses an unsafe file, its journal or any write-ahead log sidecar before SQLite opens them, and creates a missing
  // one private: SQLite would create it with the umask's mode. Each file once per store, before its first open.
  const prepare = async (file: string): Promise<string> => {
    const path = join(directory, file)

    if (!prepared.has(file)) {
      await assertPrivateIfPresent(path, options)
      await assertPrivateIfPresent(`${path}-journal`, options)

      for (const sidecar of [`${path}-wal`, `${path}-shm`]) {
        await assertAbsent(sidecar, options)
      }

      createIfMissing(path)
      prepared.add(file)
    }

    return path
  }

  const statePath = await prepare('state.sqlite')

  // Read-only first: a database this kit does not read is refused before anything here writes to it or beside it, and a
  // writer holding its lock does not delay that.
  await retryBusy(() => {
    const preflight = new DatabaseSync(statePath, { readOnly: true, timeout: 0 })

    try {
      assertNotWriteAheadLog(preflight, statePath, options)
      schemaOf(preflight, statePath)
    } finally {
      preflight.close()
    }
  }, signal)

  await ensurePrivateDirectory(join(directory, 'attempts'), options)
  const db = new DatabaseSync(statePath, { timeout: 0 })

  try {
    await retryBusy(() => {
      assertRollbackJournal(db, statePath, options)
      ensureSchema(db, statePath)
    }, signal)
  } catch (error) {
    db.close()
    throw error
  }

  // Short transactions, each tried again while another process holds the database. COMMIT alone is retried once the body
  // ran: SQLite keeps the transaction open when its COMMIT is busy. The connection runs one at a time, queued, since a
  // retry's wait would otherwise let another call begin inside the open transaction.
  let queue: Promise<unknown> = Promise.resolve()

  // A caller that stopped waiting while queued starts nothing.
  const runTransaction = async <T>(run: () => T, signal?: AbortSignal): Promise<T> => {
    assertNotAborted(signal)
    await retryBusy(() => db.exec('BEGIN IMMEDIATE'), signal)

    try {
      const result = run()
      await retryBusy(() => db.exec('COMMIT'), signal)

      return result
    } catch (error) {
      rollBackOpenTransaction(db)
      throw error
    }
  }

  const transaction = <T>(run: () => T, signal?: AbortSignal): Promise<T> => {
    const result = queue.then(() => runTransaction(run, signal))
    queue = result.catch(() => undefined)

    return result
  }

  const row = (sql: string, ...values: (string | number)[]): IAttempt | null => {
    const found = db.prepare(sql).get(...values)

    return found === undefined ? null : AttemptRowSchema.parse(found)
  }

  const findIn = (id: string): IAttempt | null => row('SELECT * FROM attempts WHERE id = ?', id)

  const latestIn = (claim: string, slot?: string): IAttempt | null =>
    slot === undefined
      ? row('SELECT * FROM attempts WHERE claim = ? ORDER BY generation DESC LIMIT 1', claim)
      : row('SELECT * FROM attempts WHERE claim = ? AND slot = ? ORDER BY generation DESC LIMIT 1', claim, slot)

  const interruptLive = (claim: string): void => {
    db.prepare(
      `UPDATE attempts SET phase = 'interrupted', outcome = 'The server process that owned it ended.'
        WHERE claim = ? AND phase IN ('starting', 'pending')`
    ).run(claim)
  }

  // The recorded process group of the attempt while it still runs, by the operating system's own answer. A group seen
  // gone is retired, so its number is never probed again. A group another account owns (EPERM) counts as running, so a
  // reused number refuses rather than admits; any other answer is an error, never a guess. Inside a transaction.
  const runningGroup = (attempt: IAttempt | null): number | null => {
    const group = attempt?.process_group ?? null

    if (attempt === null || group === null) {
      return null
    }

    try {
      process.kill(-group, 0)

      return group
    } catch (error) {
      if (hasErrorCode(error, 'EPERM')) {
        return group
      }

      if (!hasErrorCode(error, 'ESRCH')) {
        throw error
      }

      db.prepare('UPDATE attempts SET process_group = NULL WHERE id = ?').run(attempt.id)

      return null
    }
  }

  const fenced = (attempt: IAttempt, set: string, values: Record<string, string | number | null>): boolean =>
    db.prepare(`UPDATE attempts SET ${set} WHERE ${FENCE}`).run({ ...values, id: attempt.id, claim: attempt.claim })
      .changes === 1

  // Never waits: null while another connection holds the lock. The file was prepared before.
  const tryLock = (path: string): ILock | null => {
    const lock = new DatabaseSync(path, { timeout: 0 })

    try {
      assertRollbackJournal(lock, path, options)
      lock.exec('BEGIN IMMEDIATE')
    } catch (error) {
      lock.close()

      if (isBusy(error)) {
        return null
      }

      throw error
    }

    let isReleased = false

    return {
      release: () => {
        if (!isReleased) {
          isReleased = true
          rollBackOpenTransaction(lock)
          lock.close()
        }
      },
    }
  }

  return {
    attemptFolder: async (claim) => {
      const folder = join(directory, 'attempts', claim)
      await rm(folder, { recursive: true, force: true })
      await ensurePrivateDirectory(folder, options)

      return folder
    },
    elect: async (claim, slot, registration, target, signal) => {
      const path = await prepare(`${claim}.owner.lock`)
      const held: { lock: ILock | null } = { lock: null }

      const tryElect = (): Election | null => {
        const lock = tryLock(path)
        held.lock = lock

        if (lock === null) {
          const holder = latestIn(claim)

          return holder !== null && isLivePhase(holder.phase) ? { holder } : null
        }

        const running = runningGroup(latestIn(claim))

        // The lock says the previous owner is gone, not that the program it ran is: a dead owner's CLI is killed by its
        // guard on its own schedule. Only the group's number is known, so a number still in use refuses.
        if (running !== null) {
          throw new PublicToolError(
            `Process group ${running}, recorded for the previous sign-in's CLI, still exists, so that CLI may still ` +
              'be running; nothing was started. Call the login again once that group has ended.',
            'EXTERNAL_API_ERROR'
          )
        }

        interruptLive(claim)

        const { next } = z
          .object({ next: z.number() })
          .parse(db.prepare('SELECT COALESCE(MAX(generation), 0) + 1 AS next FROM attempts WHERE claim = ?').get(claim))

        const id = randomBytes(ATTEMPT_ID_BYTES).toString('base64url')

        db.prepare(
          `INSERT INTO attempts (id, claim, generation, slot, registration, target, phase)
            VALUES (?, ?, ?, ?, ?, ?, 'starting')`
        ).run(id, claim, next, slot, registration, target)

        return { attempt: AttemptRowSchema.parse(findIn(id)), lock }
      }

      try {
        for (;;) {
          const elected = await transaction(tryElect, signal)

          if (elected !== null) {
            return elected
          }

          await pause(signal)
        }
      } catch (error) {
        held.lock?.release()
        throw error
      }
    },
    classify: async (claim, signal) => {
      const path = await prepare(`${claim}.owner.lock`)

      await transaction(() => {
        if (!isLivePhase(latestIn(claim)?.phase)) {
          return
        }

        const lock = tryLock(path)

        if (lock !== null) {
          interruptLive(claim)
          lock.release()
        }
      }, signal)
    },
    ownership: async (claim, attemptId, signal) => {
      const path = await prepare(`${claim}.owner.lock`)

      return transaction(() => {
        if (latestIn(claim)?.id === attemptId) {
          const lock = tryLock(path)

          if (lock === null) {
            return 'held'
          }

          lock.release()
        }

        return runningGroup(findIn(attemptId)) === null ? 'released' : 'running'
      }, signal)
    },
    find: (id, signal) => transaction(() => findIn(id), signal),
    latest: (claim, slot, signal) => transaction(() => latestIn(claim, slot), signal),
    pending: (attempt, approve, signal) =>
      transaction(() => fenced(attempt, "phase = 'pending', approve = :approve", { approve }), signal),
    recordProcessGroup: (attempt, group) => transaction(() => fenced(attempt, 'process_group = :group', { group })),
    settle: (attempt, phase, outcome) =>
      transaction(() => fenced(attempt, 'phase = :phase, outcome = :outcome', { phase, outcome })),
    finish: async (attempt, decide, lock) => {
      try {
        return await transaction(() => {
          // Decided here, inside the transaction, when the owner passes a decision.
          const end = typeof decide === 'function' ? decide() : decide

          // The owner saw its programs end, unless it records that one did not.
          if (end.phase === 'signed_in' || end.unfenced !== true) {
            db.prepare('UPDATE attempts SET process_group = NULL WHERE id = ?').run(attempt.id)
          }

          if (end.phase !== 'signed_in' && end.unfenced === true) {
            db.prepare('UPDATE attempts SET phase = ?, outcome = ? WHERE id = ?').run(
              end.phase,
              end.outcome,
              attempt.id
            )
          } else if (end.phase !== 'signed_in') {
            fenced(attempt, 'phase = :phase, outcome = :outcome', { phase: end.phase, outcome: end.outcome })
          } else if (fenced(attempt, "phase = 'signed_in', identity = :identity", { identity: end.identity })) {
            if (end.value !== null) {
              db.prepare(
                `INSERT INTO credentials (slot, value, attempt, version) VALUES (?, ?, ?, 1)
                  ON CONFLICT (slot) DO UPDATE SET value = excluded.value, attempt = excluded.attempt,
                    version = credentials.version + 1`
              ).run(attempt.slot, end.value, attempt.id)
            }

            lock.release()

            return true
          }

          lock.release()

          return false
        })
      } finally {
        lock.release()
      }
    },
    cancel: async (id, outcome, signal) => {
      const found = await transaction(() => findIn(id), signal)

      if (found === null) {
        return null
      }

      const path = await prepare(`${found.claim}.owner.lock`)

      return transaction(() => {
        const lock = isLivePhase(findIn(id)?.phase) ? tryLock(path) : null

        if (lock === null) {
          db.prepare(
            `UPDATE attempts SET phase = 'cancelled', outcome = ? WHERE id = ? AND phase IN ('starting', 'pending')`
          ).run(outcome, id)
        } else {
          interruptLive(found.claim)
          lock.release()
        }

        return findIn(id)
      }, signal)
    },
    logout: (slot, registration, isTarget, signal) =>
      transaction(() => {
        const live = db
          .prepare(`SELECT * FROM attempts WHERE slot = ? AND phase IN ('starting', 'pending')`)
          .all(slot)
          .map((found) => AttemptRowSchema.parse(found))

        for (const attempt of live.filter((found) => found.registration === registration && isTarget(found.target))) {
          db.prepare(`UPDATE attempts SET phase = 'cancelled', outcome = 'Logged out.' WHERE id = ?`).run(attempt.id)
        }

        const stored = db
          .prepare(
            `SELECT attempts.registration AS registration, attempts.target AS target FROM credentials
              LEFT JOIN attempts ON attempts.id = credentials.attempt AND attempts.slot = credentials.slot
              WHERE credentials.slot = ?`
          )
          .get(slot)

        if (stored === undefined) {
          return 'absent'
        }

        const owner = z.object({ registration: z.string().nullable(), target: z.string().nullable() }).parse(stored)

        if (owner.registration !== registration || owner.target === null || !isTarget(owner.target)) {
          return 'other'
        }

        db.prepare('DELETE FROM credentials WHERE slot = ?').run(slot)

        return 'forgotten'
      }, signal),
    read: (slot, signal) =>
      transaction(() => {
        const found = db.prepare('SELECT value, attempt, version FROM credentials WHERE slot = ?').get(slot)

        return found === undefined ? null : CredentialRowSchema.parse(found)
      }, signal),
    signedIn: (registration, signal) =>
      transaction(
        () =>
          db
            .prepare(
              `SELECT attempts.target AS target FROM credentials
                JOIN attempts ON attempts.id = credentials.attempt AND attempts.slot = credentials.slot
                WHERE attempts.registration = ?
                ORDER BY credentials.slot`
            )
            .all(registration)
            .map((row) => z.object({ target: z.string() }).parse(row).target),
        signal
      ),
    replace: (slot, read, value) =>
      transaction(
        () =>
          db
            .prepare(
              'UPDATE credentials SET value = ?, version = version + 1 WHERE slot = ? AND attempt = ? AND version = ?'
            )
            .run(value, slot, read.attempt, read.version).changes === 1
      ),
    put: (slot, read, value, attempt, signal) =>
      transaction(
        () =>
          (read === null
            ? db
                .prepare(
                  'INSERT INTO credentials (slot, value, attempt, version) VALUES (?, ?, ?, 1) ON CONFLICT (slot) DO NOTHING'
                )
                .run(slot, value, attempt)
            : db
                .prepare(
                  `UPDATE credentials SET value = ?, attempt = ?, version = version + 1
                    WHERE slot = ? AND attempt = ? AND version = ?`
                )
                .run(value, attempt, slot, read.attempt, read.version)
          ).changes === 1,
        signal
      ),
    updateLock: async (slot, signal) => {
      const path = await prepare(`${slot}.update.lock`)
      let lock = tryLock(path)

      while (lock === null) {
        await pause(signal)
        lock = tryLock(path)
      }

      return lock
    },
    probeWatch: async () => {
      const probe = join(directory, `watch-${randomBytes(ATTEMPT_ID_BYTES).toString('hex')}.probe`)
      closeSync(openSync(probe, 'wx', PRIVATE_FILE_MODE))
      await rm(probe, { force: true })
    },
    watch: (listener) => watch(directory, listener),
    close: () => db.close(),
  }
}

export const isLivePhase = (phase: string | undefined): boolean =>
  (LIVE_PHASES as readonly (string | undefined)[]).includes(phase)

// Runs `run`, trying again while SQLite answers busy, until it succeeds or the signal aborts; without a signal, until
// the other process's short transaction ends.
const retryBusy = async <T>(run: () => T, signal?: AbortSignal): Promise<T> => {
  for (;;) {
    try {
      return run()
    } catch (error) {
      if (!isBusy(error)) {
        throw error
      }
    }

    await pause(signal)
  }
}

const assertNotAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted === true) {
    throw new ToolError('Waiting for the sign-in state was aborted.', 'ABORTED')
  }
}

// Checked again after the wait, so a caller that stopped waiting during it tries nothing more.
const pause = async (signal?: AbortSignal): Promise<void> => {
  assertNotAborted(signal)
  await sleep(LOCK_RETRY_MS)
  assertNotAborted(signal)
}

// A write-ahead log sidecar means a database in a mode the state does not use; it is refused, never removed, since a
// process using it may still run.
const assertAbsent = async (path: string, options: IPrivateFileOptions): Promise<void> => {
  const exists = await lstat(path).then(
    () => true,
    (error: unknown) => {
      if (hasErrorCode(error, 'ENOENT')) {
        return false
      }

      throw error
    }
  )

  if (exists) {
    throw new UnsafePrivateFileError(
      { path, kind: 'file' },
      'is a write-ahead log file; the sign-in state runs only in rollback journal mode',
      options.recovery
    )
  }
}

// Refuses a database in write-ahead log mode (persistent in its header, read once page 1 is read).
const assertNotWriteAheadLog = (db: DatabaseSync, path: string, options: IPrivateFileOptions): void => {
  db.prepare('PRAGMA user_version').get()
  const { journal_mode: mode } = z.object({ journal_mode: z.string() }).parse(db.prepare('PRAGMA journal_mode').get())

  if (mode === 'wal') {
    throw new UnsafePrivateFileError(
      { path, kind: 'file' },
      'is in write-ahead log mode; the sign-in state runs only in rollback journal mode',
      options.recovery
    )
  }
}

// Sets rollback journal mode on this connection, so every committed write creates and deletes its journal in the folder.
const assertRollbackJournal = (db: DatabaseSync, path: string, options: IPrivateFileOptions): void => {
  assertNotWriteAheadLog(db, path, options)
  db.exec('PRAGMA journal_mode = DELETE')
}

// What the database holds: this kit's schema, or nothing yet (no tables). Anything else is refused, naming the file and
// what to do: an earlier kit's schema (1 or 2), a newer kit's, or tables this kit did not make.
const schemaOf = (db: DatabaseSync, path: string): 'current' | 'empty' => {
  const { user_version: version } = z
    .object({ user_version: z.number() })
    .parse(db.prepare('PRAGMA user_version').get())
  const moveAside = (): string =>
    `Stop every MCP server that uses ${dirname(path)}, move ${path} aside, then sign in again.`
  const refused = { path, kind: 'file' } as const

  if (version === SCHEMA_VERSION) {
    return 'current'
  }

  if (version > SCHEMA_VERSION) {
    throw new UnsafePrivateFileError(
      refused,
      `holds sign-in state of schema ${version}, from a newer mcp-kit; this kit reads only schema ${SCHEMA_VERSION}`,
      () => 'Run the newer release of the server that wrote it; this one does not read it.'
    )
  }

  if (version > 0) {
    throw new UnsafePrivateFileError(
      refused,
      `holds sign-in state of schema ${version}, from an earlier mcp-kit; this kit reads only schema ${SCHEMA_VERSION} ` +
        'and does not migrate it',
      moveAside
    )
  }

  const { tables } = z
    .object({ tables: z.number() })
    .parse(db.prepare('SELECT COUNT(*) AS tables FROM sqlite_master').get())

  if (version < 0 || tables > 0) {
    throw new UnsafePrivateFileError(refused, 'holds a database this kit did not make', moveAside)
  }

  return 'empty'
}

// Creates the schema in a new database and keeps a current one, deciding again under the write lock, since another
// process may create it first.
const ensureSchema = (db: DatabaseSync, path: string): void => {
  if (schemaOf(db, path) === 'current') {
    return
  }

  db.exec('BEGIN IMMEDIATE')

  try {
    if (schemaOf(db, path) === 'empty') {
      db.exec(SCHEMA)
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    }

    db.exec('COMMIT')
  } catch (error) {
    rollBackOpenTransaction(db)
    throw error
  }
}
