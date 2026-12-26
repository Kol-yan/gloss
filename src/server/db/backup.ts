import { chmodSync, closeSync, fsyncSync, lstatSync, openSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { eraseCheckedTexts } from "../privacy/erase-copy";

export const KEPT_BACKUPS = 3;
const BACKUP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const BACKUP_ID = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?-\d+$/;

// Without a copy the update does not start, so the data stays as it was.
export class DatabaseBackupError extends Error {
  constructor(cause: unknown) {
    super("gloss could not copy the database before updating it, so nothing was changed. Free up some disk space and start gloss again.", { cause });
    this.name = "DatabaseBackupError";
  }
}

// Copies the database next to itself before new migrations change it:
// `glossy-before-<version>-<last migration>.db`. A second try of the same
// update replaces its own copy instead of pushing out an older one. See
// docs/restore-a-backup.md for the way back.
export function backUpDatabase(file: string, version: string, lastMigration: string): string {
  const dir = path.dirname(file);
  const prefix = backupPrefix(file);
  const target = path.join(dir, `${prefix}${version}-${lastMigration.split("_")[0]}.db`);
  const partial = `${target}.partial`;
  let createdPartial = false;
  try {
    // The copy can never be read by more people than the database itself.
    const mode = statSync(/*turbopackIgnore: true*/ file).mode & 0o600;
    // A copy cut short by a crash may still hold text the next step erases.
    for (const { copy } of automaticBackups(dir, prefix, ".db.partial")) {
      rmSync(/*turbopackIgnore: true*/ copy, { force: true });
    }
    const draft = openSync(/*turbopackIgnore: true*/ partial, "wx", mode);
    createdPartial = true;
    closeSync(draft);
    chmodSync(/*turbopackIgnore: true*/ partial, mode);

    // One statement reads one consistent state, the write-ahead log included.
    const source = new DatabaseSync(file, { readOnly: true });
    try {
      source.exec("PRAGMA busy_timeout = 5000");
      source.prepare("VACUUM INTO ?").run(partial);
    } finally {
      source.close();
    }
    eraseCheckedTexts(partial);

    const written = openSync(/*turbopackIgnore: true*/ partial, "r+");
    try {
      fsyncSync(written);
    } finally {
      closeSync(written);
    }
    renameSync(/*turbopackIgnore: true*/ partial, target);
  } catch (error) {
    if (createdPartial) removeBackup(partial);
    throw new DatabaseBackupError(error);
  }
  removeOldBackups(dir, prefix, target);
  return target;
}

// Runs only after a successful embedded database open. A failed migration or
// open must leave its pre-update rollback copy in place.
export function expireOldBackups(file: string): void {
  const dir = path.dirname(file);
  const prefix = backupPrefix(file);
  const expiredBefore = Date.now() - BACKUP_MAX_AGE_MS;
  for (const { copy, modifiedAt } of automaticBackups(dir, prefix)) {
    if (modifiedAt < expiredBefore) removeBackup(copy);
  }
}

function backupPrefix(file: string): string {
  return `${path.basename(file, path.extname(file))}-before-`;
}

function automaticBackups(dir: string, prefix: string, suffix = ".db"): Array<{ copy: string; modifiedAt: number }> {
  let names: string[];
  try {
    names = readdirSync(/*turbopackIgnore: true*/ dir);
  } catch {
    return [];
  }
  const copies: Array<{ copy: string; modifiedAt: number }> = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
    if (!BACKUP_ID.test(name.slice(prefix.length, -suffix.length))) continue;
    const copy = path.join(dir, name);
    try {
      const info = lstatSync(/*turbopackIgnore: true*/ copy);
      if (info.isFile()) copies.push({ copy, modifiedAt: info.mtimeMs });
    } catch {
      // A file may disappear or become unreadable while the folder is scanned.
    }
  }
  return copies;
}

function removeOldBackups(dir: string, prefix: string, newest: string): void {
  const older = automaticBackups(dir, prefix)
    .filter(({ copy }) => copy !== newest)
    .sort((left, right) => right.modifiedAt - left.modifiedAt);
  for (const { copy } of older.slice(KEPT_BACKUPS - 1)) removeBackup(copy);
}

function removeBackup(copy: string): void {
  try {
    rmSync(/*turbopackIgnore: true*/ copy, { force: true });
  } catch {
    // Cleanup cannot make an update or a normal startup fail.
  }
}
