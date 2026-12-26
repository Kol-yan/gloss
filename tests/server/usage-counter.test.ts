import { describe, expect, it } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { normalizeProviderAudioUsage, normalizeProviderUsage } from "@/server/usage";
import { usagePriceForProviderModel } from "@/server/usage/prices";
import { readDailyModelUsage, readMonthlyAnsweredFromMemory, readMonthlyRoleModelUsage, recordModelUsage } from "@/server/usage/counter";
import { createTempDb } from "./helpers/db";

// A provider answer with 1,700 input (1,200 cached), 250 visible and 50 reasoning output.
function answerUsage(input = 1700, cached = 1200, visible = 250, reasoning = 50) {
  return normalizeProviderUsage("openai", {
    usage: {
      prompt_tokens: input,
      completion_tokens: visible + reasoning,
      prompt_tokens_details: { cached_tokens: cached },
      completion_tokens_details: { reasoning_tokens: reasoning },
    },
  });
}

describe("per-operation usage", () => {
  const now = new Date("2026-11-18T12:00:00.000Z");
  const groq = "openai/gpt-oss-120b";

  function call(temp: ReturnType<typeof createTempDb>, learnerId: string, input: Partial<Parameters<typeof recordModelUsage>[0]>) {
    recordModelUsage({ learnerId, provider: "groq", task: "writing", model: groq, usage: null, now, db: temp.db, ...input });
  }

  it("counts 3 attempts, 2 answers and 1 measured answer, and averages the full 2,000 tokens", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      call(temp, learner.id, { role: "proofread", usage: answerUsage(), answered: true, measured: true });
      call(temp, learner.id, { role: "proofread", usage: null, answered: true, measured: false });
      call(temp, learner.id, { role: "proofread", usage: null, answered: false, measured: false });

      expect(readMonthlyRoleModelUsage(learner.id, "2026-11", { db: temp.db })).toEqual([{
        role: "proofread",
        provider: "groq",
        requests: 3,
        answers: 2,
        measuredResponses: 1,
        fallbackSwitches: 0,
        inputTokens: 1700,
        cacheReadTokens: 1200,
        outputTokens: 300,
        reasoningTokens: 50,
        averageTokens: 2000,
        audioSeconds: 0,
        audioUnknownRequests: 0,
      }]);
    } finally {
      temp.cleanup();
    }
  });

  it("gives null average when no attempt reported token counts", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      call(temp, learner.id, { role: "proofread", usage: null, answered: false, measured: false });

      expect(readMonthlyRoleModelUsage(learner.id, "2026-11", { db: temp.db })).toEqual([
        expect.objectContaining({ requests: 1, answers: 0, measuredResponses: 0, averageTokens: null }),
      ]);
    } finally {
      temp.cleanup();
    }
  });

  it("counts a fallback attempt on its own provider and adds no tokens for the refused main attempt", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      call(temp, learner.id, { role: "proofread", usage: null, answered: false, measured: false });
      recordModelUsage({ learnerId: learner.id, provider: "openrouter", task: "writing", model: groq,
        role: "proofread", usage: answerUsage(), answered: true, measured: true, fallback: true, now, db: temp.db });

      expect(readMonthlyRoleModelUsage(learner.id, "2026-11", { db: temp.db })).toEqual([
        expect.objectContaining({ provider: "groq", requests: 1, answers: 0, measuredResponses: 0,
          fallbackSwitches: 0, inputTokens: 0, outputTokens: 0, averageTokens: null }),
        expect.objectContaining({ provider: "openrouter", requests: 1, answers: 1, measuredResponses: 1,
          fallbackSwitches: 1, inputTokens: 1700, outputTokens: 300, reasoningTokens: 50, averageTokens: 2000 }),
      ]);
    } finally {
      temp.cleanup();
    }
  });

  it("keeps audio usage in the daily totals but adds no tokens when the answer is not measured", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const price = usagePriceForProviderModel("meta", "muse-voice-transcribe-1.0");
      const usage = normalizeProviderAudioUsage("audio", { audioSeconds: 2 }, price);
      recordModelUsage({ learnerId: learner.id, provider: "meta", task: "dictation", model: "muse-voice-transcribe-1.0",
        role: "dictation_asr", usage, answered: true, measured: false, now, db: temp.db });

      expect(readDailyModelUsage(learner.id, { db: temp.db })).toEqual([expect.objectContaining({ audioSeconds: 2, costMicros: 100 })]);
      expect(readMonthlyRoleModelUsage(learner.id, "2026-11", { db: temp.db })).toEqual([
        expect.objectContaining({ role: "dictation_asr", requests: 1, answers: 1, measuredResponses: 0,
          inputTokens: 0, outputTokens: 0, averageTokens: null }),
      ]);
    } finally {
      temp.cleanup();
    }
  });

  it("rejects flags that contradict each other and an unusable role", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      expect(() => call(temp, learner.id, { measured: true, usage: null })).toThrow(TypeError);
      expect(() => call(temp, learner.id, { measured: true, answered: false, usage: answerUsage() })).toThrow(TypeError);
      expect(() => call(temp, learner.id, { role: "Proofread Text", usage: null })).toThrow(TypeError);
      expect(readDailyModelUsage(learner.id, { db: temp.db })).toEqual([]);
    } finally {
      temp.cleanup();
    }
  });

  it("assigns calls without a role to the unassigned operation and defaults to a measured answer", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      call(temp, learner.id, { usage: answerUsage() });

      expect(readMonthlyRoleModelUsage(learner.id, "2026-11", { db: temp.db })).toEqual([
        expect.objectContaining({ role: "unassigned", answers: 1, measuredResponses: 1, averageTokens: 2000 }),
      ]);
    } finally {
      temp.cleanup();
    }
  });

  it("keeps proofreading and dictation cleanup apart and reconciles with the daily totals", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const cleanupUsage = normalizeProviderUsage("openai", {
        usage: { prompt_tokens: 600, completion_tokens: 150 },
      });
      call(temp, learner.id, { role: "proofread", usage: answerUsage(), answered: true, measured: true });
      call(temp, learner.id, { role: "dictation_cleanup", usage: cleanupUsage, answered: true, measured: true });
      // Next day, same provider: a refusal.
      call(temp, learner.id, { role: "proofread", usage: null, answered: false, measured: false,
        now: new Date("2026-11-19T09:00:00.000Z") });

      const roles = readMonthlyRoleModelUsage(learner.id, "2026-11", { db: temp.db });
      expect(roles).toEqual([
        expect.objectContaining({ role: "proofread", requests: 2, answers: 1, measuredResponses: 1,
          inputTokens: 1700, cacheReadTokens: 1200, outputTokens: 300, reasoningTokens: 50, averageTokens: 2000 }),
        expect.objectContaining({ role: "dictation_cleanup", requests: 1, answers: 1, measuredResponses: 1,
          inputTokens: 600, outputTokens: 150, reasoningTokens: 0, averageTokens: 750 }),
      ]);

      // Reconciliation: requests and input/cache match the daily totals; daily
      // output excludes reasoning, so role output minus reasoning must equal it.
      const daily = readDailyModelUsage(learner.id, { db: temp.db });
      const dailyRequests = daily.reduce((sum, row) => sum + row.requests, 0);
      const roleRequests = roles.reduce((sum, row) => sum + row.requests, 0);
      expect(roleRequests).toBe(dailyRequests);
      expect(roles.reduce((sum, row) => sum + row.inputTokens, 0))
        .toBe(daily.reduce((sum, row) => sum + row.inputTokens, 0));
      expect(roles.reduce((sum, row) => sum + row.cacheReadTokens, 0))
        .toBe(daily.reduce((sum, row) => sum + row.cacheReadTokens, 0));
      expect(roles.reduce((sum, row) => sum + row.outputTokens - row.reasoningTokens, 0))
        .toBe(daily.reduce((sum, row) => sum + row.outputTokens, 0));
    } finally {
      temp.cleanup();
    }
  });

  it("reads only the learner's own UTC month", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const other = createByokSession({ db: temp.db }).learner;
      call(temp, learner.id, { role: "proofread", usage: null, answered: false, measured: false,
        now: new Date("2026-10-31T23:59:00.000Z") });
      call(temp, learner.id, { role: "proofread", usage: null, answered: false, measured: false,
        now: new Date("2026-11-01T00:00:00.000Z") });
      call(temp, learner.id, { role: "proofread", usage: null, answered: false, measured: false,
        now: new Date("2026-11-30T23:59:00.000Z") });
      call(temp, learner.id, { role: "proofread", usage: null, answered: false, measured: false,
        now: new Date("2026-12-01T00:00:00.000Z") });
      call(temp, other.id, { role: "proofread", usage: answerUsage(), answered: true, measured: true, now });

      expect(readMonthlyRoleModelUsage(learner.id, "2026-11", { db: temp.db })).toEqual([
        expect.objectContaining({ requests: 2, measuredResponses: 0 }),
      ]);
      expect(readMonthlyRoleModelUsage(other.id, "2026-11", { db: temp.db })).toEqual([
        expect.objectContaining({ requests: 1, measuredResponses: 1 }),
      ]);
      expect(() => readMonthlyRoleModelUsage(learner.id, "2026-13", { db: temp.db })).toThrow(TypeError);
    } finally {
      temp.cleanup();
    }
  });

  it("writes both aggregates in one transaction", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      temp.db.exec(`CREATE TRIGGER refuse_role_usage BEFORE INSERT ON model_usage_role_daily
        BEGIN SELECT RAISE(ABORT, 'refused'); END;`);

      expect(() => call(temp, learner.id, { role: "proofread", usage: answerUsage(), answered: true, measured: true }))
        .toThrow();
      expect(readDailyModelUsage(learner.id, { db: temp.db })).toEqual([]);
    } finally {
      temp.cleanup();
    }
  });
});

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
      expect(usagePriceForProviderModel("openrouter", "meta/muse-ember-1.1")?.rates).toMatchObject({
        freshInput: { microsPerMillionTokens: 70_000, status: "estimated" },
        cacheRead: { microsPerMillionTokens: 2_000, status: "estimated" },
        output: { microsPerMillionTokens: 350_000, status: "estimated" },
      });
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

describe("answered from memory counter", () => {
  function run(temp: ReturnType<typeof createTempDb>, learnerId: string, table: "check_runs" | "detect_runs", input: { status?: string; cached?: number; at?: string; epoch?: number; seq: number }) {
    if (table === "check_runs") {
      temp.db.prepare(`INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at, text_epoch, cached_sentences, sent_sentences)
        VALUES (?, ?, ?, '', 0, 'mock', 'mock-model', ?, ?, ?, ?, 0)`)
        .run(`run-${learnerId}-${input.seq}`, learnerId, `req-${learnerId}-${input.seq}`, input.status ?? "ok", input.at ?? "2026-11-10T12:00:00.000Z", input.epoch ?? 0, input.cached ?? 0);
    } else {
      const status = input.status ?? "ok";
      temp.db.prepare(`INSERT INTO detect_runs (id, learner_id, request_id, fingerprint, provider, model, status, created_at, text_epoch, cached_sentences, sent_sentences, response_json)
        VALUES (?, ?, ?, '', 'mock', 'mock-model', ?, ?, ?, ?, 0, ?)`)
        .run(`drun-${learnerId}-${input.seq}`, learnerId, `dreq-${learnerId}-${input.seq}`, status, input.at ?? "2026-11-10T12:00:00.000Z", input.epoch ?? 0, input.cached ?? 0, status === "ok" ? "{}" : null);
    }
  }

  it("sums answered check and detect runs in the UTC month, excluding other statuses, other learners and other months", () => {
    const temp = createTempDb();
    try {
      const a = createByokSession({ db: temp.db }).learner;
      const b = createByokSession({ db: temp.db }).learner;
      run(temp, a.id, "check_runs", { cached: 3, seq: 1 });
      run(temp, a.id, "detect_runs", { cached: 4, seq: 2 });
      run(temp, a.id, "check_runs", { cached: 9, status: "pending", seq: 3 });
      run(temp, a.id, "check_runs", { cached: 9, status: "failed", seq: 4 });
      run(temp, a.id, "detect_runs", { cached: 9, status: "unknown", seq: 5 });
      run(temp, a.id, "check_runs", { cached: 9, at: "2026-10-31T23:59:59.999Z", seq: 6 });
      run(temp, a.id, "check_runs", { cached: 9, at: "2026-12-01T00:00:00.000Z", seq: 7 });
      run(temp, b.id, "check_runs", { cached: 9, seq: 8 });
      expect(readMonthlyAnsweredFromMemory(a.id, "2026-11", { db: temp.db })).toBe(7);
      expect(readMonthlyAnsweredFromMemory(b.id, "2026-11", { db: temp.db })).toBe(9);
      expect(readMonthlyAnsweredFromMemory(a.id, "2026-10", { db: temp.db })).toBe(9);
    } finally { temp.cleanup(); }
  });

  it("is zero with no runs, and keeps the numeric count after Forget my texts", async () => {
    const temp = createTempDb();
    try {
      const { forgetTexts } = await import("@/server/privacy/text-storage");
      const a = createByokSession({ db: temp.db }).learner;
      expect(readMonthlyAnsweredFromMemory(a.id, "2026-11", { db: temp.db })).toBe(0);
      run(temp, a.id, "check_runs", { cached: 5, seq: 1 });
      expect(readMonthlyAnsweredFromMemory(a.id, "2026-11", { db: temp.db })).toBe(5);
      forgetTexts(a.id, temp.db, temp.path);
      // Usage counts are retained across Forget, like the daily totals.
      expect(readMonthlyAnsweredFromMemory(a.id, "2026-11", { db: temp.db })).toBe(5);
    } finally { temp.cleanup(); }
  });
});
