import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (callback: () => unknown) => {
    void callback;
  },
}));
vi.mock("@/server/practice/exercise-pool", async () => {
  const { getDb } = await import("@/server/db");
  return {
    takePoolExercise: async (learnerId: string, expressionId: string, rung: 1 | 2 | 3 | 4) => {
      const db = getDb();
      const saved = db.prepare("SELECT text, meaning FROM expressions WHERE id = ? AND learner_id = ?")
        .get(expressionId, learnerId) as { text: string; meaning: string } | undefined;
      if (!saved) throw new Error("Practice word is unavailable");
      return {
        id: crypto.randomUUID(), expressionId, rung,
        sentence: `We can use ${saved.text} in a sentence today.`,
        prompt: "Choose the best answer.",
        options: [saved.text, "another word", "a third word", "a fourth word"],
        answer: saved.text, hint: "A safe hint.",
        example: `Here is an example with ${saved.text} in context.`,
      };
    },
  };
});

import { GET as activeRoute } from "@/app/api/practice/sessions/route";
import { login, installApp, db, seedExpression } from "./helpers/app";
import { previewNextRound } from "@/server/practice/word-source";
import {
  findActivePracticeSession,
  finishPracticeSession,
  getPracticeHint,
  nextPracticeExercise,
  practiceSessionReadiness,
  preparePracticeSession,
  submitPracticeAnswer,
} from "@/server/practice/sessions";

installApp();

function readyItem(
  learnerId: string,
  item: { id: string; expressionId: string; word: string },
  answer: string,
) {
  db().prepare(
    "UPDATE practice_session_items SET status = 'ready', exercise_json = ? WHERE id = ? AND learner_id = ?",
  ).run(
    JSON.stringify({
      id: crypto.randomUUID(),
      expressionId: item.expressionId,
      rung: 1,
      sentence: `We can use ${item.word} in a sentence today.`,
      prompt: "Choose the best answer.",
      options: [answer, "another word", "a third word", "a fourth word"],
      answer,
      hint: "A safe hint.",
      example: `Here is an example with ${item.word} in context.`,
    }),
    item.id,
    learnerId,
  );
}

function prepareTwoReady(login: { learner: { id: string } }) {
  const learner = login.learner;
  const learnerId = learner.id;
  const first = seedExpression(learnerId, { text: "careful" });
  const second = seedExpression(learnerId, { text: "steady" });
  db().prepare("UPDATE expressions SET familiarity = 'known_unused' WHERE id = ?").run(first.expressionId);
  db().prepare("UPDATE expressions SET familiarity = 'known_unused' WHERE id = ?").run(second.expressionId);
  const readiness = preparePracticeSession(learner as never, { requestId: crypto.randomUUID(), size: 2 });
  const items = db().prepare(
    "SELECT id, expression_id, word_text FROM practice_session_items WHERE learner_id = ? AND session_id = ? ORDER BY ordinal",
  ).all(learnerId, readiness.sessionId) as Array<{ id: string; expression_id: string; word_text: string }>;
  for (const item of items) {
    readyItem(learnerId, { id: item.id, expressionId: item.expression_id, word: String(item.word_text) }, String(item.word_text));
  }
  db().prepare("UPDATE practice_sessions SET status = 'ready' WHERE id = ? AND learner_id = ?")
    .run(readiness.sessionId, learnerId);
  return readiness.sessionId;
}

function snapshot(learnerId: string) {
  const words = db().prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ?")
    .get(learnerId) as { n: number };
  const expressions = db().prepare("SELECT COUNT(*) AS n FROM expressions WHERE learner_id = ?")
    .get(learnerId) as { n: number };
  const introduced = db().prepare(
    "SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND introduced_on IS NOT NULL",
  ).get(learnerId) as { n: number };
  return { words: words.n, expressions: expressions.n, introduced: introduced.n };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("practice resume", () => {
  it("resumes the same session and exercise with progress and hint state", () => {
    const learner = login();
    const sessionId = prepareTwoReady(learner);

    const first = nextPracticeExercise(learner.learner.id, sessionId);
    expect(first.status).toBe("ready");
    const exerciseId = first.status === "ready" && first.exercise ? first.exercise.exerciseId : "";
    expect(exerciseId).not.toBe("");

    const active = findActivePracticeSession(learner.learner.id);
    expect(active?.sessionId).toBe(sessionId);

    getPracticeHint(learner.learner.id, sessionId, exerciseId);
    const resumed = nextPracticeExercise(learner.learner.id, sessionId);
    expect(resumed.status).toBe("ready");
    if (resumed.status === "ready" && resumed.exercise) {
      expect(resumed.exercise.exerciseId).toBe(exerciseId);
      expect(resumed.hintUsed ?? false).toBe(true);
    } else {
      throw new Error("expected a resumed exercise");
    }

    const answered = submitPracticeAnswer(learner.learner.id, sessionId, {
      exerciseId,
      answer: String(
        (db().prepare("SELECT word_text FROM practice_session_items WHERE id = ? AND learner_id = ?")
          .get(exerciseId, learner.learner.id) as { word_text: string }).word_text,
      ),
      usedHint: true,
    });
    expect(answered.answer.correct).toBe(true);

    const readiness = practiceSessionReadiness(learner.learner.id, sessionId);
    expect(readiness.answered ?? 0).toBe(1);
    expect(JSON.stringify(readiness)).not.toContain("careful");
  });

  it("keeps learners isolated on the active session lookup", async () => {
    const first = login();
    const second = login();
    const sessionId = prepareTwoReady(first);

    expect(findActivePracticeSession(first.learner.id)?.sessionId).toBe(sessionId);
    expect(findActivePracticeSession(second.learner.id)).toBeNull();

    const response = await activeRoute(new Request("http://localhost/api/practice/sessions"));
    expect(response.status).toBe(200);
  });

  it("reissues the same exercise while it stays open", () => {
    const learner = login();
    const sessionId = prepareTwoReady(learner);
    const first = nextPracticeExercise(learner.learner.id, sessionId);
    const exerciseId = first.status === "ready" && first.exercise ? first.exercise.exerciseId : "";
    const second = nextPracticeExercise(learner.learner.id, sessionId);
    expect(second.status).toBe("ready");
    if (second.status === "ready") expect(second.exercise?.exerciseId).toBe(exerciseId);
  });

  it("preview writes nothing while finish keeps its own changes", () => {
    const learner = login();
    const sessionId = prepareTwoReady(learner);
    const before = snapshot(learner.learner.id);
    const preview = previewNextRound(learner.learner.id, { now: new Date() });
    expect(typeof preview.available).toBe("boolean");
    expect(snapshot(learner.learner.id)).toEqual(before);

    const summary = finishPracticeSession(learner.learner.id, sessionId);
    expect(typeof summary.nextRoundAvailable).toBe("boolean");
    expect(findActivePracticeSession(learner.learner.id)).toBeNull();
    expect(snapshot(learner.learner.id).words).toBe(before.words);
  });

  it("reports the earliest honest return date when words are due later", () => {
    const learner = login();
    const sessionId = prepareTwoReady(learner);
    // Close the draft session so its words are not reserved by an open round.
    db().prepare("UPDATE practice_sessions SET status = 'finished' WHERE id = ? AND learner_id = ?")
      .run(sessionId, learner.learner.id);
    const now = new Date();
    const later = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000).toISOString();
    const sooner = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
    db().prepare("UPDATE word_progress SET next_at = ? WHERE learner_id = ?").run(later, learner.learner.id);
    const one = db().prepare("SELECT expression_id FROM word_progress WHERE learner_id = ? LIMIT 1")
      .get(learner.learner.id) as { expression_id: string };
    db().prepare("UPDATE word_progress SET next_at = ? WHERE learner_id = ? AND expression_id = ?")
      .run(sooner, learner.learner.id, one.expression_id);

    const preview = previewNextRound(learner.learner.id, { now });
    expect(preview.available).toBe(false);
    expect(preview.nextAt).toBe(sooner);
  });
});
