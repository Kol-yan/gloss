import { describe, expect, it } from "vitest";
import { proseSentences } from "@/shared/writing/prose-sentences";

describe("sentences a check may be asked about", () => {
  it("keeps short sentences and sentences without end punctuation", () => {
    const text = "I went to the store yesterday. She go. Hello there. Dear Ms Carter,\n\nWe are still typing this one";
    expect(proseSentences(text).map((s) => s.text)).toEqual([
      "I went to the store yesterday.",
      "She go.",
      "Hello there.",
      "Dear Ms Carter,",
      "We are still typing this one",
    ]);
    expect(proseSentences("Hello")).toHaveLength(1);
  });

  it("skips only text that has no letter or digit in it", () => {
    expect(proseSentences("... \n\n-- !")).toEqual([]);
    expect(proseSentences("Room 5").map((s) => s.text)).toEqual(["Room 5"]);
  });

  it("accepts sentences that end in quotes or brackets after the full stop", () => {
    const text = 'She said "we should leave now." He agreed (reluctantly.)';
    expect(proseSentences(text)).toHaveLength(2);
  });
});
