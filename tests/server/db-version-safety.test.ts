import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, chmodSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backUpDatabase, DatabaseBackupError, KEPT_BACKUPS } from "@/server/db/backup";
import { closeDb, defaultMigrationsDir, getDb, migrate, NewerDatabaseError, openDatabase } from "@/server/db";
import { recordMistake, listGrammarPoints } from "@/server/grammar/mistakes";
import { rewriteForSession } from "@/server/grammar/rewrite";
import { SERVER_VERSION } from "@/server/version";
import { insertLearner } from "./helpers/db";

// Real database files on disk: what an update meets on a person's computer.
let dir: string;
let file: string;
let migrations: string;
let open: DatabaseSync[] = [];

const track = (db: DatabaseSync) => { open.push(db); return db; };
const backups = () => readdirSync(dir).filter((name) => name.startsWith("glossy-before-")).sort();
// The newest migration of this build, so that adding one does not break these tests.
const latest = () => readdirSync(path.resolve("db/migrations")).filter((name) => name.endsWith(".sql")).sort().at(-1)!;
const names = (db: DatabaseSync) => db.prepare("SELECT name FROM schema_migrations ORDER BY name").all().map((row) => String(row.name));
const addMigration = (name: string, sql: string) => writeFileSync(path.join(migrations, name), sql);
const NOW = "2026-12-22T10:00:00.000Z";
const TYPED = "Private typed sentence marker";

// A database as the current release leaves it, with a learner's data in it.
function seed(): string {
  const db = openDatabase(file, { migrationsDir: migrations });
  const learner = insertLearner(db);
  const run = (sql: string, ...values: string[]) => db.prepare(sql).run(...values);
  run(`INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
       VALUES ('c1', ?, 'r1', 'hash-of-text', 9, 'p', 'm', 'ok', ?)`, learner, NOW);
  run(`INSERT INTO suggestions (id, learner_id, check_run_id, "start", "end", original, replacement, category, reason)
       VALUES ('s1', ?, 'c1', 0, 4, ?, 'x', 'error', 'why')`, learner, TYPED);
  run(`INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, created_at)
       VALUES ('w1', ?, 's1', 'break the ice', 'start talking', 'new', ?)`, learner, NOW);
  run(`INSERT INTO word_progress (expression_id, learner_id, text, normalized, source, status, answers, created_at, updated_at)
       VALUES ('w1', ?, 'break the ice', 'break the ice', 'saved', 'learning', 4, ?, ?)
       ON CONFLICT (expression_id) DO UPDATE SET answers = 4`, learner, NOW, NOW);
  run(`INSERT INTO word_practice_events (id, learner_id, expression_id, rung, productive, correct, used_hint, created_at)
       VALUES ('p1', ?, 'w1', 2, 1, 1, 0, ?)`, learner, NOW);
  run(`INSERT INTO learner_model_preferences (learner_id, preferences_json, updated_at)
       VALUES (?, '{"writing":"kept"}', ?)`, learner, NOW);
  run(`INSERT INTO learner_provider_keys (learner_id, provider, sealed, address, added_at)
       VALUES (?, 'custom', 'sealed-provider-key', 'https://models.example', ?)`, learner, NOW);
  db.close();
  return learner;
}

function expectLearnerData(db: DatabaseSync) {
  expect(db.prepare("SELECT text, meaning FROM expressions").all()).toEqual([{ text: "break the ice", meaning: "start talking" }]);
  expect(db.prepare("SELECT answers FROM word_progress").all()).toEqual([{ answers: 4 }]);
  expect(db.prepare("SELECT expression_id, rung, correct FROM word_practice_events").all()).toEqual([{ expression_id: "w1", rung: 2, correct: 1 }]);
  expect(db.prepare("SELECT address FROM learner_provider_keys").all()).toEqual([{ address: "https://models.example" }]);
  expect(db.prepare("SELECT preferences_json FROM learner_model_preferences").get()).toEqual({ preferences_json: '{"writing":"kept"}' });
}

const openEmbedded = (version = "9.9.9-alpha.1") => track(openDatabase(file, { migrationsDir: migrations, backupVersion: version }));

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "glossy-version-"));
  file = path.join(dir, "glossy.db");
  migrations = path.join(dir, "migrations");
  mkdirSync(migrations);
  for (const name of readdirSync(defaultMigrationsDir())) copyFileSync(path.join(defaultMigrationsDir(), name), path.join(migrations, name));
});

afterEach(() => {
  for (const db of open) if (db.isOpen) db.close();
  open = [];
  closeDb();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("a database from a newer version", () => {
  it("is refused and left exactly as it was", () => {
    seed();
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE from_the_future (id TEXT)");
    db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES ('9001_future.sql', ?)").run(NOW);
    db.close();
    // An older migration this build still has to apply must not run either.
    addMigration("0900_next.sql", "CREATE TABLE next_feature (id TEXT);");
    const before = readFileSync(file);

    expect(() => openEmbedded()).toThrow(NewerDatabaseError);
    expect(() => openEmbedded()).toThrow(/newer version of gloss/);

    expect(readFileSync(file).equals(before)).toBe(true);
    expect(backups()).toEqual([]);
  });

  it("is refused by migrate itself on an open connection", () => {
    seed();
    const db = track(new DatabaseSync(file));
    db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES ('9001_future.sql', ?)").run(NOW);
    addMigration("0900_next.sql", "CREATE TABLE next_feature (id TEXT);");
    expect(() => migrate(db, migrations)).toThrow(NewerDatabaseError);
    expect(names(db)).not.toContain("0900_next.sql");
  });
});

describe("an update of an existing database", () => {
  it("keeps words, practice history and settings, and copies the database first", () => {
    seed();
    chmodSync(file, 0o600);
    addMigration("0900_next.sql", "ALTER TABLE expressions ADD COLUMN note TEXT;");
    writeFileSync(path.join(dir, "glossy-before-8.0.0-0042.db.partial"), "cut short by a crash");

    const db = openEmbedded();
    expect(names(db)).toContain("0900_next.sql");
    expectLearnerData(db);

    expect(backups()).toEqual([`glossy-before-9.9.9-alpha.1-${latest().slice(0, 4)}.db`]);
    const copyPath = path.join(dir, backups()[0]);
    expect(statSync(copyPath).mode & 0o777).toBe(0o600);
    const copy = track(new DatabaseSync(copyPath));
    expect(names(copy)).not.toContain("0900_next.sql");
    expect(copy.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expectLearnerData(copy);
  });

  it("copies what is still only in the write-ahead log", () => {
    seed();
    addMigration("0900_next.sql", "CREATE TABLE next_feature (id TEXT);");
    // An open reader keeps the log from being folded into the main file.
    const writer = track(new DatabaseSync(file));
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    writer.exec("UPDATE expressions SET meaning = 'only in the log'");
    expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);

    openEmbedded();
    const copy = track(new DatabaseSync(path.join(dir, backups()[0])));
    expect(copy.prepare("SELECT meaning FROM expressions").get()).toEqual({ meaning: "only in the log" });
  });

  it("leaves checked text and provider keys out of the copy", () => {
    seed();
    expect(readFileSync(file).includes(TYPED)).toBe(true);
    addMigration("0900_next.sql", "CREATE TABLE next_feature (id TEXT);");
    openEmbedded();
    const bytes = readFileSync(path.join(dir, backups()[0]));
    expect(bytes.includes(TYPED)).toBe(false);
    expect(bytes.includes("hash-of-text")).toBe(false);
    expect(bytes.includes("sealed-provider-key")).toBe(false);
    expect(bytes.includes("break the ice")).toBe(true);
  });

  it("leaves the sentences of accepted corrections out of the copy and keeps the grammar rule", () => {
    const id = seed();
    const learner = { id, displayName: "Test", quotaProfile: "local", fundingSource: "hosted" } as const;
    const sentence = "Zanzibar marker: I goed home.";
    const source = openDatabase(file, { migrationsDir: migrations });
    for (const suggestionId of ["m1", "m2", "m3"]) {
      recordMistake(learner, {
        suggestionId, original: "goed", replacement: "went", reason: "Use the past tense.",
        context: sentence, spanStart: sentence.indexOf("goed"),
      }, { db: source, now: new Date(NOW) });
    }
    source.prepare(`INSERT INTO practice_sessions (id, learner_id, request_id, status, requested_size, total, created_at)
      VALUES ('ps1', ?, 'pr1', 'ready', 1, 1, ?)`).run(id, NOW);
    expect(rewriteForSession(learner, "ps1", { db: source, now: new Date(NOW) })?.sentence).toBe(sentence);
    const points = listGrammarPoints(learner, { db: source });
    expect(points).toHaveLength(1);
    source.close();
    expect(readFileSync(file).includes("Zanzibar marker")).toBe(true);

    addMigration("0900_next.sql", "CREATE TABLE next_feature (id TEXT);");
    openEmbedded();
    const copyPath = path.join(dir, backups()[0]);
    expect(readFileSync(copyPath).includes("Zanzibar marker")).toBe(false);
    // The restored copy still works: the rule and its progress are there.
    const copy = track(openDatabase(copyPath, { migrationsDir: migrations }));
    expect(listGrammarPoints(learner, { db: copy })).toEqual(points);
    expect(rewriteForSession(learner, "ps1", { db: copy, now: new Date(NOW) })).toBeNull();
    expect(copy.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("makes no copy for a new database, without new migrations, or outside the Mac app", () => {
    openEmbedded().close();
    openEmbedded().close();
    expect(backups()).toEqual([]);
    addMigration("0900_next.sql", "CREATE TABLE next_feature (id TEXT);");
    track(openDatabase(file, { migrationsDir: migrations }));
    expect(backups()).toEqual([]);
  });

  it("expires an old automatic copy after a successful no-op embedded open", () => {
    seed();
    const expired = path.join(dir, "glossy-before-8.0.0-0042.db");
    writeFileSync(expired, "old automatic copy");
    const old = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    utimesSync(expired, old, old);

    openEmbedded().close();

    expect(existsSync(expired)).toBe(false);
  });

  it("keeps an automatic copy just inside the seven-day age limit", () => {
    seed();
    const recent = path.join(dir, "glossy-before-8.0.0-0042.db");
    writeFileSync(recent, "recent automatic copy");
    const insideLimit = (Date.now() - 7 * 24 * 60 * 60 * 1000 + 60_000) / 1000;
    utimesSync(recent, insideLimit, insideLimit);

    openEmbedded().close();

    expect(existsSync(recent)).toBe(true);
  });

  it("expires only regular automatic copies for this database", () => {
    seed();
    const old = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    const expired = path.join(dir, "glossy-before-8.0.0-0042.db");
    const wrongName = path.join(dir, "glossy-before-manual-0042.db");
    const wrongDatabase = path.join(dir, "other-before-8.0.0-0042.db");
    const directory = path.join(dir, "glossy-before-8.0.0-0043.db");
    const symlinkTarget = path.join(dir, "manual-target.db");
    const symlink = path.join(dir, "glossy-before-8.0.0-0044.db");
    writeFileSync(expired, "expired automatic copy");
    writeFileSync(wrongName, "manual file");
    writeFileSync(wrongDatabase, "copy for another database");
    mkdirSync(directory);
    writeFileSync(symlinkTarget, "manual target");
    symlinkSync(symlinkTarget, symlink);
    for (const target of [expired, wrongName, wrongDatabase, directory, symlinkTarget]) {
      utimesSync(target, old, old);
    }

    openEmbedded().close();

    expect(existsSync(expired)).toBe(false);
    expect(existsSync(wrongName)).toBe(true);
    expect(existsSync(wrongDatabase)).toBe(true);
    expect(lstatSync(directory).isDirectory()).toBe(true);
    expect(lstatSync(symlink).isSymbolicLink()).toBe(true);
    expect(existsSync(symlinkTarget)).toBe(true);
  });

  it("does not expire old copies on a hosted database open", () => {
    seed();
    const oldCopy = path.join(dir, "glossy-before-8.0.0-0042.db");
    writeFileSync(oldCopy, "old automatic copy");
    const old = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    utimesSync(oldCopy, old, old);

    track(openDatabase(file, { migrationsDir: migrations })).close();

    expect(existsSync(oldCopy)).toBe(true);
  });

  it("does not expire old copies when an embedded migration fails", () => {
    seed();
    const oldCopy = path.join(dir, "glossy-before-8.0.0-0042.db");
    writeFileSync(oldCopy, "old automatic copy");
    const old = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    utimesSync(oldCopy, old, old);
    addMigration("0900_broken.sql", "CREATE TABLE next_feature (id TEXT); SELECT * FROM missing_table;");

    expect(() => openEmbedded()).toThrow(/missing_table/);

    expect(existsSync(oldCopy)).toBe(true);
    expect(backups()).toHaveLength(2);
  });

  it("keeps the last three copies and touches no other file", () => {
    seed();
    writeFileSync(path.join(dir, "glossy-mine.db"), "mine");
    for (let step = 0; step < KEPT_BACKUPS + 2; step += 1) {
      addMigration(`090${step}_next.sql`, `CREATE TABLE next_${step} (id TEXT);`);
      openEmbedded(`1.${step}.0`).close();
      const made = backups().find((name) => name.includes(`-1.${step}.0-`))!;
      const recent = (Date.now() - (KEPT_BACKUPS + 2 - step) * 60 * 1000) / 1000;
      utimesSync(path.join(dir, made), recent, recent);
    }
    expect(backups()).toEqual(["glossy-before-1.2.0-0901.db", "glossy-before-1.3.0-0902.db", "glossy-before-1.4.0-0903.db"]);
    expect(existsSync(path.join(dir, "glossy-mine.db"))).toBe(true);
  });

  it("does not migrate when the copy cannot be made", () => {
    seed();
    addMigration("0900_next.sql", "CREATE TABLE next_feature (id TEXT);");
    // A folder in the way of the copy's name stands in for a full disk.
    mkdirSync(path.join(dir, `glossy-before-9.9.9-alpha.1-${latest().slice(0, 4)}.db`));
    expect(() => openEmbedded()).toThrow(DatabaseBackupError);
    const db = track(new DatabaseSync(file));
    expect(names(db)).not.toContain("0900_next.sql");
    expectLearnerData(db);
    expect(readdirSync(dir).filter((name) => name.includes("partial"))).toEqual([]);
  });

  it("reports a missing source as a failed copy", () => {
    expect(() => backUpDatabase(path.join(dir, "absent.db"), "1.0.0", "0001_init.sql")).toThrow(DatabaseBackupError);
  });

  it("reports a backup failure and leaves a directory at the draft path alone", () => {
    seed();
    addMigration("0900_next.sql", "CREATE TABLE next_feature (id TEXT);");
    const occupied = path.join(dir, `glossy-before-9.9.9-alpha.1-${latest().slice(0, 4)}.db.partial`);
    mkdirSync(occupied);
    const marker = path.join(occupied, "marker");
    writeFileSync(marker, "keep");

    expect(() => openEmbedded()).toThrow(DatabaseBackupError);
    expect(readFileSync(marker, "utf8")).toBe("keep");
    const db = track(new DatabaseSync(file));
    expect(names(db)).not.toContain("0900_next.sql");
    expectLearnerData(db);
  });
});

describe("an update that fails half way", () => {
  it("leaves a database that the previous version still opens", () => {
    seed();
    const previous = path.join(dir, "previous");
    mkdirSync(previous);
    for (const name of readdirSync(migrations)) copyFileSync(path.join(migrations, name), path.join(previous, name));
    addMigration("0900_fine.sql", "ALTER TABLE expressions ADD COLUMN note TEXT; UPDATE expressions SET meaning = 'changed';");
    addMigration("0901_off.sql", "-- migrate:foreign-keys-off\nCREATE TABLE half_way (id TEXT);");
    addMigration("0902_broken.sql", "DELETE FROM expressions; INSERT INTO missing_table VALUES (1);");

    expect(() => openEmbedded()).toThrow(/missing_table/);
    // A retry meets the same state and does not pile up copies.
    expect(() => openEmbedded()).toThrow(/missing_table/);
    expect(backups()).toHaveLength(1);

    const db = track(openDatabase(file, { migrationsDir: previous }));
    expect(names(db).at(-1)).toBe(latest());
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expectLearnerData(db);
  });
});

describe("getDb", () => {
  it("names the copy after this server's version, only inside the Mac app", () => {
    const older = path.join(dir, "older");
    mkdirSync(older);
    for (const name of readdirSync(migrations).filter((name) => name < "0043")) copyFileSync(path.join(migrations, name), path.join(older, name));
    openDatabase(file, { migrationsDir: older }).close();
    vi.stubEnv("GLOSSY_DATABASE_PATH", file);
    vi.stubEnv("GLOSSY_PUBLIC_URL", "http://127.0.0.1:43180");
    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
    getDb();
    expect(backups()).toEqual([`glossy-before-${SERVER_VERSION}-0042.db`]);
  });
});
