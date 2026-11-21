import { describe, expect, it } from "vitest";
import { chooseDailyWords, exclusionFor, relevanceGroup } from "@/server/learning/priority/daily";
import type { StoredWord } from "@/server/learning/priority/types";

function word(id: string, overrides: Partial<StoredWord> = {}): StoredWord {
  return {
    expressionId: id,
    learnerId: "learner",
    text: id,
    normalized: id.toLowerCase(),
    source: "starter",
    status: "ready",
    band: "common",
    rung: 2,
    productiveAnswers: 0,
    realUseCount: 0,
    realUseDocuments: 0,
    realUseDays: 0,
    realUseLastAt: null,
    wordCheckAnswer: null,
    consecutiveErrors: 0,
    answers: 1,
    correctAnswers: 1,
    deepKnown: 0,
    bland: 0,
    lastPracticedAt: null,
    nextAt: null,
    introducedOn: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("words of the day", () => {
  it("uses familiarity as a gate, saved relevance before Word check and starter, then frequency", () => {
    const savedCommon = word("saved-common", { source: "saved", band: "common", savedByUser: true });
    const savedCore = word("saved-core", { source: "saved", band: "core", savedByUser: true });
    const checked = word("checked", { source: "word_check", wordCheckAnswer: "know_unused" });
    const starter = word("starter", { source: "starter", band: "core" });
    const newWord = word("new", { status: "learning", answers: 0, correctAnswers: 0 });
    const picks = chooseDailyWords({
      words: [starter, checked, savedCommon, newWord, savedCore],
      lastUsedDay: new Map(),
      history: [],
      today: "2026-11-17",
      size: 3,
    });

    expect(picks.map((pick) => pick.word.expressionId)).toEqual(["saved-core", "saved-common", "checked"]);
    expect(picks.every((pick) => pick.reason.endsWith(".") && !/\b(?:common|core|familiar)\b/i.test(pick.reason))).toBe(true);
    expect(relevanceGroup(savedCore)).toBeLessThan(relevanceGroup(checked));
    expect(relevanceGroup(checked)).toBeLessThan(relevanceGroup(starter));
    expect(exclusionFor(newWord, undefined, undefined, 20_000)).toBe("not_understood_yet");
  });

  it("prefers known-unused words at the learner's level and excludes words over one band below", () => {
    const atLevel = word("at-level", {
      source: "word_check",
      wordCheckAnswer: "know_unused",
      level: "B2",
      band: "rare",
    });
    const oneAbove = word("one-above", {
      source: "word_check",
      wordCheckAnswer: "know_unused",
      level: "C1",
      band: "core",
    });
    const oneBelow = word("one-below", {
      source: "word_check",
      wordCheckAnswer: "know_unused",
      level: "B1",
      band: "core",
    });
    const twoBelow = word("two-below", {
      source: "word_check",
      wordCheckAnswer: "know_unused",
      level: "A2",
      band: "core",
    });

    const picks = chooseDailyWords({
      words: [twoBelow, oneBelow, oneAbove, atLevel],
      lastUsedDay: new Map(),
      history: [],
      today: "2026-11-17",
      learnerLevel: "B2",
      size: 4,
    });

    expect(picks.map(({ word: picked }) => picked.expressionId)).toEqual(["at-level", "one-above", "one-below"]);
  });

  it("excludes a word used yesterday and lets an unused word stay for two days at most", () => {
    const usedYesterday = word("used-yesterday", { source: "saved", savedByUser: true });
    const unused = word("unused", { source: "saved", savedByUser: true });
    const day1 = "2026-11-17";
    const day2 = "2026-11-18";
    const day3 = "2026-11-19";
    const first = chooseDailyWords({ words: [usedYesterday, unused], lastUsedDay: new Map(), history: [], today: day1, size: 2 });
    const history = first.map((pick) => ({ day: day1, wordId: pick.word.expressionId }));
    const second = chooseDailyWords({
      words: [usedYesterday, unused],
      lastUsedDay: new Map([[usedYesterday.normalized, day1]]),
      history,
      today: day2,
      size: 2,
    });
    expect(second.map((pick) => pick.word.expressionId)).toEqual(["unused"]);
    const third = chooseDailyWords({
      words: [usedYesterday, unused],
      lastUsedDay: new Map([[usedYesterday.normalized, day1]]),
      history: [...history, ...second.map((pick) => ({ day: day2, wordId: pick.word.expressionId }))],
      today: day3,
      size: 2,
    });
    expect(third.map((pick) => pick.word.expressionId)).toEqual([]);
  });

  it("uses the most recent own-use day within the rest period", () => {
    const target = word("target", { source: "saved", savedByUser: true });
    const today = "2026-11-17";
    const yesterday = "2026-11-16";
    const picks = chooseDailyWords({
      words: [target],
      lastUsedDay: new Map([[target.normalized, yesterday]]),
      history: [],
      today,
      size: 3,
    });
    expect(picks).toEqual([]);
  });
});
