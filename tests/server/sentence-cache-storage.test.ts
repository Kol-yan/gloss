import { readFileSync, unlinkSync } from "node:fs";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { vi } from "vitest";
import {
  SENTENCE_MEMORY_MAX_ANSWERS,
  clearLearnerSentenceResults,
  clearUnreadableSentenceResults,
  deriveSentenceResult,
  planSentenceResults,
  sentenceCacheId,
  sentenceContext,
  type SentenceCachePlanOptions,
  type SentenceContextParts,
} from "@/server/sentence-cache";
import { sweepExpiredText } from "@/server/privacy/text-storage";
import { cacheKeysForDb } from "@/server/privacy/replay-crypto";
import { createTempDb, insertLearner, type TempDb } from "./helpers/db";

let temp: TempDb | undefined;
afterEach(() => {
  temp?.cleanup();
  temp = undefined;
});

const CONTEXT: SentenceContextParts = {
  version: 1,
  provider: "mock",
  model: "mock-model",
  mode: "proofread",
};

const PROBE_TEXT = "Probe text absent from bytes 12";

function planOptions<T = unknown>(learnerId: string, extra: Partial<SentenceCachePlanOptions<T>> = {}): SentenceCachePlanOptions<T> {
  return {
    db: temp!.db,
    dbPath: temp!.path,
    learnerId,
    context: CONTEXT,
    epoch: 0,
    ...extra,
  } as SentenceCachePlanOptions<T>;
}

describe("sentence cache storage", () => {
  it("stores encrypted outputs and fans out in occurrence order", async () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const first = planSentenceResults<{ text: string }>(
      planOptions(learnerId),
      ["Hello world.", "Hello world.", "Second."],
    );
    expect(first.hits.size).toBe(0);
    expect(first.misses).toEqual(["Hello world.", "Second."]);
    // The repeated occurrence in the same plan joins the shared send.
    expect(first.claims.map((claim) => claim.mustSend)).toEqual([true, false, true]);
    const shared = first.claims[1].waiter;
    expect(shared).not.toBeNull();
    first.commit(
      new Map([
        ["Hello world.", { text: "hi" }],
        ["Second.", { text: "two" }],
      ]),
    );
    await expect(shared).resolves.toEqual({ text: "hi" });

    const second = planSentenceResults<{ text: string }>(
      planOptions(learnerId),
      ["Second.", "Hello world.", "Hello world."],
    );
    expect(second.misses).toEqual([]);
    expect(second.hits.get("Hello world.")).toEqual([{ text: "hi" }, { text: "hi" }]);
    expect(second.hits.get("Second.")).toEqual([{ text: "two" }]);
    expect(second.claims.every((claim) => !claim.mustSend)).toBe(true);
  });

  it("never stores plaintext bytes in the database file", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const plan = planSentenceResults<{ text: string }>(planOptions(learnerId), [PROBE_TEXT]);
    plan.commit(new Map([[PROBE_TEXT, { text: PROBE_TEXT }]]));
    const row = temp.db.prepare("SELECT nonce, ciphertext FROM sentence_results WHERE learner_id = ?").get(learnerId)!;
    const { kEnc } = cacheKeysForDb(temp.db);
    const ciphertext = Buffer.from(row.ciphertext as Uint8Array);
    const withoutSentence = createDecipheriv("aes-256-gcm", kEnc, row.nonce as Uint8Array);
    withoutSentence.setAuthTag(ciphertext.subarray(-16));
    withoutSentence.update(ciphertext.subarray(0, -16));
    expect(() => withoutSentence.final()).toThrow();
    temp.db.close();
    const bytes = readFileSync(temp.path);
    expect(bytes.includes(Buffer.from(PROBE_TEXT))).toBe(false);
  });

  it("isolates learners, contexts and settings in the key", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const otherId = insertLearner(temp.db);
    planSentenceResults<{ text: string }>(planOptions(learnerId), ["Same."]).commit(
      new Map([["Same.", { text: "one" }]]),
    );
    expect(
      planSentenceResults<{ text: string }>(planOptions(otherId), ["Same."]).misses,
    ).toEqual(["Same."]);
    expect(
      planSentenceResults<{ text: string }>(
        planOptions(learnerId, {
          context: { ...CONTEXT, model: "other-model" },
        }),
        ["Same."],
      ).misses,
    ).toEqual(["Same."]);
    const { kId } = cacheKeysForDb(temp.db, temp.path);
    expect(sentenceCacheId(learnerId, sentenceContext(CONTEXT), "Same.", kId)).toHaveLength(64);
  });

  it("forceFresh bypasses the read cache and refreshes the row", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    planSentenceResults<{ text: string }>(planOptions(learnerId), ["Rerun."]).commit(
      new Map([["Rerun.", { text: "v1" }]]),
    );
    const forced = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { forceFresh: true }),
      ["Rerun."],
    );
    expect(forced.misses).toEqual(["Rerun."]);
    forced.commit(new Map([["Rerun.", { text: "v2" }]]));
    const reread = planSentenceResults<{ text: string }>(planOptions(learnerId), ["Rerun."]);
    expect(reread.hits.get("Rerun.")).toEqual([{ text: "v2" }]);
  });

  it("shares in-flight waits within an epoch and times out without dispatch", async () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const sender = planSentenceResults<{ text: string }>(planOptions(learnerId), ["Shared."]);
    expect(sender.misses).toEqual(["Shared."]);
    const joiner = planSentenceResults<{ text: string }>(planOptions(learnerId), ["Shared."]);
    expect(joiner.misses).toEqual([]);
    expect(joiner.claims[0].waiter).not.toBeNull();
    sender.commit(new Map([["Shared.", { text: "shared" }]]));
    await expect(joiner.claims[0].waiter).resolves.toEqual({ text: "shared" });

    const lonely = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { waitMs: 30 }),
      ["Never answered."],
    );
    expect(lonely.misses).toEqual(["Never answered."]);
    const lateJoiner = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { waitMs: 30 }),
      ["Never answered."],
    );
    await expect(lateJoiner.claims[0].waiter).resolves.toBeNull();
  });

  it("refuses to store results under a stale epoch", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const stale = planSentenceResults<{ text: string }>(planOptions(learnerId, { epoch: 7 }), ["Late."]);
    expect(stale.misses).toEqual(["Late."]);
    stale.commit(new Map([["Late.", { text: "late" }]]));
    const reread = planSentenceResults<{ text: string }>(planOptions(learnerId), ["Late."]);
    expect(reread.misses).toEqual(["Late."]);
  });

  it("keeps full answers past any age (T29) and compacts the least recently used past the cap (T30)", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const twoYearsAgo = new Date(Date.now() - 2 * 365 * 24 * 60 * 60 * 1000);
    const old = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { now: twoYearsAgo }), ["Ancient sentence."]);
    old.commit(new Map([["Ancient sentence.", { text: "ancient" }]]));
    // The privacy sweep no longer expires sentence answers by age.
    sweepExpiredText(temp.db, temp.path, Date.now());
    const reread = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { readOnly: true }), ["Ancient sentence."]);
    expect(reread.misses).toEqual([]);
    expect(reread.hits.get("Ancient sentence.")).toEqual([{ text: "ancient" }]);
    expect(reread.facts.size).toBe(0);

    temp.db.prepare("DELETE FROM sentence_results WHERE learner_id = ?").run(learnerId);

    // T30 storage shape: SENTENCE_MEMORY_MAX_ANSWERS full answers with distinct
    // used_at, the first being the least recently used. One new commit
    // compacts exactly that row into sentence_facts.
    const base = Date.parse("2020-01-01T00:00:00.000Z");
    const insert = temp.db.prepare(`INSERT INTO sentence_results
      (id, learner_id, ctx, created_at, used_at, nonce, ciphertext, key_generation, served_model, bytes, key_version)
      VALUES (?, ?, 'ctx', ?, ?, ?, ?, 'gen', '', 1, 2)`);
    const stamp = (ms: number) => new Date(base + ms).toISOString();
    temp.db.exec("BEGIN");
    try {
      for (let i = 0; i < SENTENCE_MEMORY_MAX_ANSWERS; i++) {
        insert.run(`filler-${i}`, learnerId, stamp(i * 1000), stamp(i * 1000), Buffer.alloc(12), Buffer.alloc(1));
      }
      temp.db.exec("COMMIT");
    } catch (error) {
      temp.db.exec("ROLLBACK");
      throw error;
    }
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const fresh = planSentenceResults<{ text: string }>(
        planOptions(learnerId, { now: new Date(base + SENTENCE_MEMORY_MAX_ANSWERS * 1000 + 1000) }),
        ["Brand new sentence."]);
      expect(fresh.misses).toEqual(["Brand new sentence."]);
      fresh.commit(new Map([["Brand new sentence.", { text: "new" }]]));
    } finally {
      const lines = log.mock.calls.map((call) => String(call[0]));
      log.mockRestore();
      expect(lines).toContain("[gloss] sentence memory compacted=1");
    }
    expect((temp.db.prepare("SELECT COUNT(*) AS n FROM sentence_results WHERE learner_id = ?").get(learnerId) as { n: number }).n)
      .toBe(SENTENCE_MEMORY_MAX_ANSWERS);
    expect(temp.db.prepare("SELECT id, key_version, key_generation, created_at FROM sentence_facts WHERE learner_id = ?").all(learnerId))
      .toEqual([{ id: "filler-0", key_version: 2, key_generation: "gen", created_at: stamp(0) }]);
    expect(temp.db.prepare("SELECT 1 FROM sentence_results WHERE learner_id = ? AND id = 'filler-0'").get(learnerId)).toBeUndefined();

    // A compacted fact answers without a model call when the caller supplies
    // factAnswer, and is a miss (fact kept) when it does not.
    const { kId } = cacheKeysForDb(temp.db, temp.path);
    const filler0Id = sentenceCacheId(learnerId, sentenceContext(CONTEXT), "Filler zero sentence.", kId);
    temp.db.prepare("INSERT INTO sentence_facts (learner_id, id, key_generation, key_version, created_at) VALUES (?, ?, 'gen', 2, ?)")
      .run(learnerId, filler0Id, stamp(0));
    const noSynth = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { readOnly: true }), ["Filler zero sentence."]);
    expect(noSynth.misses).toEqual(["Filler zero sentence."]);
    expect(noSynth.facts.size).toBe(0);
    const withSynth = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { readOnly: true, factAnswer: () => ({ text: "checked" }) }), ["Filler zero sentence."]);
    expect(withSynth.misses).toEqual([]);
    expect(withSynth.hits.get("Filler zero sentence.")).toEqual([{ text: "checked" }]);
    expect(withSynth.facts).toEqual(new Set(["Filler zero sentence."]));
  });

  it("clears rows when the dedicated key is lost and clears a learner on demand", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    planSentenceResults<{ text: string }>(planOptions(learnerId), ["Good."]).commit(
      new Map([["Good.", { text: "good" }]]),
    );
    unlinkSync(cacheKeysForDb(temp.db).keyPath);
    expect(clearUnreadableSentenceResults(temp.db)).toBe(1);
    planSentenceResults<{ text: string }>(planOptions(learnerId), ["Kept."]).commit(
      new Map([["Kept.", { text: "kept" }]]),
    );
    expect(clearUnreadableSentenceResults(temp.db)).toBe(0);
    expect(clearLearnerSentenceResults(learnerId, temp.db)).toBe(1);
  });

  // Writes one readable key_version 1 row exactly as the earlier build did:
  // id/context binding via the sentence-cache keys, payload encrypted under
  // the legacy id and legacy context.
  function insertLegacyRow(learnerId: string, input: string, payload: unknown, createdAt: string, corrupt = false): string {
    const legacyCtx = sentenceContext(CONTEXT);
    const { kId, kEnc } = cacheKeysForDb(temp!.db, temp!.path);
    const id = sentenceCacheId(learnerId, legacyCtx, input, kId);
    const key = Buffer.from(hkdfSync("sha256", kEnc, Buffer.from(id, "hex"),
      JSON.stringify(["gloss sentence cache v1", legacyCtx, input]), 32));
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce)
      .setAAD(Buffer.from(JSON.stringify([id, legacyCtx])));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final(), cipher.getAuthTag()]);
    if (corrupt) ciphertext[ciphertext.length - 1] ^= 0xff;
    temp!.db.prepare(`INSERT INTO sentence_results
      (id, learner_id, ctx, created_at, used_at, key_generation, served_model, bytes, nonce, ciphertext, key_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
      .run(id, learnerId, legacyCtx, createdAt, createdAt, "gen-legacy", "mock-model", ciphertext.length, nonce, ciphertext);
    temp!.db.prepare(`INSERT INTO sentence_memory_legacy (learner_id, has_preferences, preferences_json, cache_revision)
      VALUES (?, 0, NULL, 0) ON CONFLICT (learner_id) DO NOTHING`).run(learnerId);
    return id;
  }

  const V2_CONTEXT: SentenceContextParts = { ...CONTEXT, version: 2 };
  const LEGACY_CTX = () => sentenceContext(CONTEXT);

  function rowVersions(learnerId: string) {
    return (temp!.db.prepare("SELECT key_version, created_at, served_model, key_generation FROM sentence_results WHERE learner_id = ? ORDER BY created_at")
      .all(learnerId) as { key_version: number; created_at: string; served_model: string; key_generation: string }[]);
  }

  it("re-keys eligible version-1 rows on first use and drops the frozen snapshot", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const createdAt = new Date(Date.now() - 60_000).toISOString();
    insertLegacyRow(learnerId, "Legacy one.", { text: "one" }, createdAt);
    insertLegacyRow(learnerId, "Legacy two.", { text: "two" }, new Date(Date.now() - 30_000).toISOString());

    const noLegacy = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { context: V2_CONTEXT }), ["Legacy one.", "Legacy two."]);
    expect(noLegacy.misses).toEqual(["Legacy one.", "Legacy two."]);
    expect(noLegacy.migrated).toBe(0);
    expect(rowVersions(learnerId).every((r) => r.key_version === 1)).toBe(true);
    noLegacy.commit(new Map()); // settle its flights without storing answers

    const migratedPlan = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { context: V2_CONTEXT, legacyContext: LEGACY_CTX() }),
      ["Legacy one.", "Legacy two."]);
    expect(migratedPlan.misses).toEqual([]);
    expect(migratedPlan.migrated).toBe(2);
    expect(migratedPlan.hits.get("Legacy one.")).toEqual([{ text: "one" }]);
    const rows = rowVersions(learnerId);
    expect(rows.map((r) => r.key_version)).toEqual([2, 2]);
    expect(rows[0].created_at).toBe(createdAt);
    expect(rows[0].served_model).toBe("mock-model");
    expect(rows[0].key_generation).toBe("gen-legacy");
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM sentence_memory_legacy WHERE learner_id = ?")
      .get(learnerId)).toEqual({ n: 0 });

    const again = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { context: V2_CONTEXT, legacyContext: LEGACY_CTX() }), ["Legacy one."]);
    expect(again.migrated).toBe(0);
    expect(again.hits.get("Legacy one.")).toEqual([{ text: "one" }]);
  });

  it("never probes legacy rows when fresh or when the legacy row is unreadable", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const now = new Date().toISOString();
    insertLegacyRow(learnerId, "Fresh blocked.", { text: "f" }, now);
    insertLegacyRow(learnerId, "Corrupt legacy.", { text: "c" }, now, true);

    const fresh = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { context: V2_CONTEXT, legacyContext: LEGACY_CTX(), forceFresh: true }),
      ["Fresh blocked."]);
    expect(fresh.misses).toEqual(["Fresh blocked."]);
    expect(fresh.migrated).toBe(0);

    const corrupt = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { context: V2_CONTEXT, legacyContext: LEGACY_CTX() }), ["Corrupt legacy."]);
    expect(corrupt.misses).toEqual(["Corrupt legacy."]);
    expect(corrupt.migrated).toBe(0);
    expect(rowVersions(learnerId).filter((r) => r.key_version === 1)).toHaveLength(2);
  });

  it("keeps version-1 rows past any age and clears the frozen snapshot only when the last version-1 row in both tables goes", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const oldAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    insertLegacyRow(learnerId, "Old legacy.", { text: "x" }, oldAt);
    sweepExpiredText(temp.db, temp.path, Date.now());
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM sentence_results WHERE learner_id = ?").get(learnerId)).toEqual({ n: 1 });
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM sentence_memory_legacy WHERE learner_id = ?").get(learnerId)).toEqual({ n: 1 });

    // A version-1 fact keeps the snapshot alive after the answer row goes.
    const { kId } = cacheKeysForDb(temp.db, temp.path);
    const legacyFactId = sentenceCacheId(learnerId, LEGACY_CTX(), "Legacy fact only.", kId);
    temp.db.prepare("INSERT INTO sentence_facts (learner_id, id, key_generation, key_version, created_at) VALUES (?, ?, 'gen-legacy', 1, ?)")
      .run(learnerId, legacyFactId, oldAt);
    expect(clearLearnerSentenceResults(learnerId, temp.db)).toBe(2);
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM sentence_memory_legacy WHERE learner_id = ?").get(learnerId)).toEqual({ n: 0 });
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM sentence_facts WHERE learner_id = ?").get(learnerId)).toEqual({ n: 0 });
  });

  it("re-keys a version-1 fact on first use, copying key_generation and created_at", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const createdAt = new Date(Date.now() - 60_000).toISOString();
    const { kId } = cacheKeysForDb(temp.db, temp.path);
    const legacyId = sentenceCacheId(learnerId, LEGACY_CTX(), "Legacy fact.", kId);
    temp.db.prepare("INSERT INTO sentence_facts (learner_id, id, key_generation, key_version, created_at) VALUES (?, ?, 'gen-legacy', 1, ?)")
      .run(learnerId, legacyId, createdAt);
    temp.db.prepare(`INSERT INTO sentence_memory_legacy (learner_id, has_preferences, preferences_json, cache_revision)
      VALUES (?, 0, NULL, 0) ON CONFLICT (learner_id) DO NOTHING`).run(learnerId);

    const noLegacy = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { context: V2_CONTEXT, readOnly: true, factAnswer: () => ({ text: "checked" }) }), ["Legacy fact."]);
    expect(noLegacy.misses).toEqual(["Legacy fact."]);

    const rekeyed = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { context: V2_CONTEXT, legacyContext: LEGACY_CTX(), readOnly: true, factAnswer: () => ({ text: "checked" }) }), ["Legacy fact."]);
    expect(rekeyed.misses).toEqual([]);
    expect(rekeyed.facts).toEqual(new Set(["Legacy fact."]));
    const newId = sentenceCacheId(learnerId, sentenceContext(V2_CONTEXT), "Legacy fact.", kId);
    expect(temp.db.prepare("SELECT key_version, key_generation, created_at FROM sentence_facts WHERE learner_id = ? AND id = ?").get(learnerId, newId))
      .toEqual({ key_version: 2, key_generation: "gen-legacy", created_at: createdAt });
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM sentence_memory_legacy WHERE learner_id = ?").get(learnerId)).toEqual({ n: 0 });
  });

  it("deriveSentenceResult stores the transformed answer and a checked fact without overwriting the target", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    planSentenceResults<{ text: string }>(planOptions(learnerId), ["She go to school."]).commit(
      new Map([["She go to school.", { text: "She goes to school." }]]));

    expect(deriveSentenceResult<{ text: string }>(
      planOptions(learnerId), "She go to school.", "She goes to school.",
      (input) => ({ text: `${input.text} (derived)` }))).toBe(true);
    const derived = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { readOnly: true }), ["She goes to school."]);
    expect(derived.hits.get("She goes to school.")).toEqual([{ text: "She goes to school. (derived)" }]);
    expect(derived.facts.size).toBe(0);

    // Never overwrites an existing target answer or fact.
    expect(deriveSentenceResult<{ text: string }>(
      planOptions(learnerId), "She go to school.", "She goes to school.",
      () => ({ text: "overwritten" }))).toBe(true);
    const still = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { readOnly: true }), ["She goes to school."]);
    expect(still.hits.get("She goes to school.")).toEqual([{ text: "She goes to school. (derived)" }]);

    // Fact-only source without factAnswer: the fact propagates, no payload.
    const { kId } = cacheKeysForDb(temp.db, temp.path);
    const factId = sentenceCacheId(learnerId, sentenceContext(CONTEXT), "Fact source.", kId);
    temp.db.prepare("INSERT INTO sentence_facts (learner_id, id, key_generation, key_version, created_at) VALUES (?, ?, 'gen', 2, ?)")
      .run(learnerId, factId, new Date().toISOString());
    expect(deriveSentenceResult<{ text: string }>(
      planOptions(learnerId), "Fact source.", "Fact derived.", (input) => input)).toBe(true);
    const fromFact = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { readOnly: true, factAnswer: () => ({ text: "checked" }) }), ["Fact derived."]);
    expect(fromFact.misses).toEqual([]);
    expect(fromFact.facts).toEqual(new Set(["Fact derived."]));

    // Unknown source and stale epoch both store nothing.
    expect(deriveSentenceResult<{ text: string }>(
      planOptions(learnerId), "Unknown source.", "Unknown derived.", (input) => input)).toBe(false);
    expect(deriveSentenceResult<{ text: string }>(
      planOptions(learnerId, { epoch: 9 }), "She go to school.", "Stale derived.", (input) => input)).toBe(false);
    const stale = planSentenceResults<{ text: string }>(
      planOptions(learnerId, { readOnly: true }), ["Stale derived.", "Unknown derived."]);
    expect(stale.misses).toEqual(["Stale derived.", "Unknown derived."]);
  });
});
