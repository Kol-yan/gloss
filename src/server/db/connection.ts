import { mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getConfig, isEmbeddedLocalModeActive } from "../config";
import { SERVER_VERSION } from "../version";
import { backUpDatabase, expireOldBackups } from "./backup";
import { migrate, refuseNewerDatabase } from "./migrate";
import { runImmediate } from "./transaction";

export interface OpenOptions {
  migrationsDir?: string;
  // Copy an existing database before new migrations change it, and put this
  // version in the name of the copy.
  backupVersion?: string;
}

// Opens a connection with the standard pragmas and applies pending migrations.
// This is also the way tests open a fresh database at a temporary path.
export function openDatabase(filePath: string, { migrationsDir, backupVersion }: OpenOptions = {}): DatabaseSync {
  const isMemory = filePath === ":memory:";
  // The path is operator configuration read at run time, not an app asset:
  // keep the bundler from tracing the whole project for it.
  const resolved = isMemory
    ? filePath
    : path.resolve(/*turbopackIgnore: true*/ process.cwd(), filePath);
  if (!isMemory) mkdirSync(/*turbopackIgnore: true*/ path.dirname(resolved), { recursive: true });

  // Several processes may open a fresh file at once (the first one switches
  // it to WAL). SQLite reports "database is locked" for that race without
  // consulting busy_timeout, so the whole open is retried.
  return retryWhileLocked(() => {
    if (!isMemory) refuseNewerFile(resolved, migrationsDir);
    const db = new DatabaseSync(resolved);
    try {
      // busy_timeout first: the later statements may have to wait for another
      // process holding the write lock.
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA foreign_keys = ON");
      // W3 step 0: zero deleted and overwritten page content so erased
      // learner text does not linger in free pages. Old journal images leave
      // the file only through the truncating checkpoint in text-storage.ts.
      db.exec("PRAGMA secure_delete = ON");
      migrate(db, migrationsDir, {
        beforeUpdate: isMemory || backupVersion === undefined
          ? undefined
          : (lastApplied) => backUpDatabase(resolved, backupVersion, lastApplied),
      });
      if (!isMemory && backupVersion !== undefined) expireOldBackups(resolved);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  });
}

// Looks through a read-only connection, because closing a writable one folds
// the write-ahead log into a file this version must not touch.
function refuseNewerFile(resolved: string, migrationsDir?: string): void {
  if (!statSync(/*turbopackIgnore: true*/ resolved, { throwIfNoEntry: false })?.size) return;
  const db = new DatabaseSync(resolved, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    refuseNewerDatabase(db, migrationsDir);
  } finally {
    db.close();
  }
}

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

function retryWhileLocked<T>(fn: () => T, attempts = 100): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return fn();
    } catch (error) {
      const code = (error as { errcode?: number }).errcode;
      if ((code !== SQLITE_BUSY && code !== SQLITE_LOCKED) || attempt >= attempts) throw error;
      // Opening happens once per process, so a short blocking wait is fine.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

// One connection per server process. Kept on globalThis so dev-mode module
// reloads do not leak connections. Never called at import time: the database
// is opened by the first request that needs it.
const globalForDb = globalThis as typeof globalThis & { __glossyDb?: DatabaseSync };

export function getDb(): DatabaseSync {
  if (!globalForDb.__glossyDb) {
    const config = getConfig();
    // Inside the Mac app nobody else backs the database up before an update;
    // the operator of a server does (see SELF_HOSTING.md).
    globalForDb.__glossyDb = openDatabase(config.databasePath,
      isEmbeddedLocalModeActive(config) ? { backupVersion: SERVER_VERSION } : {});
  }
  return globalForDb.__glossyDb;
}

export function closeDb(): void {
  globalForDb.__glossyDb?.close();
  globalForDb.__glossyDb = undefined;
}

// `BEGIN IMMEDIATE` helper bound to the process singleton by default; see
// runImmediate for the semantics.
export function immediate<T>(fn: (db: DatabaseSync) => T, db: DatabaseSync = getDb()): T {
  return runImmediate(db, fn);
}
