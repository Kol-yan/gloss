import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { reserve } from "@/server/budget";
import { KEY_CHECK_SPEECH_MAX_COST_MICROS, KEY_CHECK_TEXT_MAX_COST_MICROS } from "@/server/budget/provider-request";
import { withBudgetedCall } from "@/server/budget/provider-request";
import { getConfig } from "@/server/config";
import * as mockProvider from "@/server/models/mock-provider";
import { MOCK_RAW_ERROR_DETAIL } from "@/server/models/mock-provider";
import { resetModelFailureLog } from "@/server/budget/model-call";
import { resolveByokTextRoute } from "@/server/models/access";
import { openAiCompatibleChat } from "@/server/models/openai-compatible";
import { handleAddKey, handleGetSettings, handleTestKey, type HandlerOptions } from "@/server/models/screen-handlers";
import { readProviderKey, saveProviderKey } from "@/server/models/key-store";
import { readDailyModelUsage } from "@/server/usage/counter";
import { createTempDb } from "./helpers/db";

const KEY = `fake-key-${"z".repeat(14)}`;
const OPENROUTER_KEY = ["sk", "or", "v1", "check", "fixture", "1234567890"].join("-");

function put(body: unknown): Request {
  return new Request("http://localhost/api", { method: "PUT", body: JSON.stringify(body) });
}

function setup() {
  const temp = createTempDb();
  const learner = createByokSession({ db: temp.db }).learner;
  const secret = randomBytes(32);
  const options: HandlerOptions = { db: temp.db, secret };
  return { temp, learner, secret, options };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("checking a provider key with gloss", () => {
  it("calls the text adapter once before it saves the key and records the check role", async () => {
    const ctx = setup();
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    try {
      const result = await (await handleAddKey(put({ key: KEY }), ctx.learner, "groq", ctx.options)).json();

      expect(result).toEqual({ ok: true });
      expect(providerCall).toHaveBeenCalledTimes(1);
      const request = JSON.parse(String(providerCall.mock.calls[0]?.[1]?.body)) as {
        model: string;
        max_completion_tokens: number;
        response_format: { type: string };
      };
      expect(request.model).toBe("openai/gpt-oss-120b");
      expect(request.max_completion_tokens).toBe(2048);
      expect(request.response_format.type).toBe("json_schema");
      expect(readProviderKey(ctx.learner.id, "groq", ctx.options)).toBe(KEY);
      expect(readDailyModelUsage(ctx.learner.id, { db: ctx.temp.db })).toMatchObject([
        { provider: "groq", task: "writing", requests: 1, outputTokens: 64 },
      ]);
      expect(ctx.temp.db.prepare("SELECT role, status, max_cost_micros FROM usage_reservations").all()).toEqual([
        { role: "key_check_text", status: "settled", max_cost_micros: KEY_CHECK_TEXT_MAX_COST_MICROS },
      ]);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("uses one short Vercel transcription through the existing speech adapter", async () => {
    const ctx = setup();
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    try {
      expect(await (await handleAddKey(put({ key: KEY }), ctx.learner, "vercel", ctx.options)).json())
        .toEqual({ ok: true });
      expect(providerCall).toHaveBeenCalledTimes(1);
      const [url, init] = providerCall.mock.calls[0]!;
      expect(url).toBe("https://ai-gateway.vercel.sh/v4/ai/transcription-model");
      const request = JSON.parse(String(init?.body)) as { audio: string; mediaType: string };
      const wav = Buffer.from(request.audio, "base64");
      expect(request.mediaType).toBe("audio/wav");
      expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(wav.length).toBe(16044);
      expect(ctx.temp.db.prepare("SELECT role, status, max_cost_micros FROM usage_reservations").all()).toEqual([
        { role: "key_check_speech", status: "settled", max_cost_micros: KEY_CHECK_SPEECH_MAX_COST_MICROS },
      ]);
      expect(readDailyModelUsage(ctx.learner.id, { db: ctx.temp.db })).toMatchObject([
        { provider: "vercel", task: "dictation", requests: 1 },
      ]);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it.each([
    { fault: "invalid_key", expected: "That key did not work.", calls: 1 },
    // Another model may be open to the key, so the three offered ones are tried.
    { fault: "model_access", expected: "This key cannot access the model.", calls: 3 },
    { fault: "credit", expected: "This provider has no credit available.", calls: 1 },
    { fault: "rate_limit", expected: "This provider is getting too many requests from this key.", calls: 1 },
    { fault: "http", expected: "This provider is unreachable right now.", calls: 1 },
    { fault: "network", expected: "This provider is unreachable right now.", calls: 1 },
  ])("shows one safe sentence and saves nothing for $fault", async ({ fault, expected, calls }) => {
    const ctx = setup();
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    vi.stubEnv("GLOSSY_MODEL_MOCK_FAULT", fault);
    try {
      const result = await (await handleAddKey(put({ key: KEY }), ctx.learner, "groq", ctx.options))
        .json() as { ok: boolean; message?: string };
      expect(result).toEqual({ ok: false, message: expected });
      expect(result.message).not.toContain(MOCK_RAW_ERROR_DETAIL);
      expect(result.message?.split(/[.!?]+/).filter(Boolean)).toHaveLength(1);
      expect(readProviderKey(ctx.learner.id, "groq", ctx.options)).toBeNull();
      const view = await (await handleGetSettings(ctx.learner, ctx.options)).json() as {
        providers: Array<{ id: string; keyAdded: boolean }>;
      };
      expect(view.providers.find((provider) => provider.id === "groq")?.keyAdded).toBe(false);
      expect(providerCall).toHaveBeenCalledTimes(calls);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("runs the same real check from the row-menu test and records it as usage", async () => {
    const ctx = setup();
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    try {
      expect(await (await handleAddKey(put({ key: KEY }), ctx.learner, "groq", ctx.options)).json())
        .toEqual({ ok: true });
      providerCall.mockClear();
      expect(await (await handleTestKey(ctx.learner, "groq", ctx.options)).json()).toEqual({ ok: true });
      expect(providerCall).toHaveBeenCalledTimes(1);
      const request = JSON.parse(String(providerCall.mock.calls[0]?.[1]?.body)) as {
        model: string;
        max_completion_tokens: number;
        response_format: { type: string };
      };
      expect(request.model).toBe("openai/gpt-oss-120b");
      expect(request.max_completion_tokens).toBe(2048);
      expect(request.response_format.type).toBe("json_schema");
      expect(ctx.temp.db.prepare("SELECT role, status FROM usage_reservations").all()).toEqual([
        { role: "key_check_text", status: "settled" },
        { role: "key_check_text", status: "settled" },
      ]);
      expect(readDailyModelUsage(ctx.learner.id, { db: ctx.temp.db })).toMatchObject([
        { provider: "groq", task: "writing", requests: 2, outputTokens: 128 },
      ]);
      expect(KEY_CHECK_TEXT_MAX_COST_MICROS).toBeGreaterThan(0);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  // The answer of the check must be usable: a model that spends the whole limit
  // on thinking would do the same with the person's text.
  it("does not accept an answer that thinking cut off", async () => {
    const ctx = setup();
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch").mockImplementation(async () => Response.json({
      choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: null } }],
      usage: { prompt_tokens: 33, completion_tokens: 2048 },
    }));
    try {
      expect(await (await handleAddKey(put({ key: KEY }), ctx.learner, "deepseek", ctx.options)).json())
        .toEqual({ ok: false, message: "This model does not answer in the format gloss needs." });
      expect(readProviderKey(ctx.learner.id, "deepseek", ctx.options)).toBeNull();
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("adds a key that opens only the second offered model", async () => {
    const ctx = setup();
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const real = mockProvider.mockProviderFetch;
    const models: string[] = [];
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch").mockImplementation(async (url, init) => {
      const model = (JSON.parse(String(init?.body)) as { model: string }).model;
      models.push(model);
      return models.length === 1 ? Response.json({ error: { code: "model_not_found" } }, { status: 404 }) : real(url, init);
    });
    try {
      expect(await (await handleAddKey(put({ key: KEY }), ctx.learner, "groq", ctx.options)).json()).toEqual({ ok: true });
      expect(models).toHaveLength(2);
      expect(new Set(models).size).toBe(2);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("writes the code of an unclear failure to the log, without the key or the provider's words", async () => {
    const ctx = setup();
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    resetModelFailureLog();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch")
      .mockImplementation(async () => Response.json({ error: { message: MOCK_RAW_ERROR_DETAIL } }, { status: 418 }));
    try {
      expect(await (await handleAddKey(put({ key: KEY }), ctx.learner, "groq", ctx.options)).json())
        .toEqual({ ok: false, message: "The provider could not complete the check right now." });
      const lines = warn.mock.calls.flat().join("\n");
      expect(lines).toContain("task=key_check route=primary provider=groq status=418 code=http_418");
      expect(lines).not.toContain(KEY);
      expect(lines).not.toContain(MOCK_RAW_ERROR_DETAIL);
    } finally {
      warn.mockRestore();
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("reports an HTTP 503 as an unreachable provider and does not save the key", async () => {
    const ctx = setup();
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch").mockImplementation(async () => Response.json({
      error: { message: MOCK_RAW_ERROR_DETAIL },
    }, { status: 503 }));
    try {
      const result = await (await handleAddKey(put({ key: KEY }), ctx.learner, "groq", ctx.options))
        .json() as { ok: boolean; message?: string };

      expect(result).toEqual({ ok: false, message: "This provider is unreachable right now." });
      expect(result.message).not.toContain(MOCK_RAW_ERROR_DETAIL);
      expect(readProviderKey(ctx.learner.id, "groq", ctx.options)).toBeNull();
      expect(providerCall).toHaveBeenCalledTimes(1);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("continues to reject truncated answers for ordinary text roles", async () => {
    const ctx = setup();
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const config = getConfig();
    const now = new Date();
    const route = resolveByokTextRoute("groq", "openai/gpt-oss-120b", "fast", KEY, undefined, ctx.learner.id);
    const reservation = reserve({
      learnerId: ctx.learner.id,
      kind: "detect",
      requestId: "ordinary-truncated-answer",
      units: 1,
      maxCostMicros: KEY_CHECK_TEXT_MAX_COST_MICROS,
      role: "detect",
    }, { db: ctx.temp.db, now, config });
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch").mockImplementation(async () => Response.json({
      choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: "{\\\"reply\\\":" } }],
      usage: { prompt_tokens: 20, completion_tokens: 1 },
    }));
    const input = {
      model: route.model,
      messages: [{ role: "user" as const, content: "Check this sentence." }],
      jsonSchema: { name: "ordinary_role", schema: { type: "object", properties: { reply: { type: "string" } } } },
      maxTokens: 2048,
      temperature: 0,
    };
    try {
      await expect(withBudgetedCall(reservation.id, {
        db: ctx.temp.db,
        now,
        config,
        reservation,
        providerCall: {
          provider: route.provider,
          operation: "chat",
          model: route.model,
          apiKey: KEY,
          price: route.price,
          task: "writing",
          jsonSchema: input.jsonSchema,
        },
      }, () => openAiCompatibleChat(input, route, config))).rejects.toMatchObject({
        name: "ModelOutputError",
        reason: "truncated",
      });
      expect(providerCall).toHaveBeenCalledTimes(1);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });
});

// OpenRouter documents a free key check at this endpoint. It comes first, so a
// dead or empty key never reaches a model. The fake covers both seams the
// handler may use: the injected fetcher and the global fetch.
function installOpenRouterKeyEndpoint(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const handler = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init: init ?? {} });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  const fetchSpy = vi.fn(handler);
  vi.stubGlobal("fetch", fetchSpy);
  return {
    calls,
    fetcher: (url: string, init: RequestInit) => fetchSpy(url, init),
  };
}

function expectNoModelSpend(ctx: ReturnType<typeof setup>) {
  expect(ctx.temp.db.prepare("SELECT COUNT(*) AS count FROM usage_reservations").get()).toEqual({ count: 0 });
  expect(ctx.temp.db.prepare("SELECT COUNT(*) AS count FROM budget_dispatches").get()).toEqual({ count: 0 });
  expect(readDailyModelUsage(ctx.learner.id, { db: ctx.temp.db })).toEqual([]);
}

// The key alone does not say that a model answers: one short request does.
function expectOneRealCheck(ctx: ReturnType<typeof setup>, providerCall: { mock: { calls: unknown[][] } }) {
  expect(providerCall.mock.calls).toHaveLength(1);
  const [url, init] = providerCall.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
  expect(JSON.parse(String(init.body))).toMatchObject({
    model: "openai/gpt-oss-120b", max_tokens: 2048, provider: { require_parameters: true },
    response_format: { type: "json_schema" },
  });
  expect(ctx.temp.db.prepare("SELECT role, status FROM usage_reservations").all())
    .toEqual([{ role: "key_check_text", status: "settled" }]);
}

function expectOpenRouterKeyCall(
  calls: Array<{ url: string; init: RequestInit }>,
  key: string,
) {
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/key");
  expect(calls[0]!.init.method).toBe("GET");
  expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe(`Bearer ${key}`);
}

describe("checking an OpenRouter key", () => {
  it("accepts an OpenRouter key when the key endpoint reports remaining credit", async () => {
    const ctx = setup();
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const endpoint = installOpenRouterKeyEndpoint(200, {
      data: { label: "key", limit: 10, usage: 2.5, limit_remaining: 7.5, is_free_tier: false },
    });
    ctx.options.fetcher = endpoint.fetcher;
    try {
      const result = await (await handleAddKey(put({ key: OPENROUTER_KEY }), ctx.learner, "openrouter", ctx.options))
        .json();

      expect(result).toEqual({ ok: true });
      expectOpenRouterKeyCall(endpoint.calls, OPENROUTER_KEY);
      expectOneRealCheck(ctx, providerCall);
      expect(readProviderKey(ctx.learner.id, "openrouter", ctx.options)).toBe(OPENROUTER_KEY);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("accepts a successful OpenRouter key response when remaining credit is not reported", async () => {
    const ctx = setup();
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const endpoint = installOpenRouterKeyEndpoint(200, { data: { label: "key" } });
    ctx.options.fetcher = endpoint.fetcher;
    try {
      const result = await (await handleAddKey(put({ key: OPENROUTER_KEY }), ctx.learner, "openrouter", ctx.options))
        .json();

      expect(result).toEqual({ ok: true });
      expectOpenRouterKeyCall(endpoint.calls, OPENROUTER_KEY);
      expectOneRealCheck(ctx, providerCall);
      expect(readProviderKey(ctx.learner.id, "openrouter", ctx.options)).toBe(OPENROUTER_KEY);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it.each([
    {
      label: "a zero limit_remaining",
      status: 200,
      body: { data: { limit: 10, usage: 10, limit_remaining: 0 } },
      expected: "This provider has no credit available.",
    },
    {
      label: "a negative limit_remaining",
      status: 200,
      body: { data: { limit: 10, usage: 12.5, limit_remaining: -2.5 } },
      expected: "This provider has no credit available.",
    },
    {
      label: "an HTTP 401",
      status: 401,
      body: { error: { message: MOCK_RAW_ERROR_DETAIL } },
      expected: "That key did not work.",
    },
    {
      label: "an HTTP 402",
      status: 402,
      body: { error: { message: MOCK_RAW_ERROR_DETAIL } },
      expected: "This provider has no credit available.",
    },
    {
      label: "an HTTP 403 with no documented key-check mapping",
      status: 403,
      body: { error: { message: MOCK_RAW_ERROR_DETAIL } },
      expected: "The provider could not complete the check right now.",
    },
    {
      label: "an HTTP 429",
      status: 429,
      body: { error: { message: MOCK_RAW_ERROR_DETAIL } },
      expected: "This provider is getting too many requests from this key.",
    },
    {
      label: "an HTTP 500",
      status: 500,
      body: { error: { message: MOCK_RAW_ERROR_DETAIL } },
      expected: "This provider is unreachable right now.",
    },
    {
      label: "an HTTP 503",
      status: 503,
      body: { error: { message: MOCK_RAW_ERROR_DETAIL } },
      expected: "This provider is unreachable right now.",
    },
  ])("reports $label safely and saves nothing", async ({ status, body, expected }) => {
    const ctx = setup();
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const endpoint = installOpenRouterKeyEndpoint(status, body);
    ctx.options.fetcher = endpoint.fetcher;
    try {
      const result = await (await handleAddKey(put({ key: OPENROUTER_KEY }), ctx.learner, "openrouter", ctx.options))
        .json() as { ok: boolean; message?: string };

      expect(result).toEqual({ ok: false, message: expected });
      expect(result.message).not.toContain(MOCK_RAW_ERROR_DETAIL);
      expect(result.message?.split(/[.!?]+/).filter(Boolean)).toHaveLength(1);
      expectOpenRouterKeyCall(endpoint.calls, OPENROUTER_KEY);
      expect(providerCall).not.toHaveBeenCalled();
      expect(readProviderKey(ctx.learner.id, "openrouter", ctx.options)).toBeNull();
      const view = await (await handleGetSettings(ctx.learner, ctx.options)).json() as {
        providers: Array<{ id: string; keyAdded: boolean }>;
      };
      expect(view.providers.find((provider) => provider.id === "openrouter")?.keyAdded).toBe(false);
      expectNoModelSpend(ctx);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("asks the key endpoint and the chosen model from the row-menu test", async () => {
    const ctx = setup();
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    saveProviderKey(ctx.learner.id, "openrouter", OPENROUTER_KEY, {}, ctx.options);
    const endpoint = installOpenRouterKeyEndpoint(200, {
      data: { limit: 5, usage: 1, limit_remaining: 4 },
    });
    ctx.options.fetcher = endpoint.fetcher;
    try {
      const result = await (await handleTestKey(ctx.learner, "openrouter", ctx.options)).json();

      expect(result).toEqual({ ok: true });
      expectOpenRouterKeyCall(endpoint.calls, OPENROUTER_KEY);
      expectOneRealCheck(ctx, providerCall);
      expect(readProviderKey(ctx.learner.id, "openrouter", ctx.options)).toBe(OPENROUTER_KEY);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("keeps a stored OpenRouter key when the row-menu test is rejected", async () => {
    const ctx = setup();
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    saveProviderKey(ctx.learner.id, "openrouter", OPENROUTER_KEY, {}, ctx.options);
    const endpoint = installOpenRouterKeyEndpoint(401, { error: { message: MOCK_RAW_ERROR_DETAIL } });
    ctx.options.fetcher = endpoint.fetcher;
    try {
      const result = await (await handleTestKey(ctx.learner, "openrouter", ctx.options)).json() as {
        ok: boolean;
        message?: string;
      };

      expect(result).toEqual({ ok: false, message: "That key did not work." });
      expect(result.message).not.toContain(MOCK_RAW_ERROR_DETAIL);
      expectOpenRouterKeyCall(endpoint.calls, OPENROUTER_KEY);
      expect(providerCall).not.toHaveBeenCalled();
      expect(readProviderKey(ctx.learner.id, "openrouter", ctx.options)).toBe(OPENROUTER_KEY);
      expectNoModelSpend(ctx);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });
});

function liveSocketUrls() {
  return {
    soniox: "wss://stt-rt.soniox.com/transcribe-websocket",
  };
}

// Fake Soniox realtime socket for the key check: opens, accepts the JSON
// session config, then answers one binary audio frame with provisional tokens
// and a finished stream, mirroring the documented WebSocket protocol.
class FakeSonioxLiveSocket extends EventTarget {
  readyState = 0;
  bufferedAmount = 0;
  readonly url: string;
  readonly protocols: string[];
  readonly sent: unknown[] = [];

  constructor(url: string, protocols?: string[]) {
    super();
    this.url = url;
    this.protocols = protocols ?? [];
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) throw new Error("Socket is closed");
    this.sent.push(data);
    if (typeof data === "string") return;
    queueMicrotask(() => {
      this.emit({ tokens: [{ text: "hello ", is_final: false }] });
      this.emit({ tokens: [{ text: "hello", is_final: true }], finished: true });
    });
  }

  close(): void {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    const event = new Event("close");
    Object.defineProperty(event, "code", { value: 1000 });
    this.dispatchEvent(event);
  }

  protected emit(value: unknown): void {
    const event = new Event("message");
    Object.defineProperty(event, "data", { value: JSON.stringify(value) });
    this.dispatchEvent(event);
  }
}

class RefusedSonioxLiveSocket extends FakeSonioxLiveSocket {
  override send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) throw new Error("Socket is closed");
    this.sent.push(data);
    if (typeof data === "string") return;
    queueMicrotask(() => {
      this.emit({ error_code: 401, error_type: "unauthorized", error_message: "raw provider response" });
    });
  }
}

// A transport failure with no key-rejection reason: the adapter reports a
// generic failure event, which must not blame the user's key.
class FailingSonioxLiveSocket extends FakeSonioxLiveSocket {
  override send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) throw new Error("Socket is closed");
    this.sent.push(data);
    if (typeof data === "string") return;
    queueMicrotask(() => {
      this.emit({ type: "error" });
    });
  }
}

class PartialThenFailingSonioxLiveSocket extends FakeSonioxLiveSocket {
  override send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) throw new Error("Socket is closed");
    this.sent.push(data);
    if (typeof data === "string") return;
    queueMicrotask(() => this.emit({ tokens: [{ text: "partial", is_final: false }] }));
    setTimeout(() => this.emit({ type: "error" }), 20);
  }
}

class FakeMaiLiveSocket extends EventTarget {
  readyState = 0;
  bufferedAmount = 0;
  readonly sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: Event) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code?: number }) => void) | null = null;
  private closed = false;

  constructor() {
    super();
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = 1;
      const event = new Event("open");
      this.dispatchEvent(event);
      this.onopen?.();
    });
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) throw new Error("Socket is closed");
    this.sent.push(data);
    if (typeof data !== "string") {
      setTimeout(() => this.emitText({ type: "transcript-final", text: "hello" }), 0);
      return;
    }
    const message = JSON.parse(data) as Record<string, unknown>;
    if (message.type === "transcription-stream.audio-done") {
      setTimeout(() => {
        this.emitText({ type: "finish", text: "hello", segments: [] });
        this.close(1000);
      }, 0);
    }
  }

  close(code = 1000): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    const event = new Event("close");
    Object.defineProperty(event, "code", { value: code });
    this.dispatchEvent(event);
    this.onclose?.({ code });
  }

  protected emitText(value: unknown): void {
    if (this.closed) return;
    const event = new Event("message");
    Object.defineProperty(event, "data", { value: JSON.stringify(value) });
    this.dispatchEvent(event);
    this.onmessage?.(event);
  }
}

// Fake AI Gateway socket that finishes cleanly without any recognized
// speech: no transcript parts, only an empty finish part and a clean close.
class FakeMaiEmptySocket extends FakeMaiLiveSocket {
  override send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) throw new Error("Socket is closed");
    this.sent.push(data);
    if (typeof data !== "string") return;
    const message = JSON.parse(data) as Record<string, unknown>;
    if (message.type === "transcription-stream.audio-done") {
      setTimeout(() => {
        this.emitText({ type: "finish", text: "", segments: [] });
        this.close(1000);
      }, 0);
    }
  }
}

describe("testing a Live-only selected model", () => {
  it("checks Soniox stt-rt-v6 through its realtime stream, not the batch upload", async () => {
    const ctx = setup();
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const sockets: FakeSonioxLiveSocket[] = [];
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    saveProviderKey(ctx.learner.id, "soniox", KEY, {}, ctx.options);
    try {
      const response = await handleTestKey(ctx.learner, "soniox", {
        ...ctx.options,
        realtimeSocketFactory: (url, protocols) => {
          const socket = new FakeSonioxLiveSocket(url, protocols);
          sockets.push(socket);
          return socket;
        },
      }, "stt-rt-v6");

      expect(await response.json()).toEqual({ ok: true });
      expect(sockets).toHaveLength(1);
      expect(sockets[0]!.url).toBe(liveSocketUrls().soniox);
      expect(sockets[0]!.protocols).toContain("soniox-api-key");
      expect(sockets[0]!.sent.some((item) => typeof item !== "string")).toBe(true);
      // No recorded-audio batch endpoint is touched for the Live-only model.
      expect(providerCall).not.toHaveBeenCalled();
      expect(ctx.temp.db.prepare("SELECT role, status, max_cost_micros FROM usage_reservations").all()).toEqual([
        { role: "dictation_stream_asr", status: "settled", max_cost_micros: 0 },
      ]);
      expect(ctx.temp.db.prepare("SELECT COUNT(*) AS count FROM budget_dispatches").get()).toMatchObject({ count: 1 });
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("checks Vercel MAI Streaming through its realtime adapter, not the batch endpoint", async () => {
    const ctx = setup();
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const sockets: FakeMaiLiveSocket[] = [];
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    saveProviderKey(ctx.learner.id, "vercel", KEY, {}, ctx.options);
    try {
      const response = await handleTestKey(ctx.learner, "vercel", {
        ...ctx.options,
        realtimeSocketFactory: () => {
          const socket = new FakeMaiLiveSocket();
          sockets.push(socket);
          return socket;
        },
      }, "microsoft/mai-transcribe-2-streaming");

      expect(await response.json()).toEqual({ ok: true });
      expect(sockets).toHaveLength(1);
      expect(sockets[0]!.sent.some((item) => typeof item !== "string")).toBe(true);
      // The batch transcription endpoint is not used for the streaming model.
      expect(providerCall).not.toHaveBeenCalled();
      expect(ctx.temp.db.prepare("SELECT role, status, max_cost_micros FROM usage_reservations").all()).toEqual([
        { role: "dictation_stream_asr", status: "settled", max_cost_micros: 0 },
      ]);
      expect(ctx.temp.db.prepare("SELECT COUNT(*) AS count FROM budget_dispatches").get()).toMatchObject({ count: 1 });
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("treats a clean finish without transcript as a successful model check", async () => {
    const ctx = setup();
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const sockets: FakeMaiEmptySocket[] = [];
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    saveProviderKey(ctx.learner.id, "vercel", KEY, {}, ctx.options);
    try {
      const response = await handleTestKey(ctx.learner, "vercel", {
        ...ctx.options,
        realtimeSocketFactory: () => {
          const socket = new FakeMaiEmptySocket();
          sockets.push(socket);
          return socket;
        },
      }, "microsoft/mai-transcribe-2-streaming");

      // Silence is a valid probe: the stream authenticated and finished
      // cleanly, so the model check passes even with no recognized speech.
      expect(await response.json()).toEqual({ ok: true });
      expect(sockets).toHaveLength(1);
      expect(providerCall).not.toHaveBeenCalled();
      expect(ctx.temp.db.prepare("SELECT role, status FROM usage_reservations").all()).toEqual([
        { role: "dictation_stream_asr", status: "settled" },
      ]);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("reports a refused Live-only key without provider internals", async () => {
    const ctx = setup();
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    saveProviderKey(ctx.learner.id, "soniox", KEY, {}, ctx.options);
    try {
      const result = await (await handleTestKey(ctx.learner, "soniox", {
        ...ctx.options,
        realtimeSocketFactory: (url, protocols) => new RefusedSonioxLiveSocket(url, protocols),
      }, "stt-rt-v6")).json() as { ok: boolean; message?: string };

      expect(result).toEqual({ ok: false, message: "That key did not work." });
      expect(JSON.stringify(result)).not.toContain("raw provider response");
      expect(providerCall).not.toHaveBeenCalled();
      expect(ctx.temp.db.prepare("SELECT role, status FROM usage_reservations").all()).toEqual([
        { role: "dictation_stream_asr", status: "settled" },
      ]);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("reports a generic Live transport failure as unreachable, not as a bad key", async () => {
    const ctx = setup();
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    saveProviderKey(ctx.learner.id, "soniox", KEY, {}, ctx.options);
    try {
      const result = await (await handleTestKey(ctx.learner, "soniox", {
        ...ctx.options,
        // A transport failure carries no reason, unlike an explicit key
        // rejection, so the user must not be told their key is bad.
        realtimeSocketFactory: (url, protocols) => new FailingSonioxLiveSocket(url, protocols),
      }, "stt-rt-v6")).json() as { ok: boolean; message?: string };

      expect(result).toEqual({ ok: false, message: "This provider is unreachable right now." });
      expect(providerCall).not.toHaveBeenCalled();
      expect(ctx.temp.db.prepare("SELECT role, status FROM usage_reservations").all()).toEqual([
        { role: "dictation_stream_asr", status: "unknown" },
      ]);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("does not treat a provisional Live transcript as a completed model check", async () => {
    const ctx = setup();
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    saveProviderKey(ctx.learner.id, "soniox", KEY, {}, ctx.options);
    try {
      const result = await (await handleTestKey(ctx.learner, "soniox", {
        ...ctx.options,
        realtimeSocketFactory: (url, protocols) => new PartialThenFailingSonioxLiveSocket(url, protocols),
      }, "stt-rt-v6")).json() as { ok: boolean; message?: string };

      expect(result).toEqual({ ok: false, message: "This provider is unreachable right now." });
      expect(providerCall).not.toHaveBeenCalled();
      expect(ctx.temp.db.prepare("SELECT role, status FROM usage_reservations").all()).toEqual([
        { role: "dictation_stream_asr", status: "unknown" },
      ]);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("keeps checking an after-stop model through the batch adapter", async () => {
    const ctx = setup();
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    saveProviderKey(ctx.learner.id, "soniox", KEY, {}, ctx.options);
    try {
      const result = await (await handleTestKey(ctx.learner, "soniox", ctx.options, "stt-async-v6")).json();

      expect(result).toEqual({ ok: true });
      const urls = providerCall.mock.calls.map(([url]) => String(url));
      expect(urls.some((url) => url.includes("/v1/files"))).toBe(true);
      expect(urls.some((url) => url.includes("/v1/transcriptions"))).toBe(true);
      expect(ctx.temp.db.prepare("SELECT role, status FROM usage_reservations").all()).toEqual([
        { role: "key_check_speech", status: "settled" },
      ]);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });
});
