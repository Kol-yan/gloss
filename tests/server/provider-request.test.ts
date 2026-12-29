import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@/server/config";
import { metaChat, type MetaChatInput } from "@/server/models/meta";
import {
  PRACTICE_TRANSLATION_MAX_COST_MICROS,
  WORD_MEANING_MAX_COST_MICROS,
  sendProviderRequest,
  withBudgetedCall,
} from "@/server/budget/provider-request";
import { reserve } from "@/server/budget";
import { createTempDb, insertLearner } from "./helpers/db";
import { createBudgetedModelFixture, makeTestWav, TEST_BYOK_KEY } from "./helpers/budgeted-model-call";

const config = loadConfig({ META_API_KEY: "meta-test-key" });
const openRouterConfig = loadConfig({
  META_API_KEY: "meta-test-key",
  OPENROUTER_API_KEY: TEST_BYOK_KEY,
});
const input: MetaChatInput = {
  model: "muse-spark-1.3",
  messages: [{ role: "user", content: "A bounded prompt." }],
  jsonSchema: { name: "reply", schema: { type: "object", properties: { reply: { type: "string" } } } },
  maxTokens: 2048,
};
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function chatResponse() {
  return Response.json({ choices: [{ finish_reason: "stop", message: { content: '{"reply":"ok"}' } }] });
}

describe("mandatory provider budget transport", () => {
  it("rejects a direct transport call without an installed reservation", async () => {
    await expect(sendProviderRequest("https://meta.test/v1/chat/completions", {}, {
      timeoutMs: 1000, config,
    })).rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("preserves the accepted OpenRouter usage include request shape", async () => {
    fetchMock.mockResolvedValue(chatResponse());
    const openRouterInput = { ...input, model: "openai/gpt-oss-120b" };
    const fixture = createBudgetedModelFixture(openRouterInput, openRouterConfig, {
      provider: "openrouter",
      apiKey: TEST_BYOK_KEY,
    });
    const payload = {
        model: openRouterInput.model,
      messages: openRouterInput.messages,
      max_tokens: openRouterInput.maxTokens,
      reasoning: { enabled: true },
      response_format: {
        type: "json_schema",
        json_schema: { name: "reply", strict: true, schema: openRouterInput.jsonSchema.schema },
      },
      usage: { include: true },
      provider: {
        require_parameters: true,
      },
    };

    try {
      await expect(fixture.run(() => sendProviderRequest(
        "https://openrouter.ai/api/v1/chat/completions",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${fixture.providerCall.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        },
        { timeoutMs: 1000, config: openRouterConfig },
      ))).resolves.toMatchObject({ bodyText: expect.stringContaining('"choices"') });
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      fixture.cleanup();
    }
  });

  it("rejects injected OpenRouter routing: sort, caps, data_collection, fallbacks", async () => {
    const openRouterInput = { ...input, model: "openai/gpt-oss-120b" };
    const fixture = createBudgetedModelFixture(openRouterInput, openRouterConfig, {
      provider: "openrouter",
      apiKey: TEST_BYOK_KEY,
    });
    for (const provider of [
      { require_parameters: true, sort: "throughput" },
      { require_parameters: true, max_price: { prompt: 0.16, completion: 0.66 } },
      { require_parameters: true, data_collection: "deny" },
      { require_parameters: true, allow_fallbacks: true },
      { require_parameters: true, allow_fallbacks: false },
    ]) {
      fetchMock.mockReset();
      const payload = {
        model: openRouterInput.model,
        messages: openRouterInput.messages,
        max_tokens: openRouterInput.maxTokens,
        reasoning: { enabled: true },
        response_format: {
          type: "json_schema",
          json_schema: { name: "reply", strict: true, schema: openRouterInput.jsonSchema.schema },
        },
        provider,
      };
      await expect(fixture.run(() => sendProviderRequest(
        "https://openrouter.ai/api/v1/chat/completions",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${fixture.providerCall.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        },
        { timeoutMs: 1000, config: openRouterConfig },
      ))).rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
      expect(fetchMock).not.toHaveBeenCalled();
    }
    fixture.cleanup();
  });

  it("rejects a missing provider block for plain models and any block for presets", async () => {
    const openRouterInput = { ...input, model: "muse-spark-1.3" };
    const fixture = createBudgetedModelFixture(openRouterInput, openRouterConfig, {
      provider: "openrouter",
      apiKey: TEST_BYOK_KEY,
    });
    const payload = {
      messages: input.messages,
      max_tokens: input.maxTokens,
      reasoning: { enabled: true },
      response_format: {
        type: "json_schema",
        json_schema: { name: "reply", strict: true, schema: input.jsonSchema.schema },
      },
    };
    // Plain model without the require_parameters block: refused.
    await expect(fixture.run(() => sendProviderRequest(
      "https://openrouter.ai/api/v1/chat/completions",
      { method: "POST",
        headers: { authorization: `Bearer ${fixture.providerCall.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ ...payload, model: "muse-spark-1.3" }) },
      { timeoutMs: 1000, config: openRouterConfig },
    ))).rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
    expect(fetchMock).not.toHaveBeenCalled();
    fixture.cleanup();
  });

  it("rejects any provider block on a preset model", async () => {
    const temp = createTempDb();
    try {
      const learnerId = insertLearner(temp.db);
      temp.db.prepare("UPDATE learners SET funding_source = ? WHERE id = ?").run("byok", learnerId);
      const now = new Date();
      const reservation = reserve({ learnerId, kind: "detect", role: "detect",
        requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 },
        { db: temp.db, now, config: openRouterConfig });
      const policy = {
        provider: "openrouter",
        operation: "chat" as const,
        model: "@preset/main",
        apiKey: TEST_BYOK_KEY,
        price: { kind: "text" as const, inputUsdPerMTok: 0, outputUsdPerMTok: 0 },
        priceKnown: false,
        task: "writing" as const,
        jsonSchema: { name: "reply", schema: input.jsonSchema.schema },
      };
      const body = {
        model: "@preset/main",
        messages: input.messages,
        max_tokens: input.maxTokens,
        reasoning: { enabled: true },
        response_format: {
          type: "json_schema",
          json_schema: { name: "reply", strict: true, schema: input.jsonSchema.schema },
        },
        provider: { require_parameters: true },
      };
      await expect(withBudgetedCall(reservation.id,
        { db: temp.db, now, config: openRouterConfig, reservation, providerCall: policy },
        () => sendProviderRequest(
          "https://openrouter.ai/api/v1/chat/completions",
          { method: "POST",
            headers: { authorization: `Bearer ${TEST_BYOK_KEY}`, "content-type": "application/json" },
            body: JSON.stringify(body) },
          { timeoutMs: 1000, config: openRouterConfig },
        ))).rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      temp.cleanup();
    }
  });

  it("still rejects malformed OpenRouter usage request shapes", async () => {
    const openRouterInput = { ...input, model: "openai/gpt-oss-120b" };
    const fixture = createBudgetedModelFixture(openRouterInput, openRouterConfig, {
      provider: "openrouter",
      apiKey: TEST_BYOK_KEY,
    });
    const payload = {
      model: openRouterInput.model,
      messages: openRouterInput.messages,
      max_tokens: openRouterInput.maxTokens,
      reasoning_effort: "low",
      response_format: {
        type: "json_schema",
        json_schema: { name: "reply", strict: true, schema: openRouterInput.jsonSchema.schema },
      },
      usage: { include: "yes" },
      provider: {
        require_parameters: true,
        data_collection: "deny",
        max_price: { prompt: 0.7, completion: 1.9 },
      },
    };

    try {
      await expect(fixture.run(() => sendProviderRequest(
        "https://openrouter.ai/api/v1/chat/completions",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${fixture.providerCall.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        },
        { timeoutMs: 1000, config: openRouterConfig },
      ))).rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fixture.cleanup();
    }
  });

  it("consumes one dispatch claim under concurrent reuse of the same reservation", async () => {
    fetchMock.mockResolvedValue(chatResponse());
    const fixture = createBudgetedModelFixture(input, config);
    try {
      const results = await Promise.allSettled([
        fixture.run(() => metaChat(input, { config })),
        fixture.run(() => metaChat(input, { config })),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fixture.db.prepare("SELECT COUNT(*) AS n FROM budget_dispatches WHERE reservation_id = ?")
        .get(fixture.reservation.id)?.n).toBe(1);
    } finally {
      fixture.cleanup();
    }
  });

  it("blocks under-reserved and oversized payloads before fetch", async () => {
    const under = createBudgetedModelFixture(input, config, { maxCostMicros: 1 });
    try {
      await expect(under.run(() => metaChat(input, { config }))).rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
    } finally {
      under.cleanup();
    }

    const oversizedInput = { ...input, messages: [{ role: "user" as const, content: "x".repeat(100_001) }] };
    const oversized = createBudgetedModelFixture(oversizedInput, config);
    try {
      await expect(oversized.run(() => metaChat(oversizedInput, { config })))
        .rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
    } finally {
      oversized.cleanup();
    }

    const emptyMessageFlood = { ...input, messages: Array.from({ length: 10_000 }, () => ({ role: "user" as const, content: "" })) };
    const flood = createBudgetedModelFixture(emptyMessageFlood, config);
    try {
      await expect(flood.run(() => metaChat(emptyMessageFlood, { config })))
        .rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
    } finally {
      flood.cleanup();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("enforces the practice translation role cost ceiling at dispatch", async () => {
    const translationInput: MetaChatInput = {
      model: "muse-spark-1.3",
      messages: [{ role: "user", content: "Translate the meaning." }],
      jsonSchema: { name: "practice_meaning_translation", schema: { type: "object" } },
      maxTokens: 2048,
    };
    const fixture = createBudgetedModelFixture(translationInput, config, {
      role: "practice_translation",
      maxCostMicros: PRACTICE_TRANSLATION_MAX_COST_MICROS + 1,
    });
    try {
      await expect(fixture.run(() => metaChat(translationInput, { config })))
        .rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fixture.cleanup();
    }
  });

  it("enforces the saved word meaning role cost ceiling at dispatch", async () => {
    const meaningInput: MetaChatInput = {
      model: "muse-spark-1.3",
      messages: [{ role: "user", content: "Define this saved word." }],
      jsonSchema: { name: "saved_word_meaning", schema: { type: "object" } },
      maxTokens: 2048,
    };
    const fixture = createBudgetedModelFixture(meaningInput, config, {
      role: "word_meaning",
      maxCostMicros: WORD_MEANING_MAX_COST_MICROS + 1,
    });
    try {
      await expect(fixture.run(() => metaChat(meaningInput, { config })))
        .rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fixture.cleanup();
    }
  });

  it("rechecks learner funding at send time", async () => {
    const fixture = createBudgetedModelFixture(input, config);
    try {
      fixture.db.prepare("UPDATE learners SET funding_source = 'byok' WHERE id = ?").run(fixture.learnerId);
      await expect(fixture.run(() => metaChat(input, { config }))).rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fixture.cleanup();
    }
  });

  it("rechecks the owner funding expiry against wall clock at send time", async () => {
    const expiry = new Date("2026-11-04T12:00:00.000Z");
    const expiringConfig = loadConfig({ META_API_KEY: "meta-test-key", OWNER_FUNDED_UNTIL: expiry.toISOString() });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(expiry.getTime() - 1));
    const fixture = createBudgetedModelFixture(input, expiringConfig, { now: new Date(expiry.getTime() - 1) });
    try {
      vi.setSystemTime(expiry);
      await expect(fixture.run(() => metaChat(input, { config: expiringConfig })))
        .rejects.toMatchObject({ name: "BudgetExhaustedError" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fixture.cleanup();
    }
  });

  it("rejects a pre-existing transaction before claiming or sending", async () => {
    const fixture = createBudgetedModelFixture(input, config);
    try {
      fixture.db.exec("BEGIN IMMEDIATE");
      await expect(fixture.run(() => metaChat(input, { config })))
        .rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
      fixture.db.exec("ROLLBACK");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(fixture.db.prepare("SELECT COUNT(*) AS n FROM budget_dispatches WHERE reservation_id = ?")
        .get(fixture.reservation.id)?.n).toBe(0);
    } finally {
      if (fixture.db.isTransaction) fixture.db.exec("ROLLBACK");
      fixture.cleanup();
    }
  });

  it("does not send when the dispatch ledger refuses the claim", async () => {
    const fixture = createBudgetedModelFixture(input, config);
    try {
      fixture.db.exec(`CREATE TRIGGER reject_dispatch BEFORE INSERT ON budget_dispatches
        BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END`);
      await expect(fixture.run(() => metaChat(input, { config }))).rejects.toThrow("ledger unavailable");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(fixture.db.prepare("SELECT status FROM usage_reservations WHERE id = ?").get(fixture.reservation.id))
        .toMatchObject({ status: "reserved" });
    } finally {
      fixture.cleanup();
    }
  });

  it("sends the inspected private multipart snapshot after the caller mutates its original FormData", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ transcript: "ok" }));
    const audioInput = { model: "muse-voice-transcribe-1.0", audio: makeTestWav(), purpose: "practice" as const };
    const fixture = createBudgetedModelFixture(audioInput, config, { role: "practice_speech" });
    const originalForm = new FormData();
    originalForm.append("request", new Blob([JSON.stringify({
      mode: "PUSH_TO_TALK", model: audioInput.model, audioEncoding: "WAV", languageBias: ["English"],
    })], { type: "application/json" }));
    originalForm.append("audio", new Blob([audioInput.audio.buffer as ArrayBuffer], { type: "audio/wav" }), "audio.wav");
    try {
      const request = fixture.run(() => sendProviderRequest("https://api.meta.ai/v1/asr/transcribe", {
        method: "POST",
        redirect: "error",
        headers: { Authorization: "Bearer meta-test-key", Accept: "application/json" },
        body: originalForm,
      }, { timeoutMs: 1000, config }));
      originalForm.set("audio", new Blob(["bad"], { type: "audio/wav" }), "bad.wav");
      await expect(request).resolves.toMatchObject({ bodyText: expect.stringContaining("transcript") });
      const outbound = fetchMock.mock.calls[0][1].body as FormData;
      expect(outbound.get("audio")).toBeInstanceOf(Blob);
      expect(await (outbound.get("audio") as Blob).arrayBuffer()).toEqual(audioInput.audio.buffer);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("provider pause scope", () => {
  const openRouterUrl = "https://openrouter.ai/api/v1/chat/completions";
  const groqUrl = "https://api.groq.com/openai/v1/chat/completions";

  function openRouterBody(model: string) {
    return {
      model,
      messages: input.messages,
      max_tokens: 2048,
      reasoning: { enabled: true },
      response_format: {
        type: "json_schema",
        json_schema: { name: "reply", strict: true, schema: input.jsonSchema.schema },
      },
      provider: { require_parameters: true },
    };
  }

  function groqBody(model: string) {
    return {
      model,
      messages: input.messages,
      max_tokens: 2048,
      response_format: {
        type: "json_schema",
        json_schema: { name: "reply", strict: true, schema: input.jsonSchema.schema },
      },
    };
  }

  function jsonHeaders(key: string) {
    return { authorization: `Bearer ${key}`, "content-type": "application/json" };
  }

  it("pauses only the rate-limited OpenRouter model, so the same-provider fallback runs", async () => {
    const pauseKey = ["sk", "or", "v1", "openrouter-model-scope-abcdef123456"].join("-");
    const byokConfig = loadConfig({ META_API_KEY: "meta-test-key" });
    const primaryModel = "openai/gpt-oss-120b";
    const fallbackModel = "openai/gpt-oss-20b";
    fetchMock
      .mockResolvedValueOnce(Response.json(
        { error: { code: 429, message: "retry later" } },
        { status: 429, headers: { "Retry-After": "60" } },
      ))
      .mockResolvedValueOnce(chatResponse());
    const fixture = createBudgetedModelFixture({ ...input, model: primaryModel }, byokConfig, {
      provider: "openrouter",
      apiKey: pauseKey,
      fundingSource: "byok",
    });
    try {
      await expect(fixture.run(() => sendProviderRequest(openRouterUrl, {
        method: "POST",
        headers: jsonHeaders(pauseKey),
        body: JSON.stringify(openRouterBody(primaryModel)),
      }, { timeoutMs: 1000, config: byokConfig })))
        .rejects.toMatchObject({ name: "ModelProviderPausedError" });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // The saved fallback is another OpenRouter model on the same key: the
      // pause belongs to the rate-limited model, not to the provider.
      await expect(withBudgetedCall(fixture.reservation.id, {
        db: fixture.db,
        now: fixture.now,
        config: byokConfig,
        reservation: fixture.reservation,
        providerCall: { ...fixture.providerCall, model: fallbackModel },
        dispatchKind: "fallback",
      }, () => sendProviderRequest(openRouterUrl, {
        method: "POST",
        headers: jsonHeaders(pauseKey),
        body: JSON.stringify(openRouterBody(fallbackModel)),
      }, { timeoutMs: 1000, config: byokConfig })))
        .resolves.toMatchObject({ bodyText: expect.stringContaining('"choices"') });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(fetchMock.mock.calls[1][1].body))).toMatchObject({ model: fallbackModel });

      // A repeat aimed at the rate-limited model stays paused and never
      // reaches the provider.
      const repeat = createBudgetedModelFixture({ ...input, model: primaryModel }, byokConfig, {
        provider: "openrouter",
        apiKey: pauseKey,
        fundingSource: "byok",
        db: fixture.db,
      });
      try {
        await expect(repeat.run(() => sendProviderRequest(openRouterUrl, {
          method: "POST",
          headers: jsonHeaders(pauseKey),
          body: JSON.stringify(openRouterBody(primaryModel)),
        }, { timeoutMs: 1000, config: byokConfig })))
          .rejects.toMatchObject({ name: "ModelProviderPausedError" });
        expect(fetchMock).toHaveBeenCalledTimes(2);
      } finally {
        repeat.cleanup();
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("keeps Groq pauses per model, so its same-provider fallback still runs", async () => {
    const pauseKey = ["groq", "model-scope-credential", "abcdef1234567890"].join("-");
    const byokConfig = loadConfig({ META_API_KEY: "meta-test-key" });
    const primaryModel = "openai/gpt-oss-120b";
    const fallbackModel = "openai/gpt-oss-20b";
    fetchMock
      .mockResolvedValueOnce(Response.json(
        { error: { code: "rate_limit_exceeded", message: "retry later" } },
        { status: 429, headers: { "Retry-After": "60" } },
      ))
      .mockResolvedValueOnce(chatResponse());
    const fixture = createBudgetedModelFixture({ ...input, model: primaryModel }, byokConfig, {
      provider: "openrouter",
      fundingSource: "byok",
    });
    const groqPrimary = { ...fixture.providerCall, provider: "groq" as const, model: primaryModel, apiKey: pauseKey };
    try {
      await expect(withBudgetedCall(fixture.reservation.id, {
        db: fixture.db,
        now: fixture.now,
        config: byokConfig,
        reservation: fixture.reservation,
        providerCall: groqPrimary,
        dispatchKind: "primary",
      }, () => sendProviderRequest(groqUrl, {
        method: "POST",
        headers: jsonHeaders(pauseKey),
        body: JSON.stringify(groqBody(primaryModel)),
      }, { timeoutMs: 1000, config: byokConfig })))
        .rejects.toMatchObject({ name: "ModelProviderPausedError" });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await expect(withBudgetedCall(fixture.reservation.id, {
        db: fixture.db,
        now: fixture.now,
        config: byokConfig,
        reservation: fixture.reservation,
        providerCall: { ...fixture.providerCall, provider: "groq" as const, model: fallbackModel, apiKey: pauseKey },
        dispatchKind: "fallback",
      }, () => sendProviderRequest(groqUrl, {
        method: "POST",
        headers: jsonHeaders(pauseKey),
        body: JSON.stringify(groqBody(fallbackModel)),
      }, { timeoutMs: 1000, config: byokConfig })))
        .resolves.toMatchObject({ bodyText: expect.stringContaining('"choices"') });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(fetchMock.mock.calls[1][1].body))).toMatchObject({ model: fallbackModel });
    } finally {
      fixture.cleanup();
    }
  });
});
