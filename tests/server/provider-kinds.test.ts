import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { providerKinds as shownKinds } from "@/shared/ai-settings";
import { createByokSession } from "@/server/auth/byok";
import {
  isRetiredFor, getModelDescriptor, MAX_RECOMMENDED, MODEL_CATALOG, PROVIDER_CATALOG, providerKinds, RECOMMENDED_MODELS, speechAddress,
  type RecommendedTask,
} from "@/server/models/catalog";
import { saveProviderKey } from "@/server/models/key-store";
import { mockProviderFetch } from "@/server/models/mock-provider";
import { clearProviderModelCache, discoverProviderModels, filterDiscoveredForTask } from "@/server/models/provider-model-list";
import { buildSettingsView, saveTaskChoice } from "@/server/models/screen";
import { handleCheckModel, handleTestKey } from "@/server/models/screen-handlers";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { reserve } from "@/server/budget";
import { sendProviderRequest, withBudgetedCall } from "@/server/budget/provider-request";
import { getConfig } from "@/server/config";
import { readFileSync } from "node:fs";
import { db, fetchMock, installApp, makeWav } from "./helpers/app";

installApp();

const keyFor = (provider: string) => provider === "openrouter" ? `sk-or-v1-${"b".repeat(64)}` : `${provider}-kinds-credential-123456789`;

function learnerWith(...providers: string[]) {
  const { learner } = createByokSession({ db: db() });
  for (const provider of providers) saveProviderKey(learner.id, provider, keyFor(provider));
  return learner;
}

beforeEach(() => {
  delete process.env.GLOSSY_MODEL_MOCK;
  clearProviderModelCache();
  fetchMock.mockImplementation((url: unknown, init?: RequestInit) => mockProviderFetch(String(url), init));
});

/** Sends one real request of the kind through gloss's own route. */
async function works(provider: string, task: "dictation" | "writing"): Promise<boolean> {
  const learner = learnerWith(provider);
  const model = MODEL_CATALOG.find((item) => item.provider === provider &&
    (task === "dictation" ? item.features.includes("after-stop") : item.tasks.includes("Writing")))?.model ?? "some-model";
  const preferences = defaultModelPreferences();
  preferences.tasks[task] = { primary: { provider, model } };
  saveModelPreferences(learner.id, preferences, { db: db() });
  fetchMock.mockClear();
  const response = await handleCheckModel(new Request("http://localhost", {
    method: "POST", body: JSON.stringify({ task, provider, model }), headers: { "content-type": "application/json" },
  }), learner);
  const { ok } = await response.json() as { ok: boolean };
  expect(fetchMock.mock.calls.length > 0, `${provider} ${task} request`).toBe(ok);
  return ok;
}

describe("what a provider serves", () => {
  it.each(PROVIDER_CATALOG.map((item) => item.id))("shows for %s exactly what gloss can do with it", async (provider) => {
    const view = buildSettingsView(learnerWith().id).providers.find((item) => item.id === provider)!;
    const shown = shownKinds(view);
    expect(shown.includes("Text"), "text").toBe(await works(provider, "writing"));
    expect(shown.includes("Dictation"), "dictation").toBe(await works(provider, "dictation"));
    // Mac apps released earlier read the same facts from two older fields.
    expect(view.serves).toBe(shown.join(" \u00b7 "));
    expect(view.group).toBe(shown[0]);
  });

  it("serves what the plan of each provider says", () => {
    const both = ["gemini-compatible", "groq", "meta", "mistral", "openai", "openrouter", "vercel"];
    const kinds = Object.fromEntries(PROVIDER_CATALOG.map((item) => [item.id, providerKinds(item.id).join("+")]));
    expect(kinds).toEqual({
      ...Object.fromEntries(both.map((id) => [id, "Text+Dictation"])),
      soniox: "Dictation", elevenlabs: "Dictation", cerebras: "Text", deepseek: "Text",
    });
    expect(providerKinds("custom")).toEqual(["Text"]);
    expect(providerKinds("local")).toEqual(["Text"]);
  });

  it("has a model to offer for each kind, and no model for a kind it does not serve", () => {
    for (const provider of PROVIDER_CATALOG) {
      const tasks = new Set(MODEL_CATALOG.filter((model) => model.provider === provider.id).flatMap((model) => model.tasks));
      expect(tasks.has("Dictation"), provider.id).toBe(Boolean(provider.speech));
      expect(tasks.has("Writing"), provider.id).toBe(Boolean(provider.chat));
      for (const facts of [provider.speech, provider.chat]) if (facts) {
        expect(facts.sourceUrl).toMatch(/^https:\/\//);
        expect(facts.checkedAt).toMatch(/^2026-\d\d-\d\d$/);
      }
    }
  });

  it("does not let a model name change the address of a recording", () => {
    expect(speechAddress("gemini-compatible", "gemini-transcribe-1"))
      .toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent");
    for (const name of ["../files", "a/b", "x:streamGenerateContent", "x?key=1", "", ".."]) {
      expect(speechAddress("gemini-compatible", name), name).toBeNull();
    }
    expect(speechAddress("cerebras", "whisper")).toBeNull();
  });
});

describe("requests with a recording", () => {
  const audio = Buffer.from(makeWav({ seconds: 1 }));
  const wav = (extra: Record<string, string> = {}, model = "gpt-transcribe") => {
    const form = new FormData();
    form.append("file", new Blob([audio], { type: "audio/wav" }), "audio.wav");
    form.append("model", model);
    for (const [name, value] of Object.entries(extra)) form.append(name, value);
    return form;
  };
  const google = (part: unknown, extra: object = {}) => JSON.stringify({ contents: [{ parts: [part] }], ...extra });
  const sound = { inlineData: { mimeType: "audio/wav", data: audio.toString("base64") } };
  const GOOGLE = "https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent";
  const OPENAI = "https://api.openai.com/v1/audio/transcriptions";
  const bearer = { Authorization: `Bearer ${keyFor("openai")}`, Accept: "application/json" };
  const googleKey = { "x-goog-api-key": keyFor("gemini-compatible"), "Content-Type": "application/json" };

  async function send(provider: string, url: string, headers: Record<string, string>, body: BodyInit): Promise<unknown> {
    const learner = learnerWith(provider);
    const config = getConfig();
    const now = new Date();
    const reservation = reserve({ learnerId: learner.id, kind: "asrSeconds", role: "dictation_asr",
      requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: db(), now, config });
    fetchMock.mockClear();
    return withBudgetedCall(reservation.id, { db: db(), now, config, reservation, providerCall: {
      provider, operation: "asr", model: provider === "openai" ? "gpt-transcribe" : "gemini-transcribe-1",
      apiKey: keyFor(provider), price: { kind: "asr", usdPerMinute: 0 }, priceKnown: false,
    } }, () => sendProviderRequest(url, { method: "POST", redirect: "error", headers, body }, { timeoutMs: 1000, config }));
  }

  it("leave in the documented shape", async () => {
    await send("openai", OPENAI, bearer, wav());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await send("gemini-compatible", GOOGLE, googleKey, google(sound));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["another address", "openai", "https://api.openai.com/v1/audio/translations", bearer, () => wav()],
    ["another model", "openai", OPENAI, bearer, () => wav({}, "whisper-1")],
    ["words beside the recording", "openai", OPENAI, bearer, () => wav({ prompt: "private" })],
    ["another key", "openai", OPENAI, { ...bearer, Authorization: "Bearer other" }, () => wav()],
    ["another Google model", "gemini-compatible", GOOGLE.replace("transcribe-1", "4-carbon"), googleKey, () => google(sound)],
    ["the key in the address", "gemini-compatible", `${GOOGLE}?key=x`, googleKey, () => google(sound)],
    ["another Google key", "gemini-compatible", GOOGLE, { ...googleKey, "x-goog-api-key": "other" }, () => google(sound)],
    ["a prompt for Google", "gemini-compatible", GOOGLE, googleKey, () => google({ ...sound, text: "private" })],
    ["settings gloss did not check", "gemini-compatible", GOOGLE, googleKey, () => google(sound, { tools: [] })],
    ["something else than sound", "gemini-compatible", GOOGLE, googleKey, () => google({ inlineData: { mimeType: "audio/wav", data: "AAAA" } })],
  ])("never leave with %s", async (_what, provider, url, headers, body) => {
    await expect(send(provider, url, headers, body())).rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("the table in docs/models.md", () => {
  it("says the same as the catalog", () => {
    const rows = readFileSync("docs/models.md", "utf8").split("| Provider | Text | Dictation |")[1]!.split("\n\n")[0]!
      .split("\n").slice(2).map((row) => row.split("|").map((cell) => cell.trim()));
    const told = new Map(rows.flatMap(([, names, text, dictation]) => names!.split(", ").map((name) => [name, [text, dictation]] as const)));
    for (const provider of PROVIDER_CATALOG) {
      const [text, dictation] = told.get(provider.name)!;
      expect(text === "yes", provider.name).toBe(Boolean(provider.chat));
      expect(dictation !== "no", provider.name).toBe(Boolean(provider.speech));
    }
  });
});

describe("recommended models", () => {
  it("suggests one or two current models for each provider and task it serves", () => {
    for (const provider of PROVIDER_CATALOG) {
      const suggested = RECOMMENDED_MODELS[provider.id] ?? {};
      const tasks: RecommendedTask[] = [...(provider.speech ? ["Dictation" as const] : []),
        ...(provider.chat ? ["Writing", "Practice", "Answers"] as const : [])];
      expect(Object.keys(suggested).sort(), provider.id).toEqual([...tasks].sort());
      for (const task of tasks) {
        const models = suggested[task]!;
        expect(models.length).toBeGreaterThan(0);
        expect(models.length).toBeLessThanOrEqual(MAX_RECOMMENDED);
        const catalogTask = task === "Answers" ? "Practice" : task;
        for (const model of models) {
          expect(getModelDescriptor(provider.id, model)?.tasks, `${provider.id}:${model}`).toContain(catalogTask);
          expect(isRetiredFor(provider.id, model, catalogTask)).toBe(false);
        }
      }
    }
  });

  it("puts Ember before GPT-OSS 120B for writing, and tells the screen the place of each", () => {
    const { tasks } = buildSettingsView(learnerWith("vercel", "groq").id);
    const places = (task: "writing" | "answers" | "dictation", provider: string) => tasks[task]!.models
      .filter((model) => model.provider === provider && model.recommendedPlace)
      .sort((a, b) => a.recommendedPlace! - b.recommendedPlace!).map((model) => model.model);
    expect(places("writing", "vercel")).toEqual(["meta/muse-ember-1.1", "openai/gpt-oss-120b"]);
    expect(places("answers", "groq")).toEqual(["openai/gpt-oss-120b"]);
    expect(places("dictation", "groq")).toEqual(["whisper-large-v3-turbo", "whisper-large-v3"]);
  });
});

describe("a key that is already saved", () => {
  it("gives the new half of its provider without being entered again", () => {
    const learner = learnerWith("vercel", "openai", "mistral", "gemini-compatible");
    const { tasks } = buildSettingsView(learner.id);
    expect(tasks.writing.models.some((model) => model.provider === "vercel")).toBe(true);
    for (const provider of ["openai", "mistral", "gemini-compatible"]) {
      const model = tasks.dictation.models.find((item) => item.provider === provider)!;
      expect(model.mode).toBe("After you stop");
      saveTaskChoice(learner.id, "dictation", { provider, model: model.model }, null);
      expect(buildSettingsView(learner.id).tasks.dictation.selected).toEqual({ provider, model: model.model });
    }
  });

  it("tests a two-sided key with one short request", async () => {
    for (const provider of ["vercel", "openai", "mistral", "gemini-compatible"]) {
      const learner = learnerWith(provider);
      fetchMock.mockClear();
      expect(await (await handleTestKey(learner, provider)).json()).toMatchObject({ ok: true });
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST"), provider).toHaveLength(1);
    }
  });
});

// Shaped like each provider's own answer; names from the pages in the catalog.
const LISTS: Readonly<Record<string, { body: unknown; text: string[]; speech: string[] }>> = {
  vercel: {
    body: { data: [
      { id: "meta/muse-ember-1.1", type: "language" }, { id: "openai/gpt-transcribe", type: "transcription", tags: ["websocket-transcription"] },
      { id: "microsoft/mai-transcribe-2.5", type: "transcription" }, { id: "microsoft/mai-transcribe-2-streaming", type: "transcription" },
      { id: "assemblyai/stt-3.7-realtime", type: "transcription" }, { id: "deepgram/flux-general-en", type: "transcription" },
      { id: "google/gemini-transcribe-live-1", type: "transcription" }, { id: "openai/gpt-live-1", type: "realtime" },
      { id: "elevenlabs/eleven-v3", type: "speech" }, { id: "openai/text-embedding-3-small", type: "embedding" },
    ] },
    text: ["meta/muse-ember-1.1"],
    speech: ["microsoft/mai-transcribe-2-streaming", "microsoft/mai-transcribe-2.5", "openai/gpt-transcribe"],
  },
  openai: {
    body: { data: ["gpt-6-luna", "gpt-oss-120b", "gpt-transcribe", "whisper-1", "gpt-4o-transcribe", "gpt-4o-transcribe-diarize", "gpt-live-transcribe",
      "gpt-realtime-whisper", "gpt-audio-1.5", "gpt-4o-mini-tts", "tts-1", "gpt-live-1.2", "gpt-image-2.6-flare",
      "chatgpt-image-latest", "omni-moderation-latest", "text-embedding-3-small"].map((id) => ({ id })) },
    text: ["gpt-6-luna", "gpt-oss-120b"], speech: ["gpt-transcribe"],
  },
  groq: {
    body: { data: ["openai/gpt-oss-120b", "whisper-large-v3", "whisper-large-v3-turbo"].map((id) => ({ id })) },
    text: ["openai/gpt-oss-120b"], speech: ["whisper-large-v3", "whisper-large-v3-turbo"],
  },
  meta: {
    body: { data: ["muse-ember-1.1", "muse-voice-transcribe-1.0", "muse-realtime-voice-1.0"].map((id) => ({ id })) },
    text: ["muse-ember-1.1"], speech: ["muse-voice-transcribe-1.0"],
  },
  mistral: {
    body: { data: [
      { id: "mistral-small-latest", capabilities: { completion_chat: true, audio_transcription: false } },
      { id: "voxtral-mini-transcribe-3-1", capabilities: { completion_chat: false, audio_transcription: true },
        audio_transcription_capabilities: { modes: ["offline"] } },
      { id: "voxtral-mini-transcribe-realtime-3-1", capabilities: { completion_chat: false, audio_transcription: true },
        audio_transcription_capabilities: { modes: ["realtime"] } },
      { id: "voxtral-mini-tts-3-1", capabilities: { completion_chat: false } },
    ] },
    text: ["mistral-small-latest"], speech: ["voxtral-mini-transcribe-3-1"],
  },
  "gemini-compatible": {
    body: { models: [...["gemini-4-hydrogen", "gemini-transcribe-1", "gemini-3.5-transcribe", "gemini-3.5-transcribe-live", "gemini-3.8-flash-tts",
      "gemini-3.1-flash-image", "gemini-nano-banana-3", "gemini-robotics-er-2-preview"]
      .map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] })),
    { name: "models/gemini-4-live", supportedGenerationMethods: ["bidiGenerateContent"] }] },
    text: ["gemini-4-hydrogen"], speech: ["gemini-3.5-transcribe", "gemini-transcribe-1"],
  },
  openrouter: {
    body: { data: [
      { id: "meta/muse-ember-1.1", architecture: { output_modalities: ["text"] } },
      { id: "openai/gpt-transcribe", architecture: { output_modalities: ["transcription"] } },
      { id: "meta/muse-ember-1.1:batch", architecture: { output_modalities: ["text"] }, endpoints: ["/api/v1/batches"] },
      { id: "mistralai/voxtral-mini-transcribe-3-1:batch", architecture: { output_modalities: ["transcription"] }, endpoints: ["/api/v1/batches"] },
    ] },
    text: ["meta/muse-ember-1.1"], speech: ["openai/gpt-transcribe"],
  },
};

describe("model lists", () => {
  it.each(Object.entries(LISTS))("sorts the list of %s by kind", async (provider, { body, text, speech }) => {
    const found = await discoverProviderModels(provider, keyFor(provider), { fetcher: async () => Response.json(body) });
    const ids = (task: "Writing" | "Dictation") => filterDiscoveredForTask(found, task).map((item) => item.id).sort();
    expect(ids("Writing")).toEqual(text);
    expect(ids("Dictation")).toEqual(speech);
  });

  it("covers every provider that serves both kinds", () => {
    expect(Object.keys(LISTS).sort())
      .toEqual(PROVIDER_CATALOG.filter((item) => item.chat && item.speech).map((item) => item.id).sort());
  });
});
