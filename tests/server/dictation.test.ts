import { describe, expect, it, vi } from "vitest";
import { DictationResponse } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { POST as dictateRoute } from "@/app/api/speech/dictate/route";
import { createByokSession } from "@/server/auth/byok";
import { saveDictationEditing } from "@/server/dictation/settings";
import { loadConfig } from "@/server/config";
import { cleanDictationFinal, parseCleanup } from "@/server/dictation/service";
import { DICTATION_CLEANUP_ROLE, PROOFREAD_ROLE } from "@/server/models/roles";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { chatReply, db, ENV, fetchMock, installApp, login, makeWav, seedExpression, sentBody, session } from "./helpers/app";
import { TEST_BYOK_KEY } from "./helpers/budgeted-model-call";

installApp();

async function upload(audio: Uint8Array | null) {
  const form = new FormData();
  if (audio !== null) form.append("audio", new Blob([audio as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "a.wav");
  const encoded = new Response(form);
  const body = new Uint8Array(await encoded.arrayBuffer());
  return dictateRoute(
    new Request("http://localhost/api/speech/dictate", {
      method: "POST",
      body,
      headers: {
        "content-type": encoded.headers.get("content-type") ?? "",
        "content-length": String(body.byteLength),
      },
    }),
  );
}

const asrReply = (transcript: string) =>
  new Response(JSON.stringify({ transcript, audioDurationMs: 2000 }), { status: 200 });

const reservations = (learnerId: string) =>
  db()
    .prepare("SELECT kind, status FROM usage_reservations WHERE learner_id = ? ORDER BY created_at, kind")
    .all(learnerId);

const spoken = "um so we need to to move the meeting to friday you know";

describe("POST /api/speech/dictate", () => {
  it("transcribes with Meta, tidies the text on the fast tier and stores no text", async () => {
    const { learner } = login();
    seedExpression(learner.id, { text: "meeting" });
    fetchMock.mockResolvedValueOnce(asrReply(spoken));
    fetchMock.mockResolvedValueOnce(chatReply({ text: "So we need to move the meeting to Friday you know." }));

    const response = await upload(makeWav({ seconds: 2 }));

    expect(response.status).toBe(200);
    expect(DictationResponse.parse(await response.json())).toEqual({
      text: "So we need to move the meeting to Friday you know.",
      rawText: spoken,
      cleaned: true,
      durationSeconds: 2,
      countedWords: [{ word: "meeting", useCount: 1 }],
    });
    expect(fetchMock.mock.calls[0][0]).toBe("https://meta.test/v1/asr/transcribe");
    const chat = sentBody(1);
    // Dictation is latency-sensitive: the clean-up never uses Muse Spark.
    expect(chat.model).toBe("openai/gpt-oss-120b");
    expect(chat.max_tokens).toBe(DICTATION_CLEANUP_ROLE.maxTokens);
    expect(chat.messages[1].content).toContain(spoken);
    expect(reservations(learner.id)).toEqual([
      { kind: "asrSeconds", status: "settled" },
      { kind: "proofread", status: "settled" },
    ]);
    expect(JSON.stringify(db().prepare("SELECT * FROM usage_reservations").all())).not.toContain("meeting");
    expect(JSON.stringify(db().prepare("SELECT * FROM word_use_events").all())).not.toContain(spoken);
    expect(JSON.stringify(db().prepare("SELECT * FROM evidence_events").all())).not.toContain(spoken);
  });

  it("returns the model cleanup even when it changes the transcript wording", async () => {
    login();
    fetchMock.mockResolvedValueOnce(asrReply(spoken));
    fetchMock.mockResolvedValueOnce(chatReply({ text: "So we need to move the meeting to next Friday." }));

    const body = DictationResponse.parse(await (await upload(makeWav({ seconds: 2 }))).json());

    expect(body).toMatchObject({ text: "So we need to move the meeting to next Friday.", rawText: spoken, cleaned: true });
    expect(body.unedited).toBeUndefined();
  });

  it("says nothing about editing when editing is switched off", async () => {
    const { learner } = login();
    saveDictationEditing(learner.id, { enabled: false }, db());
    fetchMock.mockResolvedValueOnce(asrReply(spoken));

    const body = DictationResponse.parse(await (await upload(makeWav({ seconds: 2 }))).json());

    expect(body).toMatchObject({ text: spoken, cleaned: false });
    expect(body.unedited).toBeUndefined();
  });

  it("returns the raw transcript when the text model fails", async () => {
    login();
    fetchMock.mockResolvedValueOnce(asrReply(spoken));
    fetchMock.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));

    const response = await upload(makeWav({ seconds: 2 }));

    expect(response.status).toBe(200);
    expect(DictationResponse.parse(await response.json())).toMatchObject({ text: spoken, cleaned: false });
  });

  it("skips the clean-up when nothing was heard", async () => {
    login();
    fetchMock.mockResolvedValueOnce(asrReply("  "));

    const body = DictationResponse.parse(await (await upload(makeWav({ seconds: 1 }))).json());

    expect(body).toEqual({ text: "", rawText: "", cleaned: false, durationSeconds: 1, countedWords: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses a missing file, invalid audio and an anonymous visitor without any model call", async () => {
    login();
    expect((await upload(null)).status).toBe(400);
    expect((await upload(new TextEncoder().encode("not audio"))).status).toBe(400);
    session.cookie = undefined;
    expect((await upload(makeWav({ seconds: 2 }))).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("dictation clean-up role", () => {
  it("stays on the fast tier with a bounded output budget", () => {
    expect(DICTATION_CLEANUP_ROLE.tier).toBe("fast");
    expect(DICTATION_CLEANUP_ROLE).not.toHaveProperty("model");
    expect(DICTATION_CLEANUP_ROLE.maxTokens).toBeGreaterThanOrEqual(2048);
    expect(DICTATION_CLEANUP_ROLE.maxTokens).toBeLessThanOrEqual(PROOFREAD_ROLE.maxTokens);
  });
});

describe("parseCleanup", () => {
  it("accepts dropped fillers and new punctuation", () => {
    expect(parseCleanup('{"text":"We met on Monday."}', "uh we met on monday")).toBe("We met on Monday.");
  });

  it("does not compare edited facts and still rejects malformed or empty output", () => {
    expect(parseCleanup('{"text":"We did not meet."}', "we met")).toBe("We did not meet.");
    expect(parseCleanup('{"text":"Bob told Alice."}', "Alice told Bob")).toBe("Bob told Alice.");
    expect(parseCleanup('{"text":"Call Alice in room 241."}', "call Alice in room 214"))
      .toBe("Call Alice in room 241.");
    expect(parseCleanup('{"text":"The us office opens."}', "The US office opens")).toBe("The us office opens.");
    expect(parseCleanup('{"text":"  "}', "we met")).toBeNull();
    expect(parseCleanup('{"text":"..."}', "we met")).toBeNull();
    expect(parseCleanup("We met.", "we met")).toBeNull();
  });

  it("accepts cleanup of repeated words or phrases", () => {
    expect(parseCleanup('{"text":"I need to go now."}', "I need to I need to go now")).toBe("I need to go now.");
    expect(parseCleanup('{"text":"Alice told Bob."}', "Alice told Alice told Bob")).toBe("Alice told Bob.");
    expect(parseCleanup('{"text":"Can you send me the link again, please?"}',
      "can you um can you send me the link again please")).toBe("Can you send me the link again, please?");
    expect(parseCleanup('{"text":"Alice told Bob."}', "Alice told um Alice told Bob")).toBe("Alice told Bob.");
    expect(parseCleanup('{"text":"Do not ship today."}', "Do not um do not ship today")).toBe("Do not ship today.");
    expect(parseCleanup(
      '{"text":"Tell him that I don\'t agree with the new plan."}',
      "tell him that i don't i don't agree with the new plan",
    )).toBe("Tell him that I don't agree with the new plan.");
    expect(parseCleanup('{"text":"I do not agree."}', "I do not not agree")).toBe("I do not agree.");
    expect(parseCleanup('{"text":"We met on Monday at 9:30."}', "uh we met on monday at 9:30")).toBe("We met on Monday at 9:30.");
    expect(parseCleanup('{"text":"I know."}', "I know. um I know")).toBe("I know.");
  });

  it("accepts cleanup of discourse words and false starts", () => {
    expect(parseCleanup(
      '{"text":"So the main problem is that the server is too slow in the evening."}',
      "so like the main problem is that er the server is too slow in the evening",
    )).toBe("So the main problem is that the server is too slow in the evening.");
    expect(parseCleanup(
      '{"text":"The thing is, we don\'t have enough time for testing."}',
      "you know the thing is we don't have enough time for testing",
    )).toBe("The thing is, we don't have enough time for testing.");
    expect(parseCleanup(
      '{"text":"I was really surprised because nobody told me about it."}',
      "i was like really surprised because nobody told me about it",
    )).toBe("I was really surprised because nobody told me about it.");
    expect(parseCleanup(
      '{"text":"I need to book a table for six people for Friday evening."}',
      "i want to i need to book a table for six people for friday evening",
    )).toBe("I need to book a table for six people for Friday evening.");
    expect(parseCleanup('{"text":"The kids slept twelve hours."}', "the kids slept like uh twelve hours"))
      .toBe("The kids slept twelve hours.");
    expect(parseCleanup(
      '{"text":"The kids slept like twelve hours."}',
      "the kids slept like uh twelve hours",
    )).toBe("The kids slept like twelve hours.");
  });
});

describe("final dictation cleanup routing", () => {
  it.each(["openai/gpt-oss-120b", "meta/muse-spark-1.3"])("cleans a long transcript in ordered chunks within the %s request budget", async (model) => {
    const { learner } = login();
    const transcript = Array.from({ length: 240 }, (_, index) =>
      `We keep sentence ${index} intact in this note.`).join(" ");
    const chunks: string[] = [];
    fetchMock.mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      const user = body.messages[1].content as string;
      const match = /Transcript:\n<<<\n([\s\S]*?)\n>>>/u.exec(user);
      if (!match) throw new Error("The cleanup request did not include its transcript.");
      chunks.push(match[1]);
      return chatReply({ text: match[1] });
    });

    const cleaned = await cleanDictationFinal(
      learner.id,
      transcript,
      { provider: "meta" },
      { config: loadConfig({ ...ENV, OPENROUTER_FAST_MODEL: model }), db: db(), now: new Date(), requestId: "long-dictation" },
    );

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 3000)).toBe(true);
    expect(cleaned).toBe(transcript);
  });

  it("holds a secret back when it crosses a cleanup chunk boundary", async () => {
    const { learner } = login();
    const transcript = `${"a".repeat(2990)} 4111 1111 1111 1111`;

    const cleaned = await cleanDictationFinal(
      learner.id,
      transcript,
      { provider: "meta" },
      { config: loadConfig({ ...ENV, OPENROUTER_FAST_MODEL: "openai/gpt-oss-120b" }), db: db(), now: new Date(), requestId: "boundary-card" },
    );

    expect(cleaned).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("runs cleanup on the selected Writing model for hosted access", async () => {
    const { learner } = login();
    const config = loadConfig({ ...ENV, OPENROUTER_FAST_MODEL: "openai/gpt-oss-120b" });
    fetchMock.mockResolvedValueOnce(chatReply({ text: "We do not ship today." }));

    const cleaned = await cleanDictationFinal(
      learner.id,
      "We do not ship today",
      { provider: "meta" },
      { config, db: db(), now: new Date() },
    );

    expect(cleaned).toBe("We do not ship today.");
    expect(sentBody().model).toBe("openai/gpt-oss-120b");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(db().prepare("SELECT role, status FROM usage_reservations WHERE learner_id = ?").get(learner.id))
      .toEqual({ role: "dictation_cleanup", status: "settled" });
  });

  it("runs hosted cleanup through Spark now that it supports Writing", async () => {
    const { learner } = login();
    const config = loadConfig({ ...ENV, OPENROUTER_FAST_MODEL: "meta/muse-spark-1.3" });
    fetchMock.mockResolvedValueOnce(chatReply({ text: "We do not ship today." }));

    const cleaned = await cleanDictationFinal(
      learner.id,
      "We do not ship today",
      { provider: "meta" },
      { config, db: db(), now: new Date() },
    );

    expect(cleaned).toBe("We do not ship today.");
    expect(sentBody().model).toBe("meta/muse-spark-1.3");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(db().prepare("SELECT role, status FROM usage_reservations WHERE learner_id = ?").get(learner.id))
      .toEqual({ role: "dictation_cleanup", status: "settled" });
  });

  it("uses the selected Writing model for BYOK cleanup with no required price", async () => {
    const { learner } = createByokSession({ db: db() });
    const config = loadConfig({ ...ENV, OPENROUTER_FAST_MODEL: "meta/muse-spark-1.3" });
    const transcript = "um hello";
    const preferences = defaultModelPreferences();
    preferences.tasks.writing.primary = { provider: "groq", model: "openai/gpt-oss-20b" };
    saveModelPreferences(learner.id, preferences, { db: db() });
    fetchMock.mockResolvedValueOnce(chatReply({ text: "Hello." }));

    const cleaned = await cleanDictationFinal(
      learner.id,
      transcript,
      {
        provider: "openrouter",
        apiKey: TEST_BYOK_KEY,
        connections: { openrouter: TEST_BYOK_KEY, groq: "groq-test-credential-123456789" },
        learnerId: learner.id,
      },
      { config, db: db(), now: new Date() },
    );

    expect(cleaned).toBe("Hello.");
    expect(sentBody().model).toBe("openai/gpt-oss-20b");
    expect(sentBody().max_completion_tokens).toBe(2048);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(
      db().prepare("SELECT role, max_cost_micros, status FROM usage_reservations WHERE learner_id = ?").get(learner.id),
    ).toEqual({ role: "dictation_cleanup", max_cost_micros: 0, status: "settled" });
  });
});
