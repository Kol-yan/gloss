import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

// Content scripts are classic scripts that publish one global each; load
// them the way the browser does, in a context of their own.
function load<T>(file: string, name: string, globals: Record<string, unknown> = {}): T {
  const context: Record<string, unknown> = { ...globals };
  runInNewContext(readFileSync(`extension/content/${file}`, "utf8"), context);
  return context[name] as T;
}

type Word = { text: string; meaning: string };
type Match = { start: number; end: number; word: Word };
type Words = {
  buildWordMatcher(words: unknown): { size: number } | null;
  findWordMatches(matcher: unknown, text: string, limit?: number): Match[];
  isSkippedTag(tag: unknown): boolean;
  sentenceAroundSelection(text: string, start: number, end: number): string | null;
  sentenceForSelection(text: string): string | null;
};

const words = load<Words>("words.js", "glossWords");

// Plain copies, so results from the script's own realm compare by value.
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

function found(list: Word[], text: string): string[] {
  return words.findWordMatches(words.buildWordMatcher(list), text).map((m) => text.slice(m.start, m.end));
}

describe("highlighting the learner's words", () => {
  it("matches whole words in any case and carries the saved meaning", () => {
    const matcher = words.buildWordMatcher([{ text: "Serendipity", meaning: "a happy accident" }]);
    const text = "SERENDIPITY struck; serendipity again, but not serendipitys.";
    expect(plain(words.findWordMatches(matcher, text))).toEqual([
      { start: 0, end: 11, word: { text: "Serendipity", meaning: "a happy accident" } },
      { start: 20, end: 31, word: { text: "Serendipity", meaning: "a happy accident" } },
    ]);
  });

  it("does not match inside other words or across apostrophes", () => {
    expect(found([{ text: "don", meaning: "" }], "I don't know Don.")).toEqual(["Don"]);
    expect(found([{ text: "t", meaning: "" }], "don't")).toEqual([]);
    expect(found([{ text: "cat", meaning: "" }], "concatenate cats cat_ cat9 (cat)")).toEqual(["cat"]);
    expect(found([{ text: "known", meaning: "" }], "well-known")).toEqual(["known"]);
    expect(found([{ text: "café", meaning: "" }], "cafés café")).toEqual(["café"]);
  });

  it("matches phrases across any whitespace and prefers the longest entry", () => {
    const list = [{ text: "get", meaning: "" }, { text: "get the ball rolling", meaning: "start" }];
    expect(found(list, "Let's GET  the\nball rolling, then get going.")).toEqual(["GET  the\nball rolling", "get"]);
    expect(found([{ text: "well-known", meaning: "" }], "a well-known fact, a well known one")).toEqual(["well-known"]);
  });

  it("treats typographic and straight apostrophes alike", () => {
    expect(found([{ text: "rock 'n' roll", meaning: "" }], "rock ’n’ roll")).toEqual(["rock ’n’ roll"]);
    expect(found([{ text: "don’t", meaning: "" }], "I don't")).toEqual(["don't"]);
  });

  it("ignores entries that cannot be words and bounds the work", () => {
    expect(words.buildWordMatcher([])).toBeNull();
    expect(words.buildWordMatcher([{ text: "  " }, { text: "123" }, null, { meaning: "x" }, { text: "a".repeat(81) }])).toBeNull();
    expect(words.buildWordMatcher([{ text: "Word" }, { text: "word" }])?.size).toBe(1);
    const matcher = words.buildWordMatcher([{ text: "a", meaning: "" }]);
    expect(words.findWordMatches(matcher, "a a a a a", 2)).toHaveLength(2);
    expect(words.findWordMatches(null, "a")).toEqual([]);
  });

  it("skips text that is not prose", () => {
    for (const tag of ["SCRIPT", "style", "TEXTAREA", "INPUT", "code", "PRE", "svg"]) expect(words.isSkippedTag(tag)).toBe(true);
    for (const tag of ["P", "span", "A", "LI", undefined]) expect(words.isSkippedTag(tag)).toBe(false);
  });

  it("returns only the complete sentence that contains the selection", () => {
    const text = "This earlier sentence stays here. The word serendipity appears in this sentence!";
    const start = text.indexOf("serendipity");
    expect(words.sentenceAroundSelection(text, start, start + "serendipity".length))
      .toBe("The word serendipity appears in this sentence!");
  });

  it("accepts a 200-character sentence and omits a longer sentence without clipping", () => {
    const exact = `${"x".repeat(80)} word ${"y".repeat(113)}.`;
    const start = exact.indexOf("word");
    expect(exact.length).toBe(200);
    expect(words.sentenceAroundSelection(exact, start, start + 4)).toBe(exact);

    const tooLong = `${"x".repeat(80)} word ${"y".repeat(114)}.`;
    const tooLongStart = tooLong.indexOf("word");
    expect(tooLong.length).toBe(201);
    expect(words.sentenceAroundSelection(tooLong, tooLongStart, tooLongStart + 4)).toBeNull();
    expect(words.sentenceAroundSelection("One. Two.", 3, 6)).toBeNull();
  });

  it("does not fail a word save when selection access throws", () => {
    const denied = load<Pick<Words, "sentenceForSelection">>("words.js", "glossWords", {
      window: { getSelection: () => { throw new Error("Selection access is unavailable"); } },
    });
    expect(denied.sentenceForSelection("word")).toBeNull();
  });
});
