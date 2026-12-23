import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { runImmediate } from "./transaction";

const FOREIGN_KEYS_OFF_MARKER = "-- migrate:foreign-keys-off";

// Resolved against the working directory: the Docker image keeps `db/` next
// to the app, and tests and scripts run from the repository root.
export function defaultMigrationsDir(): string {
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), "db/migrations");
}

// Numeric prefixes must be unique and strictly increasing in sorted name
// order, so two branches adding the same number (for example two 0010 files)
// fail loudly instead of applying in an accidental order.
export function validateMigrationFiles(files: string[]): void {
  const seen = new Map<number, string>();
  let last = -1;
  for (const file of files) {
    const match = /^(\d+)_.*\.sql$/.exec(file);
    if (!match) throw new Error(`Invalid migration file name: ${file}`);
    const prefix = Number.parseInt(match[1], 10);
    const previous = seen.get(prefix);
    if (previous !== undefined) {
      throw new Error(`Duplicate migration prefix ${match[1]}: ${previous} and ${file}`);
    }
    if (prefix <= last) {
      throw new Error(`Migrations out of order: ${file} follows prefix ${last}`);
    }
    seen.set(prefix, file);
    last = prefix;
  }
}

// The database holds a migration this build does not have, so a newer version
// of gloss has already changed it. Going on could damage the data.
export class NewerDatabaseError extends Error {
  constructor() {
    super("This database was created by a newer version of gloss. Update gloss to open it. Nothing was changed.");
    this.name = "NewerDatabaseError";
  }
}

function migrationFiles(dir: string): string[] {
  const files = readdirSync(/*turbopackIgnore: true*/ dir)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  validateMigrationFiles(files);
  return files;
}

function appliedMigrations(db: DatabaseSync): string[] {
  const known = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!known) return [];
  return db.prepare("SELECT name FROM schema_migrations ORDER BY name").all().map((row) => String(row.name));
}

// Only reads, so a caller can run it before anything touches the file.
export function refuseNewerDatabase(db: DatabaseSync, dir: string = defaultMigrationsDir()): void {
  const files = new Set(migrationFiles(dir));
  if (appliedMigrations(db).some((name) => !files.has(name))) throw new NewerDatabaseError();
}

export interface MigrateOptions {
  // Runs once under the write lock, right before the first change to a
  // database that already holds data. Throwing cancels the whole update.
  beforeUpdate?: (lastApplied: string) => void;
}

// Applies the new db/migrations/*.sql in name order and records each in
// schema_migrations. All of them commit together: when one fails, the database
// stays as the previous version left it, and that version still opens it.
// Returns the names applied by this call.
export function migrate(
  db: DatabaseSync,
  dir: string = defaultMigrationsDir(),
  options: MigrateOptions = {},
): string[] {
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       name       TEXT PRIMARY KEY,
       applied_at TEXT NOT NULL
     ) STRICT`,
  );

  const files = migrationFiles(dir);
  refuseNewerDatabase(db, dir);
  const alreadyApplied = new Set(appliedMigrations(db));
  const planned = files.filter((file) => !alreadyApplied.has(file)).map((file) => {
    const sql = readFileSync(/*turbopackIgnore: true*/ path.join(dir, file), "utf8");
    return { file, sql, foreignKeysOff: sql.startsWith(FOREIGN_KEYS_OFF_MARKER) };
  });
  if (planned.length === 0) return [];

  const apply = (foreignKeysOff: boolean, legacyAlterTable: number) => runImmediate(db, () => {
    // Re-check under the write lock: another process may have just applied
    // them, or a newer version may have opened the file.
    refuseNewerDatabase(db, dir);
    const done = appliedMigrations(db);
    const pending = planned.filter(({ file }) => !done.includes(file));
    const last = done.at(-1);
    if (pending.length > 0 && last !== undefined) options.beforeUpdate?.(last);

    for (const migration of pending) {
      if (foreignKeysOff) {
        db.exec(`PRAGMA legacy_alter_table = ${migration.foreignKeysOff || legacyAlterTable !== 0 ? "ON" : "OFF"}`);
      }
      db.exec(migration.sql);
      if (foreignKeysOff) {
        const violations = db.prepare("PRAGMA foreign_key_check").all();
        if (violations.length > 0) {
          throw new Error(`Migration ${migration.file} left ${violations.length} foreign-key violations`);
        }
      }
      db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)").run(
        migration.file,
        new Date().toISOString(),
      );
    }
    return pending.map(({ file }) => file);
  });

  const needsForeignKeysOff = planned.find((migration) => migration.foreignKeysOff);
  if (!needsForeignKeysOff) return apply(false, 0);

  // SQLite ignores this switch inside a transaction, so it covers the whole
  // update; every file is then checked for broken references instead.
  if (db.isTransaction) {
    throw new Error(`Migration ${needsForeignKeysOff.file} requires foreign keys to be disabled before its transaction`);
  }
  const originalForeignKeys = Number(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys ?? 0);
  const originalLegacyAlterTable = Number(db.prepare("PRAGMA legacy_alter_table").get()?.legacy_alter_table ?? 0);
  try {
    db.exec("PRAGMA foreign_keys = OFF");
    if (Number(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys ?? 1) !== 0) {
      throw new Error(`Could not disable foreign keys for migration ${needsForeignKeysOff.file}`);
    }
    return apply(true, originalLegacyAlterTable);
  } finally {
    db.exec(`PRAGMA legacy_alter_table = ${originalLegacyAlterTable === 0 ? "OFF" : "ON"}`);
    db.exec(`PRAGMA foreign_keys = ${originalForeignKeys === 0 ? "OFF" : "ON"}`);
  }
}
