import { describe, expect, it } from "vitest";
import { choosePracticeTask, type TaskChoiceInput } from "@/server/practice/pedagogy";

const base: TaskChoiceInput = {
  repetitions: 0,
  familiarity: null,
  reaction: null,
  status: "learning",
  hasCollocations: false,
  recent: [],
};

describe("practice repetition ladder", () => {
  it("walks from cloze through recognition and definition to later output", () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((repetitions) =>
      choosePracticeTask({ ...base, repetitions }).taskType,
    )).toEqual([
      "cloze", "cloze", "definition_match", "cloze", "cloze",
      "meaning_to_word", "meaning_to_word",
    ]);
  });

  it("can mix task kinds for eight words at different repetition stages", () => {
    const kinds = [0, 1, 2, 3, 5, 6, 0, 4].map((repetitions) =>
      choosePracticeTask({ ...base, repetitions }).taskType,
    );
    expect(new Set(kinds).size).toBeGreaterThan(1);
  });

  it("distributes a fresh eight-word round across three task kinds", () => {
    const tasks = Array.from({ length: 8 }, (_, index) => choosePracticeTask({
      ...base,
      initialRung: (index % 3 + 1) as 1 | 2 | 3,
      familiarity: "unknown",
    }));
    const counts = Object.values(tasks.reduce<Record<string, number>>((all, task) => {
      all[task.taskType] = (all[task.taskType] ?? 0) + 1;
      return all;
    }, {}));
    expect(counts.length).toBe(3);
    expect(Math.max(...counts)).toBeLessThanOrEqual(3);
  });

  it.each([1, 2, 3] as const)("advances a word on its rung-%i start ladder as repetitions grow", (startRung) => {
    const tasks = Array.from({ length: 5 }, (_, repetitions) => choosePracticeTask({
      ...base,
      repetitions,
      firstPracticeRung: startRung,
    }));
    expect(tasks.map((task) => task.rung)).toEqual(
      Array.from({ length: 5 }, (_, repetitions) => Math.min(4, startRung + repetitions)),
    );
  });

  it("keeps the per-word rung while session variants rotate rung-four formats", () => {
    const tasks = Array.from({ length: 5 }, (_, repetitions) => choosePracticeTask({
      ...base,
      repetitions,
      firstPracticeRung: 3,
      variationIndex: repetitions < 2 ? 1 : repetitions - 2,
      familiarity: "unknown",
    }));
    expect(tasks.map((task) => task.rung)).toEqual([3, 4, 4, 4, 4]);
    expect(tasks.slice(1).map((task) => task.taskType)).toEqual([
      "context_recall", "meaning_to_word", "context_recall", "example_completion",
    ]);
  });

  it("balances rung-four task formats across an eight-word repeat session", () => {
    const tasks = Array.from({ length: 8 }, (_, variationIndex) => choosePracticeTask({
      ...base,
      repetitions: 1,
      firstPracticeRung: 3,
      variationIndex,
      familiarity: "unknown",
    }));
    const counts = Object.values(tasks.reduce<Record<string, number>>((all, task) => {
      all[task.taskType] = (all[task.taskType] ?? 0) + 1;
      return all;
    }, {}));
    expect(tasks.every((task) => task.rung === 4)).toBe(true);
    expect(counts).toHaveLength(3);
    expect(Math.max(...counts)).toBeLessThanOrEqual(3);
  });

  it("rotates uncued repeat formats when older journal rows have no rung anchor", () => {
    expect([0, 1, 2].map((variationIndex) => choosePracticeTask({
      ...base,
      repetitions: 5,
      variationIndex,
    }).taskType)).toEqual(["meaning_to_word", "context_recall", "example_completion"]);
  });

  it("keeps a Word Check answer on that word's ladder after the first journaled rung", () => {
    expect(choosePracticeTask({
      ...base,
      repetitions: 1,
      firstPracticeRung: 1,
      familiarity: "unknown",
      variationIndex: 0,
    })).toMatchObject({ taskType: "definition_match", rung: 2 });
    expect(choosePracticeTask({
      ...base,
      repetitions: 1,
      firstPracticeRung: 3,
      familiarity: "unknown",
      variationIndex: 2,
    })).toMatchObject({ taskType: "example_completion", rung: 4 });
  });

  it("uses a collocation frame where data exists and routes a stuck word to cloze", () => {
    expect(choosePracticeTask({ ...base, repetitions: 4, familiarity: "know_not_using", hasCollocations: true }).taskType).toBe("collocation_fill");
    expect(choosePracticeTask({ ...base, repetitions: 8, recent: [
      { correct: false, hintLevel: 0 }, { correct: true, hintLevel: 1 }, { correct: false, hintLevel: 0 },
    ] })).toMatchObject({ taskType: "cloze", stuck: true });
  });

  it("applies familiarity and reaction overlays", () => {
    expect(choosePracticeTask({ ...base, repetitions: 0, familiarity: "know_not_using" }).taskType).toBe("cloze");
    expect(choosePracticeTask({ ...base, repetitions: 1, familiarity: "know_not_using" }).taskType).toBe("definition_match");
    expect(choosePracticeTask({ ...base, repetitions: 1, familiarity: "unknown" }).taskType).toBe("cloze");
    expect(choosePracticeTask({ ...base, repetitions: 2, familiarity: "know_not_using", hasCollocations: true }).taskType).toBe("collocation_fill");
    expect(choosePracticeTask({ ...base, repetitions: 9, status: "active" }).taskType).toBe("cloze");
    expect(choosePracticeTask({ ...base, repetitions: 5, reaction: "too_hard" }).taskType).toBe("cloze");
    expect(choosePracticeTask({ ...base, repetitions: 1, reaction: "already_know" }).taskType).toBe("cloze");
    expect(choosePracticeTask({ ...base, repetitions: 5, status: "active", reaction: "too_easy", hasCollocations: true }).taskType).toBe("cloze");
    expect(choosePracticeTask({ ...base, repetitions: 1, reaction: "too_easy" }).taskType).toBe("definition_match");
  });

  it("keeps familiarity and reaction overlays ahead of an existing per-word ladder", () => {
    expect(choosePracticeTask({
      ...base,
      repetitions: 1,
      firstPracticeRung: 3,
      reaction: "already_know",
    })).toMatchObject({ taskType: "cloze", rung: 3 });
    expect(choosePracticeTask({
      ...base,
      repetitions: 1,
      firstPracticeRung: 3,
      reaction: "too_easy",
      hasCollocations: true,
    })).toMatchObject({ taskType: "collocation_fill", rung: 3 });
    expect(choosePracticeTask({
      ...base,
      repetitions: 1,
      firstPracticeRung: 3,
      familiarity: "know_not_using",
    })).toMatchObject({ taskType: "definition_match", rung: 2 });
  });
});
