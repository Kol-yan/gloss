import { describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { getConfig } from "@/server/config";
import { cleanDictationFinal } from "@/server/dictation/editing";
import { providerAccessForLearner } from "@/server/models/access";
import { rememberCheckResult } from "@/server/models/check-results";
import { removeProviderKey, saveProviderKey } from "@/server/models/key-store";
import { keyFingerprint } from "@/server/models/provider-model-list";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import type { DictationEditingResponse } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { GET, PUT } from "@/app/api/ai-settings/dictation-editing/route";
import { chatReply, db, fetchMock, installApp, login, session } from "./helpers/app";

installApp();

const settings = (values: unknown) => new Request("http://localhost:3000/api/ai-settings/dictation-editing", {
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(values),
});

const TEXT_KEY = `sk-or-v1-${"a".repeat(64)}`;
const MODE_IDS = ["clean", "grammar", "rephrase", "custom"] as const;
type ModeId = typeof MODE_IDS[number];
const readSettings = async () => await (await GET()).json() as DictationEditingResponse;
const modeFor = (value: DictationEditingResponse, id: ModeId) => value.modes.find((mode) => mode.id === id)!;
const storedPrompt = (learnerId: string, id: ModeId): string | undefined => {
  const value = db().prepare("SELECT instructions FROM dictation_editing_prompts WHERE learner_id = ? AND mode_id = ?")
    .get(learnerId, id)?.instructions;
  return typeof value === "string" ? value : undefined;
};

describe("dictation editing settings", () => {
  it("returns the last check for the effective editing model only to its learner", async () => {
    const { learner } = login();
    const fixtureKey = "groq-writing-test-credential";
    const inherited = { provider: "groq", model: "openai/gpt-oss-120b" };
    const dedicated = { provider: "groq", model: "openai/gpt-oss-20b" };
    const result = { ok: false, message: "The provider did not answer." };
    const preferences = defaultModelPreferences();
    preferences.tasks.writing.primary = inherited;
    saveModelPreferences(learner.id, preferences, { db: db() });
    saveProviderKey(learner.id, "groq", fixtureKey, {}, { db: db() });
    rememberCheckResult(learner.id, keyFingerprint(fixtureKey), inherited.provider, inherited.model, result);

    expect((await readSettings()).modelCheck).toEqual({ choice: inherited, result });
    await PUT(settings({ model: dedicated }));
    expect((await readSettings()).modelCheck).toBeUndefined();
    rememberCheckResult(learner.id, keyFingerprint(fixtureKey), dedicated.provider, dedicated.model, result);
    expect((await readSettings()).modelCheck).toEqual({ choice: dedicated, result });

    const other = login();
    saveProviderKey(other.learner.id, "groq", fixtureKey, {}, { db: db() });
    await PUT(settings({ model: dedicated }));
    expect((await readSettings()).modelCheck).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("follows the text model until the person sets the switch", async () => {
    const { learner, sessionToken } = createByokSession({ db: db() });
    session.cookie = sessionToken;
    saveProviderKey(learner.id, "soniox", "soniox-speech-test-key", {}, { db: db() });
    expect((await readSettings()).enabled, "speech only").toBe(false);
    // Other changes are not a choice about the switch.
    expect(await (await PUT(settings({ level: "grammar", keepHistory: false }))).json()).toMatchObject({ enabled: false, level: "grammar" });
    saveProviderKey(learner.id, "openrouter", TEXT_KEY, {}, { db: db() });
    expect(await readSettings(), "a text key").toMatchObject({ enabled: true, level: "grammar", keepHistory: false });
    removeProviderKey(learner.id, "openrouter", { db: db() });
    expect((await readSettings()).enabled, "the key is gone").toBe(false);
    // A model for editing alone is enough too, once its provider has a key.
    await PUT(settings({ model: { provider: "groq", model: "openai/gpt-oss-20b" } }));
    expect((await readSettings()).enabled).toBe(false);
    saveProviderKey(learner.id, "groq", "groq-writing-test-credential", {}, { db: db() });
    expect((await readSettings()).enabled).toBe(true);
  });

  it("never changes what the person chose", async () => {
    const { learner, sessionToken } = createByokSession({ db: db() });
    session.cookie = sessionToken;
    expect(await (await PUT(settings({ enabled: true }))).json(), "on without a model").toMatchObject({ enabled: true });
    await PUT(settings({ level: "grammar" }));
    expect((await readSettings()).enabled).toBe(true);
    await PUT(settings({ enabled: false }));
    saveProviderKey(learner.id, "openrouter", TEXT_KEY, {}, { db: db() });
    await PUT(settings({ level: "clean" }));
    expect((await readSettings()).enabled, "off with a model").toBe(false);
  });

  it("reads a row of an earlier version: on was the default, off was a choice", async () => {
    const { learner, sessionToken } = createByokSession({ db: db() });
    session.cookie = sessionToken;
    saveProviderKey(learner.id, "soniox", "soniox-speech-test-key", {}, { db: db() });
    const store = (enabled: boolean) => db().prepare("UPDATE learners SET dictation_editing_json = ? WHERE id = ?")
      .run(JSON.stringify({ enabled, model: null, level: "clean", keepHistory: true }), learner.id);
    store(true);
    expect((await readSettings()).enabled).toBe(false);
    saveProviderKey(learner.id, "openrouter", TEXT_KEY, {}, { db: db() });
    expect((await readSettings()).enabled).toBe(true);
    store(false);
    expect((await readSettings()).enabled).toBe(false);
    await PUT(settings({ level: "grammar" }));
    expect((await readSettings()).enabled).toBe(false);
  });

  it("returns the four modes and keeps partial setting updates independent", async () => {
    const { learner } = login();
    const initial = await readSettings();
    expect(initial).toMatchObject({ enabled: true, model: null, level: "clean", keepHistory: true });
    expect(Object.keys(initial).sort()).toEqual(["enabled", "keepHistory", "level", "model", "modes"]);
    expect(initial.modes.map(({ id }) => id)).toEqual(MODE_IDS);
    for (const mode of initial.modes) {
      expect(Object.keys(mode).sort()).toEqual(["changed", "defaultText", "id", "text"]);
      expect(mode.changed).toBe(false);
      expect(mode.id === "custom" ? mode.defaultText : Boolean(mode.defaultText)).toBe(mode.id === "custom" ? null : true);
      if (mode.id === "custom") expect(mode.text).toBe("");
    }

    const model = { provider: "groq", model: "openai/gpt-oss-20b" };
    expect((await PUT(settings({ enabled: false, model, keepHistory: false }))).status).toBe(200);
    expect(await readSettings()).toMatchObject({ enabled: false, model, level: "clean", keepHistory: false });
    expect((await PUT(settings({ prompt: { id: "grammar", text: "Prefer concise wording." } }))).status).toBe(200);
    expect(await readSettings()).toMatchObject({ enabled: false, model, level: "clean", keepHistory: false });
    expect(modeFor(await readSettings(), "grammar")).toMatchObject({
      text: "Prefer concise wording.", changed: true,
    });
    expect(storedPrompt(learner.id, "grammar")).toBe("Prefer concise wording.");
    expect(storedPrompt(learner.id, "clean")).toBeUndefined();

    expect((await PUT(settings({ level: "rephrase" }))).status).toBe(200);
    expect((await PUT(settings({ prompt: { id: "grammar", text: "Use short sentences." } }))).status).toBe(200);
    expect(await readSettings()).toMatchObject({ level: "rephrase", enabled: false, model, keepHistory: false });
    expect(modeFor(await readSettings(), "clean")).toEqual(modeFor(initial, "clean"));
    expect(modeFor(await readSettings(), "rephrase")).toEqual(modeFor(initial, "rephrase"));
    expect(modeFor(await readSettings(), "grammar").text).toBe("Use short sentences.");
  });

  it("stores all four prompts independently and removes blank or default text from SQLite", async () => {
    const { learner } = login();
    const defaults = await readSettings();
    for (const id of MODE_IDS) {
      const text = `Use the saved ${id} editing prompt.`;
      expect((await PUT(settings({ prompt: { id, text } }))).status).toBe(200);
      expect(storedPrompt(learner.id, id)).toBe(text);
      const current = await readSettings();
      expect(modeFor(current, id)).toMatchObject({ text, changed: true });
      for (const other of MODE_IDS.filter((candidate) => candidate !== id)) {
        expect(modeFor(current, other)).toEqual(modeFor(defaults, other));
      }

      expect((await PUT(settings({ prompt: { id, text: "  \t " } }))).status).toBe(200);
      expect(storedPrompt(learner.id, id)).toBeUndefined();
      expect(modeFor(await readSettings(), id)).toEqual(modeFor(defaults, id));

      const defaultText = modeFor(defaults, id).defaultText;
      if (defaultText !== null) {
        expect((await PUT(settings({ prompt: { id, text: "Use a temporary instruction." } }))).status).toBe(200);
        expect(storedPrompt(learner.id, id)).toBe("Use a temporary instruction.");
        expect((await PUT(settings({ prompt: { id, text: defaultText } }))).status).toBe(200);
        expect(storedPrompt(learner.id, id)).toBeUndefined();
        expect(modeFor(await readSettings(), id)).toEqual(modeFor(defaults, id));
      }
    }
  });

  it("isolates learner modes and preserves the selected mode", async () => {
    const mine = login();
    expect((await PUT(settings({
      level: "grammar", prompt: { id: "grammar", text: "Keep the original phrasing." },
    }))).status).toBe(200);

    const other = login();
    expect(await readSettings()).toMatchObject({ level: "clean" });
    expect(modeFor(await readSettings(), "grammar").changed).toBe(false);
    expect(storedPrompt(other.learner.id, "grammar")).toBeUndefined();
    expect((await PUT(settings({
      level: "rephrase", prompt: { id: "rephrase", text: "Prefer active voice." },
    }))).status).toBe(200);

    session.cookie = mine.sessionToken;
    expect(await readSettings()).toMatchObject({ level: "grammar" });
    expect(modeFor(await readSettings(), "grammar").text).toBe("Keep the original phrasing.");
    expect(modeFor(await readSettings(), "rephrase").changed).toBe(false);
    expect(storedPrompt(mine.learner.id, "rephrase")).toBeUndefined();
  });

  it("selects saved custom text, rejects clearing it in place, and clears atomically when switching", async () => {
    const { learner } = login();
    const initial = await readSettings();
    expect((await PUT(settings({ level: "custom" }))).status).toBe(400);
    expect(await readSettings()).toEqual(initial);
    expect(storedPrompt(learner.id, "custom")).toBeUndefined();

    expect((await PUT(settings({ prompt: { id: "custom", text: "Use compact paragraphs." } }))).status).toBe(200);
    expect((await PUT(settings({ level: "custom" }))).status).toBe(200);
    const selected = await readSettings();
    expect(selected.level).toBe("custom");
    expect(modeFor(selected, "custom")).toMatchObject({ text: "Use compact paragraphs.", changed: true, defaultText: null });

    expect((await PUT(settings({ prompt: { id: "custom", text: "   " } }))).status).toBe(400);
    expect(await readSettings()).toEqual(selected);
    expect(storedPrompt(learner.id, "custom")).toBe("Use compact paragraphs.");

    const switched = await PUT(settings({ level: "grammar", prompt: { id: "custom", text: "  " } }));
    expect(switched.status).toBe(200);
    expect(await readSettings()).toMatchObject({ level: "grammar" });
    expect(modeFor(await readSettings(), "custom")).toMatchObject({ text: "", changed: false, defaultText: null });
    expect(storedPrompt(learner.id, "custom")).toBeUndefined();

    const selectedInOnePut = await PUT(settings({
      level: "custom", prompt: { id: "custom", text: "Use one paragraph." },
    }));
    expect(selectedInOnePut.status).toBe(200);
    expect(await readSettings()).toMatchObject({ level: "custom" });
    expect(modeFor(await readSettings(), "custom").text).toBe("Use one paragraph.");
  });

  it("requires authentication and rejects oversized prompts and unexpected fields", async () => {
    expect((await GET()).status).toBe(401);
    expect((await PUT(settings({ enabled: false, prompt: { id: "custom", text: "" } }))).status).toBe(401);
    login();
    expect((await PUT(settings({ prompt: { id: "custom", text: "x".repeat(2001) } }))).status).toBe(400);
    expect((await PUT(settings({ instructions: "unexpected" }))).status).toBe(400);
    expect((await PUT(settings({ prompt: { id: "custom", text: "", extra: true } }))).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(MODE_IDS)("sends the selected %s prompt from settings to the model", async (id) => {
    const { learner } = login();
    const text = `Apply this saved ${id} editing prompt.`;
    const selected = await PUT(settings({ level: id, prompt: { id, text } }));
    expect(selected.status).toBe(200);
    expect(await readSettings()).toMatchObject({ level: id });
    expect(modeFor(await readSettings(), id)).toMatchObject({ text, changed: true });

    fetchMock.mockResolvedValueOnce(chatReply({ text: "We should leave before sunset." }));
    const result = await cleanDictationFinal(learner.id, "we should leave before sunset", {
      provider: "meta",
    }, { db: db(), now: new Date(), config: getConfig() });
    expect(result).toBe("We should leave before sunset.");
    expect(fetchMock).toHaveBeenCalledOnce();
    const payload = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(payload.messages[0].content).toContain(text);
  });

  it("preserves the original language by default and honors a saved translation prompt", async () => {
    const { learner } = login();
    const transcript = "\u043c\u0430\u0433\u0430\u0437\u0438\u043d \u043e\u0442\u043a\u0440\u043e\u0435\u0442\u0441\u044f \u0437\u0430\u0432\u0442\u0440\u0430";
    const translation = "The shop opens tomorrow.";
    fetchMock.mockResolvedValueOnce(chatReply({ text: translation }));
    expect(await cleanDictationFinal(learner.id, transcript, { provider: "meta" }, {
      db: db(), now: new Date(), config: getConfig(),
    })).toBeNull();
    const defaultMessages = JSON.parse(String(fetchMock.mock.calls[0][1].body)).messages;
    expect(defaultMessages[0].content).toContain("Keep the speaker's own wording");

    const text = "Translate the transcript into English.";
    expect((await PUT(settings({ prompt: { id: "clean", text } }))).status).toBe(200);
    fetchMock.mockResolvedValueOnce(chatReply({ text: translation }));
    expect(await cleanDictationFinal(learner.id, transcript, { provider: "meta" }, {
      db: db(), now: new Date(), config: getConfig(),
    })).toBe(translation);
    const changedMessages = JSON.parse(String(fetchMock.mock.calls[1][1].body)).messages;
    expect(changedMessages[0].content).toContain(text);

    expect((await PUT(settings({ prompt: { id: "clean", text: "  \t " } }))).status).toBe(200);
    expect(storedPrompt(learner.id, "clean")).toBeUndefined();
    fetchMock.mockResolvedValueOnce(chatReply({ text: translation }));
    expect(await cleanDictationFinal(learner.id, transcript, { provider: "meta" }, {
      db: db(), now: new Date(), config: getConfig(),
    })).toBeNull();
    const resetMessages = JSON.parse(String(fetchMock.mock.calls[2][1].body)).messages;
    expect(resetMessages[0].content).toContain("Keep the speaker's own wording");
    expect(resetMessages[0].content).not.toContain(text);
  });

  it("uses the dedicated model and still tries the saved Writing fallback", async () => {
    const byok = createByokSession({ db: db() });
    session.cookie = byok.sessionToken;
    saveProviderKey(byok.learner.id, "groq", "groq-writing-test-credential", {}, { db: db() });
    saveProviderKey(byok.learner.id, "openrouter", "sk-or-v1-" + "a".repeat(50), {}, { db: db() });
    const preferences = defaultModelPreferences();
    preferences.tasks.writing.primary = { provider: "openrouter", model: "meta/muse-spark-1.3" };
    preferences.tasks.writing.fallback = { provider: "openrouter", model: "openai/gpt-oss-120b" };
    saveModelPreferences(byok.learner.id, preferences, { db: db() });
    const model = { provider: "groq", model: "openai/gpt-oss-20b" };
    const instructions = "Use British punctuation.";
    expect((await PUT(settings({ enabled: true, level: "custom", prompt: { id: "custom", text: instructions }, model }))).status).toBe(200);
    expect(await readSettings()).toMatchObject({ enabled: true, level: "custom", model });
    expect(modeFor(await readSettings(), "custom").text).toBe(instructions);

    fetchMock.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    fetchMock.mockResolvedValueOnce(chatReply({ text: "Let us meet tomorrow at the library." }));
    const access = providerAccessForLearner(byok.learner, { db: db() });
    const result = await cleanDictationFinal(byok.learner.id, "let us meet tomorrow at the library", access, {
      db: db(), now: new Date(), config: getConfig(),
    });
    expect(result).toBe("Let us meet tomorrow at the library.");
    const payloads = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
    expect(payloads.map(({ model }) => model)).toEqual(["openai/gpt-oss-20b", "openai/gpt-oss-120b"]);
    expect(payloads[1].messages[0].content).toContain(instructions);
  });

  it("gives the Writing fallback only the time left from the primary", async () => {
    const { learner } = createByokSession({ db: db() });
    saveProviderKey(learner.id, "groq", "groq-writing-test-credential", {}, { db: db() });
    saveProviderKey(learner.id, "openrouter", "sk-or-v1-" + "a".repeat(50), {}, { db: db() });
    const preferences = defaultModelPreferences();
    preferences.tasks.writing.primary = { provider: "groq", model: "openai/gpt-oss-20b" };
    preferences.tasks.writing.fallback = { provider: "openrouter", model: "openai/gpt-oss-120b" };
    saveModelPreferences(learner.id, preferences, { db: db() });
    fetchMock.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return new Response("unavailable", { status: 503 });
    }).mockImplementationOnce((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const started = performance.now();
    const access = providerAccessForLearner(learner, { db: db() });
    expect(await cleanDictationFinal(learner.id, "we can meet at the library", access, {
      db: db(), now: new Date(), config: getConfig(),
    })).toBeNull();
    expect(performance.now() - started).toBeLessThan(3600);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1].signal.aborted).toBe(true);
    await vi.waitFor(() => {
      const row = db().prepare("SELECT status FROM usage_reservations WHERE learner_id = ? AND role = 'dictation_cleanup'")
        .get(learner.id);
      expect(row?.status).toBe("unknown");
    });
  }, 10_000);
});
