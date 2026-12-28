import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { exportLearningJournal } from "@/server/learning/events";
import {
  handleAddKey, handleGetProviderSettingsModels, handleGetSettings, handleGetUsage, handleRemoveKey,
  handleSaveChoice, handleTestKey,
  type HandlerOptions,
} from "@/server/models/screen-handlers";
import { buildSettingsView, saveTaskChoice } from "@/server/models/screen";
import { SCREEN_PROVIDERS } from "@/server/models/screen-providers";
import { readProviderKey, saveProviderKey } from "@/server/models/key-store";
import { readModelPreferences } from "@/server/models/settings";
import * as mockProvider from "@/server/models/mock-provider";
import { MOCK_RAW_ERROR_DETAIL } from "@/server/models/mock-provider";
import { recordModelUsage } from "@/server/usage/counter";
import { normalizeProviderUsage } from "@/server/usage";
import { createTempDb, type TempDb } from "./helpers/db";
import type { AiSettingsView } from "@/shared/ai-settings";

const FAKE_KEY = `fake-key-${"z".repeat(14)}`;
const OTHER_KEY = `other-key-${"q".repeat(14)}`;
const OTHER_OPENROUTER_KEY = `sk-or-v1-${"q".repeat(16)}`;
const secret = randomBytes(32);

beforeEach(() => vi.stubEnv("GLOSSY_MODEL_MOCK", "true"));
afterEach(() => vi.unstubAllEnvs());

function setup() {
  const temp = createTempDb();
  const learner = createByokSession({ db: temp.db }).learner;
  const calls: Array<{ url: string; auth: string | null }> = [];
  const options: HandlerOptions = {
    db: temp.db,
    secret,
    resolver: async () => ["93.184.216.34"],
    fetcher: async (url, init) => {
      calls.push({ url, auth: new Headers(init.headers).get("authorization") });
      return new Response(JSON.stringify({ data: [{ id: "custom/check-model" }] }), { status: 200 });
    },
  };
  return { temp, learner, calls, options };
}

function put(body: unknown): Request {
  return new Request("http://localhost/api", { method: "PUT", body: JSON.stringify(body) });
}

async function json<T>(response: Response): Promise<T> {
  return await response.json() as T;
}

async function view(learner: { id: string }, options: HandlerOptions): Promise<AiSettingsView> {
  return json(handleGetSettings(learner as never, options));
}

async function addKey(ctx: ReturnType<typeof setup>, provider: string, key = FAKE_KEY) {
  return json<{ ok: boolean; message?: string }>(await handleAddKey(put({ key }), ctx.learner, provider, ctx.options));
}

describe("models offered by the settings screen", () => {
  it("returns the settings catalog synchronously and loads one connected provider separately", async () => {
    const ctx = setup();
    try {
      saveProviderKey(ctx.learner.id, "groq", FAKE_KEY, {}, ctx.options);
      const base = await json<AiSettingsView>(handleGetSettings(ctx.learner, ctx.options));
      expect(base.tasks.writing.models).toHaveLength(3);
      expect(base.tasks.writing.allModels).toBeUndefined();
      expect(ctx.calls).toEqual([]);

      const response = await handleGetProviderSettingsModels(ctx.learner, "groq", "writing", ctx.options);
      expect(response.status).toBe(200);
      const providerView = await json<{
        status: string;
        models: Array<{ model: string; checked?: boolean }>;
      }>(response);
      expect(providerView.status).toBe("loaded");
      expect(providerView.models).toEqual(expect.arrayContaining([
        expect.objectContaining({ model: "custom/check-model", checked: false }),
      ]));
      expect(ctx.calls).toHaveLength(1);
      expect(ctx.calls[0]?.url).toBe("https://api.groq.com/openai/v1/models");

      const saved = await handleSaveChoice(put({
        task: "writing",
        primary: { provider: "groq", model: "custom/check-model" },
        backup: null,
      }), ctx.learner, ctx.options);
      expect(saved.status).toBe(200);

      saveProviderKey(ctx.learner.id, "openrouter", OTHER_OPENROUTER_KEY, {}, ctx.options);
      const wrongTask = await handleSaveChoice(put({
        task: "dictation",
        primary: { provider: "groq", model: "custom/check-model" },
        backup: null,
      }), ctx.learner, ctx.options);
      expect(wrongTask.status).toBe(400);
    } finally { ctx.temp.cleanup(); }
  });

  it("pages complete provider catalogs within the desktop bridge limit", async () => {
    const ctx = setup();
    try {
      await addKey(ctx, "groq");
      let catalogCalls = 0;
      ctx.options.fetcher = async () => {
        catalogCalls += 1;
        return new Response(JSON.stringify({ data: Array.from({ length: 350 }, (_, index) => ({
        id: `custom/model-${index}`,
        })) }), { status: 200 });
      };
      const models: string[] = [];
      let offset = 0;
      for (;;) {
        const response = await handleGetProviderSettingsModels(ctx.learner, "groq", "writing", ctx.options, offset);
        const text = await response.text();
        expect(Buffer.byteLength(text)).toBeLessThan(256 * 1024);
        const page = JSON.parse(text) as { status: string; models: Array<{ model: string }>; nextOffset: number | null };
        expect(page.status).toBe("loaded");
        models.push(...page.models.map((model) => model.model));
        if (page.nextOffset === null) break;
        expect(page.nextOffset).toBe(offset + page.models.length);
        offset = page.nextOffset;
      }
      expect(models).toHaveLength(350);
      expect(models).toContain("custom/model-349");

      expect((await handleGetProviderSettingsModels(ctx.learner, "groq", "not-a-task", ctx.options)).status).toBe(400);
      expect((await handleGetProviderSettingsModels(ctx.learner, "groq", "writing", ctx.options, -1)).status).toBe(400);

      saveProviderKey(ctx.learner.id, "openrouter", OTHER_OPENROUTER_KEY, {}, ctx.options);
      const saved = await handleSaveChoice(put({ task: "writing",
        primary: { provider: "groq", model: "openai/gpt-oss-120b" }, backup: null }), ctx.learner, ctx.options);
      const savedText = await saved.text();
      expect(Buffer.byteLength(savedText)).toBeLessThan(256 * 1024);
      expect(JSON.parse(savedText).tasks.writing.allModels).toBeUndefined();
      expect(catalogCalls).toBe(1);
    } finally { ctx.temp.cleanup(); }
  });

  it("rejects model ids outside the list pattern and tasks outside the task enum", async () => {
    const ctx = setup();
    try {
      await addKey(ctx, "groq");
      const badId = await handleSaveChoice(put({
        task: "writing",
        primary: { provider: "groq", model: "bad model" },
        backup: null,
      }), ctx.learner, ctx.options);
      expect(badId.status).toBe(400);
      const badTask = await handleSaveChoice(put({
        task: "transcription",
        primary: { provider: "groq", model: "openai/gpt-oss-120b" },
        backup: null,
      }), ctx.learner, ctx.options);
      expect(badTask.status).toBe(400);
    } finally { ctx.temp.cleanup(); }
  });

  it("asks OpenRouter about the key first and then sends one real check", async () => {
    const ctx = setup();
    const key = ["sk", "or", "v1", "mock-placeholder-key-00000000"].join("-");
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    try {
      expect(await addKey(ctx, "openrouter", key)).toEqual({ ok: true });
      expect(ctx.calls).toEqual([{
        url: "https://openrouter.ai/api/v1/key",
        auth: `Bearer ${key}`,
      }]);
      expect(providerCall).toHaveBeenCalledTimes(1);
      expect(readProviderKey(ctx.learner.id, "openrouter", ctx.options)).toBe(key);
    } finally {
      providerCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("accepts an OpenRouter key in mock mode without any network request", async () => {
    const ctx = setup();
    const key = ["sk", "or", "v1", "mock-placeholder-key-00000000"].join("-");
    const networkCall = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    try {
      const { fetcher: _unused, ...offline } = ctx.options;
      void _unused;
      const result = await json<{ ok: boolean }>(await handleAddKey(put({ key }), ctx.learner, "openrouter", offline));
      expect(result).toEqual({ ok: true });
      expect(networkCall).not.toHaveBeenCalled();
      expect(readProviderKey(ctx.learner.id, "openrouter", ctx.options)).toBe(key);
    } finally {
      networkCall.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("lists models only for providers whose keys are added and refuses other choices", async () => {
    const ctx = setup();
    try {
      expect((await view(ctx.learner, ctx.options)).tasks.writing.models).toEqual([]);
      expect(await addKey(ctx, "groq")).toEqual({ ok: true });
      const after = await view(ctx.learner, ctx.options);
      expect(after.tasks.writing.models.map((m) => m.provider)).toEqual(["groq", "groq", "groq"]);
      expect(after.tasks.writing.models[0]).toMatchObject({ name: "GPT-OSS 120B", recommended: true });
      expect(after.tasks.dictation.models.map((m) => m.model)).toEqual(["whisper-large-v3-turbo", "whisper-large-v3"]);

      const refused = await handleSaveChoice(put({
        task: "writing",
        primary: { provider: "openrouter", model: "openai/gpt-oss-120b" },
        backup: null,
      }), ctx.learner, ctx.options);
      expect(refused.status).toBe(400);
    } finally { ctx.temp.cleanup(); }
  });

  it("keeps the four after-stop catalog entries visible once alongside the screen rows", () => {
    const ctx = setup();
    try {
      for (const provider of ["groq", "soniox", "vercel"]) {
        saveProviderKey(ctx.learner.id, provider, FAKE_KEY, {}, ctx.options);
      }
      const models = buildSettingsView(ctx.learner.id, ctx.options).tasks.dictation.models;
      const ids = models.map((item) => `${item.provider}:${item.model}`);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toEqual(expect.arrayContaining([
        "groq:whisper-large-v3-turbo",
        "groq:whisper-large-v3",
        "soniox:stt-async-v6",
        "vercel:microsoft/mai-transcribe-2.5",
      ]));
      expect(models.filter((item) => item.mode === "After you stop")).toHaveLength(4);
    } finally { ctx.temp.cleanup(); }
  });

  it("offers saved custom text models while keeping dictation catalog-only", () => {
    const ctx = setup();
    try {
      saveProviderKey(ctx.learner.id, "custom", FAKE_KEY, {
        label: "Private gateway",
        address: "https://llm.example.com/v1",
        models: ["private/model-one", "private/model-two"],
      }, ctx.options);
      const settings = buildSettingsView(ctx.learner.id, ctx.options);
      expect(settings.tasks.writing.models.filter((model) => model.provider === "custom").map((model) => model.model))
        .toEqual(["private/model-one", "private/model-two"]);
      expect(settings.tasks.practice.models.filter((model) => model.provider === "custom").map((model) => model.model))
        .toEqual(["private/model-one", "private/model-two"]);
      expect(settings.tasks.dictation.models.some((model) => model.provider === "custom")).toBe(false);
      expect(settings.providers.filter((provider) => provider.id === "custom")).toHaveLength(1);
    } finally { ctx.temp.cleanup(); }
  });

  it("selects the first offered model when a key is added and saves a choice with its backup at once", async () => {
    const ctx = setup();
    try {
      await addKey(ctx, "groq");
      await addKey(ctx, "openrouter", OTHER_OPENROUTER_KEY);
      expect((await view(ctx.learner, ctx.options)).tasks.writing.selected)
        .toEqual({ provider: "groq", model: "openai/gpt-oss-120b" });

      const saved = await handleSaveChoice(put({
        task: "writing",
        primary: { provider: "groq", model: "openai/gpt-oss-20b" },
        backup: { provider: "openrouter", model: "openai/gpt-oss-120b" },
      }), ctx.learner, ctx.options);
      expect(saved.status).toBe(200);
      const prefs = readModelPreferences(ctx.learner.id, ctx.temp.db);
      expect(prefs.tasks.writing).toEqual({
        primary: { provider: "groq", model: "openai/gpt-oss-20b" },
        fallback: { provider: "openrouter", model: "openai/gpt-oss-120b" },
      });
      const after = await view(ctx.learner, ctx.options);
      expect(after.tasks.writing.backup).toEqual({ provider: "openrouter", model: "openai/gpt-oss-120b" });
      // Practice is a different task and keeps its own choice.
      expect(prefs.tasks.practice.primary.provider).toBe("groq");

      const same = await handleSaveChoice(put({
        task: "writing",
        primary: { provider: "groq", model: "openai/gpt-oss-20b" },
        backup: { provider: "groq", model: "openai/gpt-oss-20b" },
      }), ctx.learner, ctx.options);
      expect(same.status).toBe(400);
    } finally { ctx.temp.cleanup(); }
  });

  it("shows OpenRouter serving text and dictation and accepts its dictation model", () => {
    const ctx = setup();
    try {
      saveProviderKey(ctx.learner.id, "openrouter", OTHER_OPENROUTER_KEY, {}, ctx.options);
      const settings = buildSettingsView(ctx.learner.id, ctx.options);
      expect(settings.providers.find((provider) => provider.id === "openrouter")?.serves).toBe("Text · Dictation");
      expect(settings.tasks.dictation.models).toEqual(expect.arrayContaining([
        expect.objectContaining({ provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" }),
      ]));

      // The dictation model is accepted as the primary, and as a fallback next
      // to another model on the same OpenRouter key.
      saveTaskChoice(ctx.learner.id, "dictation",
        { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" }, null, ctx.options);
      expect(readModelPreferences(ctx.learner.id, ctx.temp.db).tasks.dictation.primary)
        .toEqual({ provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" });
      saveTaskChoice(ctx.learner.id, "dictation",
        { provider: "openrouter", model: "custom/asr-model" },
        { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" }, ctx.options);
      expect(readModelPreferences(ctx.learner.id, ctx.temp.db).tasks.dictation.fallback)
        .toEqual({ provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" });
    } finally { ctx.temp.cleanup(); }
  });

  it("takes a provider's models out when its key is removed", async () => {
    const ctx = setup();
    try {
      await addKey(ctx, "groq");
      await addKey(ctx, "openrouter", OTHER_OPENROUTER_KEY);
      await handleSaveChoice(put({
        task: "writing",
        primary: { provider: "groq", model: "openai/gpt-oss-120b" },
        backup: { provider: "openrouter", model: "openai/gpt-oss-120b" },
      }), ctx.learner, ctx.options);
      const removed = await json<AiSettingsView>(handleRemoveKey(ctx.learner, "groq", ctx.options));
      for (const task of ["dictation", "writing", "practice"] as const) {
        expect(removed.tasks[task].models.every((m) => m.provider !== "groq")).toBe(true);
      }
      expect(removed.tasks.writing.selected?.provider).toBe("openrouter");
      expect(removed.tasks.writing.backup).toBeNull();
      expect(removed.providers.find((p) => p.id === "groq")?.keyAdded).toBe(false);
      expect(readProviderKey(ctx.learner.id, "groq", ctx.options)).toBeNull();
    } finally { ctx.temp.cleanup(); }
  });
});

describe("adding a key", () => {
  it("checks a text key with the provider model before storing it", async () => {
    const ctx = setup();
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    try {
      expect(await addKey(ctx, "groq")).toEqual({ ok: true });
      expect(providerCall).toHaveBeenCalledTimes(1);
      expect(providerCall.mock.calls[0]?.[0]).toBe("https://api.groq.com/openai/v1/chat/completions");
      expect(readProviderKey(ctx.learner.id, "groq", ctx.options)).toBe(FAKE_KEY);

      vi.stubEnv("GLOSSY_MODEL_MOCK_FAULT", "invalid_key");
      ctx.options.fetcher = async (url, init) => {
        ctx.calls.push({ url, auth: new Headers(init.headers).get("authorization") });
        return Response.json({ error: { message: MOCK_RAW_ERROR_DETAIL } }, { status: 401 });
      };
      const bad = await addKey(ctx, "openrouter", OTHER_OPENROUTER_KEY);
      expect(bad).toEqual({ ok: false, message: "That key did not work." });
      expect(providerCall).toHaveBeenCalledTimes(1);
      expect(ctx.calls.at(-1)).toEqual({
        url: "https://openrouter.ai/api/v1/key",
        auth: `Bearer ${OTHER_OPENROUTER_KEY}`,
      });
      expect(readProviderKey(ctx.learner.id, "openrouter", ctx.options)).toBeNull();
      expect((await view(ctx.learner, ctx.options)).providers.find((p) => p.id === "openrouter")?.keyAdded).toBe(false);
    } finally { providerCall.mockRestore(); ctx.temp.cleanup(); }
  });

  it("checks every fixed provider through its documented model adapter", async () => {
    const ctx = setup();
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    try {
      for (const provider of SCREEN_PROVIDERS) {
        const key = provider.id === "openrouter" ? `sk-or-v1-${"r".repeat(16)}` : FAKE_KEY;
        expect(await addKey(ctx, provider.id, key)).toEqual({ ok: true });
      }
      const addCalls = providerCall.mock.calls.slice();
      for (const provider of SCREEN_PROVIDERS) {
        if (provider.id === "openrouter") continue;
        expect(addCalls.some(([url]) => new URL(url).origin === new URL(provider.address).origin), provider.id).toBe(true);
      }
      for (const provider of SCREEN_PROVIDERS) {
        expect(await json(await handleTestKey(ctx.learner, provider.id, ctx.options))).toEqual({ ok: true });
      }
      expect(providerCall.mock.calls.length).toBeGreaterThan(addCalls.length);

      vi.stubEnv("GLOSSY_MODEL_MOCK_FAULT", "invalid_key");
      expect(await json(await handleTestKey(ctx.learner, "groq", ctx.options)))
        .toEqual({ ok: false, message: "That key did not work." });
      expect((await handleTestKey(ctx.learner, "unknown-provider", ctx.options)).status).toBe(404);
    } finally { providerCall.mockRestore(); ctx.temp.cleanup(); }
  });

  it("checks Mistral keys at the documented chat endpoint when adding and rechecking", async () => {
    const ctx = setup();
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    try {
      expect(await addKey(ctx, "mistral")).toEqual({ ok: true });
      expect(providerCall.mock.calls[0]?.[0]).toBe("https://api.mistral.ai/openai/v1/chat/completions");

      expect(await json(await handleTestKey(ctx.learner, "mistral", ctx.options))).toEqual({ ok: true });
      expect(providerCall.mock.calls[1]?.[0]).toBe("https://api.mistral.ai/openai/v1/chat/completions");
    } finally { providerCall.mockRestore(); ctx.temp.cleanup(); }
  });

  it("refuses unknown providers and unsafe custom addresses without any call", async () => {
    const ctx = setup();
    try {
      expect((await handleAddKey(put({ key: FAKE_KEY }), ctx.learner, "nothing", ctx.options)).status).toBe(404);
      for (const address of ["http://example.com/v1", "https://localhost/v1", "https://10.0.0.5/v1", "https://user:pw@example.com"]) {
        const result = await json<{ ok: boolean }>(await handleAddKey(
          put({ key: FAKE_KEY, name: "Mine", address }), ctx.learner, "custom", ctx.options));
        expect(result.ok).toBe(false);
      }
      expect(ctx.calls).toEqual([]);
      const good = await json<{ ok: boolean }>(await handleAddKey(
        put({ key: FAKE_KEY, name: "Mine", address: "https://llm.example.com/v1/" }), ctx.learner, "custom", ctx.options));
      expect(good.ok).toBe(true);
      expect(ctx.calls[0].url).toBe("https://llm.example.com/v1/models");
    } finally { ctx.temp.cleanup(); }
  });
});

describe("key secrecy", () => {
  it("never shows the key in logs, responses, exports or plain database rows", async () => {
    const ctx = setup();
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) => vi.spyOn(console, name));
    try {
      const responses: string[] = [];
      const add = await handleAddKey(put({ key: FAKE_KEY }), ctx.learner, "groq", ctx.options);
      responses.push(await add.text());
      vi.stubEnv("GLOSSY_MODEL_MOCK_FAULT", "invalid_key");
      responses.push(await (await handleAddKey(put({ key: OTHER_OPENROUTER_KEY }), ctx.learner, "openrouter", ctx.options)).text());
      responses.push(await (await handleTestKey(ctx.learner, "groq", ctx.options)).text());
      responses.push(JSON.stringify(await view(ctx.learner, ctx.options)));
      responses.push(await handleGetUsage(ctx.learner, ctx.options).text());
      responses.push(await (await handleSaveChoice(put({
        task: "writing", primary: { provider: "groq", model: "openai/gpt-oss-120b" }, backup: null,
      }), ctx.learner, ctx.options)).text());
      responses.push(await handleRemoveKey(ctx.learner, "openrouter", ctx.options).text());
      await addKey(ctx, "groq"); // stored again after the status change below
      for (const text of responses) {
        expect(text).not.toContain(FAKE_KEY);
        expect(text).not.toContain(OTHER_OPENROUTER_KEY);
      }
      for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(FAKE_KEY);

      vi.stubEnv("GLOSSY_MODEL_MOCK_FAULT", "none");
      await addKey(ctx, "groq");
      expect(JSON.stringify(exportLearningJournal(ctx.temp.db, ctx.learner.id))).not.toContain(FAKE_KEY);
      const rows = JSON.stringify(ctx.temp.db.prepare("SELECT * FROM learner_provider_keys").all());
      expect(rows).not.toContain(FAKE_KEY);
      expect(rows).toContain("sealed");
      ctx.temp.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      for (const file of readdirSync(ctx.temp.dir)) {
        expect(readFileSync(path.join(ctx.temp.dir, file)).includes(Buffer.from(FAKE_KEY))).toBe(false);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
      ctx.temp.cleanup();
    }
  });

  it("sends the key only to the address of its own provider", async () => {
    const ctx = setup();
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    try {
      await addKey(ctx, "groq");
      await addKey(ctx, "meta", OTHER_KEY);
      await handleTestKey(ctx.learner, "groq", ctx.options);
      for (const [url, init] of providerCall.mock.calls) {
        const key = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "");
        const host = new URL(url).host;
        expect(host).toBe(key === FAKE_KEY ? "api.groq.com" : "api.meta.ai");
      }
      expect(providerCall).toHaveBeenCalledTimes(3);
    } finally { providerCall.mockRestore(); ctx.temp.cleanup(); }
  });

  it("keeps each person's keys apart", async () => {
    const ctx = setup();
    try {
      const other = createByokSession({ db: ctx.temp.db }).learner;
      await addKey(ctx, "groq");
      expect(readProviderKey(other.id, "groq", ctx.options)).toBeNull();
      expect((await view(other, ctx.options)).providers.find((p) => p.id === "groq")?.keyAdded).toBe(false);
      expect(readProviderKey(ctx.learner.id, "groq", { ...ctx.options, secret: randomBytes(32) })).toBeNull();
    } finally { ctx.temp.cleanup(); }
  });
});

describe("usage page operations", () => {
  it("lists this month's operations per provider, with plain names and only this learner's calls", async () => {
    const ctx = setup();
    try {
      const other = createByokSession({ db: ctx.temp.db }).learner;
      const now = new Date("2026-11-18T10:00:00.000Z");
      const answer = (prompt: number, completion: number) => normalizeProviderUsage("openai", {
        usage: { prompt_tokens: prompt, completion_tokens: completion },
      });
      const record = (learnerId: string, input: Partial<Parameters<typeof recordModelUsage>[0]>, at = now) =>
        recordModelUsage({ learnerId, provider: "groq", task: "writing", model: "openai/gpt-oss-120b",
          usage: null, now: at, db: ctx.temp.db, ...input });
      // Proofreading: an answer with counts, an answer without, and a refusal.
      record(ctx.learner.id, { role: "proofread", usage: answer(1700, 300), answered: true, measured: true });
      record(ctx.learner.id, { role: "proofread", answered: true, measured: false });
      record(ctx.learner.id, { role: "proofread", answered: false, measured: false });
      // Dictation cleanup answered by the fallback provider.
      record(ctx.learner.id, { role: "dictation_cleanup", provider: "openrouter", fallback: true,
        usage: answer(600, 150), answered: true, measured: true });
      // No role given: shown as "Other", never as an internal name.
      record(ctx.learner.id, {});
      // Outside the month, and another learner's call.
      record(ctx.learner.id, { role: "proofread", usage: answer(1700, 300), answered: true, measured: true },
        new Date("2026-10-31T23:00:00.000Z"));
      record(other.id, { role: "proofread", usage: answer(1700, 300), answered: true, measured: true });

      const body = await json<{ operations: Array<Record<string, unknown>> }>(
        handleGetUsage(ctx.learner, { ...ctx.options, now } as never));
      expect(body.operations).toEqual([
        { role: "proofread", roleName: "Check text", provider: "groq", providerName: "Groq", requests: 3, answers: 2,
          measuredResponses: 1, fallbackSwitches: 0, inputTokens: 1700, cacheReadTokens: 0, outputTokens: 300,
          reasoningTokens: 0, averageTokens: 2000, audioSeconds: 0, audioUnknownRequests: 0 },
        { role: "dictation_cleanup", roleName: "Dictation cleanup", provider: "openrouter", providerName: "OpenRouter",
          requests: 1, answers: 1, measuredResponses: 1, fallbackSwitches: 1, inputTokens: 600, cacheReadTokens: 0,
          outputTokens: 150, reasoningTokens: 0, averageTokens: 750, audioSeconds: 0, audioUnknownRequests: 0 },
        { role: "unassigned", roleName: "Other", provider: "groq", providerName: "Groq", requests: 1, answers: 0,
          measuredResponses: 0, fallbackSwitches: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0,
          reasoningTokens: 0, averageTokens: null, audioSeconds: 0, audioUnknownRequests: 0 },
      ]);

      const mine = await json<{ operations: Array<Record<string, unknown>> }>(
        handleGetUsage(other, { ...ctx.options, now } as never));
      expect(mine.operations).toEqual([
        expect.objectContaining({ role: "proofread", requests: 1, measuredResponses: 1, averageTokens: 2000 }),
      ]);
    } finally { ctx.temp.cleanup(); }
  });
});

describe("usage page data", () => {
  function usageFor(temp: TempDb) { return temp.db; }

  it("reports this month per provider and marks an unknown price", async () => {
    const ctx = setup();
    try {
      const now = new Date("2026-11-18T10:00:00.000Z");
      recordModelUsage({ learnerId: ctx.learner.id, provider: "groq", task: "writing", model: "openai/gpt-oss-120b",
        usage: { inputTokens: 10, cacheReadTokens: 0, outputTokens: 5, audioSeconds: null, costMicros: 1500, priceStatus: "known" } as never,
        now, db: usageFor(ctx.temp) });
      recordModelUsage({ learnerId: ctx.learner.id, provider: "gemini-compatible", task: "practice", model: "gemini-3.8-flash",
        usage: null, now, db: ctx.temp.db });
      recordModelUsage({ learnerId: ctx.learner.id, provider: "groq", task: "writing", model: "openai/gpt-oss-120b",
        usage: null, now, db: ctx.temp.db });
      recordModelUsage({ learnerId: ctx.learner.id, provider: "groq", task: "writing", model: "openai/gpt-oss-120b",
        usage: null, now: new Date("2026-10-31T10:00:00.000Z"), db: ctx.temp.db });
      const body = await json<{ month: string; rows: Array<Record<string, unknown>> }>(
        handleGetUsage(ctx.learner, { ...ctx.options, now } as never));
      expect(body.month).toBe("2026-11");
      expect(body.rows).toEqual([
        { provider: "gemini-compatible", providerName: "Google Gemini", costMicros: 0, requests: 1, priceUnknown: true, unpricedRequests: 1, tasks: ["practice"] },
        { provider: "groq", providerName: "Groq", costMicros: 1500, requests: 2, priceUnknown: true, unpricedRequests: 1, tasks: ["writing"] },
      ]);
    } finally { ctx.temp.cleanup(); }
  });
});
