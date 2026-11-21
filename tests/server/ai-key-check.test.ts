import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { reserve } from "@/server/budget";
import { KEY_CHECK_SPEECH_MAX_COST_MICROS, KEY_CHECK_TEXT_MAX_COST_MICROS } from "@/server/budget/provider-request";
import { withBudgetedCall } from "@/server/budget/provider-request";
import { getConfig } from "@/server/config";
import * as mockProvider from "@/server/models/mock-provider";
import { MOCK_RAW_ERROR_DETAIL } from "@/server/models/mock-provider";
import { KEY_CHECK_TEXT_ROLE } from "@/server/models/roles";
import { resolveByokTextRoute } from "@/server/models/access";
import { openAiCompatibleChat } from "@/server/models/openai-compatible";
import { handleAddKey, handleGetSettings, handleTestKey, type HandlerOptions } from "@/server/models/screen-handlers";
import { readProviderKey, saveProviderKey } from "@/server/models/key-store";
import { readDailyModelUsage } from "@/server/usage/counter";
import { createTempDb } from "./helpers/db";

const KEY = `fake-key-${"z".repeat(14)}`;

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

afterEach(() => vi.unstubAllEnvs());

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
        max_tokens: number;
      };
      expect(request.model).toBe("openai/gpt-oss-120b");
      expect(request.max_tokens).toBe(1);
      expect(readProviderKey(ctx.learner.id, "groq", ctx.options)).toBe(KEY);
      expect(readDailyModelUsage(ctx.learner.id, { db: ctx.temp.db })).toMatchObject([
        { provider: "groq", task: "writing", requests: 1, outputTokens: 1 },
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
    { fault: "invalid_key", expected: "That key did not work." },
    { fault: "model_access", expected: "This key cannot access the model." },
    { fault: "credit", expected: "This provider has no credit available." },
    { fault: "network", expected: "This provider is unreachable right now." },
  ])("shows one safe sentence and saves nothing for $fault", async ({ fault, expected }) => {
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
      expect(providerCall).toHaveBeenCalledTimes(1);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("runs the same one-token check from the row-menu test and records it as usage", async () => {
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
        max_tokens: number;
      };
      expect(request.model).toBe("openai/gpt-oss-120b");
      expect(request.max_tokens).toBe(1);
      expect(ctx.temp.db.prepare("SELECT role, status FROM usage_reservations").all()).toEqual([
        { role: "key_check_text", status: "settled" },
        { role: "key_check_text", status: "settled" },
      ]);
      expect(readDailyModelUsage(ctx.learner.id, { db: ctx.temp.db })).toMatchObject([
        { provider: "groq", task: "writing", requests: 2, outputTokens: 2 },
      ]);
      expect(KEY_CHECK_TEXT_ROLE.maxTokens).toBeGreaterThanOrEqual(2048);
      expect(KEY_CHECK_TEXT_MAX_COST_MICROS).toBeGreaterThan(0);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it.each(["add", "test"] as const)("accepts the complete one-token answer when %s reaches its token limit", async (action) => {
    const ctx = setup();
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch").mockImplementation(async () => Response.json({
      choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: "1" } }],
      usage: { prompt_tokens: 20, completion_tokens: 1 },
    }));
    try {
      if (action === "test") saveProviderKey(ctx.learner.id, "groq", KEY, {}, ctx.options);
      const response = action === "add"
        ? await handleAddKey(put({ key: KEY }), ctx.learner, "groq", ctx.options)
        : await handleTestKey(ctx.learner, "groq", ctx.options);

      expect(await response.json()).toEqual({ ok: true });
      expect(providerCall).toHaveBeenCalledTimes(1);
      expect(readProviderKey(ctx.learner.id, "groq", ctx.options)).toBe(KEY);
    } finally {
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
