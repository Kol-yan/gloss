import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, Expression, ExpressionsResponse, WordsResponse } from "@/shared/contracts";
import { installAfterResponseForTests, type AfterResponseTask } from "@/server/after-response";
import { preparePracticeSession } from "@/server/practice/sessions";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { POST as captureRoute } from "@/app/api/expressions/capture/route";
import { GET as listRoute } from "@/app/api/expressions/route";
import { GET as wordsRoute } from "@/app/api/words/route";
import { chatReply, db, fetchMock, installApp, login, postJson, requestId, seedExpression } from "./helpers/app";

installApp();

const afterResponseTasks: AfterResponseTask[] = [];
beforeEach(() => {
  afterResponseTasks.length = 0;
  installAfterResponseForTests((task) => afterResponseTasks.push(task));
});
afterEach(() => installAfterResponseForTests());

const capture = (body: unknown) => postJson(captureRoute, body);
const count = (table: string, learnerId: string) =>
  (db().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE learner_id = ?`).get(learnerId) as { n: number }).n;

async function captured(body: unknown): Promise<{ expression: Expression; created: boolean }> {
  const response = await capture(body);
  expect(response.status).toBe(200);
  const json = await response.json();
  return { expression: Expression.parse(json.expression), created: json.created };
}

async function runAfterResponseTasks(): Promise<void> {
  while (afterResponseTasks.length) await afterResponseTasks.shift()?.();
}

function meaningFillReservations(learnerId: string): number {
  return (db().prepare(`SELECT COUNT(*) AS n FROM usage_reservations
    WHERE learner_id = ? AND role = 'word_meaning'`).get(learnerId) as { n: number }).n;
}

describe("POST /api/expressions/capture", () => {
  it("saves a selected word to My words without a model call or evidence", async () => {
    const { learner } = login();
    const { expression, created } = await captured({ text: "  serendipity\n" });

    expect(created).toBe(true);
    expect(expression).toMatchObject({ text: "serendipity", meaning: "", familiarity: "new", ipa: null });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(count("usage_reservations", learner.id)).toBe(0);
    expect(count("evidence_events", learner.id)).toBe(0);
    expect(db().prepare("SELECT provider, model, status FROM check_runs WHERE learner_id = ?").all(learner.id))
      .toEqual([{ provider: "capture", model: "none", status: "ok" }]);
    expect(db().prepare("SELECT category, status, original, replacement FROM suggestions WHERE learner_id = ?")
      .all(learner.id)).toEqual([
      { category: "expression", status: "accepted", original: "serendipity", replacement: "serendipity" },
    ]);

    const list = ExpressionsResponse.parse(await (await listRoute()).json());
    expect(list.expressions).toEqual([
      expect.objectContaining({ expression: expression, entries: [], due: true }),
    ]);
    const words = WordsResponse.parse(await (await wordsRoute(new Request("http://localhost/api/words"))).json());
    expect(words.words).toContainEqual(expect.objectContaining({
      expression: expect.objectContaining({ text: "serendipity", meaning: "" }),
      reason: expect.any(String),
    }));
    expect(words.words.filter((word) => word.expression.text === "serendipity")).toHaveLength(1);
  });

  it("stores an inflected capture by its base form and keeps the encountered form in its example", async () => {
    const { learner } = login();
    const sentence = "They kept playing along with the joke.";
    const { expression, created } = await captured({ text: "playing along", sentence });

    expect(created).toBe(true);
    expect(expression.text).toBe("play along");
    expect(db().prepare("SELECT text, source_sentence FROM expressions WHERE learner_id = ?")
      .get(learner.id)).toEqual({ text: "play along", source_sentence: sentence });

    const words = WordsResponse.parse(await (await wordsRoute(new Request("http://localhost/api/words"))).json());
    expect(words.words.find((word) => word.expression.text === "play along")?.example).toBe(sentence);
  });

  it("normalizes only the reviewed capture forms and keeps their source sentences", async () => {
    const { learner } = login();
    const captures = [
      { surface: "shows", base: "show", sentence: "She shows her work." },
      { surface: "opened", base: "open", sentence: "I opened the door." },
      { surface: "came across", base: "come across", sentence: "I came across a useful book." },
    ] as const;

    for (const { surface, base, sentence } of captures) {
      const saved = await captured({ text: surface, meaning: "Fixture meaning.", sentence });
      expect(saved, surface).toMatchObject({ created: true, expression: { text: base } });
    }

    const stored = db().prepare("SELECT text, source_sentence FROM expressions WHERE learner_id = ? ORDER BY text")
      .all(learner.id);
    expect(stored).toEqual(captures.map(({ base, sentence }) => ({ text: base, source_sentence: sentence }))
      .sort((left, right) => left.text.localeCompare(right.text)));
  });

  it("keeps ordinary captured words distinct from suffix lookalikes", async () => {
    const { learner } = login();
    const first = await captured({ text: "be", meaning: "To exist." });
    expect(first).toMatchObject({ created: true, expression: { text: "be" } });
    const see = await captured({ text: "see", meaning: "To perceive visually." });
    expect(see).toMatchObject({ created: true, expression: { text: "see" } });
    const cloth = await captured({ text: "cloth", meaning: "Fabric." });
    expect(cloth).toMatchObject({ created: true, expression: { text: "cloth" } });

    for (const text of ["red", "bed", "feed", "yes", "seed", "ring", "clothing"]) {
      const sentence = text === "seed" ? "I planted a seed." : undefined;
      const saved = await captured({ text, meaning: "Fixture meaning.", sentence });
      expect(saved, text).toMatchObject({ created: true, expression: { text } });
    }

    const stored = db().prepare("SELECT text, source_sentence FROM expressions WHERE learner_id = ? ORDER BY text")
      .all(learner.id) as { text: string; source_sentence: string | null }[];
    expect(stored).toEqual([
      { text: "be", source_sentence: null },
      { text: "bed", source_sentence: null },
      { text: "cloth", source_sentence: null },
      { text: "clothing", source_sentence: null },
      { text: "feed", source_sentence: null },
      { text: "red", source_sentence: null },
      { text: "ring", source_sentence: null },
      { text: "see", source_sentence: null },
      { text: "seed", source_sentence: "I planted a seed." },
      { text: "yes", source_sentence: null },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("merges a genuine saved form by its base and keeps the first example while updating its meaning", async () => {
    const { learner } = login();
    const sentence = "They played chess yesterday.";
    const first = await captured({ text: "played", meaning: "Used for an activity.", sentence });
    expect(first).toMatchObject({ created: true, expression: { text: "play" } });

    const duplicate = await captured({ text: "play", meaning: "Another meaning.", sentence: "A new example." });
    expect(duplicate).toMatchObject({ created: false, expression: { text: "play", meaning: "Another meaning." } });
    const stored = db().prepare("SELECT text, meaning, source_sentence FROM expressions WHERE learner_id = ?")
      .all(learner.id);
    expect(stored).toEqual([{ text: "play", meaning: "Another meaning.", source_sentence: sentence }]);
  });

  it("returns an empty meaning, then fills it after the response", async () => {
    const { learner } = login();
    fetchMock.mockResolvedValue(chatReply({ meaning: "Unwilling to do something." }));

    const response = await capture({ text: "serendipity", sentence: "They found the place by serendipity." });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ expression: { text: "serendipity", meaning: "" }, created: true });
    expect(afterResponseTasks).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(meaningFillReservations(learner.id)).toBe(0);

    const pendingWords = WordsResponse.parse(await (await wordsRoute(new Request("http://localhost/api/words"))).json());
    expect(pendingWords.words.find((word) => word.expression.text === "serendipity")?.expression.meaning).toBe("");

    await runAfterResponseTasks();

    const expressions = ExpressionsResponse.parse(await (await listRoute()).json());
    expect(expressions.expressions[0].expression.meaning).toBe("Unwilling to do something.");
    const words = WordsResponse.parse(await (await wordsRoute(new Request("http://localhost/api/words"))).json());
    expect(words.words.find((word) => word.expression.text === "serendipity")?.expression.meaning)
      .toBe("Unwilling to do something.");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(meaningFillReservations(learner.id)).toBe(1);
  });

  it("retries a failed meaning fill three times and leaves the word pending", async () => {
    const { learner } = login();
    fetchMock.mockResolvedValue(Response.json({ error: { code: 500, message: "mock failure" } }, { status: 500 }));

    const response = await capture({ text: "serendipity" });
    expect(response.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();

    await runAfterResponseTasks();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(meaningFillReservations(learner.id)).toBe(3);
    const expressions = ExpressionsResponse.parse(await (await listRoute()).json());
    expect(expressions.expressions[0].expression.meaning).toBe("");
    expect(afterResponseTasks).toHaveLength(0);
  });

  it("does not schedule a fill for a meaning the learner already supplied", async () => {
    const { learner } = login();

    const first = await captured({ text: "reluctant", meaning: "Not willing to do something." });
    const duplicate = await captured({ text: "reluctant" });
    expect(first.created).toBe(true);
    expect(duplicate).toMatchObject({ created: false, expression: { meaning: "Not willing to do something." } });
    expect(afterResponseTasks).toHaveLength(0);

    await runAfterResponseTasks();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(meaningFillReservations(learner.id)).toBe(0);
  });

  it("schedules only one fill for an unchanged duplicate and puts the filled word into practice", async () => {
    const { learner } = login();
    fetchMock.mockResolvedValue(chatReply({ meaning: "A happy chance discovery." }));

    const first = await capture({ text: "serendipity", sentence: "They found the place by serendipity." });
    const duplicate = await capture({ text: "SERENDIPITY", sentence: "They found the place by serendipity." });
    expect(first.status).toBe(200);
    expect(duplicate.status).toBe(200);
    expect(afterResponseTasks).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();

    await runAfterResponseTasks();

    expect(fetchMock).toHaveBeenCalledOnce();
    const readiness = preparePracticeSession(learner, { requestId: requestId(), size: 1 });
    expect(readiness.total).toBe(1);
    expect(db().prepare(`SELECT word_text, meaning FROM practice_session_items
      WHERE learner_id = ? AND session_id = ?`).all(learner.id, readiness.sessionId))
      .toEqual([{ word_text: "serendipity", meaning: "A happy chance discovery." }]);

    const afterFillDuplicate = await capture({ text: "serendipity", sentence: "They found the place by serendipity." });
    expect(afterFillDuplicate.status).toBe(200);
    expect(afterResponseTasks).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps one entry per word, updates explicit meanings, and keeps the first example", async () => {
    const { learner } = login();
    const sentence = "We should get the ball rolling before the meeting.";
    const first = await captured({ text: "Get the ball  rolling", familiarity: "known_unused", sentence });
    expect(first.expression).toMatchObject({ text: "Get the ball rolling", familiarity: "known_unused" });

    const again = await captured({
      text: "get THE ball rolling",
      meaning: "  start  something ",
      sentence: "A different example should not replace the first one.",
    });
    expect(again).toEqual({ created: false, expression: { ...first.expression, meaning: "start something" } });

    const kept = await captured({ text: "get the ball rolling", meaning: "another meaning" });
    expect(kept.expression.meaning).toBe("another meaning");
    expect(count("expressions", learner.id)).toBe(1);
    expect(count("check_runs", learner.id)).toBe(1);
    const words = WordsResponse.parse(await (await wordsRoute(new Request("http://localhost/api/words"))).json());
    expect(words.words.find((word) => word.expression.text === first.expression.text)?.example).toBe(sentence);
  });

  it("stores a captured source sentence in My words without replacing the learner's meaning", async () => {
    login();
    const sentence = "We carry out careful checks before each delivery.";
    const { expression, created } = await captured({
      text: "carry out",
      meaning: "To perform a task.",
      sentence,
    });
    expect(created).toBe(true);
    expect(expression.meaning).toBe("To perform a task.");
    const words = WordsResponse.parse(await (await wordsRoute(new Request("http://localhost/api/words"))).json());
    expect(words.words.find((word) => word.expression.text === "carry out")).toMatchObject({
      expression: { meaning: "To perform a task." },
      example: sentence,
    });
  });

  it("uses a starter meaning and example in My words when a captured word has no meaning", async () => {
    login();
    const sentence = "We carry out careful checks before each delivery.";
    const { expression, created } = await captured({ text: "carry out", sentence });
    expect(created).toBe(true);
    expect(expression.meaning).toBe("");
    expect(afterResponseTasks).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();

    const response = await wordsRoute(new Request("http://localhost/api/words"));
    const body = WordsResponse.parse(await response.json());
    const word = body.words.find((entry) => entry.expression.text === "carry out");
    expect(word).toMatchObject({
      expression: { meaning: expect.any(String) },
      example: sentence,
      reason: expect.any(String),
    });
    expect(word?.expression.meaning.length).toBeGreaterThan(0);
    expect(word?.example).toBe(sentence);
    expect(body.words.filter((entry) => entry.expression.text === "carry out")).toHaveLength(1);
  });

  it("rolls back a failed capture and lets a retry save exactly one entry", async () => {
    const { learner } = login();
    const sentence = "We can recover this phrase after the database is available.";
    db().exec(`CREATE TRIGGER fail_capture BEFORE INSERT ON expressions
      WHEN NEW.text = 'recoverable phrase'
      BEGIN SELECT RAISE(ABORT, 'capture failure'); END`);

    const failed = await capture({ text: "recoverable phrase", sentence });
    expect(failed.status).toBe(500);
    expect(count("expressions", learner.id)).toBe(0);
    expect(count("check_runs", learner.id)).toBe(0);
    expect(count("suggestions", learner.id)).toBe(0);

    db().exec("DROP TRIGGER fail_capture");
    expect(await captured({ text: "recoverable phrase", sentence })).toMatchObject({
      created: true,
      expression: { text: "recoverable phrase" },
    });
    expect(await captured({ text: "recoverable phrase", sentence })).toMatchObject({ created: false });
    expect(count("expressions", learner.id)).toBe(1);
    const words = WordsResponse.parse(await (await wordsRoute(new Request("http://localhost/api/words"))).json());
    expect(words.words.find((word) => word.expression.text === "recoverable phrase")?.example).toBe(sentence);
  });

  it("recognizes an expression saved from the editor without changing its meaning", async () => {
    const { learner } = login();
    const seeded = seedExpression(learner.id, { text: "unlikely to happen", meaning: "not likely" });
    const { expression, created } = await captured({ text: "Unlikely to happen" });
    expect(created).toBe(false);
    expect(expression).toMatchObject({ id: seeded.expressionId, meaning: "not likely" });
  });

  it("never shows or reuses another learner's words", async () => {
    const a = login();
    const mine = await captured({ text: "ubiquitous" });
    const b = login();
    const theirs = await captured({ text: "ubiquitous" });
    expect(theirs.created).toBe(true);
    expect(theirs.expression.id).not.toBe(mine.expression.id);
    expect(count("expressions", a.learner.id)).toBe(1);
    expect(count("expressions", b.learner.id)).toBe(1);
  });

  it("requires a session", async () => {
    const response = await capture({ text: "word" });
    expect(response.status).toBe(401);
    expect(ApiError.parse(await response.json()).error.code).toBe("unauthorized");
  });

  it("rejects text that is not a short word or phrase", async () => {
    const { learner } = login();
    for (const body of [
      {},
      { text: "" },
      { text: "   " },
      { text: "1234 ..." },
      { text: "a".repeat(81) },
      { text: "word", meaning: "m".repeat(201) },
      { text: "word", sentence: "s".repeat(201) },
      { text: "word", familiarity: "expert" },
      { text: "word", pageUrl: "https://example.com/" },
      { text: 42 },
    ]) {
      const response = await capture(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(ApiError.parse(await response.json()).error.code).toBe("invalid_request");
    }
    const huge = await captureRoute(new Request("http://localhost/api/test", {
      method: "POST",
      body: JSON.stringify({ text: "word", meaning: " ".repeat(5_000) }),
    }));
    expect(huge.status).toBe(413);
    expect(ApiError.parse(await huge.json()).error.message).toBe("Request body is too large.");
    expect(count("expressions", learner.id)).toBe(0);
  });

  it("accepts the length limit exactly", async () => {
    login();
    const text = "a".repeat(80);
    expect((await captured({ text })).expression.text).toBe(text);
  });

  it("saves constructor exactly without prototype normalization", async () => {
    const { learner } = login();
    const { expression, created } = await captured({ text: "constructor", meaning: "Fixture meaning." });
    expect(created).toBe(true);
    expect(expression.text).toBe("constructor");
    expect(db().prepare("SELECT text FROM expressions WHERE learner_id = ?").get(learner.id))
      .toEqual({ text: "constructor" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("saves constructor function exactly with its source sentence intact", async () => {
    const { learner } = login();
    const sentence = "The constructor function creates an object.";
    const { expression, created } = await captured({
      text: "constructor function",
      meaning: "Fixture meaning.",
      sentence,
    });
    expect(created).toBe(true);
    expect(expression.text).toBe("constructor function");
    expect(db().prepare("SELECT text, source_sentence FROM expressions WHERE learner_id = ?").get(learner.id))
      .toEqual({ text: "constructor function", source_sentence: sentence });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
