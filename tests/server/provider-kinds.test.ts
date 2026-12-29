import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { providerKinds as shownKinds } from "@/shared/ai-settings";
import { CHECK_LANGUAGES } from "@/shared/writing/check-languages";
import { createByokSession } from "@/server/auth/byok";
import {
  getModelScreenInfo, isRetiredFor, getModelDescriptor, MAX_RECOMMENDED, MODEL_CATALOG, PROVIDER_CATALOG, providerKinds, RECOMMENDED_MODELS, speechAddress,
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

describe("docs/providers.md", () => {
  const page = readFileSync("docs/providers.md", "utf8");
  const table = (head: string) => page.split(head)[1]!.split("\n\n")[0]!.split("\n").slice(2)
    .map((row) => row.split("|").slice(1, -1).map((cell) => cell.trim()));
  const providers = new Map(table("| Provider | Text | Dictation | Free | Your data |").map((row) => [row[0]!, row]));

  it("says for every provider what the catalog says", () => {
    expect(providers.size).toBe(PROVIDER_CATALOG.length + 1);
    for (const provider of PROVIDER_CATALOG) {
      const [, text, dictation, free, data] = providers.get(provider.name)!;
      const modes = new Set(MODEL_CATALOG.filter((model) => model.provider === provider.id).flatMap((model) => model.features));
      expect(text, provider.name).toBe(provider.chat ? "Yes" : "No");
      expect(dictation, provider.name).toBe(!provider.speech ? "No" : modes.has("live") ? "Live and after you stop" : "After you stop");
      expect(free, provider.name).not.toBe("");
      expect(data, provider.name).toContain(`(https://${provider.screen.data.page})`);
      // Both name training, or neither does, and both name the same number of days.
      const said = provider.screen.data.text;
      expect(/ 30 days/.test(data!), provider.name).toBe(/ 30 days/.test(said));
      if (/train/.test(said)) expect(data, provider.name).toMatch(/train/);
    }
  });

  it("was checked on the day the catalog names", () => {
    const day = /checked on (\w+ \d+, \d{4})/.exec(page)![1]!;
    const checked = new Date(`${day} UTC`).toISOString().slice(0, 10);
    for (const provider of PROVIDER_CATALOG) expect(provider.screen.data.checkedAt, provider.id).toBe(checked);
    for (const model of MODEL_CATALOG) if (model.languages) expect(model.languages.checkedAt, model.model).toBe(checked);
  });

  it("tells the languages of every speech model as the catalog does", () => {
    const rows = table("| Speech model | What the provider says about these seven languages |");
    const told = new Map(rows.flatMap(([names, says]) => names!.split(", ").map((name) => [name, says!] as const)));
    const speech = MODEL_CATALOG.filter((model) => model.languages);
    expect([...told.keys()].sort()).toEqual([...new Set(speech.map((model) => getModelScreenInfo(model.provider, model.model).name))].sort());
    for (const model of speech) {
      const says = told.get(getModelScreenInfo(model.provider, model.model).name)!;
      const { listed, page: source } = model.languages!;
      expect(says, model.model).toContain(`(${source})`);
      expect(says.startsWith(!listed ? "[No list]" : listed.length === 7 ? "[Lists all seven]" : "[Lists six]"), model.model).toBe(true);
      const missing = listed ? CHECK_LANGUAGES.filter(({ code }) => !listed.includes(code)) : [];
      for (const { label } of missing) expect(says).toContain(`${label} isn't listed`);
    }
  });

  it("is the only page with the limits and prices, and its links lead somewhere", () => {
    const readme = readFileSync("README.md", "utf8");
    const models = readFileSync("docs/models.md", "utf8");
    expect(readme).toContain("(docs/providers.md)");
    expect(models).toContain("(providers.md)");
    for (const other of [readme, models]) expect(other).not.toMatch(/[$\u20ac]\d|per 10,000|requests a day|What gloss can do with each key/);
    const headings = [...models.matchAll(/^#+ (.+)$/gm)].map((match) => match[1]!.toLowerCase().replace(/[^a-z0-9 -]/g, "").replaceAll(" ", "-"));
    for (const [, anchor] of page.matchAll(/\(models\.md#([\w-]+)\)/g)) expect(headings).toContain(anchor);
    for (const [, link] of page.matchAll(/\]\(([^)]+)\)/g)) expect(link).toMatch(/^(https:\/\/|models\.md)/);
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
      { id: "meta/muse-ember-1.1", type: "language" }, { id: "meta/llama-guard-4", type: "language" }, { id: "openai/gpt-transcribe", type: "transcription", tags: ["websocket-transcription"] },
      { id: "microsoft/mai-transcribe-2.5", type: "transcription" }, { id: "microsoft/mai-transcribe-2-streaming", type: "transcription" },
      { id: "assemblyai/stt-3.7-realtime", type: "transcription" }, { id: "deepgram/flux-general-en", type: "transcription" },
      { id: "google/gemini-transcribe-live-1", type: "transcription" }, { id: "openai/gpt-live-1", type: "realtime" },
      { id: "elevenlabs/eleven-v3", type: "speech" }, { id: "openai/text-embedding-3-small", type: "embedding" },
    ] },
    text: ["meta/muse-ember-1.1"],
    speech: ["microsoft/mai-transcribe-2-streaming", "microsoft/mai-transcribe-2.5", "openai/gpt-transcribe"],
  },
  openai: {
    body: { data: ["gpt-6-luna", "gpt-6-luna-decisions", "gpt-oss-120b", "gpt-transcribe", "whisper-1", "gpt-4o-transcribe", "gpt-4o-transcribe-diarize", "gpt-live-transcribe",
      "gpt-realtime-whisper", "gpt-audio-1.5", "gpt-4o-mini-tts", "tts-1", "gpt-live-1.2", "gpt-image-2.6-flare",
      "chatgpt-image-latest", "omni-moderation-latest", "text-embedding-3-small"].map((id) => ({ id })) },
    text: ["gpt-6-luna", "gpt-oss-120b"], speech: ["gpt-transcribe"],
  },
  groq: {
    body: { data: ["openai/gpt-oss-120b", "whisper-large-v3", "whisper-large-v3-turbo",
      "meta-llama/llama-prompt-guard-2-86m", "openai/gpt-oss-safeguard-20b", "canopylabs/orpheus-v1-english"].map((id) => ({ id })) },
    text: ["openai/gpt-oss-120b"], speech: ["whisper-large-v3", "whisper-large-v3-turbo"],
  },
  meta: {
    body: { data: ["muse-ember-1.1", "muse-voice-transcribe-1.0", "muse-realtime-voice-1.0", "muse-video-2.0"].map((id) => ({ id })) },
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
      { id: "meta-llama/llama-guard-4-12b", architecture: { output_modalities: ["text"] } },
      { id: "google/gemini-omni-1.2-flash", architecture: { output_modalities: ["text", "video"] } },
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
