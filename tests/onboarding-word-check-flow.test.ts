import { describe, expect, it } from "vitest";
import { nextCardIndex } from "@/features/onboarding/word-check-flow";

const open = (answer: "use" | null): { answer: "use" | null } => ({ answer });

describe("Word check card order", () => {
  it("moves to the next open card after a first answer", () => {
    const entries = [open("use"), open(null), open(null)];
    expect(nextCardIndex(entries, 0, false)).toBe(1);
    expect(nextCardIndex(entries, 1, false)).toBe(2);
  });

  it("moves to the map after the last first answer", () => {
    expect(nextCardIndex([open(null)], 0, false)).toBe(-1);
  });

  it("advances in order after correcting an answered card instead of skipping ahead", () => {
    const entries = [open("use"), open("use"), open("use")];
    expect(nextCardIndex(entries, 0, true)).toBe(1);
    expect(nextCardIndex(entries, 1, true)).toBe(2);
    expect(nextCardIndex(entries, 2, true)).toBe(-1);
  });

  it("does not jump to a later open card when revisiting", () => {
    const entries = [open("use"), open("use"), open(null)];
    expect(nextCardIndex(entries, 0, true)).toBe(1);
    expect(nextCardIndex(entries, 1, true)).toBe(2);
  });
});
