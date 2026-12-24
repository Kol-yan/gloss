import { chmodSync, closeSync, fsyncSync, openSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { eraseCheckedTexts } from "../privacy/erase-copy";

export const KEPT_BACKUPS = 3;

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
  const prefix = `${path.basename(file, path.extname(file))}-before-`;
  const target = path.join(dir, `${prefix}${version}-${lastMigration.split("_")[0]}.db`);
  const partial = `${target}.partial`;
  try {
    // The copy can never be read by more people than the database itself.
    const mode = statSync(/*turbopackIgnore: true*/ file).mode & 0o600;
    // A copy cut short by a crash may still hold text the next step erases.
    for (const name of readdirSync(/*turbopackIgnore: true*/ dir)) {
      if (name.startsWith(prefix) && name.endsWith(".partial")) rmSync(/*turbopackIgnore: true*/ path.join(dir, name));
    }
    closeSync(openSync(/*turbopackIgnore: true*/ partial, "wx", mode));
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
    rmSync(/*turbopackIgnore: true*/ partial, { force: true });
    throw new DatabaseBackupError(error);
  }
  removeOldBackups(dir, prefix, target);
  return target;
}

function removeOldBackups(dir: string, prefix: string, newest: string): void {
  try {
    const older = readdirSync(/*turbopackIgnore: true*/ dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith(".db"))
      .map((name) => path.join(dir, name))
      .filter((copy) => copy !== newest)
      .map((copy) => ({ copy, at: statSync(/*turbopackIgnore: true*/ copy).mtimeMs }))
      .sort((left, right) => right.at - left.at);
    for (const { copy } of older.slice(KEPT_BACKUPS - 1)) rmSync(/*turbopackIgnore: true*/ copy, { force: true });
  } catch {
    // An extra old copy is no reason to stop the update.
  }
}
