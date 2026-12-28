import { afterEach, describe, expect, it, vi } from "vitest";
import { readDictationHistory } from "@/server/dictation/history";
import { saveDictationEditing } from "@/server/dictation/settings";
import { forgetTexts } from "@/server/privacy/text-storage";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { POST as dictateRoute } from "@/app/api/speech/dictate/route";
import { GET as exportHistory } from "@/app/api/ai-settings/dictation-history/route";
import { chatReply, db, fetchMock, installApp, login, makeWav, seedExpression } from "./helpers/app";

installApp();
afterEach(() => vi.unstubAllEnvs());

async function dictate(seconds = 2) {
  const form = new FormData();
  form.set("audio", new Blob([Uint8Array.from(makeWav({ seconds }))], { type: "audio/wav" }), "voice.wav");
  const encoded = new Response(form);
  const bytes = await encoded.arrayBuffer();
  return dictateRoute(new Request("http://localhost:3000/api/speech/dictate", {
    method: "POST",
    headers: {
      "content-type": encoded.headers.get("content-type")!,
      "content-length": String(bytes.byteLength),
    },
    body: bytes,
  }));
}

describe("local dictation at the HTTP boundary", () => {
  it("records both versions while giving speaking credit only for the raw words", async () => {
    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
    const { learner } = login();
    seedExpression(learner.id, { text: "meeting" });
    seedExpression(learner.id, { text: "reschedule" });
    saveDictationEditing(learner.id, {
      enabled: true, model: null, level: "rephrase",
    }, db());
    const rawText = "we will need to move the meeting to thursday morning";
    const finalText = "We will need to reschedule for Thursday morning.";
    fetchMock.mockResolvedValueOnce(Response.json({ transcript: rawText, duration: 2 }));
    fetchMock.mockImplementationOnce(async () => {
      saveDictationEditing(learner.id, { level: "custom", prompt: { id: "custom", text: "Use bullet points." } }, db());
      return chatReply({ text: finalText });
    });

    const response = await dictate();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      text: finalText, rawText, cleaned: true, countedWords: [{ word: "meeting", useCount: 1 }],
    });
    expect(readDictationHistory(learner.id, { db: db() })).toMatchObject([{ rawText, finalText, level: "rephrase" }]);
    const download = await exportHistory();
    expect(download.headers.get("cache-control")).toBe("no-store");
    expect(download.headers.get("content-disposition")).toContain("attachment;");
    expect(await download.json()).toMatchObject({ entries: [{ rawText, finalText, level: "rephrase" }] });
  });

  it("retains the original when a provider fails but stores no more when history is off", async () => {
    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
    const { learner } = login();
    const rawText = "we should leave before sunset";
    fetchMock.mockResolvedValueOnce(Response.json({ transcript: rawText, duration: 2 }));
    fetchMock.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    expect(await (await dictate()).json()).toMatchObject({ text: rawText, rawText, cleaned: false });
    expect(readDictationHistory(learner.id, { db: db() })).toMatchObject([{ rawText, finalText: rawText, level: "clean" }]);

    saveDictationEditing(learner.id, { enabled: false, model: null, keepHistory: false }, db());
    fetchMock.mockResolvedValueOnce(Response.json({ transcript: "today is a different day", duration: 2 }));
    expect(await (await dictate(3)).json()).toMatchObject({ text: "today is a different day", cleaned: false });
    expect(readDictationHistory(learner.id, { db: db() })).toHaveLength(1);
  });

  it("records the selected level beside both versions when editing is disabled", async () => {
    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
    const { learner } = login();
    saveDictationEditing(learner.id, { enabled: false, level: "custom", prompt: { id: "custom", text: "Use labels." } }, db());
    const rawText = "the lights are still on";
    fetchMock.mockResolvedValueOnce(Response.json({ transcript: rawText, duration: 2 }));
    expect(await (await dictate()).json()).toMatchObject({ text: rawText, cleaned: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readDictationHistory(learner.id, { db: db() })).toMatchObject([{ rawText, finalText: rawText, level: "custom" }]);
  });

  it("keeps the named mode in history when its edited prompt translates the original", async () => {
    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
    const { learner } = login();
    saveDictationEditing(learner.id, { prompt: { id: "clean", text: "Translate to French." } }, db());
    const rawText = "it is time to start";
    const finalText = "Il est temps de commencer.";
    fetchMock.mockResolvedValueOnce(Response.json({ transcript: rawText, duration: 2 }));
    fetchMock.mockResolvedValueOnce(chatReply({ text: finalText }));

    expect(await (await dictate()).json()).toMatchObject({ text: finalText, rawText, cleaned: true });
    expect(readDictationHistory(learner.id, { db: db() })).toMatchObject([{ rawText, finalText, level: "clean" }]);
  });

  it("requires a session on the embedded engine to export transcripts", async () => {
    expect((await exportHistory()).status).toBe(401);
    login();
    expect((await exportHistory()).status).toBe(404);
  });

  it("does not send or retain an old transcript after Forget my texts while audio recognition is in flight", async () => {
    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
    const { learner } = login();
    const rawText = "we should leave before sunset";
    fetchMock.mockImplementationOnce(async () => {
      forgetTexts(learner.id);
      return Response.json({ transcript: rawText, duration: 2 });
    });
    const response = await dictate();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ text: rawText, rawText, cleaned: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readDictationHistory(learner.id, { db: db() })).toEqual([]);
  });
});
