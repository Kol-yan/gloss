import { describe, expect, it } from "vitest";
import {
  choosePracticeTask, differentFromLast, orderByDifficulty, PRACTICE_TASK_TYPES, type PracticeTaskType,
} from "@/server/practice/pedagogy";
import { givesMeaningAway } from "@/server/practice/content-rules";
import { lacksVerbEnding } from "@/server/practice/sessions";
import { parseQuality, type CheckedExercise } from "@/server/practice/quality-check";

const order = (...types: PracticeTaskType[]) => orderByDifficulty(types.map((taskType) => ({ taskType }))).map(({ taskType }) => taskType);
const longestRun = (types: PracticeTaskType[]) => {
  let longest = 0;
  for (let index = 0, run = 0; index < types.length; index += 1) {
    run = types[index] === types[index - 1] ? run + 1 : 1;
    longest = Math.max(longest, run);
  }
  return longest;
};

describe("the order of a round", () => {
  it("goes from recognizing a word to using it", () => {
    expect(order("use_in_sentence", "cloze", "meaning_recognition", "define_in_own_words", "definition_match"))
      .toEqual(["meaning_recognition", "definition_match", "cloze", "define_in_own_words", "use_in_sentence"]);
  });

  it("breaks up three of a kind with the hardest easier task", () => {
    expect(order("use_in_sentence", "use_in_sentence", "use_in_sentence", "meaning_recognition", "cloze"))
      .toEqual(["meaning_recognition", "use_in_sentence", "cloze", "use_in_sentence", "use_in_sentence"]);
  });

  it("never shows one kind three times running when the words allow it", () => {
    // Every mix of three kinds in a round of eight.
    const [a, b, c] = ["meaning_recognition", "cloze", "use_in_sentence"] as const;
    for (let first = 0; first <= 8; first += 1) {
      for (let second = 0; second <= 8 - first; second += 1) {
        const types = [...Array(first).fill(a), ...Array(second).fill(b), ...Array(8 - first - second).fill(c)] as PracticeTaskType[];
        const most = Math.max(first, second, 8 - first - second);
        const result = order(...types);
        expect([...result].sort()).toEqual([...types].sort());
        if (most <= 2 * (8 - most + 1)) expect(longestRun(result), result.join()).toBeLessThanOrEqual(2);
      }
    }
  });
});

describe("the kind of task a word gets", () => {
  it("is never the one it had last time", () => {
    for (const taskType of PRACTICE_TASK_TYPES) {
      for (const transparent of [true, false]) {
        const next = differentFromLast({ taskType, rung: 1 as const }, taskType, transparent);
        expect(next.taskType).not.toBe(taskType);
        if (transparent && taskType === "use_in_sentence") expect(next.taskType).not.toBe("define_in_own_words");
      }
      expect(differentFromLast({ taskType, rung: 1 as const }, null, false).taskType).toBe(taskType);
    }
  });

  it("offers choices for a word met for the first time", () => {
    for (const familiarity of [null, "unknown"] as const) {
      for (const initialRung of [undefined, 1, 2, 3] as const) {
        const { taskType } = choosePracticeTask({
          repetitions: 0, firstPracticeRung: null, initialRung, familiarity, reaction: null, status: "learning",
          hasCollocations: true, transparent: true, polysemous: true, recent: [],
        });
        expect(["meaning_recognition", "definition_match", "cloze"]).toContain(taskType);
      }
    }
  });
});

describe("what the quality check does with the model's answers", () => {
  const luggage: CheckedExercise = {
    taskType: "meaning_recognition", sentence: "Could you look after my luggage while I buy a ticket?", answer: "take care of someone",
    options: ["take care of someone", "search for something", "arrive too late", "pay for a ticket"], hintSteps: ["Think of a babysitter in the evening."],
  };
  const PEOPLE = "take care of someone";
  const good = { actualMeaning: "take care of", fits: [0], objectKind: "person_or_animal", unclearWords: "", definingWords: "", badHints: [] };
  const read = (exercise: CheckedExercise, answer: object, meaning = PEOPLE) => parseQuality(JSON.stringify(answer), exercise, meaning);

  it("drops a task whose right option does not fit its sentence", () => {
    expect(read(luggage, good)?.reasons).toEqual([]);
    // The model accepts the option; the rule about people and things does not.
    expect(read(luggage, { ...good, objectKind: "thing" })?.reasons).toEqual(["answer_does_not_fit"]);
    expect(read(luggage, { ...good, objectKind: undefined }, "take care of someone or something")?.reasons).toEqual([]);
    expect(read(luggage, { ...good, fits: [] })?.reasons).toEqual(["answer_does_not_fit"]);
    expect(read(luggage, { ...good, fits: [0, 1] })?.reasons).toEqual(["several_answers_fit"]);
    const explained = { ...luggage, sentence: "To look after a child is to take care of someone." };
    expect(read(explained, { ...good, definingWords: "is to take care of someone" })?.reasons).toEqual(["gives_answer_away"]);
    // A complaint that quotes nothing from the task is not one.
    expect(read(luggage, { ...good, definingWords: "it means taking care" })?.reasons).toEqual([]);
  });

  it("believes a complaint about the text only when it quotes the text", () => {
    expect(read(luggage, { ...good, unclearWords: "while I buy" })?.reasons).toEqual(["not_natural"]);
    expect(read(luggage, { ...good, unclearWords: "sounds a bit odd" })?.reasons).toEqual([]);
  });

  it("keeps a good task when only its hint is bad", () => {
    expect(read(luggage, { ...good, badHints: [0] })).toEqual({ reasons: [], hintsUsable: false, acceptedAnswers: null });
  });

  it("marks every answer that fits as right, and only those", () => {
    const gap: CheckedExercise = {
      taskType: "collocation_fill", sentence: "The alarm will ___ at six.", answer: "go off", options: null, acceptedAnswers: ["go off", "explode"],
    };
    const typed = { fits: [0], otherAnswers: [] as string[], unclearWords: "", solvable: true };
    const RINGING = "start ringing suddenly";
    expect(read(gap, { ...typed, otherAnswers: ["ring", "Go off", "explode"] }, RINGING))
      .toEqual({ reasons: [], hintsUsable: true, acceptedAnswers: ["go off", "ring"] });
    expect(read(gap, { ...typed, fits: [1] }, RINGING)?.reasons).toEqual(["answer_does_not_fit"]);
    expect(read(gap, { ...typed, otherAnswers: ["ring", "sound", "beep", "start"] }, RINGING)?.reasons).toEqual(["too_many_answers"]);
  });

  it("does not read an incomplete reply as approval", () => {
    expect(read(luggage, { fits: [0] })).toBeNull();
    expect(read(luggage, { ...good, fits: ["0"] })).toBeNull();
  });
});

describe("sentences a learner may read", () => {
  it("does not explain the expression in the task", () => {
    expect(givesMeaningAway("To rule out an idea is to decide that it is not possible.", "rule out", "say no to it")).toBe(true);
    expect(givesMeaningAway("To rule out rain, she checked the forecast.", "rule out", "decide that something is impossible")).toBe(false);
  });

  it("does not use an example with a missing verb ending", () => {
    expect(lacksVerbEnding("She doubt the measurements.", "doubt")).toBe(true);
    for (const good of ["She doubts it.", "Does she doubt it?", "I think they doubt it.", "The librarian made her return it.", "She will doubt it."]) {
      expect(lacksVerbEnding(good, "doubt"), good).toBe(false);
    }
  });
});
