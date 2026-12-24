import { describe, expect, it } from "vitest";
import {
  choosePracticeTask, differentFromLast, PRACTICE_TASK_TYPES, readyForOwnSentence, taskAnswerMode,
  type PracticeTaskType, type TaskChoiceInput,
} from "@/server/practice/pedagogy";
import { nextRungDown, nextRungUp } from "@/server/learning/priority/rules";

const base: TaskChoiceInput = {
  repetitions: 0, rung: 1, familiarity: null, reaction: null, status: "learning", lastTaskType: null, recent: [],
};
const met: TaskChoiceInput = { ...base, repetitions: 4, recent: [{ correct: true, hintLevel: 0 }] };
const RECOGNITION: PracticeTaskType[] = ["meaning_recognition", "definition_match"];
const kind = (input: Partial<TaskChoiceInput>) => choosePracticeTask({ ...met, ...input }).taskType;

// How hard a kind of task is: recognize, choose for a gap, write in a gap, recall, own words.
function difficulty(taskType: PracticeTaskType): number {
  if (RECOGNITION.includes(taskType)) return 1;
  if (taskType === "cloze") return 2;
  if (taskType === "collocation_fill") return 3;
  return taskAnswerMode(taskType) === "typed" ? 4 : 5;
}

// The whole path of one word, with the stored rung moved as the engine moves it.
function follow(answers: readonly boolean[], start: Partial<TaskChoiceInput> = {}): PracticeTaskType[] {
  let input: TaskChoiceInput = { ...base, ...start };
  return answers.map((correct, index) => {
    const planned = choosePracticeTask({ ...input, variationIndex: index });
    const { taskType } = differentFromLast(planned, input.lastTaskType, input.transparent ?? false);
    input = {
      ...input, repetitions: input.repetitions + 1, lastTaskType: taskType,
      rung: correct ? nextRungUp(input.rung) : nextRungDown(input.rung),
      recent: [{ correct, hintLevel: 0 }, ...input.recent].slice(0, 3),
    };
    return taskType;
  });
}

describe("the stored rung chooses the task", () => {
  it("goes from recognizing to choosing, writing and recalling", () => {
    expect([1, 2, 3, 4].map((rung) => kind({ rung })))
      .toEqual(["meaning_recognition", "definition_match", "cloze", "collocation_fill"]);
    for (const rung of [5, 6]) {
      expect([0, 1, 2].map((variationIndex) => kind({ rung, variationIndex })))
        .toEqual(["meaning_to_word", "context_recall", "example_completion"]);
    }
  });

  it("does not look at the number of answers: ten misses leave a word on easy tasks", () => {
    expect(RECOGNITION).toContain(kind({ rung: 1, repetitions: 10 }));
  });

  it("explains a word with several senses and uses a transparent one only at the top", () => {
    expect(kind({ rung: 4, polysemous: true })).toBe("collocation_fill");
    expect(kind({ rung: 5, polysemous: true })).toBe("define_in_own_words");
    expect(kind({ rung: 4, transparent: true })).toBe("collocation_fill");
    expect(kind({ rung: 5, transparent: true })).toBe("use_in_sentence");
  });
});

describe("a word the learner does not know", () => {
  it("is only recognized for three meetings, then chosen, then written", () => {
    const path = follow(Array(6).fill(true), { familiarity: "unknown" });
    expect(path.slice(0, 3).every((taskType) => RECOGNITION.includes(taskType)), path.join()).toBe(true);
    expect(path[3]).toBe("cloze");
    expect(path.slice(4).map(taskAnswerMode)).toEqual(["typed", "typed"]);
  });

  it("is never written early, whatever its stored rung and properties", () => {
    for (let repetitions = 0; repetitions < 4; repetitions += 1) {
      for (let rung = 1; rung <= 6; rung += 1) {
        for (const extra of [{}, { transparent: true }, { polysemous: true }]) {
          const input = { ...base, ...extra, repetitions, rung, familiarity: "unknown" as const };
          const { taskType } = choosePracticeTask(input);
          expect(taskAnswerMode(taskType)).toBe("choice");
          if (repetitions < 3) expect(RECOGNITION).toContain(taskType);
          expect(readyForOwnSentence(input)).toBe(false);
        }
      }
    }
  });

  it("believes the learner who says it is easy", () => {
    expect(kind({ familiarity: "unknown", repetitions: 1, reaction: "already_know" })).toBe("cloze");
    expect(kind({ familiarity: "unknown", repetitions: 1, reaction: "too_easy" })).toBe("collocation_fill");
  });
});

describe("a word the learner knows but does not use", () => {
  it("is written at the third meeting at the latest", () => {
    // Rated after its first task, or known since Word Check.
    for (const rung of [1, 2]) {
      const path = follow(Array(4).fill(true), { familiarity: "know_not_using", rung });
      expect(path.slice(0, 3).map(taskAnswerMode), path.join()).toContain("typed");
    }
  });

  it("starts a round of such words with different kinds", () => {
    const kinds = [0, 1, 2, 3].map((variationIndex) =>
      choosePracticeTask({ ...base, familiarity: "know_not_using", status: "ready", rung: 2, variationIndex }).taskType);
    expect(new Set(kinds)).toEqual(new Set(["cloze", "definition_match"]));
  });
});

describe("after a miss", () => {
  it("never asks for something harder, on any path of seven answers", () => {
    for (const familiarity of [null, "unknown", "seen_in_context", "know_not_using", "actively_using"] as const) {
      for (const extra of [{}, { transparent: true }, { polysemous: true }]) {
        for (let script = 0; script < 128; script += 1) {
          const answers = Array.from({ length: 7 }, (_, index) => Boolean(script & (1 << index)));
          const path = follow(answers, { ...extra, familiarity });
          answers.forEach((correct, index) => {
            if (correct || index === 6) return;
            expect(difficulty(path[index + 1]), `${familiarity} ${JSON.stringify(extra)} ${answers.join()} ${path.join()}`)
              .toBeLessThanOrEqual(difficulty(path[index]));
          });
        }
      }
    }
  });

  it("asks for less even when the stored rung is high", () => {
    const missed = [{ correct: false, hintLevel: 0 }, { correct: true, hintLevel: 0 }];
    expect(kind({ rung: 5, lastTaskType: "cloze", recent: missed })).toBe("definition_match");
    expect(kind({ rung: 5, lastTaskType: "meaning_to_word", recent: missed })).toBe("collocation_fill");
    expect(readyForOwnSentence({ ...met, rung: 5, lastTaskType: "use_in_sentence", recent: missed })).toBe(false);
    expect(readyForOwnSentence({ ...met, rung: 5 })).toBe(true);
  });

  it("keeps a stuck or too hard word away from writing and never lifts it", () => {
    const stuck = [{ correct: false, hintLevel: 0 }, { correct: true, hintLevel: 1 }, { correct: false, hintLevel: 0 }];
    expect(choosePracticeTask({ ...met, rung: 6, recent: stuck })).toEqual({ taskType: "cloze", stuck: true });
    expect(choosePracticeTask({ ...met, rung: 1, recent: stuck })).toEqual({ taskType: "meaning_recognition", stuck: true });
    expect(kind({ rung: 6, reaction: "too_hard" })).toBe("cloze");
    expect(kind({ rung: 1, reaction: "too_hard" })).toBe("meaning_recognition");
  });

  it("starts again from recognizing when the learner's answer about the word no longer holds", () => {
    const fell = { familiarity: "seen_in_context", familiarityFell: true, rung: 6, lastTaskType: "meaning_to_word" } as const;
    const right = { correct: true, hintLevel: 0 };
    const miss = { correct: false, hintLevel: 0 };
    expect(kind({ ...fell, recent: [miss, right, miss] })).toBe("definition_match");
    expect(kind({ ...fell, recent: [right, miss, right] })).toBe("cloze");
    expect(kind({ ...fell, recent: [right, right, miss] })).toBe("collocation_fill");
    expect(taskAnswerMode(kind({ ...fell, recent: [right, right, right] }))).toBe("typed");
  });
});

describe("another kind than last time", () => {
  it("never turns choosing into writing or makes the task harder", () => {
    for (const taskType of PRACTICE_TASK_TYPES) {
      for (const transparent of [true, false]) {
        const next = differentFromLast({ taskType }, taskType, transparent).taskType;
        expect(next).not.toBe(taskType);
        expect(difficulty(next), `${taskType} -> ${next}`).toBeLessThanOrEqual(difficulty(taskType));
      }
    }
  });
});

describe("words already in use", () => {
  it("get light choices only", () => {
    for (let repetitions = 0; repetitions < 6; repetitions += 1) {
      for (const input of [{ status: "active" as const }, { familiarity: "actively_using" as const }]) {
        expect(["cloze", "meaning_recognition"]).toContain(kind({ ...input, repetitions, rung: 6, transparent: true, polysemous: true }));
      }
    }
  });
});
