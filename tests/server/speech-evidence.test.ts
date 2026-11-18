import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { POST as dictateRoute } from "@/app/api/speech/dictate/route";
import { installAfterResponseForTests, type AfterResponseTask } from "@/server/after-response";
import { isEnglishSpeech } from "@/server/dictation/evidence";
import { recordDictationWordUses, recordSpeechEvidence } from "@/server/learning/service";
import { MOCK_TRANSCRIPT } from "@/server/models/mock-provider";
import { chatReply, db, fetchMock, installApp, login, makeWav, seedExpression } from "./helpers/app";

installApp();

let tasks: AfterResponseTask[] = [];

beforeEach(() => {
  tasks = [];
  installAfterResponseForTests((task) => tasks.push(task));
});

afterEach(() => {
  installAfterResponseForTests();
});

async function upload(audio: Uint8Array, init: { signal?: AbortSignal } = {}) {
  const form = new FormData();
  form.append("audio", new Blob([audio as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "a.wav");
  const encoded = new Response(form);
  const body = new Uint8Array(await encoded.arrayBuffer());
  return dictateRoute(
    new Request("http://localhost/api/speech/dictate", {
      method: "POST",
      body,
      signal: init.signal,
      headers: {
        "content-type": encoded.headers.get("content-type") ?? "",
        "content-length": String(body.byteLength),
      },
    }),
  );
}

const asrReply = (transcript: string) =>
  new Response(JSON.stringify({ transcript, audioDurationMs: 2000 }), { status: 200 });

async function runDeferred() {
  const queued = tasks;
  tasks = [];
  for (const task of queued) await task();
}

const evidenceRows = (learnerId: string) =>
  db()
    .prepare("SELECT expression_id, kind, document_id FROM evidence_events WHERE learner_id = ? ORDER BY created_at, rowid")
    .all(learnerId);

describe("English speech gate", () => {
  it("accepts clear English and rejects short or unknown speech", () => {
    expect(isEnglishSpeech("We need to move the meeting to Friday.")).toBe(true);
    expect(isEnglishSpeech(MOCK_TRANSCRIPT)).toBe(true);
    expect(isEnglishSpeech("Thank you")).toBe(true);
    expect(isEnglishSpeech("meeting")).toBe(false);
    expect(isEnglishSpeech("okay")).toBe(false);
  });

  it("rejects Latin-script Spanish, French and German and mixed speech", () => {
    expect(isEnglishSpeech("Hola, necesito mover la reunion para el viernes por favor.")).toBe(false);
    expect(isEnglishSpeech("No me gusta el plan para el viernes.")).toBe(false);
    expect(isEnglishSpeech("Bonjour, je voudrais deplacer la reunion a vendredi s'il vous plait.")).toBe(false);
    expect(isEnglishSpeech("Merci beaucoup")).toBe(false);
    expect(isEnglishSpeech("Ich mochte das Treffen auf Freitag verschieben bitte.")).toBe(false);
    expect(isEnglishSpeech("Guten Morgen")).toBe(false);
    expect(isEnglishSpeech("i to")).toBe(false);
    expect(isEnglishSpeech("The meeting ist morgen und wir brauchen einen Plan.")).toBe(false);
  });

  it("rejects non-Latin scripts even when an English word is present", () => {
    expect(isEnglishSpeech("the meeting \u043d\u0443\u0436\u043d\u043e \u043f\u0435\u0440\u0435\u043d\u0435\u0441\u0442\u0438")).toBe(false);
  });
});

describe("recorded dictated evidence", () => {
  it("records the raw words once per dictation and never stores the transcript", () => {
    const { learner } = login();
    const { expressionId } = seedExpression(learner.id, { text: "move the meeting" });
    const rawText = "um so we need to move the meeting to friday";
    const input = { rawText, finalText: rawText, documentId: "speech:one" };
    expect(recordDictationWordUses(learner, input)).toEqual([{ word: "move the meeting", useCount: 1 }]);
    expect(recordSpeechEvidence(learner, input)).toEqual({ expressionIds: [expressionId] });
    expect(recordDictationWordUses(learner, input)).toEqual([]);
    expect(recordSpeechEvidence(learner, input)).toEqual({ expressionIds: [expressionId] });
    expect(evidenceRows(learner.id)).toEqual([
      { expression_id: expressionId, kind: "independent_speaking", document_id: "speech:one" },
    ]);
    expect(JSON.stringify(db().prepare("SELECT * FROM evidence_events").all())).not.toContain("friday");
  });

  it("does not credit a word that appeared only in the model clean-up", () => {
    const { learner } = login();
    seedExpression(learner.id, { text: "next friday" });
    // The cleaned text could contain "next Friday", but only the raw words
    // are ever examined.
    expect(recordSpeechEvidence(learner, {
      rawText: "we move the meeting to friday",
      finalText: "So we need to move the meeting to next Friday.",
      documentId: "speech:clean-only",
    })).toEqual({ expressionIds: [] });
    expect(evidenceRows(learner.id)).toEqual([]);
  });

  it("writes nothing for non-English speech", () => {
    const { learner } = login();
    seedExpression(learner.id, { text: "move the meeting" });
    expect(recordSpeechEvidence(learner, {
      rawText: "Hola, necesito mover la reunion para el viernes.",
      finalText: "Hola, necesito mover la reunion para el viernes.",
      documentId: "speech:spanish",
    })).toEqual({ expressionIds: [] });
    expect(evidenceRows(learner.id)).toEqual([]);
  });
});

describe("POST /api/speech/dictate evidence journal", () => {
  it("defers the journal write until after the response and replays idempotently", async () => {
    const { learner } = login();
    const { expressionId } = seedExpression(learner.id, { text: "move the meeting" });
    const audio = makeWav({ seconds: 2 });
    const spoken = "um so we need to move the meeting to friday you know";

    fetchMock.mockResolvedValueOnce(asrReply(spoken)).mockResolvedValueOnce(chatReply({ text: "So we need to move the meeting to Friday you know." }));
    const response = await upload(audio);
    expect(response.status).toBe(200);
    // The response has been produced with no journal write yet.
    expect(evidenceRows(learner.id)).toEqual([]);
    expect(tasks).toHaveLength(1);

    await runDeferred();
    expect(evidenceRows(learner.id)).toEqual([
      expect.objectContaining({ expression_id: expressionId, kind: "independent_speaking" }),
    ]);
    expect(evidenceRows(learner.id)[0].document_id).toMatch(/^speech:[0-9a-f]{64}$/);

    fetchMock.mockResolvedValueOnce(asrReply(spoken)).mockResolvedValueOnce(chatReply({ text: "So we need to move the meeting to Friday you know." }));
    expect((await upload(audio)).status).toBe(200);
    await runDeferred();
    expect(evidenceRows(learner.id)).toHaveLength(1);
  });

  it("does not journal when the learner session ended before the deferred write", async () => {
    const { learner } = login();
    seedExpression(learner.id, { text: "move the meeting" });
    fetchMock.mockResolvedValueOnce(asrReply("we need to move the meeting")).mockResolvedValueOnce(chatReply({ text: "We need to move the meeting." }));
    expect((await upload(makeWav({ seconds: 2 }))).status).toBe(200);
    expect(tasks).toHaveLength(1);

    const { session } = await import("./helpers/app");
    session.cookie = undefined;
    await runDeferred();
    expect(evidenceRows(learner.id)).toEqual([]);
  });

  it("returns the transcript when the deferred scheduler cannot register", async () => {
    login();
    installAfterResponseForTests(() => {
      throw new Error("no request scope");
    });
    fetchMock.mockResolvedValueOnce(asrReply("we need to move the meeting")).mockResolvedValueOnce(chatReply({ text: "We need to move the meeting." }));
    const response = await upload(makeWav({ seconds: 2 }));
    expect(response.status).toBe(200);
    expect((await response.json()).text).toBe("We need to move the meeting.");
    expect(tasks).toEqual([]);
  });

  it("swallows an evidence write failure after returning the text", async () => {
    const { learner } = login();
    seedExpression(learner.id, { text: "move the meeting" });
    fetchMock.mockResolvedValueOnce(asrReply("we need to move the meeting")).mockResolvedValueOnce(chatReply({ text: "We need to move the meeting." }));
    const response = await upload(makeWav({ seconds: 2 }));
    expect(response.status).toBe(200);
    expect((await response.json()).text).toBe("We need to move the meeting.");
    expect(tasks).toHaveLength(1);

    db().exec(
      "CREATE TEMP TRIGGER evidence_write_fails BEFORE INSERT ON evidence_events " +
      "WHEN NEW.kind = 'independent_speaking' BEGIN SELECT RAISE(ABORT, 'journal down'); END",
    );
    try {
      await expect(runDeferred()).resolves.toBeUndefined();
    } finally {
      db().exec("DROP TRIGGER IF EXISTS evidence_write_fails");
    }
    expect(evidenceRows(learner.id)).toEqual([]);
  });

  it("skips the deferred write when the request is aborted after the response", async () => {
    const { learner } = login();
    seedExpression(learner.id, { text: "move the meeting" });
    fetchMock.mockResolvedValueOnce(asrReply("we need to move the meeting")).mockResolvedValueOnce(chatReply({ text: "We need to move the meeting." }));
    const controller = new AbortController();
    expect((await upload(makeWav({ seconds: 2 }), { signal: controller.signal })).status).toBe(200);
    expect(tasks).toHaveLength(1);

    controller.abort();
    await runDeferred();
    expect(evidenceRows(learner.id)).toEqual([]);
  });

  it("skips the deferred write when another learner signed in meanwhile", async () => {
    const first = login();
    seedExpression(first.learner.id, { text: "move the meeting" });
    fetchMock.mockResolvedValueOnce(asrReply("we need to move the meeting")).mockResolvedValueOnce(chatReply({ text: "We need to move the meeting." }));
    expect((await upload(makeWav({ seconds: 2 }))).status).toBe(200);
    expect(tasks).toHaveLength(1);

    const second = login();
    await runDeferred();
    expect(evidenceRows(first.learner.id)).toEqual([]);
    expect(evidenceRows(second.learner.id)).toEqual([]);
  });

  it("returns the text but writes nothing for non-English dictation", async () => {
    const { learner } = login();
    seedExpression(learner.id, { text: "reunion" });
    fetchMock.mockResolvedValueOnce(asrReply("Hola, necesito mover la reunion para el viernes."))
      .mockResolvedValueOnce(chatReply({ text: "Hola, necesito mover la reunion para el viernes." }));
    const response = await upload(makeWav({ seconds: 2 }));
    expect(response.status).toBe(200);
    await runDeferred();
    expect(evidenceRows(learner.id)).toEqual([]);
  });

  it("does not credit a phrase that exists only after clean-up", async () => {
    const { learner } = login();
    // Clean-up may remove a filler between spoken words, so the phrase is
    // contiguous only in the cleaned text; the raw transcript stays the source.
    seedExpression(learner.id, { text: "meeting next" });
    fetchMock.mockResolvedValueOnce(asrReply("we move the meeting um next friday"))
      .mockResolvedValueOnce(chatReply({ text: "We move the meeting next Friday." }));
    const response = await upload(makeWav({ seconds: 2 }));
    expect(response.status).toBe(200);
    expect((await response.json()).text).toBe("We move the meeting next Friday.");
    await runDeferred();
    expect(evidenceRows(learner.id)).toEqual([]);
  });
});
