import { describe, expect, it } from "vitest";
import {
  arrangeLesson,
  includeWordsOfTheDay,
  ownSentenceCapacity,
  ownSentencePositions,
  planLesson,
} from "@/server/practice/composition";
import type { SessionWord } from "@/server/learning/priority/types";

function word(id: string, slot: SessionWord["slot"] = "activate"): SessionWord {
  return {
    expressionId: id,
    text: id,
    slot,
    status: "learning",
    startRung: 1,
    frequency: "common",
    reason: "test",
  };
}

function ids(words: readonly SessionWord[]): string[] {
  return words.map((entry) => entry.expressionId);
}

describe("lesson composition", () => {
  it("places own-sentence tasks at 8, 4-8 and 3-6-8", () => {
    expect(ownSentencePositions(8, 0)).toEqual([]);
    expect(ownSentencePositions(8, 1)).toEqual([8]);
    expect(ownSentencePositions(8, 2)).toEqual([4, 8]);
    expect(ownSentencePositions(8, 3)).toEqual([3, 6, 8]);
  });

  it("keeps positions ordered, spaced and ending on the last task", () => {
    for (let size = 1; size <= 8; size += 1) {
      for (let count = 0; count <= 4; count += 1) {
        const positions = ownSentencePositions(size, count);
        expect(positions).toHaveLength(Math.min(count, ownSentenceCapacity(size)));
        expect([...positions].sort((a, b) => a - b)).toEqual(positions);
        for (const position of positions) {
          expect(position).toBeGreaterThanOrEqual(1);
          expect(position).toBeLessThanOrEqual(size);
        }
        if (positions.length > 0) {
          expect(positions[positions.length - 1]).toBe(size);
        }
        for (let index = 1; index < positions.length; index += 1) {
          expect(positions[index] - positions[index - 1]).toBeGreaterThan(1);
        }
      }
    }
  });

  it("puts own-sentence items at positions 3, 6 and 8", () => {
    const lesson = arrangeLesson(["q1", "q2", "q3", "q4", "q5"], ["o1", "o2", "o3"]);
    expect(lesson).toHaveLength(8);
    expect(lesson.map((slot) => slot.item)).toEqual(["q1", "q2", "o1", "q3", "q4", "o2", "q5", "o3"]);
    expect(lesson.map((slot) => slot.ownSentence)).toEqual(
      [false, false, true, false, false, true, false, true],
    );
  });

  it("returns quick items unchanged when there are no own-sentence items", () => {
    const quick = ["q1", "q2", "q3", "q4", "q5", "q6", "q7", "q8"];
    const lesson = arrangeLesson(quick, []);
    expect(lesson.map((slot) => slot.item)).toEqual(quick);
    expect(lesson.every((slot) => !slot.ownSentence)).toBe(true);
  });

  it("rejects more own-sentence items than fit", () => {
    expect(() => arrangeLesson(["q1"], ["o1", "o2"])).toThrow(RangeError);
  });

  it("replaces the last activate picks with missing daily words", () => {
    const picked = [
      word("a1"), word("a2"), word("a3"),
      word("l1", "learn"), word("l2", "learn"), word("l3", "learn"),
      word("k1", "keep"), word("k2", "keep"),
    ];
    const daily = [word("a2"), word("d2"), word("d3")];
    const result = includeWordsOfTheDay(picked, daily, 8);
    expect(result).toHaveLength(8);
    expect(ids(result)).toEqual(["d3", "a2", "d2", "l1", "l2", "l3", "k1", "k2"]);
  });

  it("falls back to keep and then learn slots when activate picks are daily words", () => {
    const picked = [
      word("a1"), word("a2"),
      word("l1", "learn"), word("l2", "learn"), word("l3", "learn"),
      word("k1", "keep"), word("k2", "keep"),
    ];
    const first = includeWordsOfTheDay(picked, [word("a1"), word("a2"), word("d1")], 7);
    expect(ids(first)).toEqual(["a1", "a2", "l1", "l2", "l3", "k1", "d1"]);
    const second = includeWordsOfTheDay(
      [word("a1"), word("l1", "learn"), word("l2", "learn"), word("k1", "keep")],
      [word("a1"), word("k1"), word("d1")],
      4,
    );
    expect(ids(second)).toEqual(["a1", "l1", "d1", "k1"]);
  });

  it("appends a missing daily word when the lesson is not full", () => {
    const picked = [word("a1"), word("l1", "learn")];
    const result = includeWordsOfTheDay(picked, [word("d1")], 8);
    expect(ids(result)).toEqual(["a1", "l1", "d1"]);
  });

  it("plans own-sentence tasks from the daily list", () => {
    const picked = [
      word("a1"), word("a2"), word("a3"),
      word("l1", "learn"), word("l2", "learn"), word("l3", "learn"),
      word("k1", "keep"), word("k2", "keep"),
    ];
    const daily = [word("d1"), word("d2"), word("d3")];
    const plan = planLesson(picked, daily, 8);
    expect(plan.words).toHaveLength(8);
    expect(plan.ownSentence).toEqual(["d1", "d2", "d3"]);
    const empty = planLesson(picked, [], 8);
    expect(ids(empty.words)).toEqual(ids(picked));
    expect(empty.ownSentence).toEqual([]);
    const short = planLesson([word("a1"), word("l1", "learn")], daily, 8);
    expect(short.ownSentence.length).toBeLessThanOrEqual(ownSentenceCapacity(short.words.length));
    for (const id of short.ownSentence) {
      expect(ids(short.words)).toContain(id);
    }
  });
});
