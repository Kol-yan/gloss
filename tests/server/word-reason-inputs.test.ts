import { describe, expect, it } from "vitest";
import { dailyReasonFor, reasonFor } from "@/server/learning/priority/scheduler";
import type { StoredWord } from "@/server/learning/priority/types";

function build(overrides: Partial<StoredWord>): StoredWord {
  return {
    learnerId: "learner",
    expressionId: "w",
    text: "w",
    normalized: "w",
    source: "starter",
    status: "learning",
    band: "common",
    rung: 1,
    productiveAnswers: 0,
    realUseCount: 0,
    realUseDocuments: 0,
    realUseDays: 0,
    realUseLastAt: null,
    wordCheckAnswer: null,
    consecutiveErrors: 0,
    answers: 0,
    correctAnswers: 0,
    deepKnown: 0,
    bland: 0,
    lastPracticedAt: null,
    nextAt: null,
    introducedOn: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    ...overrides,
  } as StoredWord;
}

const STATUSES = ["learning", "ready", "active", "hidden"] as const;
const USES = [0, 1, 2] as const;
const CHECKS = [null, "new", "not_sure", "know_unused", "know_used"] as const;
const SAVED = [undefined, "new", "known_unused", "used"] as const;
const SOURCES = ["starter", "word_check", "saved"] as const;
const ANSWERS = [0, 3] as const;
const ERRORS = [0, 1] as const;

function everyInput(): StoredWord[] {
  const words: StoredWord[] = [];
  for (const status of STATUSES)
    for (const realUseCount of USES)
      for (const wordCheckAnswer of CHECKS)
        for (const savedFamiliarity of SAVED)
          for (const source of SOURCES)
            for (const answers of ANSWERS)
              for (const consecutiveErrors of ERRORS)
                words.push(build({
                  status, realUseCount, wordCheckAnswer, savedFamiliarity, source, answers, consecutiveErrors,
                  savedByUser: source === "saved",
                } as Partial<StoredWord>));
  return words;
}

describe("reason sentences agree with the word's inputs", () => {
  it("never says a word with own use is unused, in any reason kind", () => {
    for (const word of everyInput()) {
      if (word.status === "hidden" || word.realUseCount === 0) continue;
      const text = reasonFor(word);
      expect(text, JSON.stringify(word)).not.toMatch(/not used|have not|want to use it more|ready to use|new to you|saved this word to learn/i);
      expect(text, JSON.stringify(word)).toMatch(/used this word on your own/);
    }
  });

  it("says nothing about own use for a word with none", () => {
    for (const word of everyInput()) {
      if (word.status === "hidden" || word.realUseCount > 0) continue;
      expect(reasonFor(word), JSON.stringify(word)).not.toMatch(/(?<!not )used this word on your own/);
    }
  });

  it("reads the exact sentence for a ready word marked known but unused", () => {
    const base = { status: "ready", wordCheckAnswer: "know_unused" } as const;
    expect(reasonFor(build({ ...base, realUseCount: 0 }))).toBe("You know this word but have not used it on your own yet.");
    expect(reasonFor(build({ ...base, realUseCount: 1 }))).toBe("You have used this word on your own once, so keep using it.");
    expect(reasonFor(build({ ...base, realUseCount: 2 }))).toBe("You have used this word on your own more than once, so keep using it.");
    expect(reasonFor(build({ status: "ready", savedFamiliarity: "known_unused", realUseCount: 1 })))
      .toBe("You have used this word on your own once, so keep using it.");
  });

  it("keeps the daily sentence consistent with the same inputs", () => {
    const word = build({ status: "ready", wordCheckAnswer: "know_unused", realUseCount: 1 });
    expect(dailyReasonFor(word, true)).toBe("You have used this word on your own once, so keep using it, and it stays on today's list.");
  });

  it("does not claim own use for an active word that has none", () => {
    expect(reasonFor(build({ status: "active", realUseCount: 0 }))).toBe("A quick review keeps this word fresh.");
  });

  it("gives a ready word without a known-unused mark and without use the ready sentence", () => {
    expect(reasonFor(build({ status: "ready" }))).toBe("You are ready to use this word on your own.");
  });
});
