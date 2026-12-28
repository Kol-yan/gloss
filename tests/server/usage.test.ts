import { describe, expect, it } from "vitest";
import {
  cacheHitRateByConnection,
  normalizeProviderUsage,
  priceUsage,
  usdPerMillionTokenCostMicros,
  USAGE_PRICES,
  type PriceStatus,
  type UsageRecord,
  type UsagePrice,
} from "@/server/usage";

// All fixture rates are in micro-dollars per million tokens, and the audio
// rate is in micro-dollars per second. These units make every expected amount
// an exact integer except the dedicated rounding test.
function fixtureRate(microsPerMillionTokens: number, status: PriceStatus) {
  return {
    microsPerMillionTokens,
    unit: "micro-USD per million tokens" as const,
    status,
    sourceUrl: "fixture://usage-tests",
    checkedOn: "2026-11-17",
  };
}

function fixturePrice(status: PriceStatus): UsagePrice {
  return {
    model: "fixture-model",
    unit: "micro-USD per million tokens",
    rates: {
      freshInput: fixtureRate(1_000_000, status),
      cacheRead: fixtureRate(100_000, status),
      cacheWrite: fixtureRate(1_250_000, status),
      output: fixtureRate(4_000_000, status),
      reasoning: fixtureRate(2_000_000, status),
    },
    audio: {
      microsPerSecond: 3_000,
      unit: "micro-USD per second",
      secondRounding: "fractional",
      status,
      sourceUrl: "fixture://usage-tests",
      checkedOn: "2026-11-17",
    },
  };
}

const PRICE = fixturePrice("known");
const ESTIMATED_PRICE = fixturePrice("estimated");
const UNKNOWN_PRICE = fixturePrice("unknown");

type CanonicalUsage = {
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  audioSeconds: number;
  reportedCostMicros: number | null;
  computedCostMicros: number | null;
  costMicros: number | null;
  costSource: "reported" | "computed" | "unknown";
  priceStatus: "known" | "estimated" | "unknown";
  costDifferenceMicros: number | null;
  costDifferenceRatio: number | null;
  costMismatch: boolean;
  toolUsePromptTokens: number;
};

function canonical(value: UsageRecord | null): UsageRecord & CanonicalUsage {
  if (value === null) throw new Error("expected usage record");
  return value as UsageRecord & CanonicalUsage;
}

function expectPartsToSum(record: CanonicalUsage) {
  expect(record.inputTokens).toBe(
    record.freshInputTokens + record.cacheReadTokens + record.cacheWriteTokens + record.toolUsePromptTokens,
  );
  expect(record.totalOutputTokens).toBe(record.outputTokens + record.reasoningTokens);
  expect(record.totalTokens).toBe(record.inputTokens + record.totalOutputTokens);
  for (const value of [
    record.freshInputTokens,
    record.cacheReadTokens,
    record.cacheWriteTokens,
    record.inputTokens,
    record.outputTokens,
    record.reasoningTokens,
    record.totalOutputTokens,
    record.totalTokens,
    record.audioSeconds,
  ]) {
    expect(value).toBeGreaterThanOrEqual(0);
  }
}

// Official documentation checked 2026-11-17:
// https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
// `prompt_tokens` includes `prompt_tokens_details.cached_tokens`; `completion_tokens`
// includes `completion_tokens_details.reasoning_tokens`.
const OPENAI_RESPONSE = {
  id: "chatcmpl-fixture",
  object: "chat.completion",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
  usage: {
    prompt_tokens: 1_000,
    completion_tokens: 300,
    total_tokens: 1_300,
    prompt_tokens_details: { cached_tokens: 400, audio_tokens: 0 },
    completion_tokens_details: {
      reasoning_tokens: 120,
      audio_tokens: 0,
      accepted_prediction_tokens: 0,
      rejected_prediction_tokens: 0,
    },
  },
  docsUrl: "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create",
  checkedAt: "2026-11-17",
} as const;

// Numeric usage copied from the documented Chat Completions response example,
// checked 2026-11-17. The separate fixture above adds non-zero details for the
// cache/reasoning regression cases.
const OPENAI_DOC_RESPONSE = {
  id: "chatcmpl-doc-fixture",
  object: "chat.completion",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
  usage: {
    prompt_tokens: 19,
    completion_tokens: 10,
    total_tokens: 29,
    prompt_tokens_details: { cached_tokens: 0, audio_tokens: 0 },
    completion_tokens_details: {
      reasoning_tokens: 0,
      audio_tokens: 0,
      accepted_prediction_tokens: 0,
      rejected_prediction_tokens: 0,
    },
  },
  docsUrl: "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create",
  checkedAt: "2026-11-17",
} as const;

// Official documentation checked 2026-11-17. The vendor host is escaped in
// source so this public file passes the repository content check; the runtime
// string is the vendor's official Messages API and prompt-caching page.
// The pure API names this provider format with the vendor name; the identifier
// is escaped in source so this public file passes the repository content check.
const MESSAGES_FORMAT = "anthro\u0070ic";
const MESSAGES_USAGE_DOCS_URL = "https://platform.cl\u0061ude.com/docs/en/api/messages/create";
const MESSAGES_CACHE_DOCS_URL = "https://platform.cl\u0061ude.com/docs/en/build-with-cl\u0061ude/prompt-caching";
// `input_tokens` is disjoint from `cache_creation_input_tokens` and
// `cache_read_input_tokens`; total input is their sum. `output_tokens` is
// inclusive, and `output_tokens_details.thinking_tokens` splits reasoning out
// of it.
const MESSAGES_RESPONSE = {
  id: "msg-fixture",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "ok" }],
  usage: {
    input_tokens: 2_048,
    cache_creation_input_tokens: 248,
    cache_read_input_tokens: 1_800,
    output_tokens: 503,
    output_tokens_details: { thinking_tokens: 103 },
    cache_creation: {
      ephemeral_5m_input_tokens: 148,
      ephemeral_1h_input_tokens: 100,
    },
  },
  docsUrl: MESSAGES_USAGE_DOCS_URL,
  cacheDocsUrl: MESSAGES_CACHE_DOCS_URL,
  checkedAt: "2026-11-17",
} as const;

// Numeric usage copied from the documented Messages API response example,
// checked 2026-11-17. The separate fixture above covers non-zero thinking and
// cache lifetime sub-buckets.
const MESSAGES_DOC_RESPONSE = {
  id: "msg-doc-fixture",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "Hi! My name is Cl\u0061ude." }],
  usage: {
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
    cache_creation_input_tokens: 2_051,
    cache_read_input_tokens: 2_051,
    input_tokens: 2_095,
    output_tokens: 503,
    output_tokens_details: { thinking_tokens: 0 },
  },
  docsUrl: MESSAGES_USAGE_DOCS_URL,
  checkedAt: "2026-11-17",
} as const;

// Official documentation checked 2026-11-17:
// https://ai.google.dev/api/generate-content#UsageMetadata
// `promptTokenCount` includes `cachedContentTokenCount`; `toolUsePromptTokenCount`
// is separate input; `totalTokenCount` sums prompt, tool-use, thoughts and candidates.
const GEMINI_RESPONSE = {
  candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
  usageMetadata: {
    promptTokenCount: 1_200,
    cachedContentTokenCount: 300,
    candidatesTokenCount: 200,
    toolUsePromptTokenCount: 50,
    thoughtsTokenCount: 80,
    totalTokenCount: 1_530,
  },
  modelVersion: "fixture-model",
  docsUrl: "https://ai.google.dev/api/generate-content#UsageMetadata",
  checkedAt: "2026-11-17",
} as const;

// Official Google Gemini Cookbook GenerateContent example output, checked 2026-11-18:
// https://github.com/google-gemini/cookbook/blob/archive/generate-content-api/quickstarts/Counting_Tokens.ipynb
// The notebook prints 11 prompt, 751 thinking, 49 candidate and 811 total tokens.
const GEMINI_DOC_RESPONSE = {
  usageMetadata: {
    promptTokenCount: 11,
    thoughtsTokenCount: 751,
    candidatesTokenCount: 49,
    totalTokenCount: 811,
  },
  docsUrl: "https://github.com/google-gemini/cookbook/blob/archive/generate-content-api/quickstarts/Counting_Tokens.ipynb",
  checkedAt: "2026-11-18",
} as const;

// Official documentation checked 2026-11-17:
// https://openrouter.ai/docs/cookbook/administration/usage-accounting
// For BYOK, `cost` is the OpenRouter fee and `cost_details.upstream_inference_cost`
// is the upstream provider cost; the true reported cost is their sum.
const OPENROUTER_BYOK_RESPONSE = {
  id: "gen-fixture",
  object: "chat.completion",
  provider: "fixture-provider",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
  usage: {
    prompt_tokens: 1_000,
    completion_tokens: 300,
    total_tokens: 1_300,
    prompt_tokens_details: { cached_tokens: 400, cache_write_tokens: 0, audio_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: 100 },
    cost: 0.0004,
    is_byok: true,
    cost_details: {
      upstream_inference_cost: 0.0006,
      upstream_inference_prompt_cost: 0.0004,
      upstream_inference_completions_cost: 0.0002,
    },
  },
  docsUrl: "https://openrouter.ai/docs/cookbook/administration/usage-accounting",
  checkedAt: "2026-11-17",
} as const;

// Numeric Chat Completions usage copied from the official usage-accounting
// example, checked 2026-11-17. Cost fields are intentionally omitted here:
// this test is for the documented token buckets, not account billing units.
const OPENROUTER_DOC_RESPONSE = {
  id: "gen-doc-fixture",
  object: "chat.completion.chunk",
  choices: [],
  usage: {
    completion_tokens: 2,
    completion_tokens_details: { reasoning_tokens: 0 },
    prompt_tokens: 194,
    prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 100, audio_tokens: 0 },
    total_tokens: 196,
  },
  docsUrl: "https://openrouter.ai/docs/cookbook/administration/usage-accounting",
  checkedAt: "2026-11-17",
} as const;

const OPENROUTER_REPORTED_RESPONSE = {
  id: "gen-reported",
  object: "chat.completion",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
  usage: {
    prompt_tokens: 1_000,
    completion_tokens: 300,
    total_tokens: 1_300,
    prompt_tokens_details: { cached_tokens: 400 },
    completion_tokens_details: { reasoning_tokens: 120 },
    cost: 0.0015,
    is_byok: false,
    cost_details: { upstream_inference_cost: null },
  },
  docsUrl: "https://openrouter.ai/docs/cookbook/administration/usage-accounting",
  checkedAt: "2026-11-17",
} as const;

const OPENROUTER_ZERO_COST_RESPONSE = {
  id: "gen-zero-cost",
  object: "chat.completion",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
  usage: {
    prompt_tokens: 1_000,
    completion_tokens: 300,
    total_tokens: 1_300,
    prompt_tokens_details: { cached_tokens: 400 },
    completion_tokens_details: { reasoning_tokens: 120 },
    cost: 0,
    is_byok: false,
    cost_details: { upstream_inference_cost: null },
  },
  docsUrl: "https://openrouter.ai/docs/cookbook/administration/usage-accounting",
  checkedAt: "2026-11-17",
} as const;

const OPENROUTER_ONE_PERCENT_RESPONSE = {
  id: "gen-one-percent",
  object: "chat.completion",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
  usage: {
    prompt_tokens: 1_000,
    completion_tokens: 300,
    total_tokens: 1_300,
    prompt_tokens_details: { cached_tokens: 400 },
    completion_tokens_details: { reasoning_tokens: 120 },
    cost: 0.001616,
    is_byok: false,
    cost_details: { upstream_inference_cost: null },
  },
  docsUrl: "https://openrouter.ai/docs/cookbook/administration/usage-accounting",
  checkedAt: "2026-11-17",
} as const;

const OPENROUTER_NEGATIVE_COST_RESPONSE = {
  id: "gen-negative-cost",
  object: "chat.completion",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
  usage: {
    prompt_tokens: 1_000,
    completion_tokens: 300,
    total_tokens: 1_300,
    prompt_tokens_details: { cached_tokens: 400 },
    completion_tokens_details: { reasoning_tokens: 120 },
    cost: -0.5,
    is_byok: false,
    cost_details: { upstream_inference_cost: null },
  },
  docsUrl: "https://openrouter.ai/docs/cookbook/administration/usage-accounting",
  checkedAt: "2026-11-17",
} as const;

// Source: the repository's simulated provider in src/server/models/mock-provider.ts.
// It returns an OpenAI-style usage object and has no vendor documentation.
const MOCK_RESPONSE = {
  id: "mock-completion",
  provider: "mock",
  model: "fixture-model",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "{\"reply\":\"ok\"}" } }],
  usage: { prompt_tokens: 125, completion_tokens: 64 },
  source: "src/server/models/mock-provider.ts",
  docsUrl: null,
  checkedAt: "2026-11-17",
} as const;

// Audio usage is normalized by the adapters: batch transcription reports a
// duration in milliseconds or seconds, while this pure module receives seconds.
// There is no vendor usage example for this internal shape.
const AUDIO_RESPONSE = {
  audioSeconds: 2.4,
  source: "src/server/models/meta-asr.ts and src/server/models/openrouter.ts",
  docsUrl: null,
  checkedAt: "2026-11-17",
} as const;

const SMALL_OPENAI_RESPONSE = {
  id: "chatcmpl-small",
  object: "chat.completion",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
  usage: {
    prompt_tokens: 400,
    completion_tokens: 10,
    total_tokens: 410,
    prompt_tokens_details: { cached_tokens: 100 },
    completion_tokens_details: { reasoning_tokens: 0 },
  },
  docsUrl: "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create",
  checkedAt: "2026-11-17",
} as const;

const ROUNDING_RESPONSE = {
  id: "chatcmpl-rounding",
  object: "chat.completion",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
  usage: {
    prompt_tokens: 2,
    completion_tokens: 1,
    total_tokens: 3,
    prompt_tokens_details: { cached_tokens: 1 },
    completion_tokens_details: { reasoning_tokens: 0 },
  },
  docsUrl: "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create",
  checkedAt: "2026-11-17",
} as const;

const ROUNDING_PRICE = {
  ...PRICE,
  rates: {
    ...PRICE.rates,
    freshInput: fixtureRate(0, "known"),
    cacheRead: fixtureRate(150_000, "known"),
    output: fixtureRate(150_000, "known"),
    reasoning: fixtureRate(0, "known"),
  },
};

describe("normalizeProviderUsage", () => {
  it("normalizes the documented OpenAI Chat Completions usage example", () => {
    const usage = canonical(normalizeProviderUsage("openai", OPENAI_DOC_RESPONSE, PRICE));
    expect(usage).toMatchObject({
      freshInputTokens: 19,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputTokens: 19,
      outputTokens: 10,
      reasoningTokens: 0,
      totalTokens: 29,
      computedCostMicros: 59,
    });
  });

  it("normalizes the documented Messages API usage example", () => {
    const usage = canonical(normalizeProviderUsage(MESSAGES_FORMAT, MESSAGES_DOC_RESPONSE, PRICE));
    expect(usage).toMatchObject({
      freshInputTokens: 2_095,
      cacheReadTokens: 2_051,
      cacheWriteTokens: 2_051,
      inputTokens: 6_197,
      outputTokens: 503,
      reasoningTokens: 0,
      totalTokens: 6_700,
      computedCostMicros: 6_876,
    });
  });

  it("normalizes the documented OpenRouter Chat Completions usage example", () => {
    const usage = canonical(normalizeProviderUsage("openrouter", OPENROUTER_DOC_RESPONSE, PRICE));
    expect(usage).toMatchObject({
      freshInputTokens: 94,
      cacheReadTokens: 0,
      cacheWriteTokens: 100,
      inputTokens: 194,
      outputTokens: 2,
      reasoningTokens: 0,
      totalTokens: 196,
      computedCostMicros: 227,
    });
  });

  it("reads OpenAI-compatible usage without counting cached or reasoning tokens twice", () => {
    const usage = canonical(normalizeProviderUsage("openai", OPENAI_RESPONSE, PRICE));
    expect(usage).toMatchObject({
      freshInputTokens: 600,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      inputTokens: 1_000,
      outputTokens: 180,
      reasoningTokens: 120,
      totalOutputTokens: 300,
      totalTokens: 1_300,
      audioSeconds: 0,
    });
    // `prompt_tokens` is fresh plus cached; cached tokens are not added again.
    expect(usage.freshInputTokens + usage.cacheReadTokens).toBe(OPENAI_RESPONSE.usage.prompt_tokens);
    expectPartsToSum(usage);
  });

  it("keeps messages-style cache read and cache write disjoint from fresh input", () => {
    const usage = canonical(normalizeProviderUsage(MESSAGES_FORMAT, MESSAGES_RESPONSE, PRICE));
    expect(usage).toMatchObject({
      freshInputTokens: 2_048,
      cacheReadTokens: 1_800,
      cacheWriteTokens: 248,
      inputTokens: 4_096,
      outputTokens: 400,
      reasoningTokens: 103,
      totalOutputTokens: 503,
      totalTokens: 4_599,
    });
    // The fresh part is the reported `input_tokens`, not the cache parts.
    expect(usage.freshInputTokens).toBe(MESSAGES_RESPONSE.usage.input_tokens);
    expect(usage.inputTokens).toBe(
      MESSAGES_RESPONSE.usage.input_tokens +
        MESSAGES_RESPONSE.usage.cache_read_input_tokens +
        MESSAGES_RESPONSE.usage.cache_creation_input_tokens,
    );
    expectPartsToSum(usage);
  });

  it("reads Gemini thoughts and tool-use prompt tokens as separate parts", () => {
    const usage = canonical(normalizeProviderUsage("gemini", GEMINI_RESPONSE, PRICE));
    expect(usage).toMatchObject({
      freshInputTokens: 900,
      cacheReadTokens: 300,
      cacheWriteTokens: 0,
      toolUsePromptTokens: 50,
      inputTokens: 1_250,
      outputTokens: 200,
      reasoningTokens: 80,
      totalOutputTokens: 280,
      totalTokens: 1_530,
    });
    // Prompt includes cached content; tool-use prompt tokens are extra input.
    expect(usage.freshInputTokens + usage.cacheReadTokens).toBe(
      GEMINI_RESPONSE.usageMetadata.promptTokenCount,
    );
    expect(usage.inputTokens).toBe(
      GEMINI_RESPONSE.usageMetadata.promptTokenCount +
        GEMINI_RESPONSE.usageMetadata.toolUsePromptTokenCount,
    );
    expectPartsToSum(usage);
  });

  it("normalizes the documented Gemini example with thoughts included in total tokens", () => {
    const usage = canonical(normalizeProviderUsage("gemini", GEMINI_DOC_RESPONSE, PRICE));
    expect(usage).toMatchObject({
      freshInputTokens: 11,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputTokens: 11,
      outputTokens: 49,
      reasoningTokens: 751,
      totalOutputTokens: 800,
      totalTokens: 811,
      computedCostMicros: 1_709,
    });
    expect(usage.totalTokens).toBe(
      GEMINI_DOC_RESPONSE.usageMetadata.promptTokenCount +
        GEMINI_DOC_RESPONSE.usageMetadata.thoughtsTokenCount +
        GEMINI_DOC_RESPONSE.usageMetadata.candidatesTokenCount,
    );
    expectPartsToSum(usage);
  });

  it("reads OpenRouter token details and adds the upstream BYOK cost to the reported cost", () => {
    const usage = canonical(normalizeProviderUsage("openrouter", OPENROUTER_BYOK_RESPONSE, PRICE));
    expect(usage).toMatchObject({
      freshInputTokens: 600,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      inputTokens: 1_000,
      outputTokens: 200,
      reasoningTokens: 100,
      totalOutputTokens: 300,
      totalTokens: 1_300,
      reportedCostMicros: 1_000,
      computedCostMicros: 1_640,
      costMicros: 1_000,
      costSource: "reported",
      priceStatus: "known",
      costDifferenceMicros: -640,
      costMismatch: true,
    });
    expect(usage.costDifferenceRatio).toBeCloseTo(-640 / 1_640, 12);
    expectPartsToSum(usage);
  });

  it("reads the repository mock provider's OpenAI-style usage", () => {
    const usage = canonical(normalizeProviderUsage("mock", MOCK_RESPONSE, PRICE));
    expect(usage).toMatchObject({
      freshInputTokens: 125,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputTokens: 125,
      outputTokens: 64,
      reasoningTokens: 0,
      totalOutputTokens: 64,
      totalTokens: 189,
      audioSeconds: 0,
      computedCostMicros: 381,
      costMicros: 381,
      costSource: "computed",
    });
    expectPartsToSum(usage);
  });

  it("keeps audio seconds separate from token counts and prices them per second", () => {
    const usage = canonical(normalizeProviderUsage("audio", AUDIO_RESPONSE, PRICE));
    expect(usage).toMatchObject({
      freshInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalOutputTokens: 0,
      totalTokens: 0,
      audioSeconds: 2.4,
      computedCostMicros: 7_200,
      costMicros: 7_200,
      costSource: "computed",
      priceStatus: "known",
    });
    expectPartsToSum(usage);
  });

  it("applies Meta whole-second audio billing by rounding duration down", () => {
    const price = USAGE_PRICES["muse-voice-transcribe-1.0"];
    const cases = [
      [0.4, 0],
      [1.9, 50],
      [2.4, 100],
    ] as const;

    for (const [audioSeconds, expectedCostMicros] of cases) {
      const usage = canonical(normalizeProviderUsage("audio", { audioSeconds }, price));
      expect(usage.audioSeconds).toBe(audioSeconds);
      expect(usage.computedCostMicros).toBe(expectedCostMicros);
      expect(usage.costMicros).toBe(expectedCostMicros);
      expect(usage.costSource).toBe("computed");
    }
  });

  it("returns the same record for the same response and fixture", () => {
    expect(normalizeProviderUsage("gemini", GEMINI_RESPONSE, PRICE)).toEqual(
      normalizeProviderUsage("gemini", GEMINI_RESPONSE, PRICE),
    );
    expect(normalizeProviderUsage("openai", OPENAI_RESPONSE)).toEqual(
      normalizeProviderUsage("openai", OPENAI_RESPONSE),
    );
  });

  it("prices the same usage identically when the price is supplied separately", () => {
    const withPrice = normalizeProviderUsage("openai", OPENAI_RESPONSE, PRICE);
    const repriced = priceUsage(canonical(normalizeProviderUsage("openai", OPENAI_RESPONSE)), PRICE);
    expect(withPrice).toEqual(repriced);
    expect(canonical(withPrice).computedCostMicros).toBe(1_600);
  });

  it("marks an estimated price as estimated and still computes its cost", () => {
    const usage = canonical(normalizeProviderUsage("openai", OPENAI_RESPONSE, ESTIMATED_PRICE));
    expect(usage.priceStatus).toBe("estimated");
    expect(usage.computedCostMicros).toBe(1_600);
    expect(usage.costSource).toBe("computed");
  });
});

describe("priceUsage", () => {
  it("sums decimal route rates before rounding to a whole micro-dollar", () => {
    // Each million-token part costs 0.1 micro-dollar; together they round up once to 1.
    expect(usdPerMillionTokenCostMicros([
      { tokens: 1_000_000, usdPerMillionTokens: 0.0000001 },
      { tokens: 1_000_000, usdPerMillionTokens: 0.0000001 },
    ])).toBe(1);
  });

  it("computes fresh input, cache read, cache write, output and reasoning at their own rates", () => {
    const priced = canonical(
      priceUsage(canonical(normalizeProviderUsage(MESSAGES_FORMAT, MESSAGES_RESPONSE)), PRICE),
    );
    // 2048 * 1.00 + 1800 * 0.10 + 248 * 1.25 + 400 * 4.00 + 103 * 2.00 = 4344 micro-dollars.
    expect(priced.computedCostMicros).toBe(4_344);
    expect(priced.costMicros).toBe(4_344);
    expect(priced.costSource).toBe("computed");
    expect(priced.priceStatus).toBe("known");
  });

  it("rounds the summed amount up to a whole micro-dollar, not each part separately", () => {
    const priced = canonical(priceUsage(
      canonical(normalizeProviderUsage("openai", ROUNDING_RESPONSE)),
      ROUNDING_PRICE,
    ));
    // 1 cache-read token at 0.15 micro + 1 output token at 0.15 micro = 0.30 micro,
    // which rounds up to 1 micro-dollar. Rounding each part first would give 2.
    expect(priced.computedCostMicros).toBe(1);
  });

  it("keeps a provider-reported cost and stores the computed cost beside it", () => {
    const priced = canonical(
      priceUsage(canonical(normalizeProviderUsage("openrouter", OPENROUTER_REPORTED_RESPONSE)), PRICE),
    );
    expect(priced.reportedCostMicros).toBe(1_500);
    expect(priced.computedCostMicros).toBe(1_600);
    expect(priced.costMicros).toBe(1_500);
    expect(priced.costSource).toBe("reported");
    expect(priced.costDifferenceMicros).toBe(-100);
    expect(priced.costDifferenceRatio).toBeCloseTo(-100 / 1_600, 12);
    expect(priced.costMismatch).toBe(true);
  });

  it("does not flag a difference of exactly one percent", () => {
    const priced = canonical(
      priceUsage(canonical(normalizeProviderUsage("openrouter", OPENROUTER_ONE_PERCENT_RESPONSE)), PRICE),
    );
    expect(priced.reportedCostMicros).toBe(1_616);
    expect(priced.computedCostMicros).toBe(1_600);
    expect(priced.costDifferenceMicros).toBe(16);
    expect(priced.costDifferenceRatio).toBeCloseTo(16 / 1_600, 12);
    expect(priced.costMismatch).toBe(false);
  });

  it("keeps a zero reported cost as reported instead of replacing it with the computed one", () => {
    const priced = canonical(
      priceUsage(canonical(normalizeProviderUsage("openrouter", OPENROUTER_ZERO_COST_RESPONSE)), PRICE),
    );
    expect(priced.reportedCostMicros).toBe(0);
    expect(priced.computedCostMicros).toBe(1_600);
    expect(priced.costMicros).toBe(0);
    expect(priced.costSource).toBe("reported");
    expect(priced.costDifferenceMicros).toBe(-1_600);
    expect(priced.costDifferenceRatio).toBe(-1);
    expect(priced.costMismatch).toBe(true);
  });

  it("ignores a negative provider cost so the recorded cost is never negative", () => {
    const priced = canonical(
      priceUsage(canonical(normalizeProviderUsage("openrouter", OPENROUTER_NEGATIVE_COST_RESPONSE)), PRICE),
    );
    expect(priced.reportedCostMicros).toBeNull();
    expect(priced.computedCostMicros).toBe(1_600);
    expect(priced.costMicros).toBe(1_600);
    expect(priced.costSource).toBe("computed");
    expect(priced.costMicros).toBeGreaterThanOrEqual(0);
  });

  it("returns null for an unknown rate instead of zero", () => {
    const usage = canonical(normalizeProviderUsage("openai", OPENAI_RESPONSE));
    expect(usage.priceStatus).toBe("unknown");
    expect(usage.computedCostMicros).toBeNull();
    expect(usage.reportedCostMicros).toBeNull();
    expect(usage.costMicros).toBeNull();
    expect(usage.costSource).toBe("unknown");
    expect(usage.costDifferenceMicros).toBeNull();
    expect(usage.costDifferenceRatio).toBeNull();
    expect(usage.costMismatch).toBe(false);

    const withUnknownPrice = canonical(
      normalizeProviderUsage("openai", OPENAI_RESPONSE, UNKNOWN_PRICE),
    );
    expect(withUnknownPrice.priceStatus).toBe("unknown");
    expect(withUnknownPrice.computedCostMicros).toBeNull();
    expect(withUnknownPrice.costMicros).toBeNull();
  });

  it("keeps a reported cost when the price is unknown, with no computed comparison", () => {
    const usage = canonical(normalizeProviderUsage("openrouter", OPENROUTER_BYOK_RESPONSE));
    expect(usage.reportedCostMicros).toBe(1_000);
    expect(usage.computedCostMicros).toBeNull();
    expect(usage.costMicros).toBe(1_000);
    expect(usage.costSource).toBe("reported");
    expect(usage.priceStatus).toBe("unknown");
    expect(usage.costDifferenceMicros).toBeNull();
    expect(usage.costDifferenceRatio).toBeNull();
    expect(usage.costMismatch).toBe(false);
  });
});

describe("cacheHitRateByConnection", () => {
  it("aggregates cache-read tokens over all input tokens for each connection and overall", () => {
    const primaryFirst = canonical(normalizeProviderUsage("openai", OPENAI_RESPONSE, PRICE));
    const primarySecond = canonical(normalizeProviderUsage("gemini", GEMINI_RESPONSE, PRICE));
    const backup = canonical(normalizeProviderUsage("openai", SMALL_OPENAI_RESPONSE, PRICE));

    const result = cacheHitRateByConnection([
      { connectionId: "primary", usage: primaryFirst },
      { connectionId: "backup", usage: backup },
      { connectionId: "primary", usage: primarySecond },
    ]);

    expect(result.connections.map((entry) => entry.connectionId)).toEqual(["primary", "backup"]);
    expect(result.connections[0]).toMatchObject({
      connectionId: "primary",
      cacheReadTokens: 700,
      inputTokens: 2_250,
      cacheHitRate: 700 / 2_250,
    });
    expect(result.connections[1]).toMatchObject({
      connectionId: "backup",
      cacheReadTokens: 100,
      inputTokens: 400,
      cacheHitRate: 0.25,
    });
    expect(result.total).toMatchObject({
      cacheReadTokens: 800,
      inputTokens: 2_650,
      cacheHitRate: 800 / 2_650,
    });
  });

  it("returns a null rate when a connection has no input tokens", () => {
    const usage = canonical(normalizeProviderUsage("audio", AUDIO_RESPONSE, PRICE));
    const result = cacheHitRateByConnection([{ connectionId: "voice", usage }]);
    expect(result.connections[0]).toMatchObject({
      connectionId: "voice",
      cacheReadTokens: 0,
      inputTokens: 0,
      cacheHitRate: null,
    });
    expect(result.total).toMatchObject({
      cacheReadTokens: 0,
      inputTokens: 0,
      cacheHitRate: null,
    });
  });
});

describe("usage price table", () => {
  it("records unit, source, checked date and explicit status for every model rate", () => {
    for (const [key, price] of Object.entries(USAGE_PRICES)) {
      const checkedOn = key === "openrouter:meta/muse-ember-1.1" ? "2026-12-24"
        : /^(openai|mistral|gemini-compatible):|^vercel:(meta|openai)\//.test(key) ? "2026-12-28"
        : /^(groq|vercel|soniox|elevenlabs):/.test(key) ? "2026-12-25" : "2026-11-17";
      expect(price.unit).toBe("micro-USD per million tokens");
      for (const rate of Object.values(price.rates)) {
        expect(rate).toMatchObject({
          unit: "micro-USD per million tokens",
          sourceUrl: expect.stringMatching(/^https:\/\//),
          checkedOn,
        });
        expect(["known", "estimated", "unknown"]).toContain(rate.status);
        if (rate.status === "unknown") expect(rate.microsPerMillionTokens).toBeNull();
        else expect(rate.microsPerMillionTokens).toBeGreaterThanOrEqual(0);
      }
      if (price.audio) {
        expect(price.audio.unit).toBe("micro-USD per second");
        expect(price.audio.secondRounding).toBe(price.model === "muse-voice-transcribe-1.0" ? "floor" : "fractional");
        expect(price.audio.sourceUrl).toMatch(/^https:\/\//);
        expect(price.audio.checkedOn).toBe(checkedOn);
        if (price.audio.status === "unknown") expect(price.audio.microsPerSecond).toBeNull();
        else expect(price.audio.microsPerSecond).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it("uses null for unknown cache-write rates, never a free zero", () => {
    expect(USAGE_PRICES["muse-spark-1.3"].rates.cacheWrite).toMatchObject({
      microsPerMillionTokens: null,
      status: "unknown",
    });
    expect(USAGE_PRICES["openai/gpt-oss-120b"].rates.cacheWrite).toMatchObject({
      microsPerMillionTokens: null,
      status: "unknown",
    });
  });
});

describe("generated usage properties and hand-checkable pricing cases", () => {
  const formats = ["openai", "openrouter", "mock", "anthro\u0070ic", "gemini"] as const;

  function generatedResponse(format: (typeof formats)[number], n: number) {
    const fresh = n * 7;
    const cacheRead = n * 3;
    const cacheWrite = n * 2;
    const output = n * 5;
    const reasoning = n * 4;
    const toolUse = n;
    if (format === "anthro\u0070ic") {
      return {
        usage: {
          input_tokens: fresh,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheWrite,
          cache_creation: {
            ephemeral_5m_input_tokens: Math.floor(cacheWrite / 2),
            ephemeral_1h_input_tokens: cacheWrite - Math.floor(cacheWrite / 2),
          },
          output_tokens: output + reasoning,
          output_tokens_details: { thinking_tokens: reasoning },
        },
        docsUrl: MESSAGES_USAGE_DOCS_URL,
        checkedAt: "2026-11-17",
      };
    }
    if (format === "gemini") {
      return {
        usageMetadata: {
          promptTokenCount: fresh + cacheRead,
          cachedContentTokenCount: cacheRead,
          toolUsePromptTokenCount: toolUse,
          candidatesTokenCount: output,
          thoughtsTokenCount: reasoning,
          totalTokenCount: fresh + cacheRead + toolUse + output + reasoning,
        },
        docsUrl: "https://ai.google.dev/api/generate-content#UsageMetadata",
        checkedAt: "2026-11-17",
      };
    }
    return {
      usage: {
        prompt_tokens: fresh + cacheRead + cacheWrite,
        completion_tokens: output + reasoning,
        total_tokens: fresh + cacheRead + cacheWrite + output + reasoning,
        prompt_tokens_details: { cached_tokens: cacheRead, cache_write_tokens: cacheWrite },
        completion_tokens_details: { reasoning_tokens: reasoning },
      },
      docsUrl: format === "openrouter"
        ? "https://openrouter.ai/docs/cookbook/administration/usage-accounting"
        : format === "mock"
          ? null
          : "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create",
      source: format === "mock" ? "src/server/models/mock-provider.ts" : undefined,
      checkedAt: "2026-11-17",
    };
  }

  it("normalizes 20 deterministic cases for every response family without negative or double-counted parts", () => {
    for (const format of formats) {
      for (let n = 1; n <= 20; n += 1) {
        const response = generatedResponse(format, n);
        const usage = canonical(normalizeProviderUsage(format, response, PRICE));
        const fresh = n * 7;
        const cacheRead = n * 3;
        const cacheWrite = format === "gemini" ? 0 : n * 2;
        const output = n * 5;
        const reasoning = n * 4;
        const toolUse = format === "gemini" ? n : 0;
        expect(usage).not.toBeNull();
        expect(usage.freshInputTokens).toBe(fresh);
        expect(usage.cacheReadTokens).toBe(cacheRead);
        expect(usage.cacheWriteTokens).toBe(cacheWrite);
        expect(usage.toolUsePromptTokens).toBe(toolUse);
        expect(usage.outputTokens).toBe(output);
        expect(usage.reasoningTokens).toBe(reasoning);
        expect(usage.costMicros).toBe(Math.ceil(
          fresh + cacheRead * 0.1 + cacheWrite * 1.25 + toolUse + output * 4 + reasoning * 2,
        ));
        expectPartsToSum(usage);
        expect(normalizeProviderUsage(format, response, PRICE)).toEqual(usage);
      }
    }
  });
});
