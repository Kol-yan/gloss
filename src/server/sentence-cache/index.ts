import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { normalizeText } from "../../shared/writing/text";
import { getDb } from "../db/connection";
import { runImmediate } from "../db/transaction";
import { cacheKeysForDb } from "../privacy/replay-crypto";
import { textEpoch } from "../privacy/text-epoch";

export const SENTENCE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SENTENCE_CACHE_MAX_PER_LEARNER = 5000;
export const SENTENCE_CACHE_WAIT_MS = 10_000;

export interface SentenceContextParts {
  version: number;
  provider: string;
  model: string;
  mode: string;
  extra?: string;
}

export function sentenceContext({ version, provider, model, mode, extra }: SentenceContextParts): string {
  return createHash("sha256").update(JSON.stringify([version, provider, model, mode, extra])).digest("hex");
}

export function sentenceCacheId(learnerId: string, ctx: string, input: string, kId: Buffer): string {
  return createHmac("sha256", kId).update(JSON.stringify([learnerId, ctx, normalizeText(input)])).digest("hex");
}

function generation(kId: Buffer): string {
  return createHmac("sha256", kId).update("gloss sentence cache generation v1").digest("hex");
}

function rowCipherKey(kEnc: Buffer, id: string, ctx: string, input: string): Buffer {
  return Buffer.from(hkdfSync("sha256", kEnc, Buffer.from(id, "hex"),
    JSON.stringify(["gloss sentence cache v1", ctx, normalizeText(input)]), 32));
}

function associatedData(id: string, ctx: string): Buffer {
  return Buffer.from(JSON.stringify([id, ctx]));
}

function storePayload(payload: unknown, key: Buffer, id: string, ctx: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(associatedData(id, ctx));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return { nonce, ciphertext };
}

function readPayload<T>(row: { nonce: Uint8Array; ciphertext: Uint8Array }, key: Buffer, id: string, ctx: string): T {
  const ciphertext = Buffer.from(row.ciphertext);
  const decipher = createDecipheriv("aes-256-gcm", key, row.nonce).setAAD(associatedData(id, ctx));
  decipher.setAuthTag(ciphertext.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]).toString("utf8")) as T;
}

export interface SentenceCachePlanOptions {
  db: DatabaseSync;
  dbPath?: string;
  learnerId: string;
  context: SentenceContextParts | string;
  epoch: number;
  /** Earlier-build (key_version 1) context hash. Given only when the request's
   * settings match the learner's frozen snapshot; enables the legacy probe. */
  legacyContext?: string;
  forceFresh?: boolean;
  /** Answers stored hits and returns misses as unknown without claiming or
   * waiting on a flight, so a memory-only lookup never blocks a model call. */
  readOnly?: boolean;
  waitMs?: number;
  now?: Date;
  stillCurrent?: () => boolean;
}

type Flight = { result: Promise<unknown | null>; settle: (answer: unknown | null) => void };
const flights = new Map<string, Flight>();
type EncryptedAnswer = { nonce: Uint8Array; ciphertext: Uint8Array };
type LegacyAnswer = EncryptedAnswer & { created_at: string; key_generation: string; served_model: string };

function beginFlight(): Flight {
  let settle!: Flight["settle"];
  const result = new Promise<unknown | null>((resolve) => { settle = resolve; });
  return { result, settle };
}

async function waitFor<T>(flight: Flight, delay: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), delay); });
  try {
    return await Promise.race([flight.result as Promise<T | null>, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Claims unique misses synchronously. Each plan releases its claims on both success and failure. */
export function planSentenceResults<T>(options: SentenceCachePlanOptions, inputs: readonly string[]) {
  const { db, learnerId, epoch } = options;
  const ctx = typeof options.context === "string" ? options.context : sentenceContext(options.context);
  const { kId, kEnc } = cacheKeysForDb(db, options.dbPath);
  const database = db.location() ?? ":memory:";
  const keyGeneration = generation(kId);
  const cutoff = new Date((options.now?.getTime() ?? Date.now()) - SENTENCE_CACHE_TTL_MS).toISOString();
  const misses: string[] = [];
  const hits = new Map<string, T[]>();
  const owned = new Map<string, { id: string; flight: Flight; flightKey: string }>();
  const answers = new Map<string, T | Promise<T | null> | null>();
  const lookup = db.prepare(`SELECT nonce, ciphertext FROM sentence_results
    WHERE id = ? AND learner_id = ? AND key_version = 2 AND created_at > ?`);
  const legacyLookup = !options.forceFresh && options.legacyContext
    ? db.prepare(`SELECT nonce, ciphertext, created_at, key_generation, served_model FROM sentence_results
      WHERE id = ? AND learner_id = ? AND key_version = 1 AND created_at > ?`)
    : undefined;
  let migrated = 0;

  function readAnswer(row: EncryptedAnswer, input: string, id: string, context: string): T | null {
    try {
      return readPayload<T>(row, rowCipherKey(kEnc, id, context, input), id, context);
    } catch {
      return null;
    }
  }

  function readCurrent(input: string, id: string): T | null {
    const row = lookup.get(id, learnerId, cutoff) as EncryptedAnswer | undefined;
    const answer = row ? readAnswer(row, input, id, ctx) : null;
    if (answer !== null) {
      db.prepare("UPDATE sentence_results SET used_at = ? WHERE id = ? AND learner_id = ?")
        .run((options.now ?? new Date()).toISOString(), id, learnerId);
    }
    return answer;
  }

  // A second connection may have migrated the row since the first lookup.
  // Recheck the current id under the same lock that protects the re-key.
  function migrateLegacy(input: string, newId: string): T | null {
    const legacyCtx = options.legacyContext;
    if (!legacyCtx || !legacyLookup) return null;
    const legacyId = sentenceCacheId(learnerId, legacyCtx, input, kId);
    if (legacyId === newId) return null;
    const result = runImmediate(db, () => {
      if (textEpoch(learnerId, db) !== epoch || options.stillCurrent?.() === false) return null;
      const current = readCurrent(input, newId);
      if (current !== null) return { answer: current, moved: false };

      const row = legacyLookup.get(legacyId, learnerId, cutoff) as LegacyAnswer | undefined;
      if (!row) return null;
      const answer = readAnswer(row, input, legacyId, legacyCtx);
      if (answer === null) return null;

      const { nonce, ciphertext } = storePayload(answer, rowCipherKey(kEnc, newId, ctx, input), newId, ctx);
      const inserted = db.prepare(`INSERT INTO sentence_results
        (id, learner_id, ctx, created_at, used_at, key_generation, served_model, bytes, nonce, ciphertext, key_version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2) ON CONFLICT (id) DO NOTHING`)
        .run(newId, learnerId, ctx, row.created_at, (options.now ?? new Date()).toISOString(),
          row.key_generation, row.served_model, ciphertext.length, nonce, ciphertext);
      const moved = Number(inserted.changes) === 1;
      if (moved) {
        db.prepare("DELETE FROM sentence_results WHERE id = ? AND learner_id = ? AND key_version = 1")
          .run(legacyId, learnerId);
      }
      return { answer, moved };
    });
    if (result?.moved) migrated += 1;
    return result?.answer ?? null;
  }

  const claim = (input: string) => {
    const id = sentenceCacheId(learnerId, ctx, input, kId);
    if (options.readOnly) {
      const answer = readCurrent(input, id) ?? migrateLegacy(input, id);
      if (answer !== null) {
        hits.set(input, [...(hits.get(input) ?? []), answer]);
        answers.set(input, answer);
      } else {
        answers.set(input, null);
        misses.push(input);
      }
      return { mustSend: false, waiter: null };
    }
    const flightKey = JSON.stringify([database, epoch, id]);
    const existing = owned.get(input)?.flight ?? (options.forceFresh ? undefined : flights.get(flightKey));
    if (existing) {
      const waiter = owned.has(input) ? existing.result as Promise<T | null> : waitFor<T>(existing, options.waitMs ?? SENTENCE_CACHE_WAIT_MS);
      answers.set(input, waiter);
      return { mustSend: false, waiter };
    }
    const answer = options.forceFresh ? null : readCurrent(input, id) ?? migrateLegacy(input, id);
    if (answer !== null) {
      hits.set(input, [...(hits.get(input) ?? []), answer]);
      answers.set(input, answer);
      return { mustSend: false, waiter: null };
    }
    const flight = beginFlight();
    if (!options.forceFresh) flights.set(flightKey, flight);
    owned.set(input, { id, flight, flightKey });
    answers.set(input, flight.result as Promise<T | null>);
    misses.push(input);
    return { mustSend: true, waiter: null };
  };

  function release(outputs?: ReadonlyMap<string, T>): void {
    for (const [input, { flight, flightKey }] of owned) {
      if (flights.get(flightKey) === flight) flights.delete(flightKey);
      flight.settle(outputs?.get(input) ?? null);
    }
  }

  let claims: ReturnType<typeof claim>[];
  try {
    claims = inputs.map(claim);
  } catch (error) {
    release();
    throw error;
  }

  let completed = false;
  function commit(outputs: ReadonlyMap<string, T>, servingModel = ""): void {
    if (completed) return;
    completed = true;
    let current = false;
    try {
      if (owned.size === 0 || outputs.size === 0) return;
      current = runImmediate(db, () => {
        if (textEpoch(learnerId, db) !== epoch || options.stillCurrent?.() === false) return false;
        const at = (options.now ?? new Date()).toISOString();
        const insert = db.prepare(`INSERT INTO sentence_results
          (id, learner_id, ctx, created_at, used_at, key_generation, served_model, bytes, nonce, ciphertext, key_version)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2)
          ON CONFLICT (id) DO UPDATE SET created_at = excluded.created_at, used_at = excluded.used_at,
            key_generation = excluded.key_generation, served_model = excluded.served_model, bytes = excluded.bytes,
            nonce = excluded.nonce, ciphertext = excluded.ciphertext, key_version = 2`);
        for (const [input, { id }] of owned) {
          const output = outputs.get(input);
          if (output === undefined) continue;
          const { nonce, ciphertext } = storePayload(output, rowCipherKey(kEnc, id, ctx, input), id, ctx);
          insert.run(id, learnerId, ctx, at, at, keyGeneration, servingModel, ciphertext.length, nonce, ciphertext);
        }
        db.prepare(`DELETE FROM sentence_results WHERE learner_id = ? AND id IN (
          SELECT id FROM sentence_results WHERE learner_id = ? ORDER BY created_at DESC, rowid DESC
          LIMIT -1 OFFSET ${SENTENCE_CACHE_MAX_PER_LEARNER})`).run(learnerId, learnerId);
        return true;
      });
    } finally {
      release(current ? outputs : undefined);
    }
  }

  return {
    claims, misses, hits, commit, migrated,
    results: () => Promise.all(inputs.map((input) => answers.get(input) ?? null)),
  };
}

export function expireSentenceResults(db: DatabaseSync, now: number): number {
  const cutoff = new Date(now - SENTENCE_CACHE_TTL_MS).toISOString();
  return Number(db.prepare("DELETE FROM sentence_results WHERE created_at <= ?").run(cutoff).changes);
}

export function clearUnreadableSentenceResults(db: DatabaseSync = getDb()): number {
  const current = generation(cacheKeysForDb(db).kId);
  return Number(db.prepare("DELETE FROM sentence_results WHERE key_generation <> ?").run(current).changes);
}

export function clearLearnerSentenceResults(learnerId: string, db: DatabaseSync): number {
  const deleted = Number(db.prepare("DELETE FROM sentence_results WHERE learner_id = ?").run(learnerId).changes);
  // The AFTER DELETE trigger removes the frozen snapshot when the last
  // version-1 row goes; this also clears a snapshot with no rows left.
  db.prepare("DELETE FROM sentence_memory_legacy WHERE learner_id = ?").run(learnerId);
  return deleted;
}
