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
import { containsPhrase } from "@/server/practice/text";
import {
  findActivePracticeSession,
  finishPracticeSession,
  getPracticeHint,
  nextPracticeExercise,
  practiceSessionReadiness,
  preparePracticeSession,
  recordPracticeFamiliarity,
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

    const expressionId = (db().prepare("SELECT expression_id FROM practice_session_items WHERE id = ? AND learner_id = ?")
      .get(exerciseId, learner.learner.id) as { expression_id: string }).expression_id;
    db().prepare(`UPDATE practice_word_data SET origin = 'From a documented source', updated_at = ?
      WHERE learner_id = ? AND expression_id = ?`)
      .run(new Date().toISOString(), learner.learner.id, expressionId);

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

  it.each([false, true])("keeps the meaning answer hidden when resuming stored hints (unsafe saved hints: %s)", (includeUnsafeHints) => {
    const learner = login();
    const sessionId = prepareTwoReady(learner);
    const first = nextPracticeExercise(learner.learner.id, sessionId);
    if (first.status !== "ready" || !first.exercise) throw new Error("expected a ready exercise");
    const exerciseId = first.exercise.exerciseId;
    const item = db().prepare(`SELECT expression_id, word_text, meaning FROM practice_session_items
      WHERE id = ? AND learner_id = ? AND session_id = ?`)
      .get(exerciseId, learner.learner.id, sessionId) as { expression_id: string; word_text: string; meaning: string };
    const snapshot: Record<string, unknown> = {
      id: crypto.randomUUID(),
      expressionId: item.expression_id,
      rung: 1,
      sentence: `We can use ${item.word_text} in a sentence today.`,
      prompt: "Choose the meaning of the expression.",
      options: [item.meaning, "another meaning", "a third meaning", "a fourth meaning"],
      answer: item.meaning,
      hint: "A safe hint.",
      example: `Here is an example with ${item.word_text} in context.`,
    };
    if (includeUnsafeHints) {
      snapshot.hintSteps = [
        "Origin: a stored note. Structure: a useful form.",
        "Common phrases: a relevant phrase.",
        `Meaning: ${item.meaning}`,
      ];
    }
    db().prepare(`UPDATE practice_word_data SET origin = 'From a documented source',
      morphology = 'A base form with no added ending', part_of_speech = 'adjective',
      collocations_json = ?, confusables_json = '[]', translation = NULL, updated_at = ?
      WHERE learner_id = ? AND expression_id = ?`)
      .run(JSON.stringify(["exercise caution", "plan ahead"]), new Date().toISOString(), learner.learner.id, item.expression_id);
    db().prepare("UPDATE practice_session_items SET exercise_json = ? WHERE id = ? AND learner_id = ?")
      .run(JSON.stringify(snapshot), exerciseId, learner.learner.id);

    const resumed = nextPracticeExercise(learner.learner.id, sessionId);
    expect(resumed.status).toBe("ready");
    if (resumed.status !== "ready" || !resumed.exercise) throw new Error("expected the stored exercise to resume");
    expect(resumed.exercise.exerciseId).toBe(exerciseId);
    expect(resumed.exercise.taskType).toBe("meaning_recognition");
    expect(resumed.exercise.hintStepCount).toBe(2);

    for (let level = 1; level <= resumed.exercise.hintStepCount; level += 1) {
      const result = getPracticeHint(learner.learner.id, sessionId, exerciseId);
      expect(result.level).toBe(level);
      expect(containsPhrase(result.hint, item.meaning)).toBe(false);
      expect(containsPhrase(result.hint, item.word_text)).toBe(false);
    }
  });

  it.each([
    { taskType: "context_recall", storedType: "meaning_to_word", sentence: "The instructions used few words and left no doubt." },
    { taskType: "example_completion", storedType: "cloze", sentence: "The team made a ___ decision." },
  ] as const)("resumes the saved $taskType format", ({ taskType, storedType, sentence }) => {
    const learner = login();
    const sessionId = prepareTwoReady(learner);
    const item = db().prepare(`SELECT id, expression_id, word_text FROM practice_session_items
      WHERE learner_id = ? AND session_id = ? ORDER BY ordinal LIMIT 1`)
      .get(learner.learner.id, sessionId) as { id: string; expression_id: string; word_text: string };
    db().prepare(`UPDATE practice_session_items SET task_type = ?, exercise_json = ?
      WHERE id = ? AND learner_id = ? AND session_id = ?`).run(storedType, JSON.stringify({
      id: crypto.randomUUID(),
      expressionId: item.expression_id,
      rung: 4,
      taskType,
      answerMode: "typed",
      sentence,
      context: taskType === "context_recall" ? sentence : null,
      prompt: taskType === "context_recall" ? "Which expression fits this context?" : "Complete the sentence.",
      options: null,
      answer: item.word_text,
      acceptedAnswers: [item.word_text],
      hint: "A safe hint.",
      example: `The team made a ${item.word_text} decision.`,
    }), item.id, learner.learner.id, sessionId);

    const resumed = nextPracticeExercise(learner.learner.id, sessionId);
    expect(resumed.status).toBe("ready");
    if (resumed.status !== "ready" || !resumed.exercise) throw new Error("expected the saved exercise to resume");
    expect(resumed.exercise).toMatchObject({ taskType, answerMode: "typed", rung: 4, sentence });
    const again = nextPracticeExercise(learner.learner.id, sessionId);
    expect(again.status).toBe("ready");
    if (again.status === "ready" && again.exercise) {
      expect(again.exercise.exerciseId).toBe(resumed.exercise.exerciseId);
      expect(again.exercise.taskType).toBe(taskType);
    } else {
      throw new Error("expected the saved exercise to remain resumable");
    }
    submitPracticeAnswer(learner.learner.id, sessionId, {
      exerciseId: resumed.exercise.exerciseId,
      answer: item.word_text,
      usedHint: false,
    });
    expect(db().prepare("SELECT rung, task_type FROM word_practice_events WHERE id = ? AND learner_id = ?")
      .get(resumed.exercise.exerciseId, learner.learner.id)).toEqual({ rung: 4, task_type: storedType });
  });

  it("shows the meaning as the cue of a resumed context task, never the word itself", () => {
    const learner = login();
    const sessionId = prepareTwoReady(learner);
    const item = db().prepare(`SELECT id, expression_id, word_text, meaning FROM practice_session_items
      WHERE learner_id = ? AND session_id = ? ORDER BY ordinal LIMIT 1`)
      .get(learner.learner.id, sessionId) as { id: string; expression_id: string; word_text: string; meaning: string };
    const sentence = "The instructions used few words and left no doubt.";
    db().prepare(`UPDATE practice_session_items SET task_type = 'meaning_to_word', exercise_json = ?
      WHERE id = ? AND learner_id = ? AND session_id = ?`).run(JSON.stringify({
      id: crypto.randomUUID(), expressionId: item.expression_id, rung: 4, taskType: "context_recall",
      answerMode: "typed", sentence, context: sentence, prompt: "Which expression fits this context?",
      options: null, answer: item.word_text, acceptedAnswers: [item.word_text],
      example: `The team made a ${item.word_text} decision.`,
    }), item.id, learner.learner.id, sessionId);
    const resumed = nextPracticeExercise(learner.learner.id, sessionId);
    if (resumed.status !== "ready" || !resumed.exercise) throw new Error("expected the saved exercise to resume");
    expect(resumed.exercise.taskType).toBe("context_recall");
    expect(resumed.exercise.sentence).toBe(sentence);
    expect(resumed.exercise.prompt).toBe(item.meaning);
    expect(resumed.exercise.prompt).not.toBe(resumed.exercise.instruction);
    expect(containsPhrase(resumed.exercise.prompt, item.word_text)).toBe(false);
  });

  it("falls back when a saved typed task has duplicate accepted answers", () => {
    const learner = login();
    const sessionId = prepareTwoReady(learner);
    const item = db().prepare(`SELECT id, expression_id, word_text FROM practice_session_items
      WHERE learner_id = ? AND session_id = ? ORDER BY ordinal LIMIT 1`)
      .get(learner.learner.id, sessionId) as { id: string; expression_id: string; word_text: string };
    db().prepare(`UPDATE practice_session_items SET task_type = 'meaning_to_word', exercise_json = ?
      WHERE id = ? AND learner_id = ? AND session_id = ?`).run(JSON.stringify({
      id: crypto.randomUUID(), expressionId: item.expression_id, rung: 4, taskType: "context_recall",
      answerMode: "typed", sentence: "The situation calls for this expression.",
      context: "The situation calls for this expression.", prompt: "Write the expression that fits.",
      options: null, answer: item.word_text, acceptedAnswers: [item.word_text, item.word_text],
      example: `The team made a ${item.word_text} decision.`,
    }), item.id, learner.learner.id, sessionId);

    const resumed = nextPracticeExercise(learner.learner.id, sessionId);
    expect(resumed.status).toBe("ready");
    if (resumed.status !== "ready" || !resumed.exercise) throw new Error("expected a ready fallback");
    expect(resumed.exercise).toMatchObject({ taskType: "define_in_own_words", answerMode: "output", isFallback: true });
  });

  it("grades an alternate validated answer when resuming a typed context task", () => {
    const learner = login();
    const sessionId = prepareTwoReady(learner);
    const issued = nextPracticeExercise(learner.learner.id, sessionId);
    if (issued.status !== "ready" || !issued.exercise) throw new Error("expected an issued exercise");
    const item = db().prepare(`SELECT expression_id, word_text FROM practice_session_items
      WHERE id = ? AND learner_id = ? AND session_id = ?`)
      .get(issued.exercise.exerciseId, learner.learner.id, sessionId) as { expression_id: string; word_text: string };
    db().prepare("UPDATE practice_session_items SET exercise_json = ? WHERE id = ? AND learner_id = ?")
      .run(JSON.stringify({
        id: issued.exercise.exerciseId, expressionId: item.expression_id, rung: 4,
        taskType: "context_recall", answerMode: "typed",
        sentence: "The person checked the details before sending the report.",
        context: "The person checked the details before sending the report.",
        prompt: "Write the expression that fits this situation.", options: null,
        answer: item.word_text, acceptedAnswers: [item.word_text, "cautious"],
        example: `The ${item.word_text} person reviewed the report.`,
      }), issued.exercise.exerciseId, learner.learner.id);

    const result = submitPracticeAnswer(learner.learner.id, sessionId, {
      exerciseId: issued.exercise.exerciseId, answer: "cautious", usedHint: false,
    });
    expect(result.answer.correct).toBe(true);
  });

  it("invalidates a resumable session when a snapshotted meaning changes", () => {
    const learner = login();
    const sessionId = prepareTwoReady(learner);
    const item = db().prepare(`SELECT expression_id FROM practice_session_items
      WHERE learner_id = ? AND session_id = ? ORDER BY ordinal LIMIT 1`)
      .get(learner.learner.id, sessionId) as { expression_id: string };
    db().prepare("UPDATE expressions SET meaning = 'a changed meaning' WHERE id = ? AND learner_id = ?")
      .run(item.expression_id, learner.learner.id);

    expect(findActivePracticeSession(learner.learner.id)).toBeNull();
    expect(db().prepare("SELECT status FROM practice_sessions WHERE id = ? AND learner_id = ?")
      .get(sessionId, learner.learner.id)).toEqual({ status: "failed" });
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

  it("records first-sight familiarity after reveal and exposes it again on resume", () => {
    const learner = login();
    const sessionId = prepareTwoReady(learner);
    const firstItem = db().prepare(`SELECT expression_id FROM practice_session_items
      WHERE learner_id = ? AND session_id = ? ORDER BY ordinal LIMIT 1`).get(learner.learner.id, sessionId) as { expression_id: string };
    db().prepare("UPDATE expressions SET familiarity = 'new' WHERE learner_id = ? AND id = ?")
      .run(learner.learner.id, firstItem.expression_id);
    db().prepare("UPDATE word_progress SET status = 'learning', word_check_answer = NULL WHERE learner_id = ? AND expression_id = ?")
      .run(learner.learner.id, firstItem.expression_id);
    const first = nextPracticeExercise(learner.learner.id, sessionId);
    if (first.status !== "ready" || !first.exercise) throw new Error("expected a ready exercise");
    expect(first.exercise.familiarityQuestion).toBe(true);

    const answer = submitPracticeAnswer(learner.learner.id, sessionId, {
      exerciseId: first.exercise.exerciseId,
      answer: String((db().prepare("SELECT word_text FROM practice_session_items WHERE id = ? AND learner_id = ?")
        .get(first.exercise.exerciseId, learner.learner.id) as { word_text: string }).word_text),
      usedHint: false,
    });
    const resumed = nextPracticeExercise(learner.learner.id, sessionId);
    expect(resumed.pendingFamiliarity).toMatchObject({
      exercise: { exerciseId: first.exercise.exerciseId, familiarityQuestion: true },
      answer: answer.answer,
    });

    const recorded = recordPracticeFamiliarity(learner.learner.id, sessionId, {
      exerciseId: first.exercise.exerciseId,
      rating: "know_not_using",
    });
    const repeated = recordPracticeFamiliarity(learner.learner.id, sessionId, {
      exerciseId: first.exercise.exerciseId,
      rating: "actively_using",
    });
    expect(recorded).toMatchObject({ rating: "know_not_using", recorded: true });
    expect(repeated).toMatchObject({ rating: "know_not_using", recorded: true });
    expect(nextPracticeExercise(learner.learner.id, sessionId).pendingFamiliarity).toBeNull();
  });

  it("takes a word out of learning once when the learner answers I use it", () => {
    const learner = login();
    const sessionId = prepareTwoReady(learner);
    const first = nextPracticeExercise(learner.learner.id, sessionId);
    if (first.status !== "ready" || !first.exercise) throw new Error("expected a ready exercise");
    const { exerciseId } = first.exercise;
    const item = db().prepare("SELECT expression_id, word_text FROM practice_session_items WHERE id = ?")
      .get(exerciseId) as { expression_id: string; word_text: string };
    submitPracticeAnswer(learner.learner.id, sessionId, { exerciseId, answer: item.word_text, usedHint: false });
    const known = () => db().prepare("SELECT status, known_since, next_at FROM word_progress WHERE expression_id = ?")
      .get(item.expression_id) as { status: string; known_since: string | null; next_at: string };

    recordPracticeFamiliarity(learner.learner.id, sessionId, { exerciseId, rating: "actively_using" });
    expect(known().known_since).not.toBeNull();
    expect(Date.parse(known().next_at) - Date.now()).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);

    // The word came back since; a repeated request must not retire it again.
    db().prepare("UPDATE word_progress SET known_since = NULL, status = 'learning' WHERE expression_id = ?").run(item.expression_id);
    recordPracticeFamiliarity(learner.learner.id, sessionId, { exerciseId, rating: "actively_using" });
    expect(known()).toMatchObject({ known_since: null, status: "learning" });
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
