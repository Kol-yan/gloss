import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@/server/config";
import { openRouterChat, openRouterTranscribe } from "@/server/models/openrouter";
import { OPENROUTER_FAST_MODEL, OPENROUTER_TEXT_MODEL } from "@/server/models/access";
import { textPrice } from "@/server/models/prices";
import { createBudgetedModelFixture, makeTestWav, runBudgetedModelCall, TEST_BYOK_KEY } from "./helpers/budgeted-model-call";
import type { MetaChatInput } from "@/server/models/meta";

const config = loadConfig({ META_API_KEY: "owner-meta-secret", OPENROUTER_API_KEY: "owner-or-secret" });
const byokKey = TEST_BYOK_KEY;
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const chatInput: MetaChatInput = {
  model: OPENROUTER_FAST_MODEL,
  messages: [{ role: "user", content: "A short request." }],
  jsonSchema: { name: "reply", schema: { type: "object", properties: { reply: { type: "string" } } } },
  maxTokens: 2048,
};

describe("OpenRouter budget transport", () => {
  it("uses the reservation-backed chat adapter and records positive provider cost evidence", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({
      choices: [{ finish_reason: "stop", message: { content: '{"reply":"ok"}' } }],
      usage: { prompt_tokens: 25, completion_tokens: 4, cost: 0.000001 },
    }));
    const fixture = createBudgetedModelFixture(chatInput, config, {
      provider: "openrouter",
      apiKey: byokKey,
      fundingSource: "byok",
      role: "learning",
    });
    try {
      const route = { tier: "fast" as const, provider: "openrouter" as const,
        model: OPENROUTER_FAST_MODEL, price: textPrice(OPENROUTER_FAST_MODEL), apiKey: byokKey };
      const result = await fixture.run(() => openRouterChat(chatInput, route, config));
      expect(result.content).toBe('{"reply":"ok"}');
      expect(result.content).toContain("reply");
      const row = fixture.db.prepare("SELECT status, reported_cost_micros FROM usage_reservations WHERE id = ?")
        .get(fixture.reservation.id);
      expect(row).toMatchObject({ status: "settled", reported_cost_micros: 1 });

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${byokKey}`);
      expect(JSON.parse(init.body)).toMatchObject({
        model: OPENROUTER_FAST_MODEL,
        max_tokens: 2048,
        provider: {
          require_parameters: true,
        },
        reasoning: { enabled: true },
      });
    } finally {
      fixture.cleanup();
    }
  });

  // Muse Ember reasons at "max" when nothing is asked, and hidden reasoning
  // shares the output limit with the answer.
  it.each([
    ["meta/muse-ember-1.1", 4096, undefined, { effort: "low" }],
    ["meta/muse-ember-1.1", 4096, "low", { effort: "minimal" }],
    ["meta/muse-ember-1.1", 2048, undefined, { effort: "minimal" }],
    ["meta/muse-spark-1.3", 4096, "medium", { effort: "low" }],
    ["meta/muse-spark-1.3", 4096, "low", { effort: "minimal" }],
    [OPENROUTER_FAST_MODEL, 4096, undefined, { enabled: true }],
    [OPENROUTER_FAST_MODEL, 4096, "medium", { effort: "medium" }],
  ] as const)("sends %s with %i tokens and role effort %s as %o", async (model, maxTokens, reasoningEffort, reasoning) => {
    fetchMock.mockResolvedValueOnce(Response.json({
      choices: [{ finish_reason: "stop", message: { content: '{"reply":"ok"}' } }],
    }));
    const input = { ...chatInput, model, maxTokens, reasoningEffort };
    const route = { tier: "fast" as const, provider: "openrouter" as const, model, price: textPrice(model), apiKey: byokKey };
    await runBudgetedModelCall(input, config, () => openRouterChat(input, route, config),
      { provider: "openrouter", apiKey: byokKey, fundingSource: "byok" });
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.reasoning).toEqual(reasoning);
    expect(sent.max_tokens).toBe(maxTokens);
  });

  it("refuses an answer that hidden reasoning cut off, even with readable text in it", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({
      choices: [{ finish_reason: "length", message: { content: '{"reply":"ok"}' } }],
      usage: { prompt_tokens: 25, completion_tokens: 2048, cost: 0.0007, completion_tokens_details: { reasoning_tokens: 2046 } },
    }));
    const model = "meta/muse-ember-1.1";
    const input = { ...chatInput, model };
    const route = { tier: "fast" as const, provider: "openrouter" as const, model, price: textPrice(model), apiKey: byokKey };
    await expect(runBudgetedModelCall(input, config, () => openRouterChat(input, route, config),
      { provider: "openrouter", apiKey: byokKey, fundingSource: "byok", role: "learning" }))
      .rejects.toMatchObject({ reason: "truncated", usage: { reasoningTokens: 2046, outputTokens: 2 } });
  });

  it("separates cache and reasoning tokens and keeps provider cost beside the estimate", async () => {
    // Field meanings checked against https://openrouter.ai/docs/cookbook/administration/usage-accounting on 2026-11-17.
    fetchMock.mockResolvedValueOnce(Response.json({
      choices: [{ finish_reason: "stop", message: { content: '{"reply":"ok"}' } }],
      usage: {
        prompt_tokens: 40_000,
        completion_tokens: 10_000,
        total_tokens: 50_000,
        cost: 0.0000010001,
        is_byok: false,
        prompt_tokens_details: { cached_tokens: 10_000, cache_write_tokens: 0 },
        completion_tokens_details: { reasoning_tokens: 2_000 },
      },
    }));
    const fixture = createBudgetedModelFixture(chatInput, config, {
      provider: "openrouter",
      apiKey: byokKey,
      fundingSource: "byok",
      role: "learning",
    });
    try {
      const route = { tier: "fast" as const, provider: "openrouter" as const,
        model: OPENROUTER_FAST_MODEL, price: textPrice(OPENROUTER_FAST_MODEL), apiKey: byokKey };
      const result = await fixture.run(() => openRouterChat(chatInput, route, config));
      expect(result.usage).toMatchObject({
        inputTokens: 40_000,
        freshInputTokens: 30_000,
        cacheReadTokens: 10_000,
        cacheWriteTokens: 0,
        outputTokens: 8_000,
        reasoningTokens: 2_000,
        totalOutputTokens: 10_000,
        totalTokens: 50_000,
        reportedCostMicros: 2,
        computedCostMicros: 2_550,
        costMicros: 2,
        costSource: "reported",
        costMismatch: true,
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("sends transcription WAV as the documented base64 JSON input_audio shape", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ text: " A transcript. ", duration: 1 }));
    const input = { model: "meta/muse-voice-transcribe-1.0", audio: makeTestWav(), purpose: "practice" as const };
    const result = await runBudgetedModelCall(input, config, () =>
      openRouterTranscribe(input, byokKey, config), {
        provider: "openrouter",
        apiKey: byokKey,
        fundingSource: "byok",
      });
    expect(result.text).toBe("A transcript.");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual({
      model: input.model,
      input_audio: { data: Buffer.from(input.audio).toString("base64"), format: "wav" },
      language: "en",
      provider: { data_collection: "deny" },
    });
  });

  it("rejects an OpenRouter key that aliases an owner credential before network access", async () => {
    // A well-formed visitor key that is byte-identical to the operator key is
    // still refused: it would bill the owner's account.
    const ownerKey = ["sk", "or", "v1", "owner", "credential", "000000"].join("-");
    const ownerConfig = loadConfig({ META_API_KEY: "owner-meta-secret", OPENROUTER_API_KEY: ownerKey });
    const route = { tier: "smart" as const, provider: "openrouter" as const,
      model: OPENROUTER_TEXT_MODEL, price: textPrice(OPENROUTER_TEXT_MODEL), apiKey: ownerKey };
    const fixture = createBudgetedModelFixture({ ...chatInput, model: OPENROUTER_TEXT_MODEL }, ownerConfig, {
      provider: "openrouter",
      apiKey: ownerKey,
      fundingSource: "byok",
      role: "learning",
    });
    try {
      await expect(fixture.run(() => openRouterChat({ ...chatInput, model: OPENROUTER_TEXT_MODEL }, route, ownerConfig)))
        .rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fixture.cleanup();
    }
  });
});
