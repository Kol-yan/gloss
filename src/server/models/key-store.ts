// Provider keys added in the settings screen. A key is sealed with AES-256-GCM
// before it reaches the database, bound to its person and provider, and is
// only ever read back by server code that calls its own provider.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getConfig } from "../config";
import { getDb } from "../db";

export interface StoredKeyInfo {
  provider: string;
  label: string | null;
  address: string | null;
  // Model ids a custom address listed when its key was added.
  models: string[];
  addedAt: string;
}

export interface KeyStoreOptions {
  db?: DatabaseSync;
  // 32 bytes. Tests pass their own; the server reads it with loadKeySecret().
  secret?: Buffer;
  now?: Date;
}

const SECRET_FILE = ".key-store-secret";

// The secret comes from GLOSSY_KEY_SECRET when set. Otherwise a random one is
// created next to the database file, readable by the owner of the process only.
export function loadKeySecret(): Buffer {
  const fromEnv = process.env.GLOSSY_KEY_SECRET?.trim();
  if (fromEnv) {
    if (fromEnv.length < 32) throw new Error("GLOSSY_KEY_SECRET must be at least 32 characters.");
    return createHash("sha256").update(fromEnv).digest();
  }
  const file = path.join(path.dirname(path.resolve(getConfig().databasePath)), SECRET_FILE);
  if (existsSync(file)) return createHash("sha256").update(readFileSync(file)).digest();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, randomBytes(48).toString("base64"), { mode: 0o600, flag: "wx" });
  chmodSync(file, 0o600);
  return createHash("sha256").update(readFileSync(file)).digest();
}

function seal(secret: Buffer, learnerId: string, provider: string, key: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secret, iv);
  cipher.setAAD(Buffer.from(`${learnerId}:${provider}`));
  const body = Buffer.concat([cipher.update(key, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

function open(secret: Buffer, learnerId: string, provider: string, sealed: string): string {
  const raw = Buffer.from(sealed, "base64");
  const decipher = createDecipheriv("aes-256-gcm", secret, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(`${learnerId}:${provider}`));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

export function saveProviderKey(
  learnerId: string,
  provider: string,
  key: string,
  extra: { label?: string; address?: string; models?: string[] } = {},
  options: KeyStoreOptions = {},
): void {
  if (!learnerId || !/^[a-z][a-z0-9_-]{0,31}$/.test(provider) || !key) throw new TypeError("Invalid provider key");
  const db = options.db ?? getDb();
  const sealed = seal(options.secret ?? loadKeySecret(), learnerId, provider, key);
  db.prepare(`INSERT INTO learner_provider_keys (learner_id, provider, sealed, label, address, models, added_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (learner_id, provider) DO UPDATE SET
    sealed = excluded.sealed, label = excluded.label, address = excluded.address, models = excluded.models, added_at = excluded.added_at`)
    .run(learnerId, provider, sealed, extra.label ?? null, extra.address ?? null,
      extra.models?.length ? JSON.stringify(extra.models) : null,
      (options.now ?? new Date()).toISOString());
}

export function removeProviderKey(learnerId: string, provider: string, options: KeyStoreOptions = {}): boolean {
  const result = (options.db ?? getDb())
    .prepare("DELETE FROM learner_provider_keys WHERE learner_id = ? AND provider = ?").run(learnerId, provider);
  return Number(result.changes) > 0;
}

function parseModels(value: unknown): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch { return []; }
}

export function listStoredKeys(learnerId: string, options: KeyStoreOptions = {}): StoredKeyInfo[] {
  return (options.db ?? getDb())
    .prepare("SELECT provider, label, address, models, added_at FROM learner_provider_keys WHERE learner_id = ? ORDER BY provider")
    .all(learnerId)
    .map((row) => ({
      provider: String(row.provider),
      label: row.label === null ? null : String(row.label),
      address: row.address === null ? null : String(row.address),
      models: parseModels(row.models),
      addedAt: String(row.added_at),
    }));
}

// Server code only: the plain key never leaves the process except in a request
// to the address of the provider it belongs to.
export function readProviderKey(learnerId: string, provider: string, options: KeyStoreOptions = {}): string | null {
  const row = (options.db ?? getDb())
    .prepare("SELECT sealed FROM learner_provider_keys WHERE learner_id = ? AND provider = ?")
    .get(learnerId, provider);
  if (!row || typeof row.sealed !== "string") return null;
  try {
    return open(options.secret ?? loadKeySecret(), learnerId, provider, row.sealed);
  } catch {
    return null;
  }
}
