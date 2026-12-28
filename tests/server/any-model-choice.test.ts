import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { saveDictationEditing } from "@/server/dictation/settings";
import { chatWithRoute, transcribeWithRoute } from "@/server/budget/model-call";
import { loadConfig } from "@/server/config";
import { saveProviderKey } from "@/server/models/key-store";
import {
  clearProviderModelCache, discoverProviderModels, discoverProviderModelsWithStatus, filterDiscoveredForTask,
  hasCachedProviderModelForTask, keyFingerprint, hasCachedProviderModelList,
} from "@/server/models/provider-model-list";
import {
  buildProviderSettingsModels, buildSettingsView, buildSettingsViewWithDiscovery, InvalidChoiceError,
  saveTaskChoice, settleChoices,
} from "@/server/models/screen";
import { clearCheckResults, readCheckResult, rememberCheckResult } from "@/server/models/check-results";
import { handleCheckModel, handleSaveChoice } from "@/server/models/screen-handlers";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { providerAccessForLearner, resolveTextRoute } from "@/server/models/access";
import { reserve, settle } from "@/server/budget";
import { createTempDb } from "./helpers/db";
import * as mockProvider from "@/server/models/mock-provider";
import { makeTestWav } from "./helpers/budgeted-model-call";

const SECRET = Buffer.alloc(32, 7);
const GROQ_KEY = ["groq", "test", "credential", "123456789"].join("-");
const NOW = new Date();
const config = loadConfig({
  META_API_KEY: "hosted-meta-key",
  OPENROUTER_API_KEY: ["sk", "or", "v1", "hosted-test".repeat(4)].join("-"),
});

function setup() {
  const temp = createTempDb();
  const learner = createByokSession({ db: temp.db, now: NOW }).learner;
  saveProviderKey(learner.id, "groq", GROQ_KEY, {}, { db: temp.db, secret: SECRET, now: NOW });
  return { temp, learner, options: { db: temp.db, secret: SECRET, now: NOW } };
}

function answer(text: string) {
  return () => Response.json({ choices: [{ finish_reason: "stop", message: { content: text } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
}

function put(body: unknown): Request {
  return new Request("http://localhost/api", { method: "POST", body: JSON.stringify(body) });
}

beforeEach(() => clearProviderModelCache());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// Official shapes, 2026-12-07: OpenRouter endpoints are path strings and
// only output_modalities ["transcription"] marks speech-to-text.
const openRouterList = () => Response.json({ data: [
  { id: "some-chat", name: "Some Chat", architecture: { modality: "text->text",
    input_modalities: ["text"], output_modalities: ["text"] },
    pricing: { prompt: "0.000001", completion: "0.000004" }, endpoints: ["/api/v1/chat/completions"] },
  { id: "pic-maker", name: "Pic Maker", architecture: { modality: "text->image",
    input_modalities: ["text"], output_modalities: ["image"] }, endpoints: ["/api/v1/chat/completions"] },
  { id: "embedder", name: "Embedder", architecture: { modality: "text->embeddings",
    input_modalities: ["text"], output_modalities: ["embeddings"] }, endpoints: [] },
  { id: "voice-chat", name: "Voice Chat", architecture: { modality: "audio->text",
    input_modalities: ["audio"], output_modalities: ["text"] }, endpoints: ["/api/v1/chat/completions"] },
  { id: "voice-in", name: "Voice In", architecture: { modality: "audio->text",
    input_modalities: ["audio"], output_modalities: ["transcription"] },
    endpoints: ["/api/v1/audio/transcriptions"] },
  { id: "bad id!", name: "Bad", architecture: {}, endpoints: [] },
] });

describe("provider list shapes", () => {
  it("returns a per-provider failure state without exposing stale provider details", async () => {
    const provider = "openrouter";
    const apiKey = "fixture-status-key";
    const learnerId = "provider-status-learner";
    const loaded = await discoverProviderModelsWithStatus(provider, apiKey, {
      learnerId,
      nowMs: 1,
      fetcher: async () => Response.json({ data: [{
        id: "openai/gpt-oss-20b",
        architecture: { modality: "text->text", input_modalities: ["text"], output_modalities: ["text"] },
      }] }),
    });
    expect(loaded.status).toBe("loaded");
    expect(loaded.models.map((model) => model.id)).toEqual(["openai/gpt-oss-20b"]);
    expect(hasCachedProviderModelForTask(provider, apiKey, learnerId, "openai/gpt-oss-20b", "Writing", {
      nowMs: 1,
    })).toBe(true);

    const failed = await discoverProviderModelsWithStatus(provider, apiKey, {
      learnerId,
      nowMs: 86_400_002,
      fetcher: async () => { throw new Error("private provider detail"); },
    });
    expect(failed).toMatchObject({ status: "failed", models: loaded.models });
    expect(JSON.stringify(failed)).not.toContain("private provider detail");
    expect(hasCachedProviderModelList(provider, apiKey, learnerId, { nowMs: 86_400_002 })).toBe(true);
    expect(hasCachedProviderModelForTask(provider, apiKey, learnerId, "openai/gpt-oss-20b", "Writing", {
      nowMs: 86_400_002,
    })).toBe(true);
  });

  it("openrouter: chat in, image/embeddings out, transcription-only speech", async () => {
    const models = await discoverProviderModels("openrouter", "k", { fetcher: async () => openRouterList() });
    const byId = new Map(models.map((m) => [m.id, m]));
    expect(byId.get("some-chat")).toMatchObject({ textExplicit: true, speechExplicit: false });
    expect(byId.get("pic-maker")?.textExplicit).toBe(false);
    expect(byId.get("embedder")?.textExplicit).toBe(false);
    // Audio input with text output and a chat endpoint is voice chat, not STT.
    // It still takes text, so it stays a text candidate; only the explicit
    // transcription modality marks speech-to-text.
    expect(byId.get("voice-chat")).toMatchObject({ textExplicit: true, speechExplicit: false });
    expect(byId.get("voice-in")).toMatchObject({ speechExplicit: true, textExplicit: false });
    expect(byId.has("bad id!")).toBe(false);
    expect(filterDiscoveredForTask(models, "Writing").map((m) => m.id)).toEqual(["some-chat", "voice-chat"]);
    expect(filterDiscoveredForTask(models, "Dictation").map((m) => m.id)).toEqual(["voice-in"]);
  });

  it("groq: no capabilities, whisper excluded, speech from catalog only", async () => {
    const models = await discoverProviderModels("groq", "k", { fetcher: async () => Response.json({ data: [
      { id: "whisper-large-v3-turbo" }, { id: "llama-4-maverick" }, { id: "bad id!" },
    ] }) });
    expect(models.map((m) => m.id)).toEqual(["llama-4-maverick"]);
    expect(models[0]).toMatchObject({ speechExplicit: false, textExplicit: true });
    expect(filterDiscoveredForTask(models, "Dictation")).toEqual([]);
  });

  it("deepseek: structured modalities win, family exclusion otherwise", async () => {
    const models = await discoverProviderModels("deepseek", "k", { fetcher: async () => Response.json({ data: [
      { id: "deepseek-chat", input_modalities: ["text"], output_modalities: ["text"] },
      { id: "deepseek-embed", input_modalities: ["text"], output_modalities: ["embeddings"] },
    ] }) });
    const byId = new Map(models.map((m) => [m.id, m]));
    expect(byId.get("deepseek-chat")?.textExplicit).toBe(true);
    expect(byId.get("deepseek-embed")?.textExplicit).toBe(false);
  });

  it("vercel: only the explicit type counts; realtime stays on supported catalog ids", async () => {
    const models = await discoverProviderModels("vercel", "k", { fetcher: async () => Response.json({ data: [
      { id: "chat-a", type: "language", modalities: { input: ["text"], output: ["text"] } },
      { id: "stt-a", type: "transcription", modalities: { input: ["audio"], output: ["text"] } },
      { id: "live-a", type: "realtime", modalities: { input: ["audio"], output: ["audio", "text"] } },
      { id: "live-known", type: "realtime", modalities: { input: ["audio"], output: ["audio", "text"] },
        endpoints: ["transcription-stream"] },
      { id: "microsoft/mai-transcribe-2-streaming", type: "realtime" },
      { id: "mystery-audio", modalities: { input: ["audio"], output: ["audio"] } },
    ] }) });
    const byId = new Map(models.map((m) => [m.id, m]));
    expect(byId.get("chat-a")?.textExplicit).toBe(true);
    expect(byId.get("stt-a")?.speechExplicit).toBe(true);
    // Realtime audio->text without transcription info is conversational, not STT.
    expect(byId.get("live-a")?.speechExplicit).toBe(false);
    expect(byId.get("live-known")?.speechExplicit).toBe(false);
    expect(byId.get("microsoft/mai-transcribe-2-streaming")?.speechExplicit).toBe(true);
    expect(byId.get("mystery-audio")).toBeUndefined();
    expect(filterDiscoveredForTask(models, "Dictation").map((m) => m.id).sort())
      .toEqual(["microsoft/mai-transcribe-2-streaming", "stt-a"]);
  });

  it("elevenlabs: no documented speech-to-text flag, speech stays catalog-only", async () => {
    const models = await discoverProviderModels("elevenlabs", "k", { fetcher: async (url, init) => {
      expect(url).toBe("https://api.elevenlabs.io/v1/models");
      expect(new Headers(init.headers).get("xi-api-key")).toBe("k");
      return Response.json([{ model_id: "scribe_v3", name: "Scribe", can_do_text_to_speech: true }]);
    } });
    expect(models).toMatchObject([{ id: "scribe_v3", speechExplicit: false, textExplicit: false }]);
    expect(filterDiscoveredForTask(models, "Dictation")).toEqual([]);
    expect(filterDiscoveredForTask(models, "Writing")).toEqual([]);
  });

  it("mistral: key-test address, capabilities drive text and speech", async () => {
    const seen: string[] = [];
    const models = await discoverProviderModels("mistral", "k", { fetcher: async (url) => {
      seen.push(url);
      return Response.json([{ id: "mistral-small-latest", capabilities: { completion_chat: true } },
        { id: "voxtral-mini", capabilities: { completion_chat: false, audio_transcription: true } },
        { id: "voxtral-live", capabilities: { audio_transcription_realtime: true } },
        { id: "mistral-embed", capabilities: { completion_chat: false } }]);
    } });
    expect(seen).toEqual(["https://api.mistral.ai/v1/models"]);
    const byId = new Map(models.map((m) => [m.id, m]));
    expect(byId.get("mistral-small-latest")).toMatchObject({ textExplicit: true, speechExplicit: false });
    expect(byId.get("voxtral-mini")).toMatchObject({ textExplicit: false, speechExplicit: true });
    // Realtime-only speech has no supported adapter path and is not offered.
    expect(byId.has("voxtral-live")).toBe(false);
    expect(byId.has("mistral-embed")).toBe(false);
    expect(filterDiscoveredForTask(models, "Dictation").map((m) => m.id)).toEqual(["voxtral-mini"]);
  });

  it("mistral: bare array shape also parses", async () => {
    const models = await discoverProviderModels("mistral", "k", { fetcher: async () =>
      Response.json([{ id: "mistral-small-latest", capabilities: { completion_chat: true } }]) });
    expect(models.map((m) => m.id)).toEqual(["mistral-small-latest"]);
  });

  it("soniox: only offline transcription_mode is offered", async () => {
    const models = await discoverProviderModels("soniox", "k", { fetcher: async (url) => {
      expect(url).toBe("https://api.soniox.com/v1/models");
      return Response.json({ models: [
        { id: "stt-async-v6", name: "Async", transcription_mode: "offline", languages: ["en"] },
        { id: "stt-rt-v6", name: "Realtime", transcription_mode: "realtime", languages: ["en"] },
      ] });
    } });
    const byId = new Map(models.map((m) => [m.id, m]));
    expect(byId.get("stt-async-v6")).toMatchObject({ speechExplicit: true, textExplicit: false });
    expect(byId.get("stt-rt-v6")).toMatchObject({ speechExplicit: false });
    expect(filterDiscoveredForTask(models, "Dictation").map((m) => m.id)).toEqual(["stt-async-v6"]);
  });

  it("gemini: native endpoint with pagination, OpenAI shape as fallback", async () => {
    const seen: string[] = [];
    const models = await discoverProviderModels("gemini-compatible", "k", { fetcher: async (url, init) => {
      seen.push(url);
      expect(new Headers(init.headers).get("x-goog-api-key")).toBe("k");
      if (url.includes("pageToken")) return Response.json({ models: [{ name: "models/gemini-b",
        displayName: "Gemini B", supportedGenerationMethods: ["generateContent"] }] });
      return Response.json({ models: [{ name: "models/gemini-a", displayName: "Gemini A",
        supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-img", displayName: "Img",
          supportedGenerationMethods: ["predict"] }], nextPageToken: "p2" });
    } });
    expect(seen[0]).toBe("https://generativelanguage.googleapis.com/v1beta/models");
    expect(models.map((m) => m.id).sort()).toEqual(["gemini-a", "gemini-b", "gemini-img"]);
    const byId = new Map(models.map((m) => [m.id, m]));
    expect(byId.get("gemini-a")?.textExplicit).toBe(true);
    expect(byId.get("gemini-img")?.textExplicit).toBe(false);
    const fallback = await discoverProviderModels("gemini-compatible", "other", { fetcher: async () =>
      Response.json({ data: [{ id: "gemini-x" }] }) });
    expect(fallback.map((m) => m.id)).toEqual(["gemini-x"]);
  });

  it("bounds rows and answers stale cache on failure without provider text", async () => {
    const big = Array.from({ length: 5 }, (_, i) => ({ id: `m-${i}` }));
    const first = await discoverProviderModels("groq", "kk", { fetcher: async () => Response.json({ data: big }) });
    expect(first).toHaveLength(5);
    const second = await discoverProviderModels("groq", "kk", {
      fetcher: async () => new Response("provider exploded: quota gone", { status: 500 }),
    });
    expect(second).toEqual(first);
    const overlong = await discoverProviderModels("groq", "other", { fetcher: async () =>
      new Response("{}", { status: 200, headers: { "content-length": String(3 * 1024 * 1024) } }) });
    expect(overlong).toEqual([]);
  });

  it("drops invalid ids and truncates long names", async () => {
    const models = await discoverProviderModels("groq", "k", { fetcher: async () => Response.json({ data: [
      { id: "ok-model", name: `n-${"x".repeat(200)}` }, { id: "bad id!" }, { id: "" },
    ] }) });
    expect(models.map((m) => m.id)).toEqual(["ok-model"]);
    expect(models[0].name.length).toBeLessThanOrEqual(120);
  });

  it("mock mode without a fixture fetcher performs no network", async () => {
    vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    expect(await discoverProviderModels("groq", "kk", {})).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("any model of a connected provider", () => {
  it("lists recommended, then checked, then discovered models per provider", async () => {
    const ctx = setup();
    try {
      const view = await buildSettingsViewWithDiscovery(ctx.learner.id,
        { ...ctx.options, fetcher: async () => Response.json({ data: [{ id: "llama-4-maverick" }] }) });
      expect(view.tasks.writing.models.every((m) => m.checked === true)).toBe(true);
      const all = view.tasks.writing.allModels ?? [];
      expect(all.length).toBeGreaterThan(view.tasks.writing.models.length);
      expect(all.filter((m) => m.checked === false).map((m) => m.model)).toContain("llama-4-maverick");
      expect(all[0].recommended).toBe(true);
      const lastChecked = all.map((m) => m.checked !== false).lastIndexOf(true);
      const firstDiscovered = all.findIndex((m) => m.checked === false);
      expect(firstDiscovered).toBeGreaterThan(lastChecked);
    } finally { ctx.temp.cleanup(); }
  });

  describe("a model retired for one task", () => {
    const SPARK = { provider: "openrouter", model: "meta/muse-spark-1.3" };
    const EMBER = { provider: "openrouter", model: "meta/muse-ember-1.1" };
    const OSS = { provider: "openrouter", model: "openai/gpt-oss-120b" };
    const OPENROUTER_KEY = ["sk", "or", "v1", "retired-model".repeat(2)].join("-");
    const textModel = (id: string, name: string) => ({ id, name, architecture: { modality: "text->text",
      input_modalities: ["text"], output_modalities: ["text"] } });
    const fetcher = async (url: string) => Response.json({ data: url.startsWith("https://openrouter.ai/") ? [
      textModel(SPARK.model, "Meta: Muse Spark 1.3"), textModel(EMBER.model, "Meta: Muse Ember 1.1"),
    ] : [] });

    function connected() {
      const ctx = setup();
      saveProviderKey(ctx.learner.id, "openrouter", OPENROUTER_KEY, {}, ctx.options);
      return ctx;
    }

    it("is offered in no Writing list and stays offered for Practice", async () => {
      const ctx = connected();
      try {
        const view = await buildSettingsViewWithDiscovery(ctx.learner.id, { ...ctx.options, fetcher });
        const writing = view.tasks.writing;
        for (const list of [writing.models, writing.allModels ?? [], writing.fallbackModels]) {
          expect(list.map((row) => row.model)).not.toContain(SPARK.model);
        }
        // Ember is the model Writing starts on, so no fallback list repeats it.
        for (const list of [writing.models, writing.allModels ?? []]) {
          expect(list.map((row) => row.model)).toContain(EMBER.model);
        }
        expect(writing.models.find((row) => row.model === EMBER.model))
          .toMatchObject({ name: "Muse Ember 1.1", checked: true });
        expect(view.tasks.practice.models.map((row) => row.model)).toEqual(expect.arrayContaining([SPARK.model, EMBER.model]));

        const page = (task: "writing" | "practice") =>
          buildProviderSettingsModels(ctx.learner.id, "openrouter", task, { ...ctx.options, fetcher });
        expect((await page("writing"))?.models.map((row) => row.model)).toEqual([EMBER.model]);
        expect((await page("practice"))?.models.map((row) => row.model)).toEqual([EMBER.model, SPARK.model]);
      } finally { ctx.temp.cleanup(); }
    });

    it("stays selected, visible, editable and in use for a person who saved it", async () => {
      const ctx = connected();
      try {
        const preferences = defaultModelPreferences();
        preferences.tasks.writing = { primary: SPARK };
        saveModelPreferences(ctx.learner.id, preferences, { db: ctx.temp.db, now: NOW });
        const access = providerAccessForLearner(ctx.learner, ctx.options);
        const answeringModel = async () => {
          const reservation = reserve({ learnerId: ctx.learner.id, kind: "proofread", role: "proofread",
            requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: ctx.temp.db, now: NOW, config });
          const route = resolveTextRoute(access, config, "fast", ctx.temp.db);
          const result = await chatWithRoute({ model: route.model, messages: [{ role: "user", content: "check" }],
            maxTokens: 4096, jsonSchema: { name: "check", schema: { type: "object" } } }, route, config,
          { reservation, db: ctx.temp.db, now: NOW });
          settle(reservation.id, 0, { db: ctx.temp.db, now: NOW });
          return result.answeredBy;
        };
        vi.stubGlobal("fetch", vi.fn(async () => answer("{}")()));

        settleChoices(ctx.learner.id, ctx.options);
        const saved = buildSettingsView(ctx.learner.id, ctx.options).tasks.writing;
        expect(saved.selected).toEqual(SPARK);
        expect(saved.models.find((row) => row.model === SPARK.model)).toMatchObject({ name: "Muse Spark 1.3", checked: true });
        expect(await answeringModel()).toEqual(SPARK);

        // Changing only the fallback must not force the main model out.
        saveTaskChoice(ctx.learner.id, "writing", SPARK, OSS, ctx.options);
        expect(buildSettingsView(ctx.learner.id, ctx.options).tasks.writing)
          .toMatchObject({ selected: SPARK, backup: OSS });

        // It is still listed as the saved fallback, and gone once unused.
        saveTaskChoice(ctx.learner.id, "writing", EMBER, SPARK, ctx.options);
        const asFallback = buildSettingsView(ctx.learner.id, ctx.options).tasks.writing;
        expect(asFallback).toMatchObject({ selected: EMBER, backup: SPARK });
        expect(asFallback.fallbackModels.map((row) => row.model)).toContain(SPARK.model);
        expect(await answeringModel()).toEqual(EMBER);
        saveTaskChoice(ctx.learner.id, "writing", EMBER, null, ctx.options);
        expect(buildSettingsView(ctx.learner.id, ctx.options).tasks.writing.models.map((row) => row.model))
          .not.toContain(SPARK.model);
      } finally { ctx.temp.cleanup(); }
    });
  });

  it("discovers the saved custom address and marks its models unchecked", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db, now: NOW }).learner;
    try {
      saveProviderKey(learner.id, "custom", ["custom", "fixture", "credential"].join("-"), {
        label: "Mine", address: "https://llm.example.com/v1", models: ["alpha-1"],
      }, { db: temp.db, secret: SECRET, now: NOW });
      const seen: string[] = [];
      const view = await buildSettingsViewWithDiscovery(learner.id, {
        db: temp.db, secret: SECRET, now: NOW,
        fetcher: async (url) => {
          seen.push(url);
          return Response.json({ data: [{ id: "alpha-1" }, { id: "alpha-2" }] });
        },
      });
      expect(seen).toEqual(["https://llm.example.com/v1/models"]);
      const customs = (view.tasks.writing.allModels ?? []).filter((m) => m.provider === "custom");
      expect(customs.map((m) => m.model).sort()).toEqual(["alpha-1", "alpha-2"]);
      expect(customs.every((m) => m.checked === false)).toBe(true);
    } finally { temp.cleanup(); }
  });

  it("keeps a non-catalog choice while its provider stays connected", async () => {
    const ctx = setup();
    try {
      saveTaskChoice(ctx.learner.id, "writing",
        { provider: "groq", model: "llama-4-maverick" }, null, ctx.options);
      expect(buildSettingsView(ctx.learner.id, ctx.options).tasks.writing.selected)
        .toEqual({ provider: "groq", model: "llama-4-maverick" });
    } finally { ctx.temp.cleanup(); }
  });

  it("rejects locally known models that cannot serve the task before discovery", () => {
    const ctx = setup();
    try {
      const invalidPrimary = () => saveTaskChoice(ctx.learner.id, "writing",
        { provider: "groq", model: "whisper-large-v3" }, null, ctx.options);
      const invalidBackup = () => saveTaskChoice(ctx.learner.id, "writing",
        { provider: "groq", model: "openai/gpt-oss-120b" },
        { provider: "groq", model: "whisper-large-v3" }, ctx.options);
      expect(invalidPrimary).toThrow(InvalidChoiceError);
      expect(invalidBackup).toThrow(InvalidChoiceError);
    } finally { ctx.temp.cleanup(); }
  });

  it("keeps a safe custom name on the saved address", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db, now: NOW }).learner;
    try {
      saveProviderKey(learner.id, "custom", ["custom", "fixture", "credential"].join("-"), {
        label: "Mine", address: "https://llm.example.com/v1", models: ["alpha-1"],
      }, { db: temp.db, secret: SECRET, now: NOW });
      saveTaskChoice(learner.id, "writing",
        { provider: "custom", model: "typed-model" }, null, { db: temp.db, secret: SECRET, now: NOW });
      expect(buildSettingsView(learner.id, { db: temp.db, secret: SECRET, now: NOW }).tasks.writing.selected)
        .toEqual({ provider: "custom", model: "typed-model" });
    } finally { temp.cleanup(); }
  });

  it("synthesizes the saved row when discovery disappears, custom included", async () => {
    const ctx = setup();
    try {
      saveTaskChoice(ctx.learner.id, "writing",
        { provider: "groq", model: "llama-4-maverick" }, null, ctx.options);
      const view = await buildSettingsViewWithDiscovery(ctx.learner.id,
        { ...ctx.options, fetcher: async () => Response.json({ data: [] }) });
      const all = (view.tasks.writing.allModels ?? []).filter((m) => m.model === "llama-4-maverick");
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ provider: "groq", checked: false });
    } finally { ctx.temp.cleanup(); }
  });

  it("accepts a same-provider fallback with a different model, rejects the same model", async () => {
    const ctx = setup();
    try {
      saveTaskChoice(ctx.learner.id, "writing",
        { provider: "groq", model: "openai/gpt-oss-120b" },
        { provider: "groq", model: "openai/gpt-oss-20b" }, ctx.options);
      expect(buildSettingsView(ctx.learner.id, ctx.options).tasks.writing.backup)
        .toEqual({ provider: "groq", model: "openai/gpt-oss-20b" });
      const same = await handleSaveChoice(put({ task: "writing",
        primary: { provider: "groq", model: "openai/gpt-oss-120b" },
        backup: { provider: "groq", model: "openai/gpt-oss-120b" } }), ctx.learner, ctx.options);
      expect(same.status).toBe(400);
    } finally { ctx.temp.cleanup(); }
  });

  it("routes a vercel-only saved text model from access to transport", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db, now: NOW }).learner;
    try {
      saveProviderKey(learner.id, "vercel", ["vercel", "test", "credential", "12345"].join("-"), {},
        { db: temp.db, secret: SECRET, now: NOW });
      const preferences = defaultModelPreferences();
      preferences.tasks.writing = { primary: { provider: "vercel", model: "some-vercel-chat" } };
      saveModelPreferences(learner.id, preferences, { db: temp.db, now: NOW });
      const access = providerAccessForLearner(learner, { db: temp.db, secret: SECRET });
      const route = resolveTextRoute(access, config, "fast", temp.db);
      expect(route).toMatchObject({ provider: "vercel", model: "some-vercel-chat" });
      const reservation = reserve({ learnerId: learner.id, kind: "proofread", role: "proofread",
        requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: temp.db, now: NOW, config });
      const fetchMock = vi.fn().mockImplementation(answer(JSON.stringify({ text: "v" })));
      vi.stubGlobal("fetch", fetchMock);
      const result = await chatWithRoute({
        model: "ignored-until-dispatch",
        messages: [{ role: "user" as const, content: "Hello" }],
        jsonSchema: { name: "answer", schema: { type: "object", properties: { text: { type: "string" } } } },
        maxTokens: 4096,
        temperature: 0,
      }, route, config, { reservation, db: temp.db, now: NOW });
      expect(fetchMock.mock.calls[0][0]).toBe("https://ai-gateway.vercel.sh/v1/chat/completions");
      expect(result.answeredBy).toEqual({ provider: "vercel", model: "some-vercel-chat" });
    } finally { temp.cleanup(); }
  });

  it("falls back from a failed Groq 120B primary to Groq 20B on the same connection", async () => {
    const ctx = setup();
    try {
      // A unique fixture key: the Retry-After pause below is keyed by
      // provider and key, and must not leak into the concurrency test.
      saveProviderKey(ctx.learner.id, "groq", ["groq", "retry", "fixture", "123456789"].join("-"),
        {}, { db: ctx.temp.db, secret: SECRET, now: NOW });
      const preferences = defaultModelPreferences();
      preferences.tasks.writing = {
        primary: { provider: "groq", model: "openai/gpt-oss-120b" },
        fallback: { provider: "groq", model: "openai/gpt-oss-20b" },
      };
      saveModelPreferences(ctx.learner.id, preferences, { db: ctx.temp.db, now: NOW });
      const access = providerAccessForLearner(ctx.learner, { db: ctx.temp.db, secret: SECRET });
      const route = resolveTextRoute(access, config, "fast", ctx.temp.db);
      const reservation = reserve({ learnerId: ctx.learner.id, kind: "proofread", role: "proofread",
        requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: ctx.temp.db, now: NOW, config });
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429, headers: { "Retry-After": "60" } }))
        .mockImplementationOnce(answer(JSON.stringify({ text: "recovered" })));
      vi.stubGlobal("fetch", fetchMock);
      const result = await chatWithRoute({
        model: "ignored-until-dispatch",
        messages: [{ role: "user" as const, content: "Hello" }],
        jsonSchema: { name: "answer", schema: { type: "object", properties: { text: { type: "string" } } } },
        maxTokens: 4096,
        temperature: 0,
      }, route, config, { reservation, db: ctx.temp.db, now: NOW });
      expect(result.content).toContain("recovered");
      expect(result.answeredBy).toEqual({ provider: "groq", model: "openai/gpt-oss-20b" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally { ctx.temp.cleanup(); }
  });

  it("routes an unknown primary model of a connected provider", async () => {
    const ctx = setup();
    try {
      const preferences = defaultModelPreferences();
      preferences.tasks.writing = {
        primary: { provider: "groq", model: "llama-4-maverick" },
      };
      saveModelPreferences(ctx.learner.id, preferences, { db: ctx.temp.db, now: NOW });
      const access = providerAccessForLearner(ctx.learner, { db: ctx.temp.db, secret: SECRET });
      const route = resolveTextRoute(access, config, "fast", ctx.temp.db);
      const reservation = reserve({ learnerId: ctx.learner.id, kind: "proofread", role: "proofread",
        requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: ctx.temp.db, now: NOW, config });
      vi.stubGlobal("fetch", vi.fn().mockImplementation(answer(JSON.stringify({ text: "yes" }))));
      const result = await chatWithRoute({
        model: "ignored-until-dispatch",
        messages: [{ role: "user" as const, content: "Hello" }],
        jsonSchema: { name: "answer", schema: { type: "object", properties: { text: { type: "string" } } } },
        maxTokens: 4096,
        temperature: 0,
      }, route, config, { reservation, db: ctx.temp.db, now: NOW });
      expect(result.answeredBy).toEqual({ provider: "groq", model: "llama-4-maverick" });
    } finally { ctx.temp.cleanup(); }
  });

  it("permits one same-connection fallback beside another active request, denies a third", async () => {
    const ctx = setup();
    try {
      const preferences = defaultModelPreferences();
      preferences.tasks.writing = {
        primary: { provider: "groq", model: "openai/gpt-oss-120b" },
        fallback: { provider: "groq", model: "openai/gpt-oss-20b" },
      };
      saveModelPreferences(ctx.learner.id, preferences, { db: ctx.temp.db, now: NOW });
      const access = providerAccessForLearner(ctx.learner, { db: ctx.temp.db, secret: SECRET });
      const route = resolveTextRoute(access, config, "fast", ctx.temp.db);
      const input = {
        model: "ignored-until-dispatch",
        messages: [{ role: "user" as const, content: "Hello" }],
        jsonSchema: { name: "answer", schema: { type: "object", properties: { text: { type: "string" } } } },
        maxTokens: 4096,
        temperature: 0,
      };
      const reserveOne = () => reserve({ learnerId: ctx.learner.id, kind: "proofread", role: "proofread",
        requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: ctx.temp.db, now: NOW, config });
      const fetchMock = vi.fn()
        .mockImplementationOnce(answer(JSON.stringify({ text: "first" })))
        .mockResolvedValueOnce(Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 }))
        .mockImplementationOnce(answer(JSON.stringify({ text: "second" })))
        .mockResolvedValueOnce(Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 }));
      vi.stubGlobal("fetch", fetchMock);
      const first = await chatWithRoute(input, route, config, { reservation: reserveOne(), db: ctx.temp.db, now: NOW });
      expect(first.answeredBy).toEqual({ provider: "groq", model: "openai/gpt-oss-120b" });
      const second = await chatWithRoute(input, route, config, { reservation: reserveOne(), db: ctx.temp.db, now: NOW });
      expect(second.answeredBy).toEqual({ provider: "groq", model: "openai/gpt-oss-20b" });
      await expect(chatWithRoute(input, route, config,
        { reservation: reserveOne(), db: ctx.temp.db, now: NOW })).rejects.toMatchObject({ name: "RateLimitedError" });
    } finally { ctx.temp.cleanup(); }
  });

  it("sends no routing block for any openrouter model or preset", async () => {
    const ctx = setup();
    try {
      saveProviderKey(ctx.learner.id, "openrouter",
        ["sk", "or", "v1", "norouting".repeat(4)].join("-"), {}, { db: ctx.temp.db, secret: SECRET, now: NOW });
      const input = {
        model: "ignored-until-dispatch",
        messages: [{ role: "user" as const, content: "Hello" }],
        jsonSchema: { name: "answer", schema: { type: "object", properties: { text: { type: "string" } } } },
        maxTokens: 4096,
        temperature: 0,
      };
      const fetchMock = vi.fn().mockImplementation(answer(JSON.stringify({ text: "ok" })));
      vi.stubGlobal("fetch", fetchMock);
      for (const model of ["openai/gpt-oss-120b", "openai/gpt-oss-120b:floor", "openai/gpt-oss-120b:nitro",
        "some-expensive-model", "vendor/model-free", "mystery-model", "@preset/writing-main"]) {
        const preferences = defaultModelPreferences();
        preferences.tasks.writing = { primary: { provider: "openrouter", model } };
        saveModelPreferences(ctx.learner.id, preferences, { db: ctx.temp.db, now: NOW });
        const access = providerAccessForLearner(ctx.learner, { db: ctx.temp.db, secret: SECRET });
        const route = resolveTextRoute(access, config, "fast", ctx.temp.db);
        const reservation = reserve({ learnerId: ctx.learner.id, kind: "proofread", role: "proofread",
          requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: ctx.temp.db, now: NOW, config });
        const result = await chatWithRoute(input, route, config, { reservation, db: ctx.temp.db, now: NOW });
        expect(result.answeredBy).toEqual({ provider: "openrouter", model });
        settle(reservation.id, 0, { db: ctx.temp.db, now: NOW });
      }
      expect(fetchMock).toHaveBeenCalledTimes(7);
      const models = ["openai/gpt-oss-120b", "openai/gpt-oss-120b:floor", "openai/gpt-oss-120b:nitro",
        "some-expensive-model", "vendor/model-free", "mystery-model", "@preset/writing-main"];
      fetchMock.mock.calls.forEach((call, index) => {
        const body = JSON.parse(String(call[1].body));
        expect(body.model).toBe(models[index]);
        if (models[index]!.startsWith("@preset/")) expect(body).not.toHaveProperty("provider");
        else expect(body.provider).toEqual({ require_parameters: true });
      });
    } finally { ctx.temp.cleanup(); }
  });

  it("routes a saved preset primary with a saved preset fallback", async () => {
    const ctx = setup();
    try {
      saveProviderKey(ctx.learner.id, "openrouter",
        ["sk", "or", "v1", "preset-fallback".repeat(2)].join("-"), {}, { db: ctx.temp.db, secret: SECRET, now: NOW });
      const preferences = defaultModelPreferences();
      preferences.tasks.writing = {
        primary: { provider: "openrouter", model: "@preset/writing-main" },
        fallback: { provider: "openrouter", model: "@preset/writing-backup" },
      };
      saveModelPreferences(ctx.learner.id, preferences, { db: ctx.temp.db, now: NOW });
      const access = providerAccessForLearner(ctx.learner, { db: ctx.temp.db, secret: SECRET });
      const route = resolveTextRoute(access, config, "fast", ctx.temp.db);
      const reservation = reserve({ learnerId: ctx.learner.id, kind: "proofread", role: "proofread",
        requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: ctx.temp.db, now: NOW, config });
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 }))
        .mockImplementationOnce(answer(JSON.stringify({ text: "from-backup" })));
      vi.stubGlobal("fetch", fetchMock);
      const result = await chatWithRoute({
        model: "ignored-until-dispatch",
        messages: [{ role: "user" as const, content: "Hello" }],
        jsonSchema: { name: "answer", schema: { type: "object", properties: { text: { type: "string" } } } },
        maxTokens: 4096,
        temperature: 0,
      }, route, config, { reservation, db: ctx.temp.db, now: NOW });
      expect(result.content).toContain("from-backup");
      expect(result.answeredBy).toEqual({ provider: "openrouter", model: "@preset/writing-backup" });
      // No provider block at all: OpenRouter shallow-merges request fields
      // over the preset, so even require_parameters would wipe its routing.
      const primaryBody = JSON.parse(String(fetchMock.mock.calls[0][1].body));
      expect(primaryBody.model).toBe("@preset/writing-main");
      expect(primaryBody).not.toHaveProperty("provider");
      const fallbackBody = JSON.parse(String(fetchMock.mock.calls[1][1].body));
      expect(fallbackBody.model).toBe("@preset/writing-backup");
      expect(fallbackBody).not.toHaveProperty("provider");
      // The probe also sends no provider block for a preset.
      fetchMock.mockClear();
      fetchMock.mockImplementationOnce(answer(JSON.stringify({ answer: "yes" })));
      const probed = await (await handleCheckModel(
        put({ task: "writing", provider: "openrouter", model: "@preset/writing-main" }),
        ctx.learner, ctx.options)).json() as { ok: boolean; message: string };
      expect(probed).toEqual({ ok: true, message: "Works" });
      const probeBody = JSON.parse(String(fetchMock.mock.calls[0][1].body));
      expect(probeBody.model).toBe("@preset/writing-main");
      expect(probeBody).not.toHaveProperty("provider");
    } finally { ctx.temp.cleanup(); }
  });

  it("dispatches a discovered mistral speech model through the documented endpoint", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db, now: NOW }).learner;
    try {
      saveProviderKey(learner.id, "mistral", ["mistral", "test", "credential", "123"].join("-"), {},
        { db: temp.db, secret: SECRET, now: NOW });
      const preferences = defaultModelPreferences();
      preferences.tasks.dictation = {
        primary: { provider: "mistral", model: "voxtral-mini-latest" },
      };
      saveModelPreferences(learner.id, preferences, { db: temp.db, now: NOW });
      const reservation = reserve({ learnerId: learner.id, kind: "asrSeconds", role: "dictation_asr",
        requestId: crypto.randomUUID(), units: 2, maxCostMicros: 0 }, { db: temp.db, now: NOW, config });
      const seen: Array<{ url: string; names: string[] }> = [];
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async (_url: string, init: { body: FormData }) => {
        seen.push({ url: String(_url), names: [...init.body.entries()].map(([name]) => String(name)) });
        return Response.json({ text: "bonjour" });
      }));
      const result = await transcribeWithRoute(
        { model: "voxtral-mini-latest", audio: makeTestWav(1) },
        { provider: "mistral", model: "voxtral-mini-latest", apiKey: ["mistral", "test", "credential", "123"].join("-") },
        config,
        { reservation, db: temp.db, now: NOW },
      );
      expect(seen).toEqual([{ url: "https://api.mistral.ai/v1/audio/transcriptions",
        names: ["file", "model"] }]);
      expect(result).toMatchObject({ text: "bonjour",
        answeredBy: { provider: "mistral", model: "voxtral-mini-latest" } });
    } finally { temp.cleanup(); }
  });

  it("probes only saved primary or fallback: Works, then caches, and asks a catalogued model too", async () => {
    const ctx = setup();
    try {
      saveProviderKey(ctx.learner.id, "openrouter", ["sk", "or", "v1", "probe-test".repeat(4)].join("-"),
        {}, { db: ctx.temp.db, secret: SECRET, now: NOW });
      saveTaskChoice(ctx.learner.id, "writing",
        { provider: "groq", model: "openai/gpt-oss-120b" },
        { provider: "groq", model: "llama-4-maverick" }, ctx.options);
      const chatFetch = vi.fn().mockImplementationOnce(answer(JSON.stringify({ answer: "yes" })));
      vi.stubGlobal("fetch", chatFetch);
      const ok = await (await handleCheckModel(put({ task: "writing", provider: "groq", model: "llama-4-maverick" }),
        ctx.learner, { ...ctx.options, fetcher: async () => Response.json({ data: [{ id: "llama-4-maverick" }] }) }))
        .json() as { ok: boolean; message: string };
      expect(ok).toEqual({ ok: true, message: "Works" });
      expect(chatFetch).toHaveBeenCalledTimes(1);
      const sent = JSON.parse(String(chatFetch.mock.calls[0][1].body));
      expect(sent.max_completion_tokens).toBe(2048);
      const view = await buildSettingsViewWithDiscovery(ctx.learner.id,
        { ...ctx.options, fetcher: async () => Response.json({ data: [{ id: "llama-4-maverick" }] }) });
      expect((view.tasks.writing.allModels ?? []).find((m) => m.model === "llama-4-maverick")?.checkResult)
        .toEqual({ ok: true, message: "Works" });
      // An unsaved model is refused without any request.
      chatFetch.mockClear();
      const foreign = await handleCheckModel(put({ task: "writing", provider: "groq", model: "other-model" }),
        ctx.learner, ctx.options);
      expect(foreign.status).toBe(400);
      expect(chatFetch).not.toHaveBeenCalled();
      // A catalogued model is asked as well: only an answer shows that this key reaches it.
      chatFetch.mockImplementationOnce(answer(JSON.stringify({ answer: "yes" })));
      const catalogued = await (await handleCheckModel(
        put({ task: "practice", provider: "openrouter", model: "meta/muse-ember-1.1" }),
        ctx.learner, ctx.options)).json() as { ok: boolean; message: string };
      expect(catalogued).toEqual({ ok: true, message: "Works" });
      expect(chatFetch).toHaveBeenCalledTimes(1);
    } finally { ctx.temp.cleanup(); }
  });

  it("probe maps format mismatch, key rejection, and outage distinctly", async () => {
    const ctx = setup();
    try {
      saveTaskChoice(ctx.learner.id, "writing",
        { provider: "groq", model: "llama-4-maverick" }, null, ctx.options);
      const chatFetch = vi.fn()
        .mockImplementationOnce(answer("not json at all {{{"))
        // An unclear refusal is repeated once without the optional settings.
        .mockResolvedValueOnce(Response.json({ error: { message: "nope" } }, { status: 400 }))
        .mockResolvedValueOnce(Response.json({ error: { message: "nope" } }, { status: 400 }))
        .mockResolvedValueOnce(Response.json({ error: { message: "nope" } }, { status: 401 }))
        .mockResolvedValueOnce(Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 }));
      vi.stubGlobal("fetch", chatFetch);
      const check = { task: "writing", provider: "groq", model: "llama-4-maverick" };
      const bad = await (await handleCheckModel(put(check), ctx.learner, ctx.options))
        .json() as { ok: boolean; message: string };
      expect(bad).toEqual({ ok: false, message: "This model does not answer in the format gloss needs." });
      const unsupported = await (await handleCheckModel(put(check), ctx.learner, ctx.options))
        .json() as { ok: boolean; message: string };
      expect(unsupported).toEqual({ ok: false, message: "This model does not answer in the format gloss needs." });
      const denied = await (await handleCheckModel(put(check), ctx.learner, ctx.options))
        .json() as { ok: boolean; message: string };
      expect(denied).toEqual({ ok: false, message: "That key did not work." });
      const down = await (await handleCheckModel(put(check), ctx.learner, ctx.options))
        .json() as { ok: boolean; message: string };
      expect(down).toEqual({ ok: false, message: "This provider is getting too many requests from this key." });
    } finally { ctx.temp.cleanup(); }
  });

  it("probes the learner's saved dictation editing model independently of Writing", async () => {
    const ctx = setup();
    try {
      const choice = { provider: "groq", model: "openai/gpt-oss-20b" };
      const check = { task: "writing", ...choice, editing: true };
      const fetchModel = vi.fn().mockImplementationOnce(answer(JSON.stringify({ answer: "yes" })));
      vi.stubGlobal("fetch", fetchModel);
      saveTaskChoice(ctx.learner.id, "writing", { provider: "groq", model: "openai/gpt-oss-120b" }, null, ctx.options);
      expect((await handleCheckModel(put(check), ctx.learner, ctx.options)).status).toBe(400);
      saveDictationEditing(ctx.learner.id, { model: choice }, ctx.temp.db);
      expect((await handleCheckModel(put({ ...check, editing: false }), ctx.learner, ctx.options)).status).toBe(400);
      expect((await handleCheckModel(put({ ...check, task: "dictation" }), ctx.learner, ctx.options)).status).toBe(400);
      expect(fetchModel).not.toHaveBeenCalled();
      const response = await handleCheckModel(put(check), ctx.learner, ctx.options);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, message: "Works" });
      expect(fetchModel).toHaveBeenCalledTimes(1);
      expect(readCheckResult(ctx.learner.id, keyFingerprint(GROQ_KEY), choice.provider, choice.model)).toEqual({
        ok: true, message: "Works",
      });
    } finally { ctx.temp.cleanup(); }
  });

  it("probe pins a custom choice to the saved address", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db, now: NOW }).learner;
    try {
      saveProviderKey(learner.id, "custom", ["custom", "fixture", "credential"].join("-"), {
        label: "Mine", address: "https://llm.example.com/v1", models: ["alpha-1"],
      }, { db: temp.db, secret: SECRET, now: NOW });
      saveTaskChoice(learner.id, "writing",
        { provider: "custom", model: "alpha-9" }, null, { db: temp.db, secret: SECRET, now: NOW });
      vi.stubEnv("GLOSSY_MODEL_MOCK", "true");
      const chatFetch = vi.spyOn(mockProvider, "mockProviderFetch")
        .mockImplementationOnce(async () => answer(JSON.stringify({ answer: "yes" }))());
      const ok = await (await handleCheckModel(put({ task: "writing", provider: "custom", model: "alpha-9" }),
        learner, { db: temp.db, secret: SECRET, now: NOW })).json() as { ok: boolean; message: string };
      expect(ok).toEqual({ ok: true, message: "Works" });
      expect(String(chatFetch.mock.calls[0][0])).toBe("https://llm.example.com/v1/chat/completions");
    } finally { temp.cleanup(); }
  });

  it("verdicts are fingerprint-scoped: a rotated key starts unchecked", async () => {
    rememberCheckResult("learner-1", "fp-old", "groq", "m", { ok: true, message: "Works" });
    const { readCheckResult } = await import("@/server/models/check-results");
    expect(readCheckResult("learner-1", "fp-old", "groq", "m")).toEqual({ ok: true, message: "Works" });
    expect(readCheckResult("learner-1", "fp-new", "groq", "m")).toBeUndefined();
  });

  it("loads each connection once across tasks and caches an outage briefly", async () => {
    const ctx = setup();
    const fetcher = vi.fn(async () => new Response("unavailable", { status: 503 }));
    try {
      const first = await buildSettingsViewWithDiscovery(ctx.learner.id, { ...ctx.options, fetcher });
      await buildSettingsViewWithDiscovery(ctx.learner.id, { ...ctx.options, fetcher });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(first.tasks.writing.models.length).toBeGreaterThan(0);
    } finally { ctx.temp.cleanup(); }
  });

  it("shares overlapping list requests but isolates different learners", async () => {
    const fetcher = vi.fn(async () => Response.json({ data: [{ id: "a-model" }] }));
    await Promise.all([
      discoverProviderModels("groq", "fixture", { learnerId: "first", fetcher }),
      discoverProviderModels("groq", "fixture", { learnerId: "first", fetcher }),
      discoverProviderModels("groq", "fixture", { learnerId: "second", fetcher }),
    ]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("clears a verdict when the same connection is removed and re-added", async () => {
    const ctx = setup();
    const fingerprint = keyFingerprint(GROQ_KEY);
    try {
      rememberCheckResult(ctx.learner.id, fingerprint, "groq", "user-model", { ok: true, message: "Works" });
      clearCheckResults(ctx.learner.id, "groq");
      saveProviderKey(ctx.learner.id, "groq", GROQ_KEY, {}, ctx.options);
      expect(readCheckResult(ctx.learner.id, fingerprint, "groq", "user-model")).toBeUndefined();
    } finally { ctx.temp.cleanup(); }
  });

  it("checks and routes a catalog text model", async () => {
    const ctx = setup();
    try {
      saveProviderKey(ctx.learner.id, "gemini-compatible", ["gemini", "fixture", "connection"].join("-"), {}, ctx.options);
      saveTaskChoice(ctx.learner.id, "writing", { provider: "gemini-compatible", model: "gemini-4-hydrogen" }, null, ctx.options);
      const fetcher = vi.fn().mockImplementation(answer(JSON.stringify({ answer: "yes" })));
      vi.stubGlobal("fetch", fetcher);
      const result = await (await handleCheckModel(put({ task: "writing", provider: "gemini-compatible", model: "gemini-4-hydrogen" }), ctx.learner, ctx.options)).json();
      expect(result).toEqual({ ok: true, message: "Works" });
      expect(fetcher).toHaveBeenCalledTimes(1);
      const access = providerAccessForLearner(ctx.learner, ctx.options);
      const route = resolveTextRoute(access, config, "fast", ctx.temp.db);
      const reservation = reserve({ learnerId: ctx.learner.id, kind: "proofread", role: "proofread", requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { ...ctx.options, config });
      const result2 = await chatWithRoute({ model: "unused", messages: [{ role: "user", content: "Hello" }], jsonSchema: { name: "answer", schema: { type: "object" } }, maxTokens: 4096 }, route, config, { reservation, db: ctx.temp.db, now: NOW });
      expect(result2.answeredBy).toEqual({ provider: "gemini-compatible", model: "gemini-4-hydrogen" });
    } finally { ctx.temp.cleanup(); }
  });

  it("pins only the probe to one upstream, never normal requests", async () => {
    const ctx = setup();
    try {
      saveProviderKey(ctx.learner.id, "openrouter",
        ["sk", "or", "v1", "probe-upstream".repeat(2)].join("-"), {}, { db: ctx.temp.db, secret: SECRET, now: NOW });
      saveTaskChoice(ctx.learner.id, "writing",
        { provider: "openrouter", model: "some-chat" }, null, ctx.options);
      const fetchMock = vi.fn().mockImplementation(answer(JSON.stringify({ answer: "yes" })));
      vi.stubGlobal("fetch", fetchMock);
      const ok = await (await handleCheckModel(
        put({ task: "writing", provider: "openrouter", model: "some-chat" }),
        ctx.learner, ctx.options)).json() as { ok: boolean; message: string };
      expect(ok).toEqual({ ok: true, message: "Works" });
      expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).provider)
        .toEqual({ require_parameters: true, allow_fallbacks: false });
    } finally { ctx.temp.cleanup(); }
  });

  it("checks a newly selected batch speech model with one budgeted job", async () => {
    const ctx = setup();
    try {
      saveTaskChoice(ctx.learner.id, "dictation", { provider: "groq", model: "new-transcription-model" }, null, ctx.options);
      const fetcher = vi.fn(async () => Response.json({ text: "" }));
      vi.stubGlobal("fetch", fetcher);
      const response = await handleCheckModel(put({ task: "dictation", provider: "groq", model: "new-transcription-model" }), ctx.learner, ctx.options);
      expect(await response.json()).toEqual({ ok: true, message: "Works" });
      expect(fetcher).toHaveBeenCalledTimes(1);
      const row = ctx.temp.db.prepare("SELECT role, units FROM usage_reservations WHERE learner_id = ?").get(ctx.learner.id);
      expect(row).toMatchObject({ role: "model_check_speech", units: 1 });
    } finally { ctx.temp.cleanup(); }
  });

  // Recorded shapes from OpenRouter's documentation (read 2026-12-10): the
  // default models list holds text-output models only; transcription models
  // come with output_modalities=transcription.
  const orTextOnly = () => Response.json({ data: [
    { id: "some-chat", name: "Some Chat", architecture: { modality: "text->text",
      input_modalities: ["text"], output_modalities: ["text"] }, endpoints: ["/api/v1/chat/completions"] },
  ] });
  const orSpeechOnly = () => Response.json({ data: [
    { id: "openai/whisper-1", name: "OpenAI: Whisper 1", architecture: { modality: "audio->transcription",
      input_modalities: ["audio"], output_modalities: ["transcription"] }, endpoints: [] },
    { id: "deepgram/nova-3", name: "Deepgram: Nova 3", architecture: { modality: "audio->transcription",
      input_modalities: ["audio"], output_modalities: ["transcription"] }, endpoints: [] },
  ] });
  const orFetcher = (calls: string[] = []) => async (url: string | URL | Request) => {
    const target = String(url);
    calls.push(target);
    return target.includes("output_modalities=transcription") ? orSpeechOnly() : orTextOnly();
  };

  it("lists OpenRouter speech models next to its text models", async () => {
    const calls: string[] = [];
    const models = await discoverProviderModels("openrouter", "k", { fetcher: orFetcher(calls) });
    expect(calls).toHaveLength(2);
    expect(filterDiscoveredForTask(models, "Dictation").map((m) => m.id))
      .toEqual(["Deepgram: Nova 3", "OpenAI: Whisper 1"].map((n) => models.find((m) => m.name === n)!.id));
    expect(filterDiscoveredForTask(models, "Writing").map((m) => m.id)).toEqual(["some-chat"]);
  });

  it("offers OpenRouter speech models in the Dictation list and the Fallback picker", async () => {
    const ctx = setup();
    try {
      saveProviderKey(ctx.learner.id, "openrouter",
        ["sk", "or", "v1", "speech-list".repeat(3)].join("-"), {}, { db: ctx.temp.db, secret: SECRET, now: NOW });
      const view = await buildSettingsViewWithDiscovery(ctx.learner.id, { ...ctx.options, fetcher: orFetcher() });
      const ids = (rows: { provider: string; model: string }[] | undefined) =>
        (rows ?? []).filter((row) => row.provider === "openrouter").map((row) => row.model);
      expect(ids(view.tasks.dictation.allModels)).toEqual(expect.arrayContaining(["openai/whisper-1", "deepgram/nova-3"]));
      expect(ids(view.tasks.dictation.fallbackModels)).toEqual(expect.arrayContaining(["openai/whisper-1"]));
    } finally { ctx.temp.cleanup(); }
  });

  it("saves an OpenRouter speech model as the Dictation fallback", async () => {
    const ctx = setup();
    try {
      saveProviderKey(ctx.learner.id, "openrouter",
        ["sk", "or", "v1", "speech-save".repeat(3)].join("-"), {}, { db: ctx.temp.db, secret: SECRET, now: NOW });
      await buildSettingsViewWithDiscovery(ctx.learner.id, { ...ctx.options, fetcher: orFetcher() });
      saveTaskChoice(ctx.learner.id, "dictation", { provider: "groq", model: "whisper-large-v3-turbo" },
        { provider: "openrouter", model: "openai/whisper-1" }, ctx.options);
      expect(() => saveTaskChoice(ctx.learner.id, "dictation", { provider: "groq", model: "whisper-large-v3-turbo" },
        { provider: "openrouter", model: "some-chat" }, ctx.options)).toThrow(InvalidChoiceError);
    } finally { ctx.temp.cleanup(); }
  });

  it("saves an uncached OpenRouter speech model while the list is still loading", () => {
    const ctx = setup();
    try {
      saveProviderKey(ctx.learner.id, "openrouter",
        ["sk", "or", "v1", "speech-cold".repeat(3)].join("-"), {}, { db: ctx.temp.db, secret: SECRET, now: NOW });
      saveTaskChoice(ctx.learner.id, "dictation", { provider: "groq", model: "whisper-large-v3-turbo" },
        { provider: "openrouter", model: "openai/whisper-1" }, ctx.options);
    } finally { ctx.temp.cleanup(); }
  });

});
