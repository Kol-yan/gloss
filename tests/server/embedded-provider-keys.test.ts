import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { openDatabase } from "@/server/db";
import { migrate } from "@/server/db/migrate";
import {
  completeLegacyProviderKeyMigration, listStoredKeys, readLegacyProviderKeys, readProviderKey,
  removeProviderKey, replaceEmbeddedProviderKeys, saveProviderKey,
} from "@/server/models/key-store";
import { handleAddKey } from "@/server/models/screen-handlers";
import type { ProviderKeyCredential } from "@/server/models/key-store";
import { createTempDb, type TempDb } from "./helpers/db";

const KEY = `test-only-${"k".repeat(24)}`;
const SECRET = Buffer.alloc(32, 7);

afterEach(() => vi.unstubAllEnvs());

function put(body: unknown): Request {
  return new Request("http://127.0.0.1:43180/api/ai-settings/keys/groq", {
    method: "PUT", body: JSON.stringify(body),
  });
}

function createLegacySchemaDb(): TempDb {
  const dir = mkdtempSync(path.join(tmpdir(), "glossy-test-"));
  const file = path.join(dir, "test.db");
  const oldMigrationsDir = mkdtempSync(path.join(tmpdir(), "glossy-migrations-"));
  const migrationsDir = path.resolve(process.cwd(), "db/migrations");
  let db: DatabaseSync | undefined;

  try {
    for (const migration of readdirSync(migrationsDir).filter((name) => name.endsWith(".sql"))) {
      const version = Number.parseInt(migration, 10);
      if (version < 34) symlinkSync(path.join(migrationsDir, migration), path.join(oldMigrationsDir, migration));
    }

    db = new DatabaseSync(file);
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON");
    migrate(db, oldMigrationsDir);
    let activeDb = db;
    return {
      dir,
      path: file,
      get db() { return activeDb; },
      set db(next: DatabaseSync) { activeDb = next; },
      cleanup() {
        try { activeDb.close(); } catch { /* already closed */ }
        rmSync(dir, { recursive: true, force: true });
        rmSync(oldMigrationsDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    try { db?.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
    rmSync(oldMigrationsDir, { recursive: true, force: true });
    throw error;
  }
}

function databaseContainsCiphertext(databasePath: string, ciphertext: string): boolean {
  const needle = Buffer.from(ciphertext, "utf8");
  return [databasePath, `${databasePath}-wal`].some((file) =>
    existsSync(file) && readFileSync(file).includes(needle));
}

describe("embedded provider key storage", () => {
  it("returns validated keys to the native channel without writing them to SQLite or a file", async () => {
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db }).learner;
    try {
      const response = await handleAddKey(put({ key: KEY }), learner, "groq", {
        db: temp.db, secret: SECRET, embeddedLocalMode: true,
      });
      const result = await response.json() as { ok: boolean; storedKey?: { provider: string } };
      expect(result).toMatchObject({ ok: true, storedKey: { provider: "groq" } });
      expect(readProviderKey(learner.id, "groq", { db: temp.db, embeddedLocalMode: true })).toBeNull();
      expect(temp.db.prepare("SELECT * FROM learner_provider_keys").all()).toEqual([]);
      expect(existsSync(path.join(temp.dir, ".key-store-secret"))).toBe(false);

      const credential: ProviderKeyCredential = {
        ...(result.storedKey as { provider: string }), key: KEY, label: null, address: null, models: [],
        addedAt: "2026-11-21T12:00:00.000Z",
      };
      replaceEmbeddedProviderKeys(learner.id, [credential], { db: temp.db, embeddedLocalMode: true });
      expect(readProviderKey(learner.id, "groq", { db: temp.db, embeddedLocalMode: true })).toBe(KEY);
      expect(listStoredKeys(learner.id, { db: temp.db })).toMatchObject([{ provider: "groq" }]);
      const row = temp.db.prepare("SELECT sealed, label, address, models FROM learner_provider_keys WHERE learner_id = ?")
        .get(learner.id);
      expect(row).toEqual({ sealed: null, label: null, address: null, models: null });
      expect(JSON.stringify(row)).not.toContain(KEY);
      for (const file of readdirSync(temp.dir)) {
        expect(readFileSync(path.join(temp.dir, file)).includes(Buffer.from(KEY))).toBe(false);
      }
    } finally { temp.cleanup(); }
  });

  it("keeps hosted web key storage sealed and returns the existing response shape", async () => {
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "false");
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db }).learner;
    const logs = vi.spyOn(console, "log");
    try {
      const response = await handleAddKey(put({ key: KEY }), learner, "groq", { db: temp.db, secret: SECRET });
      expect(await response.json()).toEqual({ ok: true });
      expect(readProviderKey(learner.id, "groq", { db: temp.db, secret: SECRET })).toBe(KEY);
      const row = temp.db.prepare("SELECT sealed FROM learner_provider_keys WHERE learner_id = ?").get(learner.id);
      expect(typeof row?.sealed).toBe("string");
      expect(String(row?.sealed)).not.toContain(KEY);
      expect(JSON.stringify(logs.mock.calls)).not.toContain(KEY);
    } finally { logs.mockRestore(); temp.cleanup(); }
  });

  it("scrubs old-schema ciphertext only after Keychain acknowledgement succeeds", () => {
    const temp = createLegacySchemaDb();
    const learner = createByokSession({ db: temp.db }).learner;
    const secretFile = path.join(temp.dir, ".key-store-secret");
    const legacyMaterial = "test-only-secret-file-material-not-a-key";
    writeFileSync(secretFile, legacyMaterial, { mode: 0o600 });
    const legacySecret = createHash("sha256").update(readFileSync(secretFile)).digest();
    let oldCiphertext = "";
    try {
      saveProviderKey(learner.id, "groq", KEY, { label: "Test account" }, {
        db: temp.db, secret: legacySecret, embeddedLocalMode: false,
        now: new Date("2026-11-20T12:00:00.000Z"),
      });
      oldCiphertext = String(temp.db.prepare("SELECT sealed FROM learner_provider_keys WHERE learner_id = ?")
        .get(learner.id)?.sealed);
      expect(oldCiphertext).not.toBe("");
      expect(readLegacyProviderKeys(learner.id, { db: temp.db, secretFilePath: secretFile }))
        .toMatchObject([{ provider: "groq", key: KEY }]);

      temp.db.close();
      expect(databaseContainsCiphertext(temp.path, oldCiphertext)).toBe(true);
      temp.db = openDatabase(temp.path);
      expect(databaseContainsCiphertext(temp.path, oldCiphertext)).toBe(true);

      expect(() => completeLegacyProviderKeyMigration(learner.id, ["openrouter"], {
        db: temp.db, embeddedLocalMode: true, secretFilePath: secretFile,
      })).toThrow();
      expect(existsSync(secretFile)).toBe(true);
      expect(temp.db.prepare("SELECT sealed FROM learner_provider_keys WHERE learner_id = ?").get(learner.id)?.sealed)
        .toBeTypeOf("string");
      expect(databaseContainsCiphertext(temp.path, oldCiphertext)).toBe(true);

      completeLegacyProviderKeyMigration(learner.id, ["groq"], {
        db: temp.db, embeddedLocalMode: true, secretFilePath: secretFile,
      });
      expect(existsSync(secretFile)).toBe(false);
      expect(temp.db.prepare("SELECT sealed FROM learner_provider_keys WHERE learner_id = ?").get(learner.id))
        .toEqual({ sealed: null });
      expect(databaseContainsCiphertext(temp.path, oldCiphertext)).toBe(false);

      temp.db.close();
      expect(databaseContainsCiphertext(temp.path, oldCiphertext)).toBe(false);
    } finally { temp.cleanup(); }
  });

  it("removes an embedded provider key from both metadata and the in-process credential map", () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db }).learner;
    try {
      saveProviderKey(learner.id, "groq", KEY, {}, { db: temp.db, embeddedLocalMode: true });
      expect(readProviderKey(learner.id, "groq", { db: temp.db, embeddedLocalMode: true })).toBe(KEY);
      expect(removeProviderKey(learner.id, "groq", { db: temp.db })).toBe(true);
      expect(readProviderKey(learner.id, "groq", { db: temp.db, embeddedLocalMode: true })).toBeNull();
      expect(listStoredKeys(learner.id, { db: temp.db })).toEqual([]);
    } finally { temp.cleanup(); }
  });
});
