import { readFileSync, unlinkSync } from "node:fs";
import { createDecipheriv } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  SENTENCE_CACHE_MAX_PER_LEARNER,
  clearLearnerSentenceResults,
  clearUnreadableSentenceResults,
  expireSentenceResults,
  planSentenceResults,
  sentenceCacheId,
  sentenceContext,
  type SentenceContextParts,
} from "@/server/sentence-cache";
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

function planOptions(learnerId: string, extra: Partial<Parameters<typeof planSentenceResults>[0]> = {}) {
  return {
    db: temp!.db,
    dbPath: temp!.path,
    learnerId,
    context: CONTEXT,
    epoch: 0,
    ...extra,
  };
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

  it("expires rows past the lifetime and evicts past the cap", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const oldAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    temp.db
      .prepare(
        `INSERT INTO sentence_results (id, learner_id, ctx, created_at, used_at, nonce, ciphertext, key_generation, served_model, bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?, '', '', 32)`,
      )
      .run("old-row", learnerId, "ctx", oldAt, oldAt, Buffer.alloc(12), Buffer.alloc(32));
    expect(expireSentenceResults(temp.db, Date.now())).toBe(1);

    const batch = new Map<string, { n: number }>();
    for (let i = 0; i < SENTENCE_CACHE_MAX_PER_LEARNER + 10; i++) {
      batch.set(`Sentence number ${i}.`, { n: i });
    }
    planSentenceResults<{ n: number }>(planOptions(learnerId), [...batch.keys()]).commit(batch);
    const count = (
      temp.db.prepare("SELECT COUNT(*) AS n FROM sentence_results WHERE learner_id = ?").get(learnerId) as {
        n: number;
      }
    ).n;
    expect(count).toBe(SENTENCE_CACHE_MAX_PER_LEARNER);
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
});
