import { describe, expect, it } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { normalizeProviderAudioUsage, normalizeProviderUsage } from "@/server/usage";
import { usagePriceForProviderModel } from "@/server/usage/prices";
import { readDailyModelUsage, recordModelUsage } from "@/server/usage/counter";
import { createTempDb } from "./helpers/db";

describe("daily model usage", () => {
  it("aggregates by learner, provider, task and UTC day with cost, cache rate and unknown price", () => {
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
      }, usagePriceForProviderModel("groq", "openai/gpt-oss-120b"));
      expect(usage?.costMicros).not.toBeNull();
      recordModelUsage({ learnerId: learner.id, provider: "groq", task: "writing", model: "openai/gpt-oss-120b",
        usage, now, db: temp.db });
      recordModelUsage({ learnerId: learner.id, provider: "groq", task: "writing", model: "openai/gpt-oss-120b",
        usage: null, now, db: temp.db });

      expect(readDailyModelUsage(learner.id, { day: "2026-11-18", db: temp.db })).toEqual([{
        day: "2026-11-18",
        provider: "groq",
        task: "writing",
        requests: 2,
        inputTokens: 100,
        cacheReadTokens: 50,
        outputTokens: 20,
        audioSeconds: null,
        costMicros: null,
        priceStatus: "price unknown",
        cacheHitRate: 0.5,
      }]);
      expect(readDailyModelUsage("other-learner", { db: temp.db })).toEqual([]);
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
        priceStatus: "known",
        cacheHitRate: null,
      }]);
    } finally {
      temp.cleanup();
    }
  });
});
