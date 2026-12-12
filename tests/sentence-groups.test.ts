import { describe, expect, it } from "vitest";
import {
  correctedText,
  diffSentenceWords,
  groupSentenceHunks,
} from "@/shared/suggestions/sentence-groups";

const S1 = "She go to work yesterday and buyed a apple.";

function hunks() {
  const at = (fragment: string, replacement: string) => {
    const start = S1.indexOf(fragment);
    return { start, end: start + fragment.length, original: fragment, replacement };
  };
  return [at("go", "went"), at("buyed", "bought"), at("a apple", "an apple")];
}

describe("sentence groups", () => {
  it("groups three hunks of one sentence into a single correction", () => {
    const groups = groupSentenceHunks(S1, hunks());
    expect(groups).toHaveLength(1);
    expect(groups[0].text).toBe(S1);
    expect(groups[0].corrected).toBe("She went to work yesterday and bought an apple.");
  });

  it("reconstructs the corrected text independent of hunk order", () => {
    const reversed = [...hunks()].reverse();
    expect(correctedText(S1, 0, reversed)).toBe("She went to work yesterday and bought an apple.");
    expect(correctedText(S1, 0, hunks())).toBe(correctedText(S1, 0, reversed));
  });

  it("keeps hunks of different sentences apart and ignores a missing sentence", () => {
    const text = `${S1} She reads books.`;
    const second = "reads";
    const start = text.indexOf(second);
    const groups = groupSentenceHunks(text, [
      ...hunks(),
      { start, end: start + second.length, original: second, replacement: "read" },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[1].corrected).toBe("She read books.");
    expect(groupSentenceHunks("Nothing to fix here.", [])).toEqual([]);
    expect(groupSentenceHunks("Hi.", [{ start: 50, end: 52, original: "go", replacement: "went" }])).toEqual([]);
  });

  it("falls back to an empty group when the sentence has no hunks", () => {
    expect(groupSentenceHunks(S1, [])).toEqual([]);
  });

  it("joins adjacent replacements into phrases without adding spaces to either version", () => {
    const original = "She go to work yesterday and buyed a apple.";
    const corrected = "She went to work yesterday and bought an apple.";
    const parts = diffSentenceWords(
      original, corrected,
    );
    expect(parts).toEqual([
      { text: "She ", kind: "same" },
      { text: "go", kind: "removed" },
      { text: "went", kind: "inserted" },
      { text: " to work yesterday and ", kind: "same" },
      { text: "buyed a", kind: "removed" },
      { text: "bought an", kind: "inserted" },
      { text: " apple.", kind: "same" },
    ]);
    expect(parts.filter((part) => part.kind !== "inserted").map((part) => part.text).join("")).toBe(original);
    expect(parts.filter((part) => part.kind !== "removed").map((part) => part.text).join("")).toBe(corrected);
  });

  it("keeps single spaces for a pure insertion and a pure removal", () => {
    const inserted = diffSentenceWords("I like tea ", "I like tea very much");
    expect(inserted).toEqual([
      { text: "I like tea ", kind: "same" },
      { text: "very much", kind: "inserted" },
    ]);
    expect(inserted.map((part) => part.text).join("")).toBe("I like tea very much");

    const removed = diffSentenceWords("She reads books and notes ", "She reads books ");
    expect(removed).toEqual([
      { text: "She reads books ", kind: "same" },
      { text: "and notes ", kind: "removed" },
    ]);
    expect(removed.map((part) => part.text).join("")).toBe("She reads books and notes ");
  });

  it("marks removed words as removed and inserted words as inserted", () => {
    const parts = diffSentenceWords("She go to work", "She went to work");
    expect(parts).toContainEqual({ text: "go", kind: "removed" });
    expect(parts).toContainEqual({ text: "went", kind: "inserted" });
    expect(parts.find((part) => part.text.includes("She"))?.kind).toBe("same");
  });
});
