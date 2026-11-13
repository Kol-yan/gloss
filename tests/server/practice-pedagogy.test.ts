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
});
