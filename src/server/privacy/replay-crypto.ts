import { chmodSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

export const CACHE_KEY_BYTES = 32;
export const CACHE_KEY_FILE = "sentence-cache.key";
// Separate subkeys so the replay HMAC key alone cannot decrypt L2 rows.
const K_ID_INFO = "gloss-sentence-cache-k-id-v1";
const K_ENC_INFO = "gloss-sentence-cache-k-enc-v1";

export interface CacheKeys {
  keyDir: string;
  keyPath: string;
  kId: Buffer;
  kEnc: Buffer;
}

// Ephemeral keys for in-memory databases: one independent key per handle,
// never written to disk.
const ephemeralKeys = new WeakMap<object, CacheKeys>();

function splitKeys(secret: Buffer, keyDir: string, keyPath: string): CacheKeys {
  return {
    keyDir,
    keyPath,
    kId: Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), K_ID_INFO, 32)),
    kEnc: Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), K_ENC_INFO, 32)),
  };
}

export function dbLocation(db: DatabaseSync): string {
  try {
    const location =
      typeof (db as unknown as { location?: unknown }).location === "function"
        ? (db as unknown as { location: () => unknown }).location()
        : undefined;
    return typeof location === "string" && location.length > 0 ? location : ":memory:";
  } catch {
    return ":memory:";
  }
}

function keyPathFor(dbPath: string): string {
  // The database directory belongs to the runtime, outside the build trace.
  return path.join(path.dirname(path.resolve(/*turbopackIgnore: true*/ dbPath)), CACHE_KEY_FILE);
}

// Atomic, race-safe key creation: every loser of the link race reads back the
// winner, so two processes starting together share one key file.
function loadOrCreateFileSecret(keyPath: string): Buffer {
  try {
    const secret = readFileSync(keyPath);
    if (secret.length !== CACHE_KEY_BYTES) {
      throw new Error("Cache key file has an unexpected size");
    }
    return secret;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(path.dirname(keyPath), { recursive: true });
  const candidate = `${keyPath}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  writeFileSync(candidate, randomBytes(CACHE_KEY_BYTES), { mode: 0o600 });
  try {
    try {
      linkSync(candidate, keyPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Lost the race: the winner's key is the shared one.
    }
    const secret = readFileSync(keyPath);
    if (secret.length !== CACHE_KEY_BYTES) {
      throw new Error("Cache key file has an unexpected size");
    }
    try {
      chmodSync(keyPath, 0o600);
    } catch {
      // Best effort on filesystems without POSIX modes.
    }
    return secret;
  } finally {
    try {
      unlinkSync(candidate);
    } catch {
      // Already linked or never created; the key file itself is untouched.
    }
  }
}

// Key source for a database handle. File databases share the key file beside
// the database; in-memory databases get an independent ephemeral key.
export function cacheKeysForDb(db: DatabaseSync, dbPath?: string): CacheKeys {
  const location = dbPath ?? dbLocation(db);
  if (location === ":memory:") {
    const known = ephemeralKeys.get(db);
    if (known) return known;
    const keys = splitKeys(randomBytes(CACHE_KEY_BYTES), "", ":memory:");
    ephemeralKeys.set(db, keys);
    return keys;
  }
  const keyPath = keyPathFor(location);
  return splitKeys(
    loadOrCreateFileSecret(keyPath),
    path.dirname(keyPath),
    keyPath,
  );
}

// Two-phase migration hash: HMAC over the stored SHA-256 digest, never over
// raw text, so rows written before W3 convert without their text. Input and
// output are lowercase hex; output reveals nothing without kId.
export function replayHash(legacyDigestHex: string, kId: Buffer): string {
  const raw = legacyDigestHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(raw)) throw new Error("replayHash wants a sha256 hex digest");
  return createHmac("sha256", kId).update(Buffer.from(raw, "hex")).digest("hex");
}

// Service entry point: hashes a SHA-256 hex digest with the key belonging to
// this database handle.
export function replayHashForDb(legacyDigestHex: string, db: DatabaseSync): string {
  return replayHash(legacyDigestHex, cacheKeysForDb(db).kId);
}

export function isReplayHash(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}
