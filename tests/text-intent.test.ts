import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  attributedTextChange, changedOccurrenceKeys, explicitOccurrenceKeys, intentSentences,
  isTrustedInputType, TextIntentGate,
} from "@/shared/writing/text-intent";

const hash = async (text: string) => createHash("sha256").update(text).digest("hex");
const sentence = "She likes apples very much.";

describe("writing intent", () => {
  it("allows only the occurrence edited into duplicate text", async () => {
    const earlier = `${sentence} We eat lunch at noon.`;
    const later = `${sentence} ${sentence}`;
    const start = sentence.length + 1;
    const change = attributedTextChange(earlier, later, { start, end: earlier.length }, later.length, "insertFromPaste");
    const before = await intentSentences(earlier, hash);
    const after = await intentSentences(later, hash);
    const keys = changedOccurrenceKeys(before, after, change);
    expect(keys).toEqual(explicitOccurrenceKeys([after[1]]));
    const gate = new TextIntentGate();
    gate.setScope("same-site:learner", 1);
    gate.grant(later, keys);
    const [neighbor, edited] = explicitOccurrenceKeys(after);
    expect(gate.isAllowed(neighbor, later)).toBe(false);
    expect(gate.isAllowed(edited, later)).toBe(true);
    expect(gate.isAllowed(edited, `${later} New text.`)).toBe(false);
  });

  it("requires an attributable insertion or deletion", async () => {
    expect(attributedTextChange("start", "star", { start: 5, end: 5 }, 4, "deleteContentBackward"))
      .toEqual({ start: 4, end: 4 });
    expect(attributedTextChange("first. second.", "restored text.", { start: 7, end: 7 }, 8, "insertText")).toBeNull();
    expect(isTrustedInputType("insertText", true)).toBe(true);
    expect(isTrustedInputType("insertText", false)).toBe(false);
    expect(isTrustedInputType("insertFromDrop", true)).toBe(false);
    const before = await intentSentences("We can do it. They can go.", hash);
    const after = await intentSentences("We an do it. They can go.", hash);
    expect(changedOccurrenceKeys(before, after, { start: 3, end: 3 }))
      .toEqual(explicitOccurrenceKeys([after[0]]));
    expect(changedOccurrenceKeys(before, after, null)).toEqual([]);
  });

  it("holds unknown epochs, preserves legacy zero, and drops grants on a newer epoch", () => {
    const gate = new TextIntentGate();
    expect(gate.isAllowed("scope", sentence)).toBe(false);
    gate.setScope("same-site:learner", 0);
    expect(gate.isAllowed("scope", sentence)).toBe(true);
    gate.setScope("same-site:learner", 1);
    expect(gate.isAllowed("scope", sentence)).toBe(false);
    gate.grant(sentence, ["scope"]);
    expect(gate.isAllowed("scope", sentence)).toBe(true);
    expect(gate.setScope("same-site:learner", 0)).toBe(false);
    expect(gate.isAllowed("scope", sentence)).toBe(true);
    gate.observeConflict(2);
    expect(gate.isAllowed("scope", sentence)).toBe(false);
    gate.grant(sentence, ["scope"]);
    gate.localForget();
    expect(gate.isAllowed("scope", sentence)).toBe(false);
    gate.setScope("different-site:learner", 0);
    expect(gate.isAllowed("scope", sentence)).toBe(true);
  });
});
