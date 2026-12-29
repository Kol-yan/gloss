import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { GET, POST } from "@/app/api/words/today/route";
import { readWordsForDailyChoice, recordWordCheckAnswer, seedStarterWords } from "@/server/learning/priority/engine";
import { wordsOfTheDay } from "@/server/learning/today";
import { starterSet } from "@/server/learning/starter";
import { immediate } from "@/server/db";
import { MAX_OWN_USE_WORDS, OwnUseResponse, TodayWordsResponse } from "@/shared/contracts";
import { db, installApp, login, seedExpression, session } from "./helpers/app";

installApp();
const NOW = new Date("2026-11-17T10:00:00.000Z");

afterEach(() => vi.restoreAllMocks());

function ownUseRequest(documentId: string, wordIds: string[], extra: Record<string, unknown> = {}) {
  return new Request("http://localhost/api/words/today", {
    method: "POST",
    body: JSON.stringify({ documentId, wordIds, ...extra }),
  });
}

describe("GET and POST /api/words/today", () => {
  it("requires a learner session", async () => {
    expect((await GET()).status).toBe(401);
    expect((await POST(ownUseRequest(crypto.randomUUID(), ["word"]))).status).toBe(401);
  });

  it("uses the chosen level in the real words-of-the-day path", () => {
    const { learner } = login();
    db().prepare("UPDATE learners SET level = 'B2' WHERE id = ?").run(learner.id);
    const atLevel = starterSet().entries.find((entry) => entry.level === "B2");
    const oneBelow = starterSet().entries.find((entry) => entry.level === "B1");
    expect(atLevel).toBeDefined();
    expect(oneBelow).toBeDefined();
    recordWordCheckAnswer(learner.id, atLevel!.text, "know_unused", { db: db(), now: NOW });
    recordWordCheckAnswer(learner.id, oneBelow!.text, "know_unused", { db: db(), now: NOW });

    const result = wordsOfTheDay(learner, { db: db(), now: NOW });

    expect(result.words[0]?.text).toBe(atLevel!.text);
    expect(result.words.some((word) => word.text === oneBelow!.text)).toBe(true);
  });

  it("returns three engine-ranked words with reasons and records all learned sources without field text", async () => {
    const { learner } = login();
    const savedIds = ["saved-one", "saved-two", "saved-three"].map((text) => {
      const saved = seedExpression(learner.id, { text });
      db().prepare("UPDATE expressions SET familiarity = 'known_unused' WHERE id = ?").run(saved.expressionId);
      return saved.expressionId;
    });
    immediate((tx) => readWordsForDailyChoice(tx, learner.id, NOW), db());
    db().prepare(
      "UPDATE word_progress SET status = 'ready', answers = 1, correct_answers = 1 WHERE learner_id = ? AND source = 'saved'",
    ).run(learner.id);

    recordWordCheckAnswer(learner.id, "word-check-entry", "know_unused", { db: db(), now: NOW });
    seedStarterWords(learner.id, "B1", { db: db(), now: NOW });
    const starterId = String(db().prepare(
      "SELECT expression_id FROM word_progress WHERE learner_id = ? AND source = 'starter' LIMIT 1",
    ).get(learner.id)?.expression_id);
    db().prepare(
      "UPDATE word_progress SET status = 'ready', answers = 1, correct_answers = 1 WHERE learner_id = ? AND expression_id = ?",
    ).run(learner.id, starterId);
    const wordCheckId = String(db().prepare(
      "SELECT expression_id FROM word_progress WHERE learner_id = ? AND source = 'word_check'",
    ).get(learner.id)?.expression_id);

    const response = await GET();
    expect(response.status).toBe(200);
    const today = TodayWordsResponse.parse(await response.json());
    expect(today.day).toBe(new Date().toISOString().slice(0, 10));
    expect(today.words).toHaveLength(3);
    expect(new Set(today.words.map((word) => word.id))).toEqual(new Set(savedIds));
    expect(today.words.every((word) => !word.usedToday && word.reason.length > 0)).toBe(true);
    expect(today.ownWords.map((word) => word.id)).toEqual(expect.arrayContaining([...savedIds, starterId, wordCheckId]));

    const documentId = crypto.randomUUID();
    const body = { documentId, wordIds: [savedIds[0], starterId, wordCheckId] };
    expect(JSON.stringify(body)).not.toContain("saved-one");
    expect(body).not.toHaveProperty("text");
    const recordedResponse = await POST(ownUseRequest(documentId, body.wordIds));
    expect(recordedResponse.status).toBe(200);
    const recorded = OwnUseResponse.parse(await recordedResponse.json());
    expect(recorded.recorded).toEqual(body.wordIds);
    expect(recorded.words.find((word) => word.id === savedIds[0])?.usedToday).toBe(true);
    expect(db().prepare("SELECT COUNT(*) AS count FROM word_use_events WHERE learner_id = ?").get(learner.id))
      .toEqual({ count: 3 });
    const columns = db().prepare("PRAGMA table_info(word_use_events)").all().map((row) => String(row.name));
    expect(columns).not.toContain("text");

    await POST(ownUseRequest(documentId, body.wordIds));
    expect(db().prepare("SELECT COUNT(*) AS count FROM word_use_events WHERE learner_id = ?").get(learner.id))
      .toEqual({ count: 3 });
  });

  it("refreshes newly saved words without changing the frozen list for today", async () => {
    const { learner } = login();
    const earlier = seedExpression(learner.id, { text: "earlier-word" });
    db().prepare("UPDATE expressions SET familiarity = 'known_unused' WHERE id = ?").run(earlier.expressionId);

    const firstResponse = await GET();
    expect(firstResponse.status).toBe(200);
    const first = TodayWordsResponse.parse(await firstResponse.json());
    expect(first.words.map((word) => word.id)).toEqual([earlier.expressionId]);

    const newlySaved = seedExpression(learner.id, { text: "reluctant" });
    db().prepare("UPDATE expressions SET familiarity = 'known_unused' WHERE id = ?").run(newlySaved.expressionId);
    expect(db().prepare("SELECT expression_id FROM word_progress WHERE learner_id = ? AND expression_id = ?")
      .get(learner.id, newlySaved.expressionId)).toBeUndefined();

    const secondResponse = await GET();
    expect(secondResponse.status).toBe(200);
    const second = TodayWordsResponse.parse(await secondResponse.json());
    expect(second.words).toEqual(first.words);
    expect(second.ownWords).toContainEqual({ id: newlySaved.expressionId, text: "reluctant" });
    expect(db().prepare("SELECT expression_id FROM word_progress WHERE learner_id = ? AND expression_id = ?")
      .get(learner.id, newlySaved.expressionId)).toEqual({ expression_id: newlySaved.expressionId });

    const documentId = crypto.randomUUID();
    const posted = await POST(ownUseRequest(documentId, [newlySaved.expressionId]));
    expect(posted.status).toBe(200);
    expect(OwnUseResponse.parse(await posted.json()).recorded).toEqual([newlySaved.expressionId]);
    expect(db().prepare("SELECT word_id FROM word_use_events WHERE learner_id = ? AND document_id = ?")
      .get(learner.id, documentId)).toEqual({ word_id: newlySaved.expressionId });
  });

  it("accepts only IDs and a document ID, ignores hidden and foreign words, and bounds one report", async () => {
    const first = login();
    const firstSession = session.cookie;
    const word = seedExpression(first.learner.id, { text: "my-word" });
    immediate((tx) => readWordsForDailyChoice(tx, first.learner.id, NOW), db());
    db().prepare("UPDATE word_progress SET status = 'ready' WHERE learner_id = ? AND expression_id = ?")
      .run(first.learner.id, word.expressionId);
    const other = login();
    seedExpression(other.learner.id, { text: "other-word" });
    immediate((tx) => readWordsForDailyChoice(tx, other.learner.id, NOW), db());
    const otherId = String(db().prepare("SELECT expression_id FROM word_progress WHERE learner_id = ? LIMIT 1")
      .get(other.learner.id)?.expression_id);
    session.cookie = firstSession;

    const oversized = await POST(ownUseRequest(crypto.randomUUID(), Array.from({ length: MAX_OWN_USE_WORDS + 1 }, (_, index) => `id-${index}`)));
    expect(oversized.status).toBe(400);
    const textRequest = await POST(ownUseRequest(crypto.randomUUID(), [word.expressionId], { text: "This is the field." }));
    expect(textRequest.status).toBe(400);
    const result = await POST(ownUseRequest(crypto.randomUUID(), [word.expressionId, otherId, "hidden-or-unknown"]));
    expect(result.status).toBe(200);
    expect(OwnUseResponse.parse(await result.json()).recorded).toEqual([word.expressionId]);
    expect(db().prepare("SELECT COUNT(*) AS count FROM word_use_events WHERE learner_id = ?").get(other.learner.id))
      .toEqual({ count: 0 });
  });
});
