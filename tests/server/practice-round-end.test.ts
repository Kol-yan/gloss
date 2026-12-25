import { describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { POST as lessOftenRoute } from "@/app/api/words/[expressionId]/less-often/route";
import { POST as undoRoute } from "@/app/api/words/[expressionId]/undo/route";
import { newId } from "@/server/ids";
import { rebuildLearningProgress } from "@/server/learning/events";
import { normalizeWord } from "@/server/learning/priority/intake";
import { pickSessionWords, readWordsForDailyChoice, recordPracticeResult } from "@/server/learning/priority/engine";
import { chooseDailyWords } from "@/server/learning/priority/daily";
import { immediate } from "@/server/db";
import { addSavedWordToOpenRound, findActivePracticeSession, finishPracticeSession, preparePracticeSession } from "@/server/practice/sessions";
import { db, installApp, login, seedExpression } from "./helpers/app";

installApp();

const DAY = 86_400_000;
const MINUTE = 60_000;
const NOW = new Date("2026-11-20T10:00:00.000Z");
const at = (ms: number) => new Date(NOW.getTime() + ms);

function seedWord(learnerId: string, text: string, over: { nextAt?: string | null; status?: string; answers?: number } = {}) {
  const { expressionId } = seedExpression(learnerId, { text, meaning: `meaning of ${text}` });
  return seedRow(learnerId, expressionId, text, "saved", over);
}

function seedRow(learnerId: string, expressionId: string, text: string, source: string,
  over: { nextAt?: string | null; status?: string; answers?: number } = {}) {
  const created = at(-60 * DAY).toISOString();
  db().prepare(`INSERT INTO word_progress
    (expression_id, learner_id, text, normalized, source, status, band, rung, answers, correct_answers, next_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'core', 3, ?, ?, ?, ?, ?)`)
    .run(expressionId, learnerId, text, normalizeWord(text), source, over.status ?? "ready",
      over.answers ?? 1, over.answers ?? 1, over.nextAt ?? null, created, created);
  return expressionId;
}

type Answer = { correct: boolean; usedHint?: boolean; aiVerdict?: "almost" | "unavailable" };
function answer(learnerId: string, expressionId: string, input: Answer, now: Date, eventId = newId()) {
  recordPracticeResult({
    learnerId, expressionId, rung: 3, productive: false, correct: input.correct, usedHint: input.usedHint ?? false,
    eventId, taskType: "cloze", hintLevel: input.usedHint ? 1 : 0, responseMs: 100, aiVerdict: input.aiVerdict ?? null,
  }, { db: db(), now });
  return eventId;
}

const nextAt = (learnerId: string, expressionId: string) => (db().prepare(
  "SELECT next_at FROM word_progress WHERE learner_id = ? AND expression_id = ?",
).get(learnerId, expressionId) as { next_at: string | null }).next_at;
const progress = (learnerId: string, expressionId: string) => db().prepare(
  "SELECT status, rung, next_at, consecutive_errors, known_since FROM word_progress WHERE learner_id = ? AND expression_id = ?",
).get(learnerId, expressionId);

// A round whose tasks were just answered. Each word gets the given answers; the
// last one belongs to the round.
function finishRound(learnerId: string, words: Array<{ id: string; text: string; answers: Answer[]; taskType?: string; dontKnow?: boolean; written?: string }>) {
  const sessionId = newId();
  db().prepare(`INSERT INTO practice_sessions (id, learner_id, request_id, status, requested_size, total, created_at, started_at)
    VALUES (?, ?, ?, 'ready', 8, ?, ?, ?)`).run(sessionId, learnerId, newId(), words.length, at(-5 * MINUTE).toISOString(), at(-5 * MINUTE).toISOString());
  words.forEach((word, ordinal) => {
    let eventId = "";
    word.answers.forEach((given, index) => {
      eventId = answer(learnerId, word.id, given, at((index - word.answers.length + 1) * 8 * DAY - MINUTE));
    });
    const last = word.answers.at(-1)!;
    db().prepare(`INSERT INTO practice_session_items
      (id, learner_id, session_id, ordinal, expression_id, word_text, meaning, slot, word_status, start_rung, frequency, why, status,
       task_type, answer_correct, hint_used, dont_know, submitted_answer, answer_json, answered_at)
      VALUES (?, ?, ?, ?, ?, ?, 'a meaning', 'learn', 'learning', 1, 'core', 'reason', 'answered', ?, ?, ?, ?, ?, ?, ?)`)
      .run(eventId, learnerId, sessionId, ordinal, word.id, word.text, word.taskType ?? "cloze", Number(last.correct),
        Number(last.usedHint ?? false), Number(word.dontKnow ?? false), word.written ?? null,
        JSON.stringify({ taskType: word.taskType ?? "cloze", aiVerdict: last.aiVerdict ?? null }), at(-MINUTE).toISOString());
  });
  return finishPracticeSession(learnerId, sessionId, { db: db(), now: NOW });
}

const MISS: Answer = { correct: false };
const RIGHT: Answer = { correct: true };

describe("the notes of a finished round", () => {
  it("says only what the learner did and the mark does not show", () => {
    const learner = login().learner.id;
    const word = (text: string) => ({ id: seedWord(learner, text), text });
    const { words } = finishRound(learner, [
      { ...word("resolve"), answers: [RIGHT] },
      { ...word("carry out"), answers: [{ correct: true, usedHint: true }] },
      { ...word("bring up"), answers: [MISS] },
      { ...word("go on"), answers: [{ correct: true, aiVerdict: "almost" }], taskType: "meaning_to_word" },
      { ...word("take in"), answers: [{ correct: true, aiVerdict: "almost" }], taskType: "define_in_own_words" },
      { ...word("rule out"), answers: [MISS], dontKnow: true },
      { ...word("lodging"), answers: [MISS], taskType: "use_in_sentence" },
    ]);
    expect(words!.map((entry) => entry.note)).toEqual([
      undefined, "With a hint", "You chose another word", "Right word, wrong spelling", undefined, "You did not know it yet", "The word does not fit your sentence",
    ]);
  });

  it("gives a short reason for every wrong answer in the learner's own words", () => {
    const learner = login().learner.id;
    const word = (text: string) => ({ id: seedWord(learner, text), text, answers: [MISS] });
    const { words } = finishRound(learner, [
      { ...word("resolve"), taskType: "define_in_own_words", written: "to start a new job" },
      { ...word("bring up"), taskType: "use_in_sentence", written: "I brought up my lunch from the bag." },
      { ...word("carry out"), taskType: "use_in_sentence", written: "They finished the plan on time." },
      { ...word("lodging"), taskType: "define_in_own_words", written: "  " },
      { ...word("rule out"), taskType: "use_in_sentence", written: "", dontKnow: true },
    ]);
    expect(words!.map((entry) => entry.note)).toEqual([
      "You described something else", "The word does not fit your sentence", "Your sentence does not have the word",
      "You left it blank", "You did not know it yet",
    ]);
  });
});

describe("the one piece of advice after a round", () => {
  it("offers an easier task after three misses in a row", () => {
    const learner = login().learner.id;
    const id = seedWord(learner, "in the meantime");
    const summary = finishRound(learner, [{ id, text: "in the meantime", answers: [MISS, MISS, MISS] }]);
    expect(summary.advice).toEqual({ kind: "easier_task", expressionId: id, word: "in the meantime" });
  });

  it("offers a rest after three right answers in a row without a hint", () => {
    const learner = login().learner.id;
    const id = seedWord(learner, "take in");
    const summary = finishRound(learner, [{ id, text: "take in", answers: [RIGHT, RIGHT, RIGHT] }]);
    expect(summary.advice).toEqual({ kind: "less_often", expressionId: id, word: "take in" });
  });

  it("puts a word that keeps failing before a word that goes well", () => {
    const learner = login().learner.id;
    const easy = seedWord(learner, "take in");
    const hard = seedWord(learner, "rule out");
    const summary = finishRound(learner, [
      { id: easy, text: "take in", answers: [RIGHT, RIGHT, RIGHT] },
      { id: hard, text: "rule out", answers: [MISS, MISS, MISS] },
    ]);
    expect(summary.advice).toMatchObject({ kind: "easier_task", word: "rule out" });
  });

  it.each<[string, Answer[]]>([
    ["one miss", [MISS]],
    ["two misses", [MISS, MISS]],
    ["a miss after right answers", [RIGHT, RIGHT, MISS]],
    ["two right answers", [RIGHT, RIGHT]],
    ["three right answers, one with a hint", [RIGHT, { correct: true, usedHint: true }, RIGHT]],
    ["three right answers, one almost", [RIGHT, { correct: true, aiVerdict: "almost" }, RIGHT]],
  ])("says nothing after %s", (_name, answers) => {
    const learner = login().learner.id;
    const id = seedWord(learner, "take in");
    expect(finishRound(learner, [{ id, text: "take in", answers }]).advice).toBeUndefined();
  });

  it("says nothing about a word that is hidden, in active use or already resting", () => {
    for (const change of ["status = 'hidden'", "status = 'active'", `next_at = '${at(29 * DAY).toISOString()}'`]) {
      const learner = login().learner.id;
      const id = seedWord(learner, "take in");
      for (const back of [16, 8]) answer(learner, id, RIGHT, at(-back * DAY));
      const eventId = answer(learner, id, RIGHT, at(-MINUTE));
      db().prepare(`UPDATE word_progress SET ${change} WHERE expression_id = ?`).run(id);
      const sessionId = newId();
      db().prepare(`INSERT INTO practice_sessions (id, learner_id, request_id, status, requested_size, total, created_at)
        VALUES (?, ?, ?, 'ready', 8, 1, ?)`).run(sessionId, learner, newId(), NOW.toISOString());
      db().prepare(`INSERT INTO practice_session_items (id, learner_id, session_id, ordinal, expression_id, word_text, meaning, slot,
        word_status, start_rung, frequency, why, status, task_type, answer_correct, answer_json, answered_at)
        VALUES (?, ?, ?, 0, ?, 'take in', 'm', 'learn', 'ready', 1, 'core', 'r', 'answered', 'cloze', 1, '{}', ?)`)
        .run(eventId, learner, sessionId, id, NOW.toISOString());
      expect(finishPracticeSession(learner, sessionId, { db: db(), now: NOW }).advice, change).toBeUndefined();
    }
  });
});

describe("an easier task for one word", () => {
  it("opens a round with only that word and a recognition task, although the word is not due", () => {
    const { learner } = login();
    seedWord(learner.id, "resolve");
    const id = seedWord(learner.id, "rule out", { nextAt: at(10 * MINUTE).toISOString() });
    const ready = preparePracticeSession(learner, { requestId: newId(), size: 8, expressionId: id, easier: true }, { db: db(), now: NOW });
    expect(ready.total).toBe(1);
    expect(db().prepare("SELECT expression_id, task_type FROM practice_session_items WHERE session_id = ?").all(ready.sessionId))
      .toEqual([{ expression_id: id, task_type: "meaning_recognition" }]);
  });

  it("does not repeat a recognition task the learner has just missed", () => {
    const learner = login();
    const id = seedWord(learner.learner.id, "rule out");
    finishRound(learner.learner.id, [{ id, text: "rule out", answers: [MISS], taskType: "meaning_recognition" }]);
    const ready = preparePracticeSession(learner.learner, { requestId: newId(), size: 8, expressionId: id, easier: true }, { db: db(), now: NOW });
    expect(db().prepare("SELECT task_type FROM practice_session_items WHERE session_id = ?").all(ready.sessionId))
      .toEqual([{ task_type: "definition_match" }]);
  });
});

describe("show a word less often", () => {
  const post = () => new Request("http://localhost/", { method: "POST", body: "{}" });
  const context = (id: string) => ({ params: Promise.resolve({ expressionId: id }) });

  it("rests the word for a month and Undo puts everything back", async () => {
    const learner = login().learner.id;
    const id = seedWord(learner, "take in", { nextAt: new Date(Date.now() + 7 * DAY).toISOString() });
    const before = progress(learner, id);
    expect((await lessOftenRoute(post(), context(id))).status).toBe(200);
    const wait = Date.parse(nextAt(learner, id)!) - Date.now();
    expect(wait).toBeGreaterThan(29 * DAY);
    expect(wait).toBeLessThanOrEqual(30 * DAY);
    // A second tap changes nothing, so Undo still knows the first state.
    expect((await lessOftenRoute(post(), context(id))).status).toBe(200);
    const rested = progress(learner, id);
    rebuildLearningProgress(db(), learner);
    expect(progress(learner, id)).toEqual(rested);

    expect((await undoRoute(post(), context(id))).status).toBe(200);
    expect(progress(learner, id)).toEqual(before);
  });

  it.each([["wrong", MISS], ["right", RIGHT]] as const)("refuses Undo once the word was answered again, %s", async (_name, given) => {
    const learner = login().learner.id;
    const id = seedWord(learner, "take in", { nextAt: new Date(Date.now() + 7 * DAY).toISOString() });
    await lessOftenRoute(post(), context(id));
    answer(learner, id, given, new Date(Date.now() + 1000));
    const after = progress(learner, id);
    expect((await undoRoute(post(), context(id))).status).toBe(409);
    expect(progress(learner, id)).toEqual(after);
  });

  it("belongs to the signed-in learner only", async () => {
    const other = login("judge").learner.id;
    const id = seedWord(other, "take in");
    login("pilot");
    expect((await lessOftenRoute(post(), context(id))).status).toBe(404);
    expect(nextAt(other, id)).toBeNull();
  });

  it("keeps a resting word out of rounds and words of the day", async () => {
    const learner = login().learner.id;
    const id = seedWord(learner, "take in");
    const daily = () => immediate((tx) => chooseDailyWords({
      words: readWordsForDailyChoice(tx, learner, new Date()), lastUsedDay: new Map(), history: [], today: new Date().toISOString().slice(0, 10),
    }), db()).map((pick) => pick.word.expressionId);
    expect(daily()).toContain(id);
    await lessOftenRoute(post(), context(id));
    expect(daily()).not.toContain(id);
    expect(pickSessionWords(learner, 8, { db: db() }).map((word) => word.expressionId)).not.toContain(id);
  });
});

describe("practicing a word before its turn", () => {
  it("never moves a later turn further away or closer after a right answer", () => {
    const learner = login().learner.id;
    const later = at(7 * DAY).toISOString();
    const id = seedWord(learner, "resolve", { nextAt: later });
    for (let index = 0; index < 4; index += 1) answer(learner, id, RIGHT, at(index * MINUTE));
    expect(nextAt(learner, id)).toBe(later);
    rebuildLearningProgress(db(), learner);
    expect(nextAt(learner, id)).toBe(later);
  });

  it("does not climb the intervals by repeating a word on one day", () => {
    const learner = login().learner.id;
    const id = seedWord(learner, "resolve");
    answer(learner, id, RIGHT, NOW);
    for (let index = 1; index < 5; index += 1) answer(learner, id, RIGHT, at(index * MINUTE));
    // Its turn a day and a bit later is the second success: three days, as always.
    const turn = at(DAY + 10 * MINUTE);
    answer(learner, id, RIGHT, turn);
    expect(Date.parse(nextAt(learner, id)!) - turn.getTime()).toBe(3 * DAY);
  });

  it("still gives a word a day after an easy task right after a miss", () => {
    const learner = login().learner.id;
    const id = seedWord(learner, "resolve");
    answer(learner, id, MISS, NOW);
    answer(learner, id, RIGHT, at(MINUTE));
    expect(Date.parse(nextAt(learner, id)!)).toBe(at(MINUTE + DAY).getTime());
  });

  it("starts a round with any chosen word, also one that waits or comes from the starter set", () => {
    const { learner } = login();
    for (const text of ["resolve", "harbour"]) seedWord(learner.id, text);
    const waiting = seedWord(learner.id, "lantern", { nextAt: at(7 * DAY).toISOString() });
    const first = (id: string) => {
      const ready = preparePracticeSession(learner, { requestId: newId(), size: 2, expressionId: id }, { db: db(), now: NOW });
      const row = db().prepare("SELECT expression_id FROM practice_session_items WHERE session_id = ? ORDER BY ordinal LIMIT 1").get(ready.sessionId);
      finishPracticeSession(learner.id, ready.sessionId, { db: db(), now: NOW });
      return row;
    };
    expect(first(waiting)).toEqual({ expression_id: waiting });
    const starter = seedRow(learner.id, newId(), "carry out", "starter", { nextAt: at(7 * DAY).toISOString() });
    expect(first(starter)).toEqual({ expression_id: starter });
  });

  it("puts the chosen word next in an open round, also in a full one", () => {
    const { learner } = login();
    for (let index = 0; index < 8; index += 1) seedWord(learner.id, `item${index}`);
    const open = preparePracticeSession(learner, { requestId: newId(), size: 8 }, { db: db(), now: NOW });
    expect(open.total).toBe(8);
    db().prepare("UPDATE practice_session_items SET status = 'issued' WHERE session_id = ? AND ordinal = 0").run(open.sessionId);
    const waiting = seedWord(learner.id, "lantern", { nextAt: at(7 * DAY).toISOString() });
    const before = db().prepare("SELECT expression_id FROM practice_session_items WHERE session_id = ? ORDER BY ordinal").all(open.sessionId)
      .map((row) => (row as { expression_id: string }).expression_id);
    for (let reload = 0; reload < 2; reload += 1) {
      const joined = preparePracticeSession(learner, { requestId: newId(), size: 8, expressionId: waiting }, { db: db(), now: NOW });
      expect(joined).toMatchObject({ sessionId: open.sessionId, total: 8 });
      expect(db().prepare("SELECT expression_id FROM practice_session_items WHERE session_id = ? ORDER BY ordinal").all(open.sessionId)
        .map((row) => (row as { expression_id: string }).expression_id))
        .toEqual([before[0], waiting, ...before.slice(1, 7)]);
    }
  });

  it("finds a word that was in the starter set before the learner saved it", () => {
    const { learner } = login();
    for (const text of ["resolve", "harbour"]) seedWord(learner.id, text);
    const engineId = seedRow(learner.id, newId(), "carry out", "starter", { nextAt: at(7 * DAY).toISOString() });
    const { expressionId: savedId } = seedExpression(learner.id, { text: "carry out", meaning: "do a task" });
    const ready = preparePracticeSession(learner, { requestId: newId(), size: 2, expressionId: savedId }, { db: db(), now: NOW });
    expect(db().prepare("SELECT expression_id FROM practice_session_items WHERE session_id = ? ORDER BY ordinal LIMIT 1").get(ready.sessionId))
      .toEqual({ expression_id: engineId });
    finishPracticeSession(learner.id, ready.sessionId, { db: db(), now: NOW });
    const easier = preparePracticeSession(learner, { requestId: newId(), size: 8, expressionId: savedId, easier: true }, { db: db(), now: NOW });
    expect(easier.total).toBe(1);
  });

  it("does not put a word without its own meaning into an open round, which a reload would then drop", () => {
    const { learner } = login();
    seedWord(learner.id, "resolve");
    const open = preparePracticeSession(learner, { requestId: newId(), size: 2 }, { db: db(), now: NOW });
    const { expressionId } = seedExpression(learner.id, { text: "carry out", meaning: "" });
    preparePracticeSession(learner, { requestId: newId(), size: 8, expressionId }, { db: db(), now: NOW });
    expect(findActivePracticeSession(learner.id, { db: db(), now: NOW })?.sessionId).toBe(open.sessionId);
  });

  it("keeps a word that is not due out of an open round when it was only saved from a text", () => {
    const { learner } = login();
    seedWord(learner.id, "resolve");
    preparePracticeSession(learner, { requestId: newId(), size: 2 }, { db: db(), now: NOW });
    const waiting = seedWord(learner.id, "lantern", { nextAt: at(7 * DAY).toISOString() });
    expect(addSavedWordToOpenRound(learner.id, waiting, { db: db(), now: NOW })).toBe("not_eligible");
  });
});
