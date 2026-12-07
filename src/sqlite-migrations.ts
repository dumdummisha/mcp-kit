import { type DatabaseSync } from 'node:sqlite'

import { errorMessage, ToolError } from './errors.js'

// A forward-only schema step. Append a migration to change a schema; never edit a released one.
export interface ISqliteMigration {
  readonly version: number
  readonly sql: string
}

// The newest version is the list's length, so a list must hold versions 1..n in order. `label` names the list in the
// refusal.
export const assertMigrationsNumbered = (migrations: readonly ISqliteMigration[], label: string): void => {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new ToolError(
        `${label} migrations must be numbered 1..n in order; position ${index + 1} holds version ${migration.version}`,
        'INTERNAL_ERROR'
      )
    }
  })
}

// SQLite rolls a transaction back by itself on some errors (SQLITE_FULL, SQLITE_IOERR); a second ROLLBACK would then
// hide the original error behind "no transaction is active".
export const rollBackOpenTransaction = (db: DatabaseSync): void => {
  if (db.isTransaction) {
    db.exec('ROLLBACK')
  }
}

// Refuses the database at `path` when this build cannot read it (readSupportedVersion), through the caller's own handle
// and without changing anything: one PRAGMA user_version read.
export const assertSupportedSchema = (db: DatabaseSync, path: string, latestVersion: number): void => {
  readSupportedVersion(db, path, latestVersion)
}

// Brings the database at `path` from its PRAGMA user_version to the newest migration, all in one transaction.
export const migrateSqlite = (db: DatabaseSync, path: string, migrations: readonly ISqliteMigration[]): void => {
  if (readSupportedVersion(db, path, migrations.length) === migrations.length) {
    return
  }

  // A migration may rebuild a table other tables reference. Foreign keys are off while it runs (the pragma is ignored
  // inside a transaction) and the whole file is checked before the commit, SQLite's documented procedure.
  db.exec('PRAGMA foreign_keys = OFF')

  try {
    db.exec('BEGIN IMMEDIATE')

    try {
      // Re-read under the write lock: another process may have migrated the file between the first read and the lock.
      const version = readSupportedVersion(db, path, migrations.length)

      for (const migration of migrations.slice(version)) {
        applyMigration(db, path, migration)
      }

      db.exec('COMMIT')
    } catch (error) {
      rollBackOpenTransaction(db)
      throw error
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }
}

const applyMigration = (db: DatabaseSync, path: string, migration: ISqliteMigration): void => {
  try {
    db.exec(migration.sql)
  } catch (error) {
    throw new ToolError(
      `Migrating ${path} to schema v${migration.version} failed: ${errorMessage(error)}`,
      'INTERNAL_ERROR',
      { cause: error }
    )
  }

  const violations = db.prepare('PRAGMA foreign_key_check').all()

  if (violations.length > 0) {
    throw new ToolError(
      `Migrating ${path} to schema v${migration.version} left ${violations.length} foreign key violations`,
      'INTERNAL_ERROR'
    )
  }

  db.exec(`PRAGMA user_version = ${migration.version}`)
}

const readSupportedVersion = (db: DatabaseSync, path: string, latestVersion: number): number => {
  const version = db.prepare('PRAGMA user_version').get()?.user_version

  if (typeof version !== 'number') {
    throw new ToolError(`Could not read PRAGMA user_version from ${path}`, 'INTERNAL_ERROR')
  }

  // SQLite stores user_version as a signed integer; a negative one would make migrations.slice(version) skip the
  // prerequisite migrations.
  if (!Number.isInteger(version) || version < 0) {
    throw new ToolError(
      `${path} is at schema version ${version}; this build supports 0 to ${latestVersion}`,
      'VALIDATION_ERROR'
    )
  }

  // A newer build saved it: this build never reads or writes it, and never migrates it down. The way out is the newer
  // build, so the refusal names both versions.
  if (version > latestVersion) {
    throw new ToolError(
      `${path} is at schema version ${version}, saved by a newer build; this build supports 0 to ${latestVersion}`,
      'VALIDATION_ERROR'
    )
  }

  return version
}
