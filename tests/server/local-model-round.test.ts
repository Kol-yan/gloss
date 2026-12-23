// A whole practice round while the model on the person's own computer is off:
// the round still reaches its end on the tasks gloss prepares without a model.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as answerRoute } from "@/app/api/practice/sessions/[sessionId]/answers/route";
import { getDb as db } from "@/server/db";
import { normalizeWord } from "@/server/learning/priority/intake";
import { fundingSource, providerAccessForLearner } from "@/server/models/access";
import { handleAddKey } from "@/server/models/screen-handlers";
import {
  continuePracticePreparation, finishPracticeSession, nextPracticeExercise, preparePracticeSession,
} from "@/server/practice/sessions";
import { LOCAL_PROBLEM_MESSAGES } from "@/shared/local-model-copy";
import { fetchMock, installApp, login, seedExpression } from "./helpers/app";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
installApp();
afterEach(() => vi.unstubAllEnvs());

const WORDS = [
  ["resolve", "find a solution to a problem"], ["outcome", "the way something ends"], ["reluctant", "not willing to do something"],
  ["postpone", "move to a later time"], ["thorough", "complete and careful"],
] as const;

describe("a practice round with a local model that is switched off", () => {
  it("reaches its end, says why an answer was not checked and spends nothing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const server = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "gemma4:12b", object: "model", created: 1, owned_by: "library" }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    vi.stubEnv("GLOSS_LOCAL_MODEL_ADDRESSES", address);

    const { learner } = login();
    const now = new Date().toISOString();
    for (const [index, [text, meaning]] of WORDS.entries()) {
      const { expressionId } = seedExpression(learner.id, { text, meaning });
      // The first word is far enough to be asked for in the learner's own words.
      const ready = index === 0;
      db().prepare(`INSERT INTO word_progress
        (expression_id, learner_id, text, normalized, source, status, band, rung, answers, correct_answers, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'saved', ?, 'core', ?, ?, ?, ?, ?)`)
        .run(expressionId, learner.id, text, normalizeWord(text), ready ? "ready" : "learning", ready ? 3 : 1, ready ? 5 : 0, ready ? 3 : 0, now, now);
      if (ready) db().prepare(`INSERT INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
        VALUES (?, ?, 'know_not_using', ?, ?)`).run(learner.id, expressionId, now, now);
    }
    const added = await handleAddKey(new Request("http://localhost/api", { method: "PUT", body: JSON.stringify({ key: "", address }) }), learner, "local");
    expect(await added.json()).toEqual({ ok: true });
    expect(fundingSource(learner.id)).toBe("byok");
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fetchMock.mockClear();

    const { sessionId } = preparePracticeSession(learner, { requestId: crypto.randomUUID() });
    await continuePracticePreparation(learner.id, sessionId, providerAccessForLearner(learner));
    const feedback: string[] = [];
    let answered = 0;
    for (; answered < 40; answered += 1) {
      const { exercise } = nextPracticeExercise(learner.id, sessionId);
      if (!exercise) break;
      const own = exercise.answerMode === "output";
      const response = await answerRoute(new Request("http://localhost/api", { method: "POST", body: JSON.stringify({
        exerciseId: exercise.exerciseId, answer: own ? "We resolve this problem together." : "", usedHint: false, ...(own ? {} : { dontKnow: true }),
      }) }), { params: Promise.resolve({ sessionId }) });
      expect(response.status).toBe(200);
      const body = await response.json() as { answer: { aiVerdict?: string; feedback?: string } };
      if (body.answer.aiVerdict === "unavailable") feedback.push(body.answer.feedback ?? "");
    }
    // Every task of the round was given and answered; none was dropped.
    const items = db().prepare("SELECT status, COUNT(*) AS n FROM practice_session_items WHERE session_id = ? GROUP BY status").all(sessionId);
    expect(answered).toBeGreaterThan(1);
    expect(items).toEqual([{ status: "answered", n: answered }]);
    expect(nextPracticeExercise(learner.id, sessionId).exercise).toBeNull();
    expect(() => finishPracticeSession(learner.id, sessionId)).not.toThrow();
    expect(feedback.length).toBeGreaterThan(0);
    for (const line of feedback) expect(line).toContain(LOCAL_PROBLEM_MESSAGES.offline);
    // Nothing went to the operator's provider and nothing was charged.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db().prepare("SELECT COALESCE(SUM(COALESCE(actual_cost_micros, max_cost_micros)), 0) AS n FROM usage_reservations WHERE learner_id = ?")
      .get(learner.id)).toEqual({ n: 0 });
  });
});
