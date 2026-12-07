import { DatabaseSync } from 'node:sqlite'

import { describe, expect, it } from 'vitest'

import {
  assertMigrationsNumbered,
  assertSupportedSchema,
  type ISqliteMigration,
  migrateSqlite,
} from '../src/sqlite-migrations.js'

const PATH = 'state.db'

const MIGRATIONS: readonly ISqliteMigration[] = [
  { version: 1, sql: 'CREATE TABLE parents (id INTEGER PRIMARY KEY) STRICT' },
  {
    version: 2,
    sql: 'CREATE TABLE children (id INTEGER PRIMARY KEY, parent INTEGER NOT NULL REFERENCES parents (id)) STRICT',
  },
]

const LATEST = MIGRATIONS.length
const NEXT = LATEST + 1
const MIGRATED_SCHEMA = { version: LATEST, tables: ['children', 'parents'], foreignKeys: 1 }

const migratedDatabase = (): DatabaseSync => {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  migrateSqlite(db, PATH, MIGRATIONS)

  return db
}

const schemaOf = (db: DatabaseSync): { version: unknown; tables: unknown[]; foreignKeys: unknown } => ({
  version: db.prepare('PRAGMA user_version').get()?.user_version,
  tables: db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map(({ name }) => name),
  foreignKeys: db.prepare('PRAGMA foreign_keys').get()?.foreign_keys,
})

describe('[sqlite-migrations] migrateSqlite', () => {
  it('should apply the migrations past the current version and leave foreign keys on', () => {
    // Arrange
    const db = new DatabaseSync(':memory:')
    migrateSqlite(db, PATH, MIGRATIONS.slice(0, 1))

    // Act
    migrateSqlite(db, PATH, MIGRATIONS)

    // Assert
    expect(schemaOf(db)).toStrictEqual(MIGRATED_SCHEMA)
  })

  it('should roll back a failing migration, leave the version where it was and keep the SQL error as the cause', () => {
    // Arrange
    const db = migratedDatabase()
    const migrations = [...MIGRATIONS, { version: NEXT, sql: 'CREATE TABLE later (id INTEGER); CREATE TABLE broken (' }]

    // Act
    const migrate = (): void => migrateSqlite(db, PATH, migrations)

    // Assert
    expect(migrate).toThrow(
      expect.objectContaining({
        name: 'ToolError',
        code: 'INTERNAL_ERROR',
        message: expect.stringMatching(new RegExp(`^Migrating ${PATH} to schema v${NEXT} failed: .+`, 'u')),
        cause: expect.any(Error),
      })
    )

    expect(schemaOf(db)).toStrictEqual(MIGRATED_SCHEMA)
  })

  it('should report the migration error when SQLite already rolled the transaction back', () => {
    // Arrange
    const db = migratedDatabase()
    const migrations = [...MIGRATIONS, { version: NEXT, sql: 'ROLLBACK; SELECT * FROM missing' }]

    // Act
    const migrate = (): void => migrateSqlite(db, PATH, migrations)

    // Assert
    expect(migrate).toThrow(`Migrating ${PATH} to schema v${NEXT} failed: no such table: missing`)
    expect(schemaOf(db)).toStrictEqual(MIGRATED_SCHEMA)
  })

  it('should roll back a migration that leaves foreign key violations and turn foreign keys back on', () => {
    // Arrange
    const db = migratedDatabase()

    const migrations = [
      ...MIGRATIONS,
      { version: NEXT, sql: 'CREATE TABLE later (id INTEGER); INSERT INTO children (id, parent) VALUES (1, 404)' },
    ]

    // Act
    const migrate = (): void => migrateSqlite(db, PATH, migrations)

    // Assert
    expect(migrate).toThrow(`Migrating ${PATH} to schema v${NEXT} left 1 foreign key violations`)
    expect(schemaOf(db)).toStrictEqual(MIGRATED_SCHEMA)
    expect(db.prepare('SELECT COUNT(*) AS count FROM children').get()?.count).toBe(0)
  })

  it('should refuse a database whose schema is newer than the migrations, without touching it', () => {
    // Arrange
    const db = migratedDatabase()

    // Act
    const migrate = (): void => migrateSqlite(db, PATH, MIGRATIONS.slice(0, 1))

    // Assert
    expect(migrate).toThrow(
      expect.objectContaining({
        code: 'VALIDATION_ERROR',
        message: `${PATH} is at schema version ${LATEST}, saved by a newer build; this build supports 0 to 1`,
      })
    )

    expect(schemaOf(db)).toStrictEqual(MIGRATED_SCHEMA)
  })

  it('should refuse a negative schema version without touching the schema', () => {
    // Arrange
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA user_version = -1')

    // Act
    const migrate = (): void => migrateSqlite(db, PATH, MIGRATIONS)

    // Assert
    expect(migrate).toThrow(
      expect.objectContaining({
        code: 'VALIDATION_ERROR',
        message: `${PATH} is at schema version -1; this build supports 0 to ${LATEST}`,
      })
    )

    expect(schemaOf(db)).toStrictEqual({ version: -1, tables: [], foreignKeys: 1 })
  })
})

describe('[sqlite-migrations] assertSupportedSchema', () => {
  it('should pass an older or current schema and refuse a newer one, changing nothing', () => {
    // Arrange
    const db = migratedDatabase()
    const older = new DatabaseSync(':memory:')

    // Act
    const checks = [
      () => assertSupportedSchema(db, PATH, LATEST),
      () => assertSupportedSchema(older, PATH, LATEST),
      () => assertSupportedSchema(db, PATH, LATEST - 1),
    ].map((check) => {
      try {
        check()

        return 'passed'
      } catch (error) {
        return (error as { code: string }).code
      }
    })

    // Assert
    expect(checks).toStrictEqual(['passed', 'passed', 'VALIDATION_ERROR'])
    expect(schemaOf(older)).toStrictEqual({ version: 0, tables: [], foreignKeys: 1 })
  })
})

describe('[sqlite-migrations] assertMigrationsNumbered', () => {
  it('should refuse migrations that are not numbered 1..n in order, naming the list', () => {
    // Act
    const assertion = (): void => assertMigrationsNumbered(MIGRATIONS.slice(1), 'state.db')

    // Assert
    expect(assertion).toThrow('state.db migrations must be numbered 1..n in order; position 1 holds version 2')
  })
})
