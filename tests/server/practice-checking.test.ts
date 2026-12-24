import { describe, expect, it } from "vitest";
import { checkPracticeAnswer, normalizePracticeAnswer } from "@/server/practice/checking";

describe("normalizePracticeAnswer", () => {
  it("normalizes case, Unicode composition, apostrophes, punctuation and whitespace", () => {
    expect(normalizePracticeAnswer("  CAFÉ—don’t\tstop!  ")).toBe("café don't stop");
    expect(normalizePracticeAnswer("Cafe\u0301...  DON`T\nstop")).toBe("café don't stop");
    expect(normalizePracticeAnswer("ｂｏｔｔｌｅｎｅｃｋ")).toBe("bottleneck");
  });
});

describe("checkPracticeAnswer", () => {
  it("accepts normalized typed answers and adjacent transpositions", () => {
    expect(checkPracticeAnswer({ rung: 4, answer: "  The   answer! ", expected: "the answer" })).toMatchObject({
      correct: true,
      normalizedAnswer: "the answer",
      typoDistance: 0,
    });
    expect(checkPracticeAnswer({ rung: 4, answer: "teh", expected: "the" })).toMatchObject({
      correct: true,
      typoDistance: 1,
    });
  });

  it("allows one typo below ten characters and two at ten or more", () => {
    expect(checkPracticeAnswer({ rung: 4, answer: "exampl", expected: "example" }).correct).toBe(true);
    expect(checkPracticeAnswer({ rung: 3, answer: "collocation", expected: "collocation" }).correct).toBe(true);
    expect(checkPracticeAnswer({ rung: 3, answer: "colocation", expected: "collocation" }).correct).toBe(true);
    expect(checkPracticeAnswer({ rung: 4, answer: "exampelx", expected: "example" }).correct).toBe(false);
    expect(checkPracticeAnswer({ rung: 4, answer: "abcdefghijx", expected: "abcdefghij" }).correct).toBe(true);
    expect(checkPracticeAnswer({ rung: 4, answer: "abcdefghijxyz", expected: "abcdefghij" }).correct).toBe(false);
  });

  it("accepts every model-validated answer exactly and rejects words outside the list", () => {
    const acceptedAnswers = ["resolve", "settle"];
    expect(checkPracticeAnswer({ rung: 4, answer: "RESOLVE!", expected: "resolve", acceptedAnswers }).correct).toBe(true);
    expect(checkPracticeAnswer({ rung: 4, answer: "settle", expected: "resolve", acceptedAnswers }).correct).toBe(true);
    expect(checkPracticeAnswer({ rung: 4, answer: "resolves", expected: "resolve", acceptedAnswers }).correct).toBe(false);
    expect(checkPracticeAnswer({ rung: 4, answer: "solve", expected: "resolve", acceptedAnswers }).correct).toBe(false);
  });

  it("keeps choice rungs exact and rejects answers outside the four options", () => {
    for (const rung of [1, 2, 3] as const) {
      const options = ["unlikely", "unlike", "unlocked", "likely"];
      expect(checkPracticeAnswer({ rung, answer: "unlike", expected: "unlikely", options }).correct).toBe(false);
      expect(checkPracticeAnswer({ rung, answer: "unlikel", expected: "unlikely", options }).correct).toBe(false);
      expect(checkPracticeAnswer({ rung, answer: "unlikely", expected: "unlikely", options }).correct).toBe(true);
      expect(checkPracticeAnswer({ rung, answer: "unlikely", expected: "unlikely", options: ["unlike", "unlocked", "likely", "unliked"] }).correct).toBe(false);
    }
  });

  it("classifies exact, typo, other and empty matches", () => {
    expect(checkPracticeAnswer({ rung: 3, answer: "Wait for!", expected: "wait for" })).toMatchObject({ correct: true, match: "exact" });
    expect(checkPracticeAnswer({ rung: 3, answer: "wait fro", expected: "wait for" })).toMatchObject({ correct: true, match: "typo", closestAnswer: "wait for" });
    expect(checkPracticeAnswer({ rung: 3, answer: "think about", expected: "wait for" })).toMatchObject({ correct: false, match: "other" });
    expect(checkPracticeAnswer({ rung: 3, answer: "   ", expected: "wait for" })).toMatchObject({ correct: false, match: "empty" });
    expect(checkPracticeAnswer({ rung: 3, answer: "wait for", expected: "wait for", dontKnow: true })).toMatchObject({ correct: false, match: "dontKnow" });
    // Accent/punctuation normalise to an exact match.
    expect(checkPracticeAnswer({ rung: 4, answer: "café!", expected: "cafe" })).toMatchObject({ correct: true, match: "typo", closestAnswer: "cafe" });
    expect(checkPracticeAnswer({ rung: 4, answer: "cafe\u0301.", expected: "café" })).toMatchObject({ correct: true, match: "exact" });
  });

  it("does not treat a required grammatical form or another short word as a typo", () => {
    // Inflection the exercise asks for is a form error, not spelling.
    expect(checkPracticeAnswer({ rung: 4, answer: "waits", expected: "wait" })).toMatchObject({ correct: false, match: "other" });
    expect(checkPracticeAnswer({ rung: 4, answer: "waited", expected: "wait" })).toMatchObject({ correct: false, match: "other" });
    // Vowel-change forms are different forms, not slips.
    expect(checkPracticeAnswer({ rung: 4, answer: "ran", expected: "run" })).toMatchObject({ correct: false, match: "other" });
    // A short transposition slip is still an (Almost) typo.
    expect(checkPracticeAnswer({ rung: 4, answer: "teh", expected: "the" })).toMatchObject({ correct: true, match: "typo", closestAnswer: "the" });
    expect(checkPracticeAnswer({ rung: 4, answer: "dog", expected: "cat" })).toMatchObject({ correct: false, match: "other" });
    // A different real word at distance 1 is not a spelling slip.
    expect(checkPracticeAnswer({ rung: 4, answer: "cat", expected: "bat" })).toMatchObject({ correct: false, match: "other" });
    expect(checkPracticeAnswer({ rung: 4, answer: "form", expected: "firm" })).toMatchObject({ correct: false, match: "other" });
    expect(checkPracticeAnswer({ rung: 3, answer: "take about", expected: "talk about" })).toMatchObject({ correct: false, match: "other" });
    // A non-word slip at the same distance is still a typo.
    expect(checkPracticeAnswer({ rung: 4, answer: "batx", expected: "bat" })).toMatchObject({ correct: true, match: "typo" });
  });

  it("treats a typo of an accepted alternative as Almost with that alternative as the correction", () => {
    expect(checkPracticeAnswer({ rung: 4, answer: "resolvr", expected: "resolve", acceptedAnswers: ["resolve", "settle"] }))
      .toMatchObject({ correct: true, match: "typo", closestAnswer: "resolve" });
    // Ambiguous between two accepted answers: not an unambiguous typo.
    expect(checkPracticeAnswer({ rung: 4, answer: "settle", expected: "resolve", acceptedAnswers: ["settle", "settle"] }).match).toBe("exact");
  });

  it("rejects empty answers and I don't know even when the text matches", () => {
    expect(checkPracticeAnswer({ rung: 4, answer: "", expected: "word" }).correct).toBe(false);
    expect(checkPracticeAnswer({ rung: 4, answer: "word", expected: "word", dontKnow: true }).correct).toBe(false);
    expect(checkPracticeAnswer({ rung: 1, answer: "word", expected: "word", options: ["word"], dontKnow: true }).correct).toBe(false);
  });
});
