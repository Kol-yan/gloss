import { describe, expect, it, vi } from "vitest";
import { createByokSession } from "@/server/auth/byok";
import { getConfig } from "@/server/config";
import { cleanDictationFinal } from "@/server/dictation/editing";
import { providerAccessForLearner } from "@/server/models/access";
import { saveProviderKey } from "@/server/models/key-store";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { GET, PUT } from "@/app/api/ai-settings/dictation-editing/route";
import { chatReply, db, fetchMock, installApp, login, session } from "./helpers/app";

installApp();

const settings = (values: unknown) => new Request("http://localhost:3000/api/ai-settings/dictation-editing", {
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(values),
});

describe("dictation editing settings", () => {
  it("saves custom instructions and their level together and clears them back to clean", async () => {
    const mine = login();
    const defaults = await (await GET()).json();
    expect(defaults).toMatchObject({
      enabled: true, instructions: "", model: null, level: "clean", keepHistory: true,
      fixedInstructions: {
        clean: expect.stringContaining("capitalization"),
        grammar: expect.stringContaining("Correct grammar mistakes"),
        rephrase: expect.stringContaining("reword awkward sentences"),
      },
    });
    expect(Object.keys(defaults.fixedInstructions)).toEqual(["clean", "grammar", "rephrase"]);
    expect((await PUT(settings({ level: "custom", instructions: "   " }))).status).toBe(400);
    expect((await PUT(settings({ level: "grammar", instructions: "Change the default." }))).status).toBe(400);
    expect(await (await GET()).json()).toEqual(defaults);
    const changed = await PUT(settings({
      enabled: false, instructions: "  Shorten the text.  ", model: null, level: "custom",
    }));
    expect(changed.status).toBe(200);
    const switched = await PUT(settings({ keepHistory: false }));
    expect(await switched.json()).toMatchObject({
      enabled: false, instructions: "Shorten the text.", level: "custom", keepHistory: false,
      fixedInstructions: defaults.fixedInstructions,
    });
    login();
    expect(await (await GET()).json()).toMatchObject({ enabled: true, instructions: "" });
    session.cookie = mine.sessionToken;
    expect((await PUT(settings({ enabled: true, instructions: "", model: null }))).status).toBe(200);
    expect(await (await GET()).json()).toMatchObject({
      enabled: true, instructions: "", model: null, level: "clean", keepHistory: false,
    });
    expect((await PUT(settings({ level: "grammar" }))).status).toBe(200);
    expect(await (await GET()).json()).toMatchObject({ level: "grammar", instructions: "", keepHistory: false });
  });

  it("reads an earlier prompt on a fixed level as custom and persists it with the next change", async () => {
    const { learner } = login();
    db().prepare("UPDATE learners SET dictation_editing_json = ? WHERE id = ?").run(
      JSON.stringify({ enabled: true, instructions: "Use bullet points.", model: null, level: "rephrase" }),
      learner.id,
    );
    expect(await (await GET()).json()).toMatchObject({ level: "custom", instructions: "Use bullet points." });
    expect(await (await PUT(settings({ keepHistory: false }))).json()).toMatchObject({
      level: "custom", instructions: "Use bullet points.", keepHistory: false,
    });
    expect(await (await PUT(settings({ level: "rephrase" }))).json()).toMatchObject({
      level: "rephrase", instructions: "", keepHistory: false,
    });
  });

  it("requires authentication and rejects oversized instructions and unexpected fields", async () => {
    expect((await GET()).status).toBe(401);
    expect((await PUT(settings({ enabled: false, instructions: "", model: null }))).status).toBe(401);
    login();
    expect((await PUT(settings({ enabled: true, instructions: "x".repeat(2001), model: null }))).status).toBe(400);
    expect((await PUT(settings({ enabled: true, instructions: "", model: null, extra: true }))).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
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
    expect((await PUT(settings({ enabled: true, level: "custom", instructions, model }))).status).toBe(200);
    expect(await (await GET()).json()).toMatchObject({ enabled: true, level: "custom", instructions, model });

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
