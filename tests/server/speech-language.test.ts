import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { reserve } from "@/server/budget";
import { transcribeWithAccess } from "@/server/budget/model-call";
import { sendProviderRequest } from "@/server/budget/provider-request";
import { loadConfig } from "@/server/config";
import { providerAccessForLearner } from "@/server/models/access";
import { MODEL_CATALOG } from "@/server/models/catalog";
import { speechLanguageNote } from "@/server/models/speech-languages";
import { buildSettingsView, saveTaskChoice } from "@/server/models/screen";
import { saveCheckLanguages } from "@/server/proofread/check-languages";
import { CHECK_LANGUAGES } from "@/shared/writing/check-languages";
import { saveProviderKey } from "@/server/models/key-store";
import type { SpeechPurpose } from "@/server/models/meta-asr";
import { mockProviderFetch } from "@/server/models/mock-provider";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { createBudgetedModelFixture, makeTestWav } from "./helpers/budgeted-model-call";
import { createTempDb } from "./helpers/db";

const SECRET = Buffer.alloc(32, 7);
const config = loadConfig({ META_API_KEY: "meta-test-key", META_BASE_URL: "https://api.meta.ai/v1" });
const keyFor = (provider: string) => provider === "openrouter"
  ? ["sk", "or", "v1", "speech", "test", "0123456789"].join("-") : `${provider}-speech-credential-12345`;

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

type Choice = { provider: string; model: string };

/** Every field a request carries beside the sound, as one text. */
async function fieldsOf(init: RequestInit): Promise<string> {
  if (typeof init.body === "string") return init.body.replace(/"data":"[^"]*"/, "");
  const parts: string[] = [JSON.stringify([...new Headers(init.headers)])];
  if (init.body instanceof FormData) {
    for (const [name, value] of init.body.entries()) {
      parts.push(name, typeof value === "string" ? value : value.type === "application/json" ? await value.text() : "");
    }
  }
  return parts.join("\n");
}

async function sent(purpose: SpeechPurpose, primary: Choice, fallback?: Choice): Promise<string[]> {
  const temp = createTempDb();
  try {
    const now = new Date();
    const learner = createByokSession({ db: temp.db, now }).learner;
    for (const provider of new Set([primary.provider, ...(fallback ? [fallback.provider] : [])])) {
      saveProviderKey(learner.id, provider, keyFor(provider), {}, { db: temp.db, now, secret: SECRET });
    }
    const preferences = defaultModelPreferences();
    preferences.tasks.dictation = { primary, ...(fallback ? { fallback } : {}) };
    saveModelPreferences(learner.id, preferences, { db: temp.db, now });
    const requests: Promise<string>[] = [];
    let first = Boolean(fallback);
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, init: RequestInit) => {
      if (init.method === "POST") requests.push(fieldsOf(init));
      if (first) { first = false; throw new TypeError("network down"); }
      return mockProviderFetch(String(url), init);
    }));
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const reservation = reserve({ learnerId: learner.id, kind: "asrSeconds", role: purpose === "practice" ? "practice_speech" : "dictation_asr",
      requestId: crypto.randomUUID(), units: 1, maxCostMicros: 0 }, { db: temp.db, now, config });
    await transcribeWithAccess({ model: "unused", audio: makeTestWav(1), purpose },
      providerAccessForLearner(learner, { db: temp.db, secret: SECRET }), config, { reservation, db: temp.db, now });
    return await Promise.all(requests);
  } finally {
    temp.cleanup();
  }
}

const NAMES_A_LANGUAGE = /language|english|"en"|\ben\b/i;
const OPENROUTER = { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" };
const META = { provider: "meta", model: "muse-voice-transcribe-1.0" };

describe("the language of a recording", () => {
  const recorded = MODEL_CATALOG.filter((model) => model.features.includes("after-stop"))
    .map(({ provider, model }) => ({ provider, model }));

  it.each(recorded)("is never named when dictating with $provider $model", async (choice) => {
    const requests = await sent("dictation", choice);
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) expect(request).not.toMatch(NAMES_A_LANGUAGE);
  });

  it("is English in practice with the two providers that are told", async () => {
    expect((await sent("practice", OPENROUTER))[0]).toContain('"language":"en"');
    expect((await sent("practice", META)).join()).toContain('"languageBias":["English"]');
  });

  it.each([[OPENROUTER, META], [META, OPENROUTER]])("follows the purpose to the fallback", async (primary, fallback) => {
    const dictated = await sent("dictation", primary, fallback);
    expect(dictated).toHaveLength(2);
    for (const request of dictated) expect(request).not.toMatch(NAMES_A_LANGUAGE);
    const practiced = await sent("practice", primary, fallback);
    expect(practiced).toHaveLength(2);
    for (const request of practiced) expect(request).toMatch(/"language":"en"|"languageBias":\["English"\]/);
  });
});

describe("live speech", () => {
  // Every field of a live session is written out in these four files.
  it.each(["elevenlabs", "meta", "soniox", "vercel"])("opens a session with %s without naming a language", (provider) => {
    const source = readFileSync(`src/server/models/${provider}-realtime-asr.ts`, "utf8").replace(/^\s*\/\/.*$/gm, "");
    expect(source).not.toMatch(/language|locale/i);
  });
});

describe("the check before a recording leaves", () => {
  function metaForm(extra: object) {
    const form = new FormData();
    form.append("request", new Blob([JSON.stringify({ mode: "PUSH_TO_TALK", model: META.model, audioEncoding: "WAV", ...extra })],
      { type: "application/json" }));
    form.append("audio", new Blob([makeTestWav().buffer as ArrayBuffer], { type: "audio/wav" }), "audio.wav");
    return form;
  }

  const ENGLISH = { languageBias: ["English"] };
  const refused: Array<[SpeechPurpose, object, string]> = [
    ["dictation", ENGLISH, "a dictation that names English"],
    ["dictation", { languageBias: [] }, "a dictation with an empty list"],
    ["practice", {}, "practice without English"],
    ["practice", { languageBias: ["English", "Russian"] }, "practice with one more language"],
  ];
  it.each(refused)("stops %s: %o (%s)", async (...[purpose, extra]) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const fixture = createBudgetedModelFixture({ model: META.model, audio: makeTestWav(), purpose }, config);
    try {
      await expect(fixture.run(() => sendProviderRequest("https://api.meta.ai/v1/asr/transcribe", {
        method: "POST", redirect: "error", headers: { Authorization: "Bearer meta-test-key", Accept: "application/json" },
        body: metaForm(extra),
      }, { timeoutMs: 1000, config }))).rejects.toMatchObject({ name: "ProviderRequestBlockedError" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fixture.cleanup();
    }
  });
});

describe("the note beside a speech model", () => {
  it("has a source and a date for every dictation model and for no other", () => {
    const known = CHECK_LANGUAGES.map(({ code }) => code);
    for (const model of MODEL_CATALOG) {
      expect(Boolean(model.languages), model.model).toBe(model.tasks.includes("Dictation"));
      if (!model.languages) continue;
      expect(model.languages.page).toMatch(/^https:\/\//);
      expect(model.languages.checkedAt).toMatch(/^202\d-\d\d-\d\d$/);
      // A list always has English: practice and the first dictation need it.
      if (model.languages.listed) {
        expect(model.languages.listed).toContain("en");
        expect(known).toEqual(expect.arrayContaining([...model.languages.listed]));
      }
    }
  });

  it("comes with Russian, goes with it, and never takes the choice away", () => {
    const temp = createTempDb();
    try {
      const learner = createByokSession({ db: temp.db }).learner;
      for (const provider of ["openrouter", "meta", "groq", "soniox"]) {
        saveProviderKey(learner.id, provider, keyFor(provider), {}, { db: temp.db, secret: SECRET });
      }
      const options = { db: temp.db, secret: SECRET };
      const notes = () => {
        const { dictation } = buildSettingsView(learner.id, options).tasks;
        const of = (rows: typeof dictation.models) => Object.fromEntries(rows.flatMap((row) =>
          row.languageNote ? [[`${row.provider}|${row.model}`, row.languageNote.about]] : []));
        return { main: of(dictation.models), fallback: of(dictation.fallbackModels) };
      };
      const choose = () => saveTaskChoice(learner.id, "dictation", OPENROUTER, { provider: "soniox", model: "stt-async-v6" }, options);

      choose();
      expect(notes()).toEqual({ main: {}, fallback: {} });

      saveCheckLanguages(learner.id, ["en", "ru"], temp.db);
      const meta = "Meta doesn\u2019t list Russian for this model. It may still work.";
      const groq = "Groq doesn\u2019t say which languages this model supports.";
      expect(notes().main).toEqual({
        "openrouter|meta/muse-voice-transcribe-1.0": meta, "meta|muse-voice-transcribe-1.0": meta,
        "groq|whisper-large-v3-turbo": groq, "groq|whisper-large-v3": groq,
      });
      expect(Object.keys(notes().fallback)).toEqual(expect.arrayContaining(["groq|whisper-large-v3"]));
      choose();
      saveTaskChoice(learner.id, "dictation", META, { provider: "groq", model: "whisper-large-v3" }, options);
      expect(buildSettingsView(learner.id, options).tasks.dictation.selected).toEqual(META);
      for (const task of ["writing", "practice"] as const) {
        expect(buildSettingsView(learner.id, options).tasks[task].models.some((row) => row.languageNote)).toBe(false);
      }

      saveCheckLanguages(learner.id, ["en", "fr"], temp.db);
      expect(Object.values(notes().main)).toEqual([groq, groq]);
      saveCheckLanguages(learner.id, ["en"], temp.db);
      expect(notes()).toEqual({ main: {}, fallback: {} });
    } finally {
      temp.cleanup();
    }
  });

  it("names every missing language in one sentence", () => {
    const stated = { says: "Example", listed: ["en"] as const, page: "https://example.com", checkedAt: "2026-12-29" };
    expect(speechLanguageNote(stated, ["en", "fr", "ru"])).toEqual({
      label: "2 languages not listed", about: "Example doesn\u2019t list French or Russian for this model. It may still work.",
    });
  });
});
