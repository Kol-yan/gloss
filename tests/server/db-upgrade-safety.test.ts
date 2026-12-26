import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultMigrationsDir, migrate, NewerDatabaseError, openDatabase } from "@/server/db";

let dir: string;
let file: string;
let migrations: string;
const connections: DatabaseSync[] = [];
const baseFiles = () => readdirSync(defaultMigrationsDir()).filter((name) => name.endsWith(".sql")).sort();
const migrationNames = (db: DatabaseSync) => db.prepare("SELECT name FROM schema_migrations ORDER BY name").all().map((row) => String(row.name));
const childFile = fileURLToPath(new URL("./helpers/db-upgrade-child.ts", import.meta.url));
const setting = { key: "upgrade-recovery-marker", value: "present before upgrade" };

const track = (db: DatabaseSync) => {
  connections.push(db);
  return db;
};

function addMigration(name: string, sql: string): string {
  const target = path.join(migrations, name);
  writeFileSync(target, sql);
  return target;
}

function seed(): string[] {
  const db = track(openDatabase(file, { migrationsDir: migrations }));
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(setting.key, setting.value);
  const applied = migrationNames(db);
  db.close();
  return applied;
}

function child(mode: string, marker: string): {
  process: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stderr: () => string;
  timedOut: () => boolean;
} {
  const process = spawn(globalThis.process.execPath, ["--import", "tsx", childFile, mode, file, migrations, marker], {
    cwd: globalThis.process.cwd(),
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  let timedOut = false;
  process.stderr?.setEncoding("utf8");
  process.stderr?.on("data", (chunk: string) => { stderr += chunk; });
  const watchdog = setTimeout(() => {
    timedOut = true;
    process.kill("SIGKILL");
  }, 15_000);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    process.once("error", (error) => {
      clearTimeout(watchdog);
      reject(error);
    });
    process.once("exit", (code, signal) => {
      clearTimeout(watchdog);
      resolve({ code, signal });
    });
  });
  return { process, exited, stderr: () => stderr, timedOut: () => timedOut };
}

async function waitForMarker(
  marker: string,
  childProcess: ChildProcess,
  exited: Promise<unknown>,
  stderr: () => string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!existsSync(marker)) {
    if (childProcess.exitCode !== null || childProcess.signalCode !== null) {
      await exited;
      throw new Error(`Migration child exited before creating ${path.basename(marker)}: ${stderr()}`);
    }
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path.basename(marker)}: ${stderr()}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function stopChild(childProcess: ChildProcess, exited: Promise<unknown>): Promise<void> {
  if (childProcess.exitCode === null && childProcess.signalCode === null) childProcess.kill("SIGKILL");
  await exited;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "gloss-upgrade-safety-"));
  file = path.join(dir, "glossy.db");
  migrations = path.join(dir, "migrations");
  mkdirSync(migrations);
  for (const name of baseFiles()) copyFileSync(path.join(defaultMigrationsDir(), name), path.join(migrations, name));
  connections.length = 0;
});

afterEach(() => {
  for (const db of connections) if (db.isOpen) db.close();
  connections.length = 0;
  rmSync(dir, { recursive: true, force: true });
});

describe("interrupted and resource-constrained upgrades", () => {
  it("recovers after a child is killed inside a migration transaction and retries", async () => {
    const oldVersions = seed();
    const oldMigrations = path.join(dir, "previous-migrations");
    mkdirSync(oldMigrations);
    for (const name of baseFiles()) copyFileSync(path.join(migrations, name), path.join(oldMigrations, name));
    const migrationFile = addMigration("9000_interrupted.sql", [
      "UPDATE settings SET value = 'uncommitted migration update' WHERE key = 'upgrade-recovery-marker';",
      "CREATE TABLE interrupted_before (value BLOB NOT NULL);",
      "WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM rows WHERE n < 100)",
      "INSERT INTO interrupted_before SELECT randomblob(4096) FROM rows;",
      "SELECT migration_checkpoint();",
      "CREATE TABLE interrupted_after (value TEXT NOT NULL);",
    ].join("\n"));
    const marker = path.join(dir, "migration-entered");
    const worker = child("pause-migration", marker);
    try {
      await waitForMarker(marker, worker.process, worker.exited, worker.stderr);
      expect(worker.timedOut()).toBe(false);
      expect(readFileSync(`${file}-wal`).byteLength).toBeGreaterThan(32);
      expect(worker.process.kill("SIGKILL")).toBe(true);
      expect(await worker.exited).toMatchObject({ code: null, signal: "SIGKILL" });
    } finally {
      await stopChild(worker.process, worker.exited);
    }

    const previous = track(openDatabase(file, { migrationsDir: oldMigrations }));
    expect(migrationNames(previous)).toEqual(oldVersions);
    expect(previous.prepare("SELECT value FROM settings WHERE key = ?").get(setting.key)).toEqual({ value: setting.value });
    expect(previous.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'interrupted_%'").all()).toEqual([]);
    expect(previous.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    previous.close();

    writeFileSync(migrationFile, "CREATE TABLE interrupted_after (value TEXT NOT NULL); INSERT INTO interrupted_after VALUES ('retried');");
    const retried = track(openDatabase(file, { migrationsDir: migrations }));
    expect(migrationNames(retried)).toEqual([...oldVersions, "9000_interrupted.sql"]);
    expect(retried.prepare("SELECT value FROM settings WHERE key = ?").get(setting.key)).toEqual({ value: setting.value });
    expect(retried.prepare("SELECT value FROM interrupted_after").get()).toEqual({ value: "retried" });
    expect(retried.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  }, 20_000);

  it("waits for a second process lock to release, then opens and retries the migration", async () => {
    const oldVersions = seed();
    addMigration("9001_after_lock.sql", "CREATE TABLE after_lock (value TEXT NOT NULL); INSERT INTO after_lock VALUES ('opened');");
    const holder = track(new DatabaseSync(file));
    holder.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE");
    const marker = path.join(dir, "second-writer-observed-lock");
    const worker = child("open-after-lock", marker);
    try {
      await waitForMarker(marker, worker.process, worker.exited, worker.stderr);
      expect(worker.timedOut()).toBe(false);
      expect(migrationNames(holder)).toEqual(oldVersions);
      expect(holder.prepare("SELECT value FROM settings WHERE key = ?").get(setting.key)).toEqual({ value: setting.value });
      holder.exec("ROLLBACK");
      expect(await worker.exited).toEqual({ code: 0, signal: null });
      expect(readFileSync(`${marker}.opened`, "utf8")).toBe("opened");
    } finally {
      if (holder.isTransaction) holder.exec("ROLLBACK");
      await stopChild(worker.process, worker.exited);
    }

    const reopened = track(openDatabase(file, { migrationsDir: migrations }));
    expect(migrationNames(reopened)).toEqual([...oldVersions, "9001_after_lock.sql"]);
    expect(reopened.prepare("SELECT value FROM settings WHERE key = ?").get(setting.key)).toEqual({ value: setting.value });
    expect(reopened.prepare("SELECT value FROM after_lock").get()).toEqual({ value: "opened" });
  }, 20_000);

  it("keeps the original SQLITE_FULL migration error and leaves a retryable database", () => {
    const oldVersions = seed();
    addMigration("9002_full.sql", [
      "CREATE TABLE full_payload (value BLOB NOT NULL);",
      "WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM rows WHERE n < 100)",
      "INSERT INTO full_payload SELECT randomblob(4096) FROM rows;",
    ].join("\n"));
    const db = track(new DatabaseSync(file));
    const pages = Number(db.prepare("PRAGMA page_count").get()?.page_count);
    db.exec(`PRAGMA max_page_count = ${pages + 1}`);

    let failure: unknown;
    try {
      migrate(db, migrations);
    } catch (error) {
      failure = error;
    }
    expect((failure as { errcode?: number } | undefined)?.errcode).toBe(13);
    expect(db.isTransaction).toBe(false);
    expect(migrationNames(db)).toEqual(oldVersions);
    expect(db.prepare("SELECT value FROM settings WHERE key = ?").get(setting.key)).toEqual({ value: setting.value });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'full_payload'").all()).toEqual([]);
    db.close();

    // A new connection has no test page limit, like an app restarted after
    // space is freed. Retry the same migration file.
    const retried = track(openDatabase(file, { migrationsDir: migrations }));
    expect(migrationNames(retried)).toEqual([...oldVersions, "9002_full.sql"]);
    expect(retried.prepare("SELECT count(*) AS count, sum(length(value)) AS size FROM full_payload").get())
      .toEqual({ count: 100, size: 409_600 });
    expect(retried.prepare("SELECT value FROM settings WHERE key = ?").get(setting.key)).toEqual({ value: setting.value });
  });
});

describe("newer database refusal with a live WAL", () => {
  it("reads a newer version from the WAL and leaves the database and pending migration untouched", () => {
    seed();
    addMigration("9003_known_pending.sql", "CREATE TABLE known_pending (value TEXT);");
    const writer = track(new DatabaseSync(file));
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
    writer.prepare("UPDATE settings SET value = 'stored only in wal' WHERE key = ?").run(setting.key);
    writer.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES ('9004_future.sql', '2026-12-26T00:00:00.000Z')").run();
    const walFile = `${file}-wal`;
    expect(readFileSync(walFile).byteLength).toBeGreaterThan(32);
    const beforeMain = readFileSync(file);
    const beforeWal = readFileSync(walFile);

    expect(() => openDatabase(file, { migrationsDir: migrations })).toThrow(NewerDatabaseError);
    expect(readFileSync(file).equals(beforeMain)).toBe(true);
    expect(readFileSync(walFile).equals(beforeWal)).toBe(true);
    expect(writer.prepare("SELECT value FROM settings WHERE key = ?").get(setting.key)).toEqual({ value: "stored only in wal" });
    expect(writer.prepare("SELECT name FROM sqlite_master WHERE name = 'known_pending'").all()).toEqual([]);
  });
});
