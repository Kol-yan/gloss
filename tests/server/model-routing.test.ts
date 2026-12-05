import { afterEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { reserve, settle } from "@/server/budget";
import { documentedQuotaAnswer } from "@/server/budget/provider-request";
import { chatWithRoute, transcribeWithAccess } from "@/server/budget/model-call";
import { loadConfig } from "@/server/config";
import { ApiError } from "@/shared/contracts";
import { RateLimitedError } from "@/server/errors";
import { errorResponse } from "@/server/http";
import { ModelHttpError, ModelNotConfiguredError, ModelTimeoutError } from "@/server/models/errors";
import { providerAccessForLearner, resolveTextRoute, speechModel } from "@/server/models/access";
import { saveProviderKey } from "@/server/models/key-store";
import { defaultTaskForRole } from "@/server/models/roles";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { readDailyModelUsage } from "@/server/usage/counter";
import { createTempDb } from "./helpers/db";
import { makeWav } from "./helpers/app";

const OPENROUTER_KEY = ["sk", "or", "v1", "route-test".repeat(4)].join("-");
const GROQ_KEY = "groq-test-credential-123456789";
const META_KEY = "meta-test-credential-123456789";
const MODEL_KEY_SECRET = Buffer.alloc(32, 7);
const NOW = new Date();
const DAY = NOW.toISOString().slice(0, 10);
const config = loadConfig({
  META_API_KEY: "hosted-meta-key",
  OPENROUTER_API_KEY: ["sk", "or", "v1", "hosted-test".repeat(4)].join("-"),
});
const chat = {
  model: "ignored-until-dispatch",
  messages: [{ role: "user" as const, content: "Hello" }],
  jsonSchema: { name: "answer", schema: { type: "object", properties: { text: { type: "string" } } } },
  maxTokens: 4096,
  temperature: 0,
};

function quotaAnswer(provider: "openrouter" | "meta" | "groq" | "gemini-compatible") {
  if (provider === "meta") return Response.json({ error: {
    type: "billing_error", code: "billing_not_configured",
  } }, { status: 402 });
  if (provider === "groq") return Response.json({ error: {
    code: "blocked_api_access",
  } }, { status: 400 });
  if (provider === "gemini-compatible") return Response.json({ error: { code: "payment_required" } }, { status: 402 });
  return Response.json({ error: { code: 402, metadata: {
    limit_source: "openrouter_credits",
  } } }, { status: 402 });
}

function answer(text: string) {
  return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ text }) } }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 0 } } });
}

function storeKeys(learnerId: string, db: ReturnType<typeof createTempDb>["db"], keys: Record<string, string>) {
  for (const [provider, key] of Object.entries(keys)) {
    saveProviderKey(learnerId, provider, key, {}, { db, secret: MODEL_KEY_SECRET, now: NOW });
  }
}

function setup(
  primaryProvider: "openrouter" | "meta" | "groq" | "gemini-compatible" = "openrouter",
  fallbackProvider: "openrouter" | "meta" | "groq" | "gemini-compatible" = "groq",
  role = "proofread",
) {
  const temp = createTempDb();
  const learner = createByokSession({ db: temp.db, now: NOW }).learner;
  const keys = {
    openrouter: OPENROUTER_KEY,
    groq: GROQ_KEY,
    meta: META_KEY,
    "gemini-compatible": "gemini-key-for-routing-tests-123",
  };
  storeKeys(learner.id, temp.db, keys);
  const routeAccess = providerAccessForLearner(learner, { db: temp.db, secret: MODEL_KEY_SECRET });
  const route = resolveTextRoute(routeAccess, config, "fast");
  const preferences = defaultModelPreferences();
  const modelFor = (provider: keyof typeof keys) => provider === "meta" ? "muse-ember-1.0"
    : provider === "gemini-compatible" ? "gemini-3.8-flash" : "openai/gpt-oss-120b";
  const primaryModel = modelFor(primaryProvider);
  const fallbackModel = modelFor(fallbackProvider);
  const task = role === "practice_output" ? "practice" : "writing";
  preferences.tasks[task] = {
    primary: { provider: primaryProvider, model: primaryModel },
    fallback: { provider: fallbackProvider, model: fallbackModel },
  };
  saveModelPreferences(learner.id, preferences, { db: temp.db, now: NOW });
  const reservation = reserve({ learnerId: learner.id, kind: role === "practice_output" ? "evaluate" : "proofread", role,
    requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: temp.db, now: NOW, config });
  return { temp, learner, route, reservation };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("BYOK task routes and documented quota fallback", () => {
  it("maps all speech roles to Dictation by default", () => {
    expect(defaultTaskForRole("dictation_asr")).toBe("dictation");
    expect(defaultTaskForRole("dictation_stream_asr")).toBe("dictation");
    expect(defaultTaskForRole("practice_speech")).toBe("dictation");
    expect(defaultTaskForRole("dictation_cleanup")).toBe("writing");
  });

  it("uses provider fixture answers, falls back once on OpenRouter credits, and returns answeredBy", async () => {
    const state = setup();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(quotaAnswer("openrouter"))
      .mockResolvedValueOnce(answer("fallback answer"));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await chatWithRoute(chat, state.route, config,
        { reservation: state.reservation, db: state.temp.db, now: NOW });

      expect(result.content).toContain("fallback answer");
      expect(result.answeredBy).toEqual({ provider: "groq", model: "openai/gpt-oss-120b" });
      expect(state.reservation.maxCostMicros).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const firstHeaders = new Headers(fetchMock.mock.calls[0][1]?.headers);
      const secondHeaders = new Headers(fetchMock.mock.calls[1][1]?.headers);
      expect(fetchMock.mock.calls[0][0]).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(firstHeaders.get("authorization")).toBe(`Bearer ${OPENROUTER_KEY}`);
      expect(fetchMock.mock.calls[1][0]).toBe("https://api.groq.com/openai/v1/chat/completions");
      expect(secondHeaders.get("authorization")).toBe(`Bearer ${GROQ_KEY}`);
      expect(JSON.stringify(state.temp.db.prepare("SELECT * FROM learner_model_preferences").all())
        .includes(OPENROUTER_KEY)).toBe(false);
      expect(JSON.stringify(state.temp.db.prepare("SELECT * FROM budget_dispatches").all())
        .includes(GROQ_KEY)).toBe(false);
      expect(readDailyModelUsage(state.learner.id, { day: DAY, db: state.temp.db }))
        .toMatchObject([
          { provider: "groq", task: "writing", requests: 1, priceStatus: "estimated", cacheHitRate: 0.4 },
          { provider: "openrouter", task: "writing", requests: 1, costMicros: 0, unpricedRequests: 1, priceStatus: "known" },
        ]);
      settle(state.reservation.id, 0, { db: state.temp.db, now: NOW });
    } finally {
      state.temp.cleanup();
    }
  });

  it("uses the saved Dictation models and falls back once on documented credits without retaining keys", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db, now: NOW }).learner;
    storeKeys(learner.id, temp.db, { openrouter: OPENROUTER_KEY, meta: META_KEY });
    const access = providerAccessForLearner(learner, { db: temp.db, secret: MODEL_KEY_SECRET });
    const preferences = defaultModelPreferences();
    preferences.tasks.dictation = {
      primary: { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" },
      fallback: { provider: "meta", model: "muse-voice-transcribe-1.0" },
    };
    saveModelPreferences(learner.id, preferences, { db: temp.db, now: NOW });
    const reservation = reserve({ learnerId: learner.id, kind: "asrSeconds", role: "dictation_asr",
      requestId: crypto.randomUUID(), units: 2, maxCostMicros: 0 }, { db: temp.db, now: NOW, config });
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(quotaAnswer("openrouter"))
      .mockResolvedValueOnce(Response.json({ transcript: "A clear transcript.", audioDurationMs: 2000 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await transcribeWithAccess({
        model: "a-legacy-model-that-must-not-be-used",
        audio: makeWav({ seconds: 2 }),
      }, access, config, { reservation, db: temp.db, now: NOW });

      expect(result.text).toBe("A clear transcript.");
      expect(result.answeredBy).toEqual({ provider: "meta", model: "muse-voice-transcribe-1.0" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        "https://openrouter.ai/api/v1/audio/transcriptions",
        "https://api.meta.ai/v1/asr/transcribe",
      ]);
      expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("authorization"))
        .toBe(`Bearer ${OPENROUTER_KEY}`);
      expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get("authorization"))
        .toBe(`Bearer ${META_KEY}`);
      expect(readDailyModelUsage(learner.id, { day: DAY, db: temp.db })).toMatchObject([
        { provider: "meta", task: "dictation", audioSeconds: 2, costMicros: 100, priceStatus: "known" },
        { provider: "openrouter", task: "dictation", audioSeconds: null, costMicros: 0, unpricedRequests: 1, priceStatus: "known" },
      ]);

      const tables = temp.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>;
      const rows = tables.flatMap(({ name }) => temp.db.prepare(`SELECT * FROM "${name}"`).all());
      expect(JSON.stringify(rows)).not.toContain(OPENROUTER_KEY);
      expect(JSON.stringify(rows)).not.toContain(META_KEY);
      expect(JSON.stringify(logs.mock.calls)).not.toContain(OPENROUTER_KEY);
      expect(JSON.stringify(logs.mock.calls)).not.toContain(META_KEY);
      settle(reservation.id, 0, { db: temp.db, now: NOW });
    } finally {
      logs.mockRestore();
      temp.cleanup();
    }
  });

  it("records duration and known cost for a successful OpenRouter Dictation response", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db, now: NOW }).learner;
    storeKeys(learner.id, temp.db, { openrouter: OPENROUTER_KEY });
    const access = providerAccessForLearner(learner, { db: temp.db, secret: MODEL_KEY_SECRET });
    const preferences = defaultModelPreferences();
    preferences.tasks.dictation = {
      primary: { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" },
    };
    saveModelPreferences(learner.id, preferences, { db: temp.db, now: NOW });
    const reservation = reserve({ learnerId: learner.id, kind: "asrSeconds", role: "dictation_asr",
      requestId: crypto.randomUUID(), units: 2, maxCostMicros: 0 }, { db: temp.db, now: NOW, config });
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({
      text: "A clear transcript.", usage: { seconds: 2, cost: 0.0001 },
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await transcribeWithAccess({
        model: "a-legacy-model-that-must-not-be-used",
        audio: makeWav({ seconds: 2 }),
      }, access, config, { reservation, db: temp.db, now: NOW });
      expect(result).toMatchObject({
        text: "A clear transcript.",
        durationMs: 2000,
        answeredBy: { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" },
      });
      expect(fetchMock.mock.calls[0]?.[0]).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
      expect(readDailyModelUsage(learner.id, { day: DAY, db: temp.db })).toEqual([{
        day: DAY,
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
      settle(reservation.id, 0, { db: temp.db, now: NOW });
    } finally {
      temp.cleanup();
    }
  });
  it("does not fall back on Meta billing setup errors", async () => {
    for (const [provider, response] of [["meta", quotaAnswer("meta")]] as const) {
      const state = setup(provider, "openrouter");
      const fetchMock = vi.fn().mockResolvedValueOnce(response);
      vi.stubGlobal("fetch", fetchMock);
      try {
        await expect(chatWithRoute(chat, state.route, config,
          { reservation: state.reservation, db: state.temp.db, now: NOW })).rejects.toBeInstanceOf(ModelHttpError);
        expect(fetchMock).toHaveBeenCalledOnce();
        settle(state.reservation.id, 0, { db: state.temp.db, now: NOW });
      } finally {
        state.temp.cleanup();
      }
    }
  });

  it("falls back once on the documented Groq spend-cap answer", async () => {
    const state = setup("groq", "openrouter");
    const fetchMock = vi.fn().mockResolvedValueOnce(quotaAnswer("groq")).mockResolvedValueOnce(answer("OpenRouter backup"));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await chatWithRoute(chat, state.route, config,
        { reservation: state.reservation, db: state.temp.db, now: NOW });
      expect(result.content).toContain("OpenRouter backup");
      expect(result.answeredBy).toEqual({ provider: "openrouter", model: "openai/gpt-oss-120b" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      settle(state.reservation.id, 0, { db: state.temp.db, now: NOW });
    } finally {
      state.temp.cleanup();
    }
  });

  it("falls back once on the documented Gemini prepay answer", async () => {
    const state = setup("gemini-compatible", "groq", "practice_output");
    const geminiKey = "gemini-key-for-routing-tests-123";
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValueOnce(quotaAnswer("gemini-compatible"))
      .mockResolvedValueOnce(answer("Groq backup"));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await chatWithRoute(chat, state.route, config,
        { reservation: state.reservation, db: state.temp.db, now: NOW });
      expect(result.content).toContain("Groq backup");
      expect(result.answeredBy).toEqual({ provider: "groq", model: "openai/gpt-oss-120b" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
      expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(`Bearer ${geminiKey}`);
      expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get("authorization")).toBe(`Bearer ${GROQ_KEY}`);
      const tables = state.temp.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>;
      const rows = tables.flatMap(({ name }) => state.temp.db.prepare(`SELECT * FROM "${name}"`).all());
      expect(JSON.stringify(rows)).not.toContain(geminiKey);
      expect(JSON.stringify(logs.mock.calls)).not.toContain(geminiKey);
      settle(state.reservation.id, 0, { db: state.temp.db, now: NOW });
    } finally {
      logs.mockRestore();
      state.temp.cleanup();
    }
  });

  it("does not fall back on a regular provider error or a timeout", async () => {
    for (const [response, expected] of [
      [new Response(JSON.stringify({ error: { message: "ordinary failure" } }), { status: 500 }), ModelHttpError],
      [new Response(JSON.stringify({ error: { code: "rate_limit_exceeded" } }), { status: 429 }), ModelHttpError],
      [new TypeError("network down"), ModelTimeoutError],
    ] as const) {
      const state = setup();
      const fetchMock = vi.fn();
      if (response instanceof Error) fetchMock.mockRejectedValueOnce(response);
      else fetchMock.mockResolvedValueOnce(response);
      vi.stubGlobal("fetch", fetchMock);
      try {
        await expect(chatWithRoute(chat, state.route, config,
          { reservation: state.reservation, db: state.temp.db, now: NOW })).rejects.toBeInstanceOf(expected);
        expect(fetchMock).toHaveBeenCalledOnce();
        settle(state.reservation.id, 0, { db: state.temp.db, now: NOW });
      } finally {
        state.temp.cleanup();
      }
    }
  });

  it("does not fall back when a provider request reaches its deadline", async () => {
    const state = setup();
    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal as AbortSignal;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(chatWithRoute({ ...chat, timeoutMs: 5 }, state.route, config,
        { reservation: state.reservation, db: state.temp.db, now: NOW })).rejects.toBeInstanceOf(ModelTimeoutError);
      expect(fetchMock).toHaveBeenCalledOnce();
      settle(state.reservation.id, 0, { db: state.temp.db, now: NOW });
    } finally {
      state.temp.cleanup();
    }
  });

  it("honors Retry-After per key without storing the key or calling again during the pause", async () => {
    const state = setup();
    const pauseKey = ["sk", "or", "v1", "pause-test-1234567890-abcdefgh"].join("-");
    const startedAt = Date.now();
    state.route = {
      ...state.route,
      apiKey: pauseKey,
      connections: { ...state.route.connections, openrouter: pauseKey },
    };
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(
      { error: { code: 429, message: "provider body is not for the learner" } },
      { status: 429, headers: { "Retry-After": "172800" } },
    ));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const firstError = await chatWithRoute(chat, state.route, config,
        { reservation: state.reservation, db: state.temp.db, now: NOW }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(firstError).toMatchObject({
          retryAtMs: expect.any(Number),
        });
      const response = errorResponse(firstError);
      const body = ApiError.parse(await response.json());
      expect(response.status).toBe(429);
      expect(body.error).toMatchObject({
        code: "rate_limited",
        message: "Please wait a moment before trying again.",
      });
      expect(body.error.message).not.toContain("provider body");
      expect(body.error.retryAt).toBeGreaterThanOrEqual(startedAt + 24 * 60 * 60 * 1000 - 1_000);
      expect(body.error.retryAt).toBeLessThanOrEqual(startedAt + 24 * 60 * 60 * 1000 + 1_000);
      settle(state.reservation.id, 0, { db: state.temp.db, now: NOW });

      const nextReservation = reserve({ learnerId: state.learner.id, kind: "proofread", role: "proofread",
        requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: state.temp.db, now: NOW, config });
      await expect(chatWithRoute(chat, state.route, config,
        { reservation: nextReservation, db: state.temp.db, now: NOW })).rejects.toMatchObject({
          retryAtMs: expect.any(Number),
        });
      expect(fetchMock).toHaveBeenCalledOnce();
      const tables = state.temp.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>;
      const rows = tables.flatMap(({ name }) => state.temp.db.prepare(`SELECT * FROM "${name}"`).all());
      expect(JSON.stringify(rows)).not.toContain(pauseKey);
      settle(nextReservation.id, 0, { db: state.temp.db, now: NOW });
    } finally {
      state.temp.cleanup();
    }
  });

  it("does not retry a fallback quota answer", async () => {
    const state = setup();
    const fetchMock = vi.fn().mockResolvedValueOnce(quotaAnswer("openrouter")).mockResolvedValueOnce(
      Response.json({ error: { code: "blocked_api_access", message: "spend limit reached" } }, { status: 400 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(chatWithRoute(chat, state.route, config,
        { reservation: state.reservation, db: state.temp.db, now: NOW })).rejects.toBeInstanceOf(ModelHttpError);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      settle(state.reservation.id, 0, { db: state.temp.db, now: NOW });
    } finally {
      state.temp.cleanup();
    }
  });

  it("maps role defaults and applies the one saved role-to-task override", async () => {
    const state = setup("openrouter", "groq");
    const preferences = defaultModelPreferences();
    preferences.tasks.practice.primary = { provider: "openrouter", model: "meta/muse-spark-1.3" };
    preferences.tasks.writing.primary = { provider: "groq", model: "openai/gpt-oss-20b" };
    preferences.roleOverride = { role: "practice_output", task: "writing" };
    saveModelPreferences(state.learner.id, preferences, { db: state.temp.db, now: NOW });
    settle(state.reservation.id, 0, { db: state.temp.db, now: NOW });
    const reservation = reserve({ learnerId: state.learner.id, kind: "evaluate", role: "practice_output",
      requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: state.temp.db, now: NOW, config });
    const fetchMock = vi.fn().mockResolvedValue(answer("role override"));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await chatWithRoute(chat, state.route, config,
        { reservation, db: state.temp.db, now: NOW });
      expect(result.answeredBy).toEqual({ provider: "groq", model: "openai/gpt-oss-20b" });
      expect(readDailyModelUsage(state.learner.id, { day: DAY, db: state.temp.db }))
        .toMatchObject([{ provider: "groq", task: "writing" }]);
      settle(reservation.id, 0, { db: state.temp.db, now: NOW });
    } finally {
      state.temp.cleanup();
    }
  });

  it("dictates through the saved openrouter speech key when groq sorts first", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db, now: NOW }).learner;
    storeKeys(learner.id, temp.db, { groq: GROQ_KEY, openrouter: OPENROUTER_KEY });
    const access = providerAccessForLearner(learner, { db: temp.db, secret: MODEL_KEY_SECRET });
    // Stored keys sort alphabetically, so groq becomes the primary access provider.
    expect(access.provider).toBe("groq");
    expect(access.apiKey).toBe(GROQ_KEY);
    expect(access.connections).toMatchObject({ groq: GROQ_KEY, openrouter: OPENROUTER_KEY });
    const preferences = defaultModelPreferences();
    preferences.tasks.dictation = {
      primary: { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" },
    };
    saveModelPreferences(learner.id, preferences, { db: temp.db, now: NOW });
    expect(speechModel(access, config, temp.db)).toBe("meta/muse-voice-transcribe-1.0");
    const reservation = reserve({ learnerId: learner.id, kind: "asrSeconds", role: "dictation_asr",
      requestId: crypto.randomUUID(), units: 2, maxCostMicros: 0 }, { db: temp.db, now: NOW, config });
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({
      text: "A clear transcript.", usage: { seconds: 2, cost: 0.0001 },
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await transcribeWithAccess({
        model: "a-legacy-model-that-must-not-be-used",
        audio: makeWav({ seconds: 2 }),
      }, access, config, { reservation, db: temp.db, now: NOW });
      expect(result).toMatchObject({
        text: "A clear transcript.",
        answeredBy: { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" },
      });
      expect(fetchMock.mock.calls[0]?.[0]).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
      expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("authorization"))
        .toBe(`Bearer ${OPENROUTER_KEY}`);
      settle(reservation.id, 0, { db: temp.db, now: NOW });
    } finally {
      temp.cleanup();
    }
  });

  it("checks voice practice through the saved meta speech key when groq sorts first", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db, now: NOW }).learner;
    storeKeys(learner.id, temp.db, { groq: GROQ_KEY, meta: META_KEY });
    const access = providerAccessForLearner(learner, { db: temp.db, secret: MODEL_KEY_SECRET });
    expect(access.provider).toBe("groq");
    expect(access.apiKey).toBe(GROQ_KEY);
    expect(access.connections).toMatchObject({ groq: GROQ_KEY, meta: META_KEY });
    const preferences = defaultModelPreferences();
    preferences.tasks.dictation = {
      primary: { provider: "meta", model: "muse-voice-transcribe-1.0" },
    };
    saveModelPreferences(learner.id, preferences, { db: temp.db, now: NOW });
    expect(speechModel(access, config, temp.db)).toBe("muse-voice-transcribe-1.0");
    const reservation = reserve({ learnerId: learner.id, kind: "asrSeconds", role: "practice_speech",
      requestId: crypto.randomUUID(), units: 2, maxCostMicros: 0 }, { db: temp.db, now: NOW, config });
    const fetchMock = vi.fn().mockResolvedValueOnce(
      Response.json({ transcript: "A clear transcript.", audioDurationMs: 2000 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await transcribeWithAccess({
        model: "a-legacy-model-that-must-not-be-used",
        audio: makeWav({ seconds: 2 }),
      }, access, config, { reservation, db: temp.db, now: NOW });
      expect(result).toMatchObject({
        text: "A clear transcript.",
        answeredBy: { provider: "meta", model: "muse-voice-transcribe-1.0" },
      });
      expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.meta.ai/v1/asr/transcribe");
      expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("authorization"))
        .toBe(`Bearer ${META_KEY}`);
      settle(reservation.id, 0, { db: temp.db, now: NOW });
    } finally {
      temp.cleanup();
    }
  });

  it("does not route a Dictation-only model to a Writing role through a Practice override", async () => {
    const state = setup("openrouter", "groq");
    const preferences = defaultModelPreferences();
    preferences.tasks.practice.primary = { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" };
    preferences.roleOverride = { role: "proofread", task: "practice" };
    saveModelPreferences(state.learner.id, preferences, { db: state.temp.db, now: NOW });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(chatWithRoute(chat, state.route, config,
        { reservation: state.reservation, db: state.temp.db, now: NOW })).rejects.toBeInstanceOf(ModelNotConfiguredError);
      expect(fetchMock).not.toHaveBeenCalled();
      settle(state.reservation.id, 0, { db: state.temp.db, now: NOW });
    } finally {
      state.temp.cleanup();
    }
  });

  it("returns actionable safe setup errors for BYOK models with missing, unselected, or refused keys", async () => {
    const cases = [
      {
        provider: "mistral",
        model: "mistral-small-latest",
        status: 503,
        code: "provider_key_missing",
        message: "Add the provider key in gloss Settings, Providers.",
      },
      {
        provider: "openrouter",
        model: "unlisted-selected-model",
        status: 503,
        code: "model_not_selected",
        message: "Choose a model in gloss Settings, Models.",
      },
      {
        provider: "openrouter",
        model: "openai/gpt-oss-120b",
        status: 503,
        code: "provider_key_rejected",
        message: "Check the provider key in gloss Settings, Providers.",
      },
    ] as const;
    for (const item of cases) {
      const state = setup("openrouter", "groq");
      const preferences = defaultModelPreferences();
      preferences.tasks.writing.primary = { provider: item.provider, model: item.model };
      saveModelPreferences(state.learner.id, preferences, { db: state.temp.db, now: NOW });
      if (item.code === "provider_key_rejected") {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
          JSON.stringify({ error: { message: "raw provider error with key sk-secret" } }), { status: 401 },
        )));
      } else {
        vi.stubGlobal("fetch", vi.fn());
      }
      try {
        let caught: unknown;
        try {
          await chatWithRoute(chat, state.route, config,
            { reservation: state.reservation, db: state.temp.db, now: NOW });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeDefined();
        const response = errorResponse(caught);
        expect(response.status).toBe(item.status);
        const body = await response.json();
        expect(body.error.code).toBe(item.code);
        expect(body.error.message).toBe(item.message);
        expect(JSON.stringify(body)).not.toContain("raw provider error");
        expect(JSON.stringify(body)).not.toContain("sk-secret");
        expect(body.error.message).not.toContain("Cloud checking is switched off");
      } finally {
        state.temp.cleanup();
      }
    }
  });

  it("sends Practice through every catalog model marked eligible for that task", async () => {
    const state = setup("openrouter", "groq", "practice_output");
    const choices = [
      ["groq", "openai/gpt-oss-20b"],
      ["groq", "openai/gpt-oss-120b"],
      ["openrouter", "openai/gpt-oss-20b"],
      ["openrouter", "openai/gpt-oss-120b"],
      ["openrouter", "meta/muse-spark-1.3"],
      ["meta", "muse-spark-1.3"],
      ["gemini-compatible", "gemini-3.8-flash"],
      ["gemini-compatible", "gemini-4-hydrogen"],
    ] as const;
    const fetchMock = vi.fn(() => Promise.resolve(answer("practice answer")));
    vi.stubGlobal("fetch", fetchMock);
    try {
      for (const [provider, model] of choices) {
        const preferences = defaultModelPreferences();
        preferences.tasks.practice.primary = { provider, model };
        saveModelPreferences(state.learner.id, preferences, { db: state.temp.db, now: NOW });
        const reservation = reserve({ learnerId: state.learner.id, kind: "evaluate", role: "practice_output",
          requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: state.temp.db, now: NOW, config });
        const result = await chatWithRoute(chat, state.route, config,
          { reservation, db: state.temp.db, now: NOW });
        expect(result.answeredBy).toEqual({ provider, model });
        settle(reservation.id, 0, { db: state.temp.db, now: NOW });
      }
      expect(fetchMock).toHaveBeenCalledTimes(choices.length);
    } finally {
      state.temp.cleanup();
    }
  });

  it("keeps the concurrency cap per provider connection and permits more than six reservations a minute", async () => {
    const state = setup("groq", "openrouter");
    const preferences = defaultModelPreferences();
    preferences.tasks.writing = { primary: { provider: "groq", model: "openai/gpt-oss-120b" } };
    saveModelPreferences(state.learner.id, preferences, { db: state.temp.db, now: NOW });
    const gates: Array<{ promise: Promise<Response>; resolve: (response: Response) => void }> = [];
    const fetchMock = vi.fn(() => {
      let resolve!: (response: Response) => void;
      const promise = new Promise<Response>((done) => { resolve = done; });
      gates.push({ promise, resolve });
      return promise;
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const createCall = () => {
        const reservation = reserve({ learnerId: state.learner.id, kind: "proofread", role: "proofread",
          requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: state.temp.db, now: NOW, config });
        return { reservation, promise: chatWithRoute(chat, state.route, config,
          { reservation, db: state.temp.db, now: NOW }) };
      };
      const first = createCall();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const second = createCall();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      const third = createCall();
      await expect(third.promise).rejects.toBeInstanceOf(RateLimitedError);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      gates[0].resolve(answer("one"));
      gates[1].resolve(answer("two"));
      await Promise.all([first.promise, second.promise]);
      settle(first.reservation.id, 0, { db: state.temp.db, now: NOW });
      settle(second.reservation.id, 0, { db: state.temp.db, now: NOW });
      settle(third.reservation.id, 0, { db: state.temp.db, now: NOW });
    } finally {
      state.temp.cleanup();
    }
  });

  it("does not make two learners with different provider keys share a concurrency slot", async () => {
    const state = setup("groq", "openrouter");
    const otherLearner = createByokSession({ db: state.temp.db, now: NOW }).learner;
    const otherKey = "groq-foreign-key-for-isolation-456";
    storeKeys(otherLearner.id, state.temp.db, { groq: otherKey });
    const otherAccess = providerAccessForLearner(otherLearner, { db: state.temp.db, secret: MODEL_KEY_SECRET });
    const otherRoute = resolveTextRoute(otherAccess, config, "fast");
    const otherPreferences = defaultModelPreferences();
    otherPreferences.tasks.writing.primary = { provider: "groq", model: "openai/gpt-oss-120b" };
    saveModelPreferences(otherLearner.id, otherPreferences, { db: state.temp.db, now: NOW });
    const gates: Array<{ promise: Promise<Response>; resolve: (response: Response) => void }> = [];
    const requestInits: Array<RequestInit | undefined> = [];
    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      requestInits.push(init);
      let resolve!: (response: Response) => void;
      const promise = new Promise<Response>((done) => { resolve = done; });
      gates.push({ promise, resolve });
      return promise;
    });
    vi.stubGlobal("fetch", fetchMock);
    const calls: Array<{ reservation: ReturnType<typeof reserve>; promise: Promise<unknown> }> = [];
    const start = (learnerId: string, route: typeof state.route) => {
      const reservation = reserve({ learnerId, kind: "proofread", role: "proofread",
        requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: state.temp.db, now: NOW, config });
      const promise = chatWithRoute(chat, route, config, { reservation, db: state.temp.db, now: NOW });
      calls.push({ reservation, promise });
      return calls[calls.length - 1]!;
    };
    try {
      const first = start(state.learner.id, state.route);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const second = start(state.learner.id, state.route);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      const other = start(otherLearner.id, otherRoute);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      gates.forEach((gate, index) => gate.resolve(answer(`answer ${index}`)));
      await Promise.all([first.promise, second.promise, other.promise]);
      expect(new Headers(requestInits[2]?.headers).get("authorization")).toBe(`Bearer ${otherKey}`);
      for (const call of calls) settle(call.reservation.id, 0, { db: state.temp.db, now: NOW });
      const rows = state.temp.db.prepare("SELECT provider_connection FROM budget_dispatches").all();
      expect(JSON.stringify(rows)).not.toContain(otherKey);
      expect(JSON.stringify(rows)).not.toContain(GROQ_KEY);
    } finally {
      state.temp.cleanup();
    }
  });

  it("classifies only the provider-documented quota or credits answers", () => {
    expect(documentedQuotaAnswer("openrouter", 402, JSON.stringify({ error: {
      code: 402, metadata: { limit_source: "openrouter_credits" },
    } }))).toBe("openrouter_credits");
    expect(documentedQuotaAnswer("openrouter", 402, JSON.stringify({ error: {
      code: 402, metadata: { limit_source: "openrouter_key_limit" },
    } }))).toBe("openrouter_key_limit");
    expect(documentedQuotaAnswer("meta", 402, JSON.stringify({ error: {
      type: "billing_error", code: "billing_not_configured",
    } }))).toBeNull();
    expect(documentedQuotaAnswer("groq", 400, JSON.stringify({ error: {
      code: "blocked_api_access",
    } }))).toBe("groq_monthly_spend_limit");
    expect(documentedQuotaAnswer("gemini-compatible", 402, JSON.stringify({ error: {
      code: "payment_required",
    } }))).toBe("gemini_prepaid_credits");
    expect(documentedQuotaAnswer("gemini-compatible", 429, JSON.stringify({ error: {
      code: "quota_exceeded",
    } }))).toBe("gemini_daily_quota");
    expect(documentedQuotaAnswer("openrouter", 402, JSON.stringify({ error: {
      code: 402, metadata: { limit_source: "openrouter_in_flight_budget" },
    } }))).toBeNull();
    expect(documentedQuotaAnswer("openrouter", 429, JSON.stringify({ error: { code: 429 } }))).toBeNull();
    expect(documentedQuotaAnswer("groq", 429, JSON.stringify({ error: { code: "rate_limit_exceeded" } }),
      new Headers({ "x-ratelimit-remaining-requests": "10" }))).toBeNull();
  });
});
