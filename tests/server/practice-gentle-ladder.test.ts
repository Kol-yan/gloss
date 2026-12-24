import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
import { starterSet } from "@/server/learning/starter";
import { recordAnswer, familiarityAfterMisses } from "@/server/learning/priority/rules";
import type { StoredWord } from "@/server/learning/priority/types";
import { givesMeaningAway } from "@/server/practice/content-rules";
import { nextPracticeExercise, outputTaskPresentation, preparePracticeSession } from "@/server/practice/sessions";
import { standInTasks } from "@/server/practice/stand-in";
import { taskAnswerMode, type PracticeTaskType } from "@/server/practice/pedagogy";
import { newId } from "@/server/ids";
import { followWord, type Answer, type Familiarity } from "../../eval/sim/practice-ladder/run";
import { db, installApp, login, seedExpression } from "./helpers/app";

const kinds = (familiarity: Familiarity, answers: Answer[]) =>
  followWord({ familiarity, answers, text: "bottleneck" }).map((meeting) => meeting.taskType as PracticeTaskType);
const rungs = (answers: Answer[]) => followWord({ familiarity: "seen_in_context", answers, text: "bottleneck" }).map((meeting) => meeting.rung);
const RECOGNITION = ["meaning_recognition", "definition_match"];

describe("a word over its rounds, planned by the real session code", () => {
  it("keeps an unknown word on recognition for three meetings and then on a choice", () => {
    const path = kinds("unknown", Array(6).fill("right"));
    expect(path.slice(0, 3).every((kind) => RECOGNITION.includes(kind)), path.join()).toBe(true);
    expect(path[3]).toBe("cloze");
    expect(taskAnswerMode(path[4])).toBe("typed");
  });

  it("leaves a word that is always missed on recognition", () => {
    for (const familiarity of ["unknown", "seen_in_context", "know_not_using"] as const) {
      const path = kinds(familiarity, Array(6).fill("wrong"));
      expect(path.every((kind) => RECOGNITION.includes(kind)), path.join()).toBe(true);
      path.slice(1).forEach((kind, index) => expect(kind).not.toBe(path[index]));
    }
  });

  it("moves the stored rung by clean answers and misses only", () => {
    expect(rungs(["right", "right", "wrong", "hint", "almost", "right", "right"])).toEqual([1, 2, 3, 2, 2, 2, 3]);
  });

  it("gives easy tasks again after three misses since the learner's answer", () => {
    const path = kinds("know_not_using", ["right", "right", "right", "wrong", "right", "wrong", "right", "wrong", "right", "right"]);
    expect(taskAnswerMode(path[7]), path.join()).toBe("typed");
    expect(RECOGNITION).toContain(path[8]);
    expect(taskAnswerMode(path[9])).toBe("choice");
  });
});

describe("the learner's answer about a word", () => {
  it("falls to seen before after three misses and is never raised by practice", () => {
    expect(familiarityAfterMisses("actively_using", 2)).toBe("actively_using");
    expect(familiarityAfterMisses("actively_using", 3)).toBe("seen_in_context");
    expect(familiarityAfterMisses("know_not_using", 3)).toBe("seen_in_context");
    expect(familiarityAfterMisses("unknown", 9)).toBe("unknown");
  });

  it("does not raise the rung for a hinted or almost right answer", () => {
    const word = { expressionId: "w", status: "learning", rung: 3, consecutiveErrors: 0, knownSince: null } as StoredWord;
    const answer = { expressionId: "w", rung: 3, productive: false, correct: true, usedHint: false };
    const next = (extra: object) => recordAnswer({ ...answer, ...extra }, word, new Date("2026-12-01T00:00:00Z")).nextRung;
    expect(next({})).toBe(4);
    expect(next({ aiVerdict: "pass" })).toBe(4);
    expect(next({ aiVerdict: "almost" })).toBe(3);
    expect(next({ usedHint: true })).toBe(3);
    expect(next({ correct: false })).toBe(2);
  });
});

describe("words already in practice", () => {
  beforeEach(() => installApp());

  // The task a stored word gets next, from its row and its journal.
  function nextKind(input: { rung: number; answers: number; correct: boolean[]; rating?: string; taskType?: string }) {
    const learner = login().learner;
    const { expressionId } = seedExpression(learner.id, { text: "calm-word", meaning: "a quiet meaning" });
    const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    db().prepare(`INSERT INTO word_progress (expression_id, learner_id, text, normalized, source, status, band, rung, answers, correct_answers, created_at, updated_at)
      VALUES (?, ?, 'calm-word', 'calm-word', 'saved', 'learning', 'core', ?, ?, ?, ?, ?)`)
      .run(expressionId, learner.id, input.rung, input.answers, input.correct.filter(Boolean).length, day(90), day(1));
    if (input.rating) db().prepare(`INSERT INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
      VALUES (?, ?, ?, ?, ?)`).run(learner.id, expressionId, input.rating, day(80), day(80));
    input.correct.forEach((correct, index) => db().prepare(`INSERT INTO word_practice_events
      (id, learner_id, expression_id, rung, productive, correct, used_hint, created_at, task_type, hint_level)
      VALUES (?, ?, ?, 3, 0, ?, 0, ?, ?, 0)`)
      .run(newId(), learner.id, expressionId, Number(correct), day(input.correct.length - index + 5), input.taskType ?? "cloze"));
    const session = preparePracticeSession(learner, { requestId: crypto.randomUUID(), size: 1, expressionId });
    const item = db().prepare("SELECT id, task_type, exercise_json FROM practice_session_items WHERE session_id = ?").get(session.sessionId) as
      { task_type: string; exercise_json: string | null };
    return { kind: String((item.exercise_json && JSON.parse(item.exercise_json).plannedTaskType) ?? item.task_type), learner, expressionId, session };
  }

  it("go on from the rung they have reached", () => {
    expect(taskAnswerMode(nextKind({ rung: 6, answers: 9, correct: [true, true, true] }).kind as PracticeTaskType)).toBe("typed");
    expect(nextKind({ rung: 4, answers: 3, correct: [true, true, true] }).kind).toBe("collocation_fill");
  });

  it("keep the stored answer and history when the answer about the word falls", () => {
    const { kind, learner, expressionId } = nextKind({ rung: 5, answers: 6, correct: [false, false, true, true, false], rating: "actively_using", taskType: "meaning_to_word" });
    expect(RECOGNITION).toContain(kind);
    expect(db().prepare("SELECT rating FROM practice_word_familiarity WHERE learner_id = ? AND expression_id = ?").get(learner.id, expressionId))
      .toEqual({ rating: "actively_using" });
    expect(db().prepare("SELECT COUNT(*) AS n FROM word_practice_events WHERE learner_id = ?").get(learner.id)).toEqual({ n: 5 });
  });
});

describe("tasks in the learner's own words", () => {
  beforeEach(() => installApp());

  it("show the meaning to use, and a sentence instead of the definition", () => {
    for (const { text, definition } of starterSet().byText.values()) {
      expect(outputTaskPresentation("use_in_sentence", text, definition).sentence).toBe(definition);
      const explain = outputTaskPresentation("define_in_own_words", text, definition);
      expect(explain.sentence.length, text).toBeGreaterThan(0);
      expect(explain.sentence.toLowerCase()).not.toContain(definition.toLowerCase());
      expect(explain.prompt).not.toContain(definition);
    }
  });

  it("use the learner's own sentence for a word without a curated one, unless it explains the word", () => {
    const own = "The harbor master asked us to calm-word the boat.";
    const meaning = "tie something in place";
    expect(outputTaskPresentation("define_in_own_words", "calm-word", meaning, false, [null, own]).sentence).toBe(own);
    const defining = "To calm-word is to tie something in place.";
    expect(givesMeaningAway(defining, "calm-word", meaning)).toBe(true);
    expect(outputTaskPresentation("define_in_own_words", "calm-word", meaning, false, [defining]).sentence).toBe("");
  });

  it.each(["use_in_sentence", "define_in_own_words"] as const)("also show it in a stand-in %s task for a word of the day", (taskType) => {
    const learner = login().learner;
    const entry = starterSet().byText.get("bottleneck")!;
    const { expressionId } = seedExpression(learner.id, { text: entry.text, meaning: entry.definition });
    const session = preparePracticeSession(learner, { requestId: crypto.randomUUID(), size: 1, expressionId });
    const [{ exercise }] = standInTasks({ expressionId, target: entry.text, meaning: entry.definition, taskType });
    db().prepare("UPDATE practice_session_items SET status = 'ready', task_type = ?, exercise_json = ? WHERE session_id = ?")
      .run(taskType, JSON.stringify({ ...exercise, taskType, answerMode: "output", isFallback: true, isWordOfDay: true }), session.sessionId);
    db().prepare("UPDATE practice_sessions SET status = 'ready' WHERE id = ?").run(session.sessionId);
    const shown = nextPracticeExercise(learner.id, session.sessionId).exercise!;
    expect(shown).toMatchObject({ taskType, isFallback: true });
    expect(shown.sentence).toBe(taskType === "use_in_sentence" ? entry.definition : entry.example);
    expect(shown.hintStepCount).toBeGreaterThan(0);
  });
});

describe("stand-in tasks", () => {
  it("never turn a planned choice into writing for a starter word", () => {
    // A sample: each word is compared with the whole set.
    for (const { text, definition } of [...starterSet().byText.values()].filter((_, index) => index % 60 === 0)) {
      for (const taskType of ["meaning_recognition", "definition_match", "cloze"] as const) {
        expect(taskAnswerMode(standInTasks({ expressionId: text, target: text, meaning: definition, taskType })[0].taskType), text).toBe("choice");
      }
    }
  });
});
