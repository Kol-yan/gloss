import { describe, expect, it } from "vitest";
import { changePieces, rowChange, sentenceChange, spokenChange, type SentenceChange } from "@/shared/suggestions/sentence-change";

const said = (change: SentenceChange) => changePieces(change.parts)
  .map(({ kind, text }) => (kind === "removed" ? `[-${text}-]` : kind === "inserted" ? `{+${text}+}` : text)).join("");
/** What a copy of the drawn sentence holds: nothing struck, no added spaces. */
const copied = (change: SentenceChange) => changePieces(change.parts)
  .filter(({ kind }) => kind === "same" || kind === "inserted").map(({ text }) => text).join("");

const SENTENCES: Array<[string, string, string]> = [
  ["one word", "We should utilize this room.", "We should use this room."],
  ["several places", "I would like to ask you to please send the report before the end of Friday.", "Please send the report before Friday ends."],
  ["a word only removed", "This is really very important for us.", "This is important for us."],
  ["a word only added", "She works at the office every day.", "She usually works at the office every day."],
  ["the first word", "Basically we agree with the plan.", "We agree with the plan."],
  ["the last words", "We agree with the plan at this point in time.", "We agree with the plan now."],
  ["two lines", "We agree\nwith the old plan.", "We agree\nwith the new plan."],
];

describe("a changed sentence", () => {
  it.each(SENTENCES)("%s: reads as one sentence whose copy is exactly the new one", (_name, original, replacement) => {
    const change = sentenceChange(original, replacement);
    if (!change.whole) expect(copied(change)).toBe(replacement);
    expect(change.parts.filter(({ kind }) => kind !== "inserted").map(({ text }) => text).join("").replace(/\s+/gu, " ").trim())
      .toBe(original.replace(/\s+/gu, " "));
  });

  it("marks only what changed, and a space is never struck", () => {
    expect(said(sentenceChange("We should utilize this room.", "We should use this room.")))
      .toBe("We should [-utilize-] {+use+} this room.");
    const removed = sentenceChange("This is really very important for us.", "This is important for us.");
    for (const piece of changePieces(removed.parts)) if (piece.kind === "removed") expect(piece.text).toBe(piece.text.trim());
  });

  it("sets the old and the new sentence apart when under four words in ten stay", () => {
    // Ten words. Four that stay together keep one sentence; three do not.
    const old = "one two three four five six seven eight nine ten";
    expect(sentenceChange(old, "one two three four a b c d e f").whole).toBe(false);
    const apart = sentenceChange(old, "one two three a b c d e f g");
    expect(apart).toEqual({ whole: true, parts: [
      { kind: "removed", text: old }, { kind: "inserted", text: "one two three a b c d e f g" },
    ] });
    expect(sentenceChange("Drop this sentence.", "").whole).toBe(false);
  });

  it("says the new sentence first and then what became of the old words", () => {
    expect(spokenChange(sentenceChange("We should utilize this room.", "We should use this room.")))
      .toBe("We should use this room. Changes: \u201cutilize\u201d becomes \u201cuse\u201d.");
    expect(spokenChange(sentenceChange("This is really good for us.", "This is good for us.")))
      .toBe("This is good for us. Changes: \u201creally\u201d is removed.");
    expect(spokenChange(sentenceChange("It is what it is.", "Nothing can change that.")))
      .toBe("Nothing can change that. Instead of: It is what it is.");
    const many = sentenceChange("a1 k k b1 k k c1 k k d1 k k e1 k k f1", "a2 k k b2 k k c2 k k d2 k k e2 k k f2");
    expect(spokenChange(many)).toContain("and 2 more.");
  });
});

describe("the change in a closed row", () => {
  it("starts a few words before the first change", () => {
    const long = "After the long meeting with the whole team on Monday we decided to utilize the new room.";
    expect(said(rowChange(sentenceChange(long, long.replace("utilize", "use")))))
      .toBe("\u2026 we decided to [-utilize-] {+use+} the new room.");
    const short = sentenceChange("We utilize it.", "We use it.");
    expect(rowChange(short)).toEqual(short);
  });

  it("cuts the middle of long struck words, so the new ones stay in sight", () => {
    const old = `We agree with all of the points that you have made in your message ${"about this and that ".repeat(6)}today.`;
    const change = rowChange(sentenceChange(`${old} And we thank you for it all the same, as we always do, and we will write again soon enough to say so.`,
      "We agree today. And we thank you for it all the same, as we always do, and we will write again soon enough to say so."));
    const struck = change.parts.find(({ kind }) => kind === "removed")!;
    expect(struck.text.length).toBeLessThanOrEqual(80);
    expect(struck.text).toContain(" \u2026 ");
  });

  it("holds together with one very long word", () => {
    const link = `https://example.test/${"a".repeat(200)}`;
    const text = said(rowChange(sentenceChange(`${link} is teh page.`, `${link} is the page.`)));
    expect(text).toContain("[-teh-] {+the+}");
    expect(text.length).toBeLessThan(80);
  });
});
