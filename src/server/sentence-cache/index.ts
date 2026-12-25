import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { normalizeText } from "../../shared/writing/text";
import { getDb } from "../db/connection";
import { runImmediate } from "../db/transaction";
import { cacheKeysForDb } from "../privacy/replay-crypto";
import { textEpoch } from "../privacy/text-epoch";

export const SENTENCE_MEMORY_MAX_ANSWERS = 50000;
/** @deprecated alias kept for existing imports; answers are no longer time-expired. */
export const SENTENCE_CACHE_MAX_PER_LEARNER = SENTENCE_MEMORY_MAX_ANSWERS;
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

export interface SentenceCachePlanOptions<T = unknown> {
  db: DatabaseSync;
  dbPath?: string;
  learnerId: string;
  context: SentenceContextParts | string;
  epoch: number;
  /** Earlier-build (key_version 1) context hash. Given only when the request's
   * settings match the learner's frozen snapshot; enables the legacy probe. */
  legacyContext?: string;
  /** The contexts of the prompt before this one. A read-only lookup answers
   * from them when the current context knows nothing, and names those inputs in
   * `outdated`. Any other plan treats them as misses, so each such answer is
   * replaced once, when its sentence is sent. */
  previous?: { context: string; legacyContext?: string };
  forceFresh?: boolean;
  /** Names a stored full answer that should be replaced once although it
   * belongs to the current context. Handled like an answer in `previous`. */
  stale?: (answer: T) => boolean;
  /** Answers stored hits and returns misses as unknown without claiming or
   * waiting on a flight, so a memory-only lookup never blocks a model call. */
  readOnly?: boolean;
  waitMs?: number;
  now?: Date;
  stillCurrent?: () => boolean;
  /** Builds the checked answer for a sentence known only from its fact row
   * (its full answer was compacted). Optional: without it a fact hit cannot
   * produce a T, so the sentence is treated as a miss and sent once; the fact
   * row is kept. Callers that can synthesize the answer pass it and also see
   * the input in `reuse.facts`. */
  factAnswer?: () => T;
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

/** Compacts the least recently used full answers above the cap into checked
 * facts, inside the caller's transaction. Order is deterministic: used_at,
 * then created_at, then id break ties. A fact keeps the compacted row's id,
 * key_generation, key_version and created_at. Logs numbers only. */
export function compactSentenceResults(db: DatabaseSync, learnerId: string): number {
  const total = (db.prepare("SELECT COUNT(*) AS n FROM sentence_results WHERE learner_id = ?")
    .get(learnerId) as { n: number }).n;
  const excessCount = total - SENTENCE_MEMORY_MAX_ANSWERS;
  if (excessCount <= 0) return 0;
  const excess = db.prepare(`SELECT id, key_generation, key_version, created_at FROM sentence_results
    WHERE learner_id = ? ORDER BY used_at ASC, created_at ASC, id ASC
    LIMIT ?`).all(learnerId, excessCount) as
    { id: string; key_generation: string; key_version: number; created_at: string }[];
  if (excess.length === 0) return 0;
  const insertFact = db.prepare(`INSERT INTO sentence_facts (learner_id, id, key_generation, key_version, created_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (learner_id, id) DO NOTHING`);
  const deleteRow = db.prepare("DELETE FROM sentence_results WHERE learner_id = ? AND id = ?");
  for (const row of excess) {
    insertFact.run(learnerId, row.id, row.key_generation, row.key_version, row.created_at);
    deleteRow.run(learnerId, row.id);
  }
  console.log(`[gloss] sentence memory compacted=${excess.length}`);
  return excess.length;
}

/** Claims unique misses synchronously. Each plan releases its claims on both success and failure. */
export function planSentenceResults<T>(options: SentenceCachePlanOptions<T>, inputs: readonly string[]) {
  const { db, learnerId, epoch } = options;
  const ctx = typeof options.context === "string" ? options.context : sentenceContext(options.context);
  const { kId, kEnc } = cacheKeysForDb(db, options.dbPath);
  const database = db.location() ?? ":memory:";
  const keyGeneration = generation(kId);
  const misses: string[] = [];
  const hits = new Map<string, T[]>();
  const facts = new Set<string>();
  const outdated = new Set<string>();
  const owned = new Map<string, { id: string; flight: Flight; flightKey: string }>();
  const answers = new Map<string, T | Promise<T | null> | null>();
  const lookup = db.prepare(`SELECT nonce, ciphertext FROM sentence_results
    WHERE id = ? AND learner_id = ? AND key_version = 2`);
  const legacyLookup = !options.forceFresh && options.legacyContext
    ? db.prepare(`SELECT nonce, ciphertext, created_at, key_generation, served_model FROM sentence_results
      WHERE id = ? AND learner_id = ? AND key_version = 1`)
    : undefined;
  const factLookup = db.prepare(`SELECT key_version, key_generation, created_at FROM sentence_facts
    WHERE id = ? AND learner_id = ? AND key_version = 2`);
  const legacyFactLookup = options.legacyContext
    ? db.prepare(`SELECT key_version, key_generation, created_at FROM sentence_facts
      WHERE id = ? AND learner_id = ? AND key_version = 1`)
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
    const row = lookup.get(id, learnerId) as EncryptedAnswer | undefined;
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

      const row = legacyLookup.get(legacyId, learnerId) as LegacyAnswer | undefined;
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

  type FactRow = { key_version: number; key_generation: string; created_at: string };

  function hasCurrentFact(id: string): boolean {
    return factLookup.get(id, learnerId) !== undefined;
  }

  // A checked fact under the current context, or a version-1 fact re-keyed to
  // the current id (copying key_generation and created_at; the new id is a
  // version-2 fact). Returns null when neither exists. The re-key runs under
  // the same epoch fence as the legacy answer migration.
  function readFact(input: string, newId: string): boolean {
    if (options.forceFresh) return false;
    if (hasCurrentFact(newId)) return true;
    const legacyCtx = options.legacyContext;
    if (!legacyCtx || !legacyFactLookup) return false;
    const legacyId = sentenceCacheId(learnerId, legacyCtx, input, kId);
    if (legacyId === newId) return false;
    return runImmediate(db, () => {
      if (textEpoch(learnerId, db) !== epoch || options.stillCurrent?.() === false) return false;
      if (hasCurrentFact(newId)) return true;
      const row = legacyFactLookup.get(legacyId, learnerId) as FactRow | undefined;
      if (!row) return false;
      db.prepare(`INSERT INTO sentence_facts (learner_id, id, key_generation, key_version, created_at)
        VALUES (?, ?, ?, 2, ?) ON CONFLICT (learner_id, id) DO NOTHING`)
        .run(learnerId, newId, row.key_generation, row.created_at);
      db.prepare("DELETE FROM sentence_facts WHERE learner_id = ? AND id = ? AND key_version = 1")
        .run(learnerId, legacyId);
      return true;
    });
  }

  // Full answer first; failing that, a checked fact turned into an answer by
  // the caller's factAnswer callback. Without the callback a fact alone
  // cannot produce a T: the input stays a miss (see SentenceCachePlanOptions).
  function readKnown(input: string, id: string): { answer: T; fromFact: boolean } | null {
    const answer = readCurrent(input, id) ?? migrateLegacy(input, id);
    if (answer !== null) return { answer, fromFact: false };
    if (readFact(input, id) && options.factAnswer) {
      return { answer: options.factAnswer(), fromFact: true };
    }
    return null;
  }

  // An answer or a checked fact of the previous prompt, left where it is.
  function readPrevious(input: string): { answer: T; fromFact: boolean } | null {
    const { previous } = options;
    if (!previous) return null;
    const legacyAnswers = db.prepare(`SELECT nonce, ciphertext FROM sentence_results
      WHERE id = ? AND learner_id = ? AND key_version = 1`);
    const legacyFacts = db.prepare("SELECT 1 FROM sentence_facts WHERE id = ? AND learner_id = ? AND key_version = 1");
    const places = [
      { context: previous.context, answers: lookup, facts: factLookup },
      ...(previous.legacyContext ? [{ context: previous.legacyContext, answers: legacyAnswers, facts: legacyFacts }] : []),
    ].map((place) => ({ ...place, id: sentenceCacheId(learnerId, place.context, input, kId) }));
    for (const { context, answers: stored, id } of places) {
      const row = stored.get(id, learnerId) as EncryptedAnswer | undefined;
      const answer = row ? readAnswer(row, input, id, context) : null;
      if (answer !== null) return { answer, fromFact: false };
    }
    if (!options.factAnswer || !places.some(({ facts: stored, id }) => stored.get(id, learnerId))) return null;
    return { answer: options.factAnswer(), fromFact: true };
  }

  const claim = (input: string) => {
    const id = sentenceCacheId(learnerId, ctx, input, kId);
    if (options.readOnly) {
      const current = readKnown(input, id);
      const known = current ?? readPrevious(input);
      if (known !== null) {
        if (current === null || (!current.fromFact && options.stale?.(current.answer))) outdated.add(input);
        if (known.fromFact) facts.add(input);
        hits.set(input, [...(hits.get(input) ?? []), known.answer]);
        answers.set(input, known.answer);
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
    const stored = options.forceFresh
      ? (options.factAnswer && readFact(input, id) ? { answer: options.factAnswer(), fromFact: true } : null)
      : readKnown(input, id);
    const known = stored && !stored.fromFact && options.stale?.(stored.answer) ? null : stored;
    if (known !== null) {
      if (known.fromFact) facts.add(input);
      hits.set(input, [...(hits.get(input) ?? []), known.answer]);
      answers.set(input, known.answer);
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
        compactSentenceResults(db, learnerId);
        return true;
      });
    } finally {
      release(current ? outputs : undefined);
    }
  }

  return {
    claims, misses, hits, commit, migrated,
    facts: facts as ReadonlySet<string>,
    outdated: outdated as ReadonlySet<string>,
    results: () => Promise.all(inputs.map((input) => answers.get(input) ?? null)),
  };
}

export function clearUnreadableSentenceResults(db: DatabaseSync = getDb()): number {
  const current = generation(cacheKeysForDb(db).kId);
  const results = Number(db.prepare("DELETE FROM sentence_results WHERE key_generation <> ?").run(current).changes);
  const factsDeleted = Number(db.prepare("DELETE FROM sentence_facts WHERE key_generation <> ?").run(current).changes);
  return results + factsDeleted;
}

export function clearLearnerSentenceResults(learnerId: string, db: DatabaseSync): number {
  const deleted = Number(db.prepare("DELETE FROM sentence_results WHERE learner_id = ?").run(learnerId).changes);
  const factsDeleted = Number(db.prepare("DELETE FROM sentence_facts WHERE learner_id = ?").run(learnerId).changes);
  // The AFTER DELETE triggers remove the frozen snapshot when the last
  // version-1 row in either table goes; this also clears a snapshot with no
  // rows left.
  db.prepare("DELETE FROM sentence_memory_legacy WHERE learner_id = ?").run(learnerId);
  return deleted + factsDeleted;
}

/** Writes a derived answer only when the source was already checked. Both
 * lookups share the normal lazy re-key path and the write cannot cross Forget. */
export function deriveSentenceResult<T>(
  options: SentenceCachePlanOptions<T>,
  before: string,
  after: string,
  transform: (input: T) => T,
): boolean {
  const { db, learnerId, epoch } = options;
  return runImmediate(db, () => {
    if (textEpoch(learnerId, db) !== epoch || options.stillCurrent?.() === false) return false;
    const lookup = planSentenceResults<T | null>({
      ...options, readOnly: true, forceFresh: false, previous: undefined, stale: undefined, factAnswer: () => null,
    }, before === after ? [before] : [before, after]);
    const source = lookup.hits.get(before)?.[0];
    if (source === undefined) return false;
    if (lookup.hits.has(after)) return true;

    const ctx = typeof options.context === "string" ? options.context : sentenceContext(options.context);
    const { kId, kEnc } = cacheKeysForDb(db, options.dbPath);
    const afterId = sentenceCacheId(learnerId, ctx, after, kId);
    const at = (options.now ?? new Date()).toISOString();
    if (lookup.facts.has(before)) {
      db.prepare(`INSERT INTO sentence_facts (learner_id, id, key_generation, key_version, created_at)
        VALUES (?, ?, ?, 2, ?) ON CONFLICT (learner_id, id) DO NOTHING`)
        .run(learnerId, afterId, generation(kId), at);
    } else if (source !== null) {
      const { nonce, ciphertext } = storePayload(transform(source), rowCipherKey(kEnc, afterId, ctx, after), afterId, ctx);
      db.prepare(`INSERT INTO sentence_results
        (id, learner_id, ctx, created_at, used_at, key_generation, served_model, bytes, nonce, ciphertext, key_version)
        VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, 2) ON CONFLICT (id) DO NOTHING`)
        .run(afterId, learnerId, ctx, at, at, generation(kId), ciphertext.length, nonce, ciphertext);
      compactSentenceResults(db, learnerId);
    }
    return true;
  });
}
