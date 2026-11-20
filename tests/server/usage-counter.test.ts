import { describe, expect, it } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { normalizeProviderAudioUsage, normalizeProviderUsage } from "@/server/usage";
import { usagePriceForProviderModel } from "@/server/usage/prices";
import { readDailyModelUsage, recordModelUsage } from "@/server/usage/counter";
import { createTempDb } from "./helpers/db";

describe("daily model usage", () => {
  it("keeps the known daily sum and counts unpriced requests separately", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const now = new Date("2026-11-18T00:30:00.000Z");
      const usage = normalizeProviderUsage("openai", {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_tokens_details: { cached_tokens: 50 },
          completion_tokens_details: { reasoning_tokens: 0 },
        },
      }, usagePriceForProviderModel("meta", "muse-spark-1.3"));
      expect(usage?.costMicros).not.toBeNull();
      recordModelUsage({ learnerId: learner.id, provider: "meta", task: "practice", model: "muse-spark-1.3",
        usage, now, db: temp.db });
      recordModelUsage({ learnerId: learner.id, provider: "meta", task: "practice", model: "muse-spark-1.3",
        usage: null, now, db: temp.db });

      expect(readDailyModelUsage(learner.id, { day: "2026-11-18", db: temp.db })).toEqual([{
        day: "2026-11-18",
        provider: "meta",
        task: "practice",
        requests: 2,
        inputTokens: 100,
        cacheReadTokens: 50,
        outputTokens: 20,
        audioSeconds: null,
        costMicros: usage?.costMicros ?? null,
        unpricedRequests: 1,
        priceStatus: "known",
        cacheHitRate: 0.5,
      }]);
      expect(readDailyModelUsage("other-learner", { db: temp.db })).toEqual([]);
    } finally {
      temp.cleanup();
    }
  });

  it("counts a provider-reported cost even when the model has no local price", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const usage = normalizeProviderUsage("openrouter", {
        usage: { prompt_tokens: 40, completion_tokens: 10, cost: 0.005122 },
      });
      expect(usage).toMatchObject({ costMicros: 5_122, costSource: "reported", priceStatus: "unknown" });
      recordModelUsage({ learnerId: learner.id, provider: "openrouter", task: "practice",
        model: "meta/muse-spark-1.3", usage, now: new Date("2026-11-18T12:00:00.000Z"), db: temp.db });

      expect(readDailyModelUsage(learner.id, { db: temp.db })).toEqual([expect.objectContaining({
        provider: "openrouter",
        task: "practice",
        requests: 1,
        costMicros: 5_122,
        unpricedRequests: 0,
        priceStatus: "known",
      })]);
    } finally {
      temp.cleanup();
    }
  });

  it("does not mark provider-reported OpenRouter costs as estimated", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const price = usagePriceForProviderModel("openrouter", "openai/gpt-oss-120b");
      const usage = normalizeProviderUsage("openrouter", {
        usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.0002 },
      }, price);
      expect(usage).toMatchObject({
        reportedCostMicros: 200,
        costMicros: 200,
        costSource: "reported",
        priceStatus: "estimated",
      });
      recordModelUsage({ learnerId: learner.id, provider: "openrouter", task: "writing",
        model: "openai/gpt-oss-120b", usage, now: new Date("2026-11-18T12:00:00.000Z"), db: temp.db });

      expect(readDailyModelUsage(learner.id, { db: temp.db })).toEqual([expect.objectContaining({
        provider: "openrouter",
        task: "writing",
        costMicros: 200,
        unpricedRequests: 0,
        priceStatus: "known",
      })]);
    } finally {
      temp.cleanup();
    }
  });

  it("keeps a legacy incomplete cost total unavailable after newer priced calls", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const now = new Date("2026-11-18T12:00:00.000Z");
      const price = usagePriceForProviderModel("meta", "muse-spark-1.3");
      const usage = normalizeProviderUsage("openai", {
        usage: { prompt_tokens: 40, completion_tokens: 10 },
      }, price);
      recordModelUsage({ learnerId: learner.id, provider: "meta", task: "practice",
        model: "muse-spark-1.3", usage, now, db: temp.db });
      temp.db.prepare(`UPDATE model_usage_daily
        SET cost_micros = NULL, unpriced_requests = NULL, price_unknown = 1
        WHERE learner_id = ? AND provider = 'meta'`).run(learner.id);

      recordModelUsage({ learnerId: learner.id, provider: "meta", task: "practice",
        model: "muse-spark-1.3", usage, now, db: temp.db });

      expect(readDailyModelUsage(learner.id, { db: temp.db })).toEqual([expect.objectContaining({
        costMicros: null,
        unpricedRequests: null,
        priceStatus: "price unknown",
      })]);
    } finally {
      temp.cleanup();
    }
  });

  it("preserves known dictation duration and computed audio cost", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const now = new Date("2026-11-18T12:00:00.000Z");
      const price = usagePriceForProviderModel("meta", "muse-voice-transcribe-1.0");
      const first = normalizeProviderUsage("audio", { audioSeconds: 2 }, price);
      const second = normalizeProviderUsage("audio", { audioSeconds: 3 }, price);
      expect(first).toMatchObject({ audioSeconds: 2, costMicros: 100, priceStatus: "known" });
      expect(second).toMatchObject({ audioSeconds: 3, costMicros: 150, priceStatus: "known" });
      recordModelUsage({ learnerId: learner.id, provider: "meta", task: "dictation",
        model: "muse-voice-transcribe-1.0", usage: first, now, db: temp.db });
      recordModelUsage({ learnerId: learner.id, provider: "meta", task: "dictation",
        model: "muse-voice-transcribe-1.0", usage: second, now, db: temp.db });

      expect(readDailyModelUsage(learner.id, { day: "2026-11-18", db: temp.db })).toEqual([{
        day: "2026-11-18",
        provider: "meta",
        task: "dictation",
        requests: 2,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        audioSeconds: 5,
        costMicros: 250,
        unpricedRequests: 0,
        priceStatus: "known",
        cacheHitRate: null,
      }]);
    } finally {
      temp.cleanup();
    }
  });

  it("retains OpenRouter dictation duration in the usage counter", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const now = new Date("2026-11-18T12:00:00.000Z");
      const price = usagePriceForProviderModel("openrouter", "meta/muse-voice-transcribe-1.0");
      expect(price?.audio).toMatchObject({ microsPerSecond: 50, status: "known" });
      expect(usagePriceForProviderModel("openrouter", "meta/muse-spark-1.3")).toBeUndefined();
      const usage = normalizeProviderAudioUsage("openrouter", {
        text: "Hello", usage: { seconds: 2, cost: 0.0001 },
      }, price);
      expect(usage).toMatchObject({ audioSeconds: 2, costMicros: 100, priceStatus: "known" });
      expect(usage?.reportedCostMicros).toBe(100);
      expect(normalizeProviderAudioUsage("openrouter", { text: "Hello", duration: 2 }, price))
        .toMatchObject({ audioSeconds: 2, costMicros: 100, priceStatus: "known" });
      expect(normalizeProviderAudioUsage("openrouter", { text: "Hello" }, price))
        .toMatchObject({ audioSeconds: null, costMicros: null, priceStatus: "unknown" });
      expect(normalizeProviderAudioUsage("openrouter", { text: "Hello", duration: 2 }))
        .toMatchObject({ audioSeconds: 2, costMicros: null, priceStatus: "unknown" });
      recordModelUsage({ learnerId: learner.id, provider: "openrouter", task: "dictation",
        model: "meta/muse-voice-transcribe-1.0", usage, now, db: temp.db });

      expect(readDailyModelUsage(learner.id, { day: "2026-11-18", db: temp.db })).toEqual([{
        day: "2026-11-18",
        provider: "openrouter",
        task: "dictation",
        requests: 1,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        audioSeconds: 2,
        costMicros: 100,
        unpricedRequests: 0,
        priceStatus: "known",
        cacheHitRate: null,
      }]);
    } finally {
      temp.cleanup();
    }
  });
});
