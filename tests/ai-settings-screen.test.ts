// The settings screen as the server really builds it: every response is drawn
// by the desktop renderers and read as a person would read it.
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import {
  handleAddKey, handleGetSettings, handleRemoveKey, handleSaveChoice, type HandlerOptions,
} from "@/server/models/screen-handlers";
import { createPinnedCustomFetcher, isNonPublicAddress, validateCustomAddress } from "@/server/models/key-test";
import { SCREEN_PROVIDERS } from "@/server/models/screen-providers";
import * as mockProvider from "@/server/models/mock-provider";
import { readProviderKey } from "@/server/models/key-store";
import type { AiSettingsView } from "@/shared/ai-settings";
import { renderAddKey, renderModels, renderMore, renderProviders, renderUsage, TASKS } from "../desktop/src/ai-view";
import { createTempDb } from "./server/helpers/db";

const KEY = `fake-key-${"z".repeat(14)}`;
const secret = randomBytes(32);
const MODELS_BODY = JSON.stringify({ data: [{ id: "alpha-1" }, { id: "beta-2" }, { id: "bad id!" }] });

function keyForProvider(provider: string): string {
  return provider === "openrouter" ? `sk-or-v1-${"r".repeat(16)}` : KEY;
}

beforeEach(() => vi.stubEnv("GLOSSY_MODEL_MOCK", "true"));
afterEach(() => vi.unstubAllEnvs());

function put(body: unknown): Request {
  return new Request("http://localhost/api", { method: "PUT", body: JSON.stringify(body) });
}

// What a person can read: tooltips are dropped on purpose.
function visibleText(html: string): string {
  return html
    .replace(/<span class="tb"[^>]*>[\s\S]*?<\/span>/g, "")
    .replace(/ aria-label="[^"]*"/g, "")
    .replace(/ title="[^"]*"/g, "")
    .replace(/<[^>]+>/g, " ");
}

export const FORBIDDEN_WORDS = /\b(free|paid|card|disconnect)\b/i;

function screens(view: AiSettingsView): string[] {
  const all: string[] = [
    ...TASKS.map((task) => renderModels(view, task.id)),
    renderProviders(view, { menu: view.providers.find((p) => p.keyAdded)?.id ?? null, notes: {} }),
    renderMore(view, "Text"), renderMore(view, "Dictation"),
    renderUsage({ month: "2026-11", rows: [{ provider: "groq", providerName: "Groq", costMicros: null, requests: 2,
      priceUnknown: true, unpricedRequests: null }] }),
  ];
  for (const provider of view.providers) all.push(renderAddKey(provider, { provider: provider.id, error: null, busy: false }));
  return all;
}

async function realViews() {
  const temp = createTempDb();
  const learner = createByokSession({ db: temp.db }).learner;
  const options: HandlerOptions = {
    db: temp.db, secret,
    fetcher: async () => new Response(MODELS_BODY, { status: 200 }),
    resolver: async () => ["93.184.216.34"],
  };
  const empty = await (handleGetSettings(learner, options)).json() as AiSettingsView;
  for (const provider of SCREEN_PROVIDERS) {
    await handleAddKey(put({ key: keyForProvider(provider.id) }), learner, provider.id, options);
  }
  await handleAddKey(put({ key: KEY, name: "Mine", address: "https://llm.example.com/v1" }), learner, "custom", options);
  const full = await (handleGetSettings(learner, options)).json() as AiSettingsView;
  temp.cleanup();
  return { empty, full };
}

describe("the real settings screen", () => {
  it("never shows free, paid, card or Disconnect outside a tooltip, with no key and with every key", async () => {
    const { empty, full } = await realViews();
    for (const view of [empty, full]) {
      for (const html of screens(view)) expect(visibleText(html)).not.toMatch(FORBIDDEN_WORDS);
    }
    // Every visible string of the real view is checked, not only the markup.
    for (const view of [empty, full]) {
      for (const provider of view.providers) {
        for (const text of [provider.name, provider.phrase]) expect(text).not.toMatch(FORBIDDEN_WORDS);
      }
      for (const task of Object.values(view.tasks)) {
        for (const model of task.models) for (const text of [model.name, model.phrase, model.providerName]) {
          expect(text).not.toMatch(FORBIDDEN_WORDS);
        }
      }
    }
    // The same words stay available in a tooltip.
    expect(renderProviders(full, { menu: null, notes: {} })).toContain("Free plan without a card");
  });

  it("the check fails when a forbidden word reaches a visible string", async () => {
    const { full } = await realViews();
    const mutated: AiSettingsView = structuredClone(full);
    mutated.providers[0]!.phrase = "free";
    expect(screens(mutated).some((html) => FORBIDDEN_WORDS.test(visibleText(html)))).toBe(true);
    const model = structuredClone(full);
    model.tasks.writing.models[0]!.name = "Disconnect";
    expect(screens(model).some((html) => FORBIDDEN_WORDS.test(visibleText(html)))).toBe(true);
  });

  it("lists the providers and models of the approved picture", async () => {
    const { empty, full } = await realViews();
    const names = (group: string, more: boolean) => empty.providers
      .filter((p) => p.group === group && p.more === more).map((p) => p.name);
    expect(names("Dictation", false)).toEqual(["Soniox", "ElevenLabs", "Vercel AI Gateway"]);
    expect(names("Text", false)).toEqual(["Groq", "OpenRouter"]);
    expect(names("Text", true)).toEqual(["OpenAI", "Google Gemini", "Cerebras", "Mistral AI", "DeepSeek", "Meta", "OpenAI-compatible"]);
    expect(names("Dictation", true)).toEqual([]);
    expect(empty.providers.find((p) => p.name === "Soniox")).toMatchObject({ recommended: true, phrase: "Live + after-stop" });
    expect(empty.providers.find((p) => p.name === "ElevenLabs")).toMatchObject({ recommended: false, phrase: "Live + after-stop" });
    expect(full.providers.find((p) => p.id === "groq" && p.group === "Text")).toMatchObject({ recommended: true });
    expect(full.tasks.dictation.models.map((m) => m.name)).toEqual([
      "Soniox Async", "Soniox Real-time", "Scribe v3", "Scribe v3 Live",
      "MAI-Transcribe 2", "MAI-Transcribe 2 Streaming",
      "Whisper Large v3 Turbo", "Whisper Large v3",
      "Muse Voice Transcribe", "Muse Voice Transcribe",
    ]);
    expect(full.tasks.dictation.models.find((m) => m.provider === "vercel")).toMatchObject({
      model: "microsoft/mai-transcribe-2", mode: "After you stop",
    });
    expect(full.tasks.dictation.models.find((m) => m.model === "stt-rt-v6")).toMatchObject({ mode: "Live" });
    expect(full.tasks.dictation.models.find((m) => m.model === "microsoft/mai-transcribe-2-streaming"))
      .toMatchObject({ mode: "Live" });
    expect(full.tasks.dictation.models[0]).toMatchObject({ recommended: false, mode: "After you stop" });
    expect(full.tasks.writing.models.map((m) => m.name).slice(0, 3)).toEqual(["GPT-OSS 120B", "GPT-OSS 20B", "Qwen 3.8 27B"]);
    expect(full.tasks.writing.models.find((m) => m.name === "Qwen 3.8 27B")).toMatchObject({ preview: true });
  });

  it("offers every connected provider including the primary's own, and puts an identical model first", async () => {
    const { full } = await realViews();
    const writing = full.tasks.writing;
    expect(writing.selected).toEqual({ provider: "groq", model: "openai/gpt-oss-120b" });
    expect(writing.fallbackModels[0]).toMatchObject({
      provider: "openrouter", model: "openai/gpt-oss-120b", sameModel: true,
    });
    // The same provider stays pickable (limits are per model); only the exact
    // same model is excluded from its own fallback list.
    expect(writing.fallbackModels.some((model) => model.provider === writing.selected?.provider)).toBe(true);
    expect(writing.fallbackModels.every((model) => model.sameModel || model.model !== writing.selected?.model)).toBe(true);

    const singleProvider = structuredClone(full);
    singleProvider.tasks.writing.models = singleProvider.tasks.writing.models.slice(0, 1);
    singleProvider.tasks.writing.fallbackModels = [];
    singleProvider.tasks.writing.allModels = singleProvider.tasks.writing.models;
    const html = renderModels(singleProvider, "writing");
    expect(html).toContain("Needs a second model.");
    expect(html).toContain('data-page="providers"');
  });
});

describe("custom address", () => {
  it("refuses hosts that hide a local or private target", () => {
    for (const address of [
      "https://localhost./v1", "https://service.local./v1", "https://a.localhost/v1", "https://[::1]/v1",
      "https://127.1/v1", "https://0x7f.0.0.1/v1", "https://2130706433/v1", "https://10.0.0.5/v1",
      "https://host.internal./v1", "https://example.com:8443/v1", "https://example.com/v1?x=1",
    ]) expect(validateCustomAddress(address), address).toBeNull();
    expect(validateCustomAddress("https://llm.example.com./v1/")).toBe("https://llm.example.com/v1");
  });

  it("classifies private, loopback and link-local addresses", () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.5"]) {
      expect(isNonPublicAddress(address), address).toBe(true);
    }
    expect(isNonPublicAddress("93.184.216.34")).toBe(false);
    expect(isNonPublicAddress("2606:4700::1111")).toBe(false);
  });

  it("sends nothing when the name resolves to a private address", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db }).learner;
    const calls: string[] = [];
    try {
      for (const resolved of [["10.0.0.5"], ["93.184.216.34", "127.0.0.1"], []]) {
        const result = await (await handleAddKey(put({ key: KEY, name: "Mine", address: "https://10.0.0.5.nip.io/v1" }), learner, "custom", {
          db: temp.db, secret, resolver: async () => resolved,
          fetcher: async (url) => { calls.push(url); return new Response("{}"); },
        })).json() as { ok: boolean };
        expect(result.ok).toBe(false);
      }
      expect(calls).toEqual([]);
    } finally { temp.cleanup(); }
  });

  it("says a custom provider is unreachable and stores nothing when model discovery fails", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db }).learner;
    let calls = 0;
    try {
      const result = await (await handleAddKey(put({ key: KEY, name: "Mine", address: "https://llm.example.com/v1" }), learner, "custom", {
        db: temp.db,
        secret,
        resolver: async () => ["93.184.216.34"],
        fetcher: async () => { calls += 1; throw new TypeError("mock network outage"); },
      })).json();
      expect(result).toEqual({ ok: false, message: "This provider is unreachable right now." });
      expect(calls).toBe(1);
      expect(readProviderKey(learner.id, "custom", { db: temp.db, secret })).toBeNull();
    } finally { temp.cleanup(); }
  });

  it("blocks custom provider connections when DNS resolves any private address", async () => {
    const resolved: string[] = [];
    const fetcher = createPinnedCustomFetcher(async (host) => {
      resolved.push(host);
      return ["93.184.216.34", "127.0.0.1"];
    });
    await expect(fetcher("https://llm.example.com/v1/chat/completions", {
      method: "POST", headers: { Authorization: "Bearer test-key" }, body: "{}",
    })).rejects.toThrow();
    expect(resolved).toEqual(["llm.example.com"]);
  });

  it("shows and saves only the discovered custom text models", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db }).learner;
    const options: HandlerOptions = {
      db: temp.db, secret, resolver: async () => ["93.184.216.34"],
      fetcher: async () => new Response(MODELS_BODY, { status: 200 }),
    };
    try {
      const added = await (await handleAddKey(put({ key: KEY, name: "Mine", address: "https://llm.example.com/v1" }), learner, "custom", options)).json();
      expect(added).toEqual({ ok: true });
      const view = await (handleGetSettings(learner, options)).json() as AiSettingsView;
      expect(view.tasks.writing.models.filter((model) => model.provider === "custom").map((model) => model.model))
        .toEqual(["alpha-1", "beta-2"]);
      expect(view.tasks.practice.models.filter((model) => model.provider === "custom").map((model) => model.model))
        .toEqual(["alpha-1", "beta-2"]);
      expect(view.tasks.dictation.models).toEqual([]);
      expect(view.providers.filter((provider) => provider.id === "custom")).toHaveLength(1);
      const custom = renderModels(view, "writing");
      expect(custom).toContain("<span class=\"gname\">Mine</span>");
      expect(custom).toContain("data-choice=\"custom|alpha-1\"");
      const extra = await handleSaveChoice(put({
        task: "writing", primary: { provider: "custom", model: "not-listed" }, backup: null,
      }), learner, options);
      expect(extra.status).toBe(200);
      const saved = await handleSaveChoice(put({
        task: "practice", primary: { provider: "custom", model: "beta-2" }, backup: null,
      }), learner, options);
      expect(saved.status).toBe(200);
    } finally { temp.cleanup(); }
  });

  it("sends each fixed provider's key only to its own model adapter", async () => {
    const temp = createTempDb();
    const learner = createByokSession({ db: temp.db }).learner;
    const providerCall = vi.spyOn(mockProvider, "mockProviderFetch");
    const keyEndpointCalls: Array<{ url: string; authorization: string | null }> = [];
    const fetcher = async (url: string, init: RequestInit) => {
      keyEndpointCalls.push({ url, authorization: new Headers(init.headers).get("authorization") });
      return Response.json({ data: { limit_remaining: 10 } });
    };
    try {
      for (const provider of SCREEN_PROVIDERS) {
        const key = provider.id === "openrouter" ? `sk-or-v1-${"r".repeat(16)}` : `fake-${provider.id}-${"z".repeat(14)}`;
        const before = providerCall.mock.calls.length;
        await handleAddKey(put({ key }), learner, provider.id, {
          db: temp.db, secret, fetcher,
        });
        const calls = providerCall.mock.calls.slice(before);
        if (provider.id === "openrouter") {
          expect(calls, provider.id).toHaveLength(0);
          expect(keyEndpointCalls.at(-1)).toEqual({
            url: "https://openrouter.ai/api/v1/key",
            authorization: `Bearer ${key}`,
          });
          continue;
        }
        expect(calls.length, provider.id).toBeGreaterThan(0);
        for (const [url, init] of calls) {
          expect(new URL(url).origin, provider.id).toBe(new URL(provider.address).origin);
          if (provider.id === "elevenlabs") {
            expect(new Headers(init?.headers).get("xi-api-key"), provider.id).toBe(key);
            expect(new Headers(init?.headers).get("authorization"), provider.id).toBeNull();
          } else {
            expect(new Headers(init?.headers).get("authorization"), provider.id).toBe(`Bearer ${key}`);
          }
        }
      }
    } finally { providerCall.mockRestore(); temp.cleanup(); }
  });
});

describe("provider catalog and custom transport", () => {
  it("lets every listed provider be chosen with a backup in each task of its group, then removed", async () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const options: HandlerOptions = { db: temp.db, secret, fetcher: async () => new Response(MODELS_BODY) };
      // Groq serves every task, so it is the backup for each provider under test.
      await handleAddKey(put({ key: KEY }), learner, "groq", options);
      // The engine catalog verifies Gemini for Practice only.
      const onlyTasks: Record<string, string[]> = { "gemini-compatible": ["practice"] };
      const groups = new Map<string, Set<string>>();
      for (const p of SCREEN_PROVIDERS) groups.set(p.id, new Set([...(groups.get(p.id) ?? []), p.group]));
      for (const [id, inGroups] of groups) {
        if (id === "groq") continue;
        const added = await (await handleAddKey(put({ key: keyForProvider(id) }), learner, id, options)).json();
        expect(added, id).toMatchObject({ ok: true });
        const tasks = onlyTasks[id] ??
          [...(inGroups.has("Dictation") ? ["dictation"] : []), ...(inGroups.has("Text") ? ["writing", "practice"] : [])];
        for (const task of tasks) {
          const view = await handleGetSettings(learner, options).json() as AiSettingsView;
          const rows = view.tasks[task as keyof AiSettingsView["tasks"]]!.models;
          const primary = rows.find((m) => m.provider === id);
          const backup = rows.find((m) => m.provider === "groq");
          expect(primary, `${id} ${task}`).toBeDefined();
          const saved = await handleSaveChoice(put({
            task, primary: { provider: id, model: primary!.model }, backup: { provider: "groq", model: backup!.model },
          }), learner, options);
          expect(saved.status, `${id} ${task}`).toBe(200);
          const back = (await handleGetSettings(learner, options).json() as AiSettingsView).tasks[task as keyof AiSettingsView["tasks"]];
          expect(back?.selected).toEqual({ provider: id, model: primary!.model });
          expect(back?.backup).toEqual({ provider: "groq", model: backup!.model });
        }
        handleRemoveKey(learner, id, options);
        const after = await handleGetSettings(learner, options).json() as AiSettingsView;
        expect(Object.values(after.tasks).flatMap((t) => t.models).some((m) => m.provider === id), id).toBe(false);
      }
    } finally { temp.cleanup(); }
  });

  it("accepts a fallback from the same provider but not the same model, and the same model through another provider", async () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const options: HandlerOptions = { db: temp.db, secret, fetcher: async () => new Response(MODELS_BODY) };
      await handleAddKey(put({ key: KEY }), learner, "groq", options);
      await handleAddKey(put({ key: keyForProvider("openrouter") }), learner, "openrouter", options);
      const view = await handleGetSettings(learner, options).json() as AiSettingsView;
      const primary = view.tasks.writing.models.find((model) =>
        model.provider === "groq" && model.model === "openai/gpt-oss-120b");
      const sameModelOnOtherProvider = view.tasks.writing.models.find((model) =>
        model.provider === "openrouter" && model.model === primary?.model);
      expect(primary).toBeDefined();
      expect(sameModelOnOtherProvider).toBeDefined();

      const accepted = await handleSaveChoice(put({
        task: "writing", primary: { provider: "groq", model: "openai/gpt-oss-120b" },
        backup: { provider: "groq", model: "openai/gpt-oss-20b" },
      }), learner, options);
      expect(accepted.status).toBe(200);
      const sameModel = await handleSaveChoice(put({
        task: "writing", primary: { provider: "groq", model: "openai/gpt-oss-120b" },
        backup: { provider: "groq", model: "openai/gpt-oss-120b" },
      }), learner, options);
      expect(sameModel.status).toBe(400);

      const saved = await handleSaveChoice(put({
        task: "writing", primary: { provider: "groq", model: primary!.model },
        backup: { provider: "openrouter", model: sameModelOnOtherProvider!.model },
      }), learner, options);
      expect(saved.status).toBe(200);
      const after = await handleGetSettings(learner, options).json() as AiSettingsView;
      expect(after.tasks.writing.backup).toEqual({ provider: "openrouter", model: primary!.model });
      expect(after.tasks.writing.fallbackModels[0]).toMatchObject({ sameModel: true, provider: "openrouter" });
    } finally { temp.cleanup(); }
  });

  it("treats Groq openai/gpt-oss-120b and Cerebras gpt-oss-120b as the same model", async () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const options: HandlerOptions = { db: temp.db, secret, fetcher: async () => new Response(MODELS_BODY) };
      await handleAddKey(put({ key: KEY }), learner, "groq", options);
      await handleAddKey(put({ key: KEY }), learner, "cerebras", options);
      await handleAddKey(put({ key: keyForProvider("openrouter") }), learner, "openrouter", options);
      const view = await handleGetSettings(learner, options).json() as AiSettingsView;
      const writing = view.tasks.writing;
      const primary = writing.models.find((m) => m.provider === "groq" && m.model === "openai/gpt-oss-120b");
      const counterpart = writing.models.find((m) => m.provider === "cerebras" && m.model === "gpt-oss-120b");
      expect(primary).toBeDefined();
      expect(counterpart).toBeDefined();
      const entry = writing.fallbackModels.find((m) => m.provider === "cerebras" && m.model === "gpt-oss-120b");
      expect(entry).toMatchObject({ sameModel: true });
      // The identical model on another provider sorts first; the primary's
      // own provider stays listed with its other models.
      expect(writing.fallbackModels[0]?.sameModel).toBe(true);
      expect(writing.fallbackModels.some((m) => m.provider === "groq" && m.model !== "openai/gpt-oss-120b")).toBe(true);
      const saved = await handleSaveChoice(put({
        task: "writing",
        primary: { provider: "groq", model: "openai/gpt-oss-120b" },
        backup: { provider: "cerebras", model: "gpt-oss-120b" },
      }), learner, options);
      expect(saved.status).toBe(200);
      const after = await handleGetSettings(learner, options).json() as AiSettingsView;
      expect(after.tasks.writing.backup).toEqual({ provider: "cerebras", model: "gpt-oss-120b" });
    } finally { temp.cleanup(); }
  });

  it("treats Meta muse-voice-transcribe-1.0 and OpenRouter meta/muse-voice-transcribe-1.0 as the same model", async () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      const options: HandlerOptions = { db: temp.db, secret, fetcher: async () => new Response(MODELS_BODY) };
      await handleAddKey(put({ key: KEY }), learner, "meta", options);
      await handleAddKey(put({ key: keyForProvider("openrouter") }), learner, "openrouter", options);
      await handleAddKey(put({ key: KEY }), learner, "groq", options);
      const view = await handleGetSettings(learner, options).json() as AiSettingsView;
      const dictation = view.tasks.dictation;
      const primary = dictation.models.find((m) => m.provider === "meta" && m.model === "muse-voice-transcribe-1.0");
      const counterpart = dictation.models.find((m) => m.provider === "openrouter" && m.model === "meta/muse-voice-transcribe-1.0");
      expect(primary).toBeDefined();
      expect(counterpart).toBeDefined();
      const entry = dictation.fallbackModels.find((m) => m.provider === "openrouter" && m.model === "meta/muse-voice-transcribe-1.0");
      expect(entry).toMatchObject({ sameModel: true });
      // Task-capable filter still holds: every fallback row is offered for
      // dictation, and the identical model sorts first.
      expect(dictation.fallbackModels[0]).toMatchObject({
        provider: "openrouter", model: "meta/muse-voice-transcribe-1.0", sameModel: true,
      });
      const offered = new Set(dictation.models.map((m) => `${m.provider}:${m.model}`));
      expect(dictation.fallbackModels.every((m) => offered.has(`${m.provider}:${m.model}`))).toBe(true);
      const saved = await handleSaveChoice(put({
        task: "dictation",
        primary: { provider: "meta", model: "muse-voice-transcribe-1.0" },
        backup: { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" },
      }), learner, options);
      expect(saved.status).toBe(200);
      const after = await handleGetSettings(learner, options).json() as AiSettingsView;
      expect(after.tasks.dictation.backup).toEqual({ provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" });
    } finally { temp.cleanup(); }
  });

  it("offers no model ID its provider has retired", async () => {
    const { SCREEN_MODELS } = await import("@/server/models/screen-providers");
    const retired = new Set(["deepseek:deepseek-chat", "deepseek:deepseek-reasoner"]);
    expect(SCREEN_MODELS.filter((m) => retired.has(`${m.provider}:${m.model}`))).toEqual([]);
  });

  it("the default custom transport hands back addresses in the shape Node asks for", async () => {
    vi.resetModules();
    let lookup: ((h: string, o: object, cb: (...a: unknown[]) => void) => void) | undefined;
    vi.doMock("node:https", () => ({
      request: (_u: unknown, opts: { lookup: typeof lookup }, cb: (r: unknown) => void) => {
        lookup = opts.lookup;
        const res = new EventEmitter() as EventEmitter & { statusCode: number };
        res.statusCode = 200;
        const req = new EventEmitter() as EventEmitter & { end: () => void };
        req.end = () => { cb(res); res.emit("data", Buffer.from('{"data":[{"id":"m1"}]}')); res.emit("end"); };
        return req;
      },
    }));
    const mod = await import("@/server/models/key-test");
    const out = await mod.testProviderKeyDetailed("custom", "sk-or-v1-" + "x".repeat(8), {
      address: "https://models.example.com/v1", resolver: async () => ["93.184.216.35"],
    });
    expect(out).toEqual({ ok: true, models: ["m1"] });
    const all = await new Promise<unknown>((res) => lookup!("models.example.com", { all: true }, (_e, a) => res(a)));
    expect(all).toEqual([{ address: "93.184.216.35", family: 4 }]);
    const one = await new Promise<unknown[]>((res) => lookup!("models.example.com", {}, (_e, a, f) => res([a, f])));
    expect(one).toEqual(["93.184.216.35", 4]);
    vi.doUnmock("node:https");
  });
});

describe("usage memory line", () => {
  const row = { provider: "groq", providerName: "Groq", costMicros: 1000, requests: 12, priceUnknown: false, unpricedRequests: 0 };

  it("shows the formatted count with the sentences unit next to requests", () => {
    const html = renderUsage({ month: "2026-11", rows: [row], answeredFromMemory: 1234 });
    const visible = visibleText(html);
    expect(visible).toContain("Answered from memory");
    expect(visible).toContain("12 requests");
    expect(visible).toContain("1,234 sentences");
    expect(html.indexOf("Answered from memory")).toBeGreaterThan(html.indexOf("Groq"));
    expect(visible).toMatch(/12 requests\s+Answered from memory\s+1,234 sentences/);
  });

  it("shows nothing for a legacy view without the field", () => {
    const html = renderUsage({ month: "2026-11", rows: [row] });
    expect(html).not.toContain("Answered from memory");
  });

  it("still shows the line in a memory-only month with no provider rows", () => {
    const html = renderUsage({ month: "2026-11", rows: [], answeredFromMemory: 1 });
    const visible = visibleText(html);
    expect(visible).toContain("Answered from memory");
    expect(visible).toContain("November 2026");
    expect(visible).toContain("0 requests");
    expect(visible).toContain("1 sentence");
    expect(visible).not.toContain("No usage this month yet");
  });

  it("shows zero sentences when the field is present and zero", () => {
    const html = renderUsage({ month: "2026-11", rows: [row], answeredFromMemory: 0 });
    expect(visibleText(html)).toContain("0 sentences");
  });
});
