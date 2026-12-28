// Provider keys added in the settings screen. A key is sealed with AES-256-GCM
// before it reaches the database, bound to its person and provider, and is
// only ever read back by server code that calls its own provider.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getConfig, isEmbeddedLocalModeActive } from "../config";
import { getDb } from "../db";
import { runImmediate } from "../db/transaction";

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
  embeddedLocalMode?: boolean;
  secretFilePath?: string;
}

export interface ProviderKeyCredential extends StoredKeyInfo {
  key: string;
}

const SECRET_FILE = ".key-store-secret";
const LEGACY_KEY_CLEANUP_SETTING = "embedded_provider_key_cleanup_pending";
const embeddedKeys = new Map<string, Map<string, string>>();

function isEmbedded(options: KeyStoreOptions): boolean {
  return options.embeddedLocalMode ?? isEmbeddedLocalModeActive(getConfig());
}

function keySecretPath(): string {
  return path.join(path.dirname(path.resolve(getConfig().databasePath)), SECRET_FILE);
}

function secretFromExistingSources(options: KeyStoreOptions): Buffer | null {
  if (options.secret) return options.secret;
  const fromEnv = process.env.GLOSSY_KEY_SECRET?.trim();
  if (fromEnv) {
    if (fromEnv.length < 32) throw new Error("Provider key migration is unavailable.");
    return createHash("sha256").update(fromEnv).digest();
  }
  const file = options.secretFilePath ?? keySecretPath();
  // The path is only known at run time. Without the marks the build packs the whole source tree.
  return existsSync(/*turbopackIgnore: true*/ file)
    ? createHash("sha256").update(readFileSync(/*turbopackIgnore: true*/ file)).digest() : null;
}

function keyMetadata(
  provider: string,
  extra: { label?: string; address?: string; models?: string[] },
  addedAt: string,
): StoredKeyInfo {
  return {
    provider,
    label: extra.label ?? null,
    address: extra.address ?? null,
    models: extra.models ?? [],
    addedAt,
  };
}

function finishLegacyProviderKeyCleanup(db: DatabaseSync, options: KeyStoreOptions): void {
  if (db.isTransaction) throw new Error("Provider key migration is incomplete.");

  // The table rebuild and earlier WAL frames can retain copies even after the
  // live column is cleared. Repack the database, then require a full WAL
  // truncate before reporting success or deleting the only old key material.
  db.exec("VACUUM");
  const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as {
    busy?: unknown;
    log?: unknown;
    checkpointed?: unknown;
  } | undefined;
  const busy = Number(checkpoint?.busy);
  const log = Number(checkpoint?.log);
  const checkpointed = Number(checkpoint?.checkpointed);
  const noWal = log === -1 && checkpointed === -1;
  if (busy !== 0 || (!noWal && (log !== 0 || checkpointed !== 0))) {
    throw new Error("Provider key migration is incomplete.");
  }

  const anyLegacy = db.prepare("SELECT 1 FROM learner_provider_keys WHERE sealed IS NOT NULL LIMIT 1").get();
  if (!anyLegacy) rmSync(options.secretFilePath ?? keySecretPath(), { force: true });
  runImmediate(db, () => {
    db.prepare("DELETE FROM settings WHERE key = ?").run(LEGACY_KEY_CLEANUP_SETTING);
  });
}

// The secret comes from GLOSSY_KEY_SECRET when set. Otherwise a random one is
// created next to the database file, readable by the owner of the process only.
export function loadKeySecret(): Buffer {
  const fromEnv = process.env.GLOSSY_KEY_SECRET?.trim();
  if (fromEnv) {
    if (fromEnv.length < 32) throw new Error("GLOSSY_KEY_SECRET must be at least 32 characters.");
    return createHash("sha256").update(fromEnv).digest();
  }
  const file = keySecretPath();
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
): StoredKeyInfo {
  if (!learnerId || !/^[a-z][a-z0-9_-]{0,31}$/.test(provider) || !key) throw new TypeError("Invalid provider key");
  const db = options.db ?? getDb();
  const embedded = isEmbedded(options);
  const addedAt = (options.now ?? new Date()).toISOString();
  const metadata = keyMetadata(provider, extra, addedAt);
  const sealed = embedded ? null : seal(options.secret ?? loadKeySecret(), learnerId, provider, key);
  db.prepare(`INSERT INTO learner_provider_keys (learner_id, provider, sealed, label, address, models, added_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (learner_id, provider) DO UPDATE SET
    sealed = excluded.sealed, label = excluded.label, address = excluded.address, models = excluded.models, added_at = excluded.added_at`)
    .run(learnerId, provider, sealed, metadata.label, metadata.address,
      extra.models?.length ? JSON.stringify(extra.models) : null,
      addedAt);
  if (embedded) {
    let learnerKeys = embeddedKeys.get(learnerId);
    if (!learnerKeys) {
      learnerKeys = new Map();
      embeddedKeys.set(learnerId, learnerKeys);
    }
    learnerKeys.set(provider, key);
  }
  return metadata;
}

export function removeProviderKey(learnerId: string, provider: string, options: KeyStoreOptions = {}): boolean {
  const result = (options.db ?? getDb())
    .prepare("DELETE FROM learner_provider_keys WHERE learner_id = ? AND provider = ?").run(learnerId, provider);
  const learnerKeys = embeddedKeys.get(learnerId);
  const removedFromMemory = learnerKeys?.delete(provider) ?? false;
  if (learnerKeys?.size === 0) embeddedKeys.delete(learnerId);
  return Number(result.changes) > 0 || removedFromMemory;
}

export function replaceEmbeddedProviderKeys(
  learnerId: string,
  credentials: readonly ProviderKeyCredential[],
  options: KeyStoreOptions = {},
): void {
  if (!isEmbedded(options)) throw new Error("Embedded provider keys are unavailable.");
  if (!learnerId) throw new TypeError("Invalid provider key owner");
  const byProvider = new Map<string, ProviderKeyCredential>();
  for (const credential of credentials) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(credential.provider) || !credential.key ||
      byProvider.has(credential.provider)) throw new TypeError("Invalid provider key set");
    byProvider.set(credential.provider, credential);
  }

  const db = options.db ?? getDb();
  const legacy = db.prepare(`SELECT 1 FROM learner_provider_keys
    WHERE learner_id = ? AND sealed IS NOT NULL LIMIT 1`).get(learnerId);
  if (legacy) throw new Error("Legacy provider keys must be migrated before syncing embedded keys.");
  runImmediate(db, () => {
    db.prepare("DELETE FROM learner_provider_keys WHERE learner_id = ?").run(learnerId);
    const insert = db.prepare(`INSERT INTO learner_provider_keys
      (learner_id, provider, sealed, label, address, models, added_at)
      VALUES (?, ?, NULL, ?, ?, ?, ?)`);
    for (const credential of byProvider.values()) {
      insert.run(learnerId, credential.provider, credential.label, credential.address,
        credential.models.length ? JSON.stringify(credential.models) : null, credential.addedAt);
    }
  });
  embeddedKeys.set(learnerId, new Map([...byProvider].map(([provider, credential]) => [provider, credential.key])));
}

export function readLegacyProviderKeys(
  learnerId: string,
  options: KeyStoreOptions = {},
): ProviderKeyCredential[] {
  const rows = (options.db ?? getDb())
    .prepare(`SELECT provider, sealed, label, address, models, added_at
      FROM learner_provider_keys WHERE learner_id = ? AND sealed IS NOT NULL ORDER BY provider`)
    .all(learnerId);
  if (rows.length === 0) {
    const db = options.db ?? getDb();
    const cleanupPending = db.prepare("SELECT 1 FROM settings WHERE key = ?")
      .get(LEGACY_KEY_CLEANUP_SETTING);
    if (isEmbedded(options) && cleanupPending) finishLegacyProviderKeyCleanup(db, options);
    return [];
  }
  const cipherMaterial = secretFromExistingSources(options);
  if (!cipherMaterial) throw new Error("Provider key migration is unavailable.");
  return rows.map((row) => ({
    provider: String(row.provider),
    key: open(cipherMaterial, learnerId, String(row.provider), String(row.sealed)),
    label: row.label === null ? null : String(row.label),
    address: row.address === null ? null : String(row.address),
    models: parseModels(row.models),
    addedAt: String(row.added_at),
  }));
}

export function completeLegacyProviderKeyMigration(
  learnerId: string,
  acknowledgedProviders: readonly string[],
  options: KeyStoreOptions = {},
): void {
  if (!isEmbedded(options)) throw new Error("Embedded provider keys are unavailable.");
  const db = options.db ?? getDb();
  const pending = db.prepare(`SELECT provider FROM learner_provider_keys
    WHERE learner_id = ? AND sealed IS NOT NULL ORDER BY provider`).all(learnerId)
    .map((row) => String(row.provider));
  const acknowledged = [...new Set(acknowledgedProviders)].sort();
  if (pending.join("\n") !== acknowledged.join("\n")) throw new Error("Provider key migration is incomplete.");

  db.exec("PRAGMA secure_delete = ON");
  runImmediate(db, () => {
    db.prepare(`INSERT INTO settings (key, value) VALUES (?, 'pending')
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(LEGACY_KEY_CLEANUP_SETTING);
    db.prepare(`UPDATE learner_provider_keys SET sealed = NULL
      WHERE learner_id = ? AND sealed IS NOT NULL`).run(learnerId);
    const remaining = db.prepare(`SELECT 1 FROM learner_provider_keys
      WHERE learner_id = ? AND sealed IS NOT NULL LIMIT 1`).get(learnerId);
    if (remaining) throw new Error("Provider key migration is incomplete.");
  });
  finishLegacyProviderKeyCleanup(db, options);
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
  if (isEmbedded(options)) return embeddedKeys.get(learnerId)?.get(provider) ?? null;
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
