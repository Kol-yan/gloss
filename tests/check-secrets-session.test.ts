// What the shared check session and the suggestion window do with a sentence
// that has a key or a card number.
import { describe, expect, it } from "vitest";
import { SentenceCheckSession } from "@/shared/writing/check-pipeline";
import { withSecretFilter } from "@/shared/writing/secrets";

const CARD = ["5555", "5555", "5555", "4444"].join(" ");
const PEM = ["-----BEGIN ", "PRIVATE ", "KEY-----\n", "Qm9".repeat(20)].join("");
const FIRST = "She go home every day.";
const HELD = `Pay with ${CARD} for the room.`;
const TEXT = `${FIRST} ${HELD} He like green tea.`;

describe("SentenceCheckSession", () => {
  it("never hands out a sentence with a finding, and does not wait for it", () => {
    const session = new SentenceCheckSession();
    expect(session.takeMemory(TEXT)?.sentences).toEqual([FIRST, "He like green tea."]);
    const batch = session.take(TEXT)!;
    expect(batch.sentences).toEqual([FIRST, "He like green tea."]);
    session.complete(batch, []);
    expect(session.take(TEXT)).toBeNull();
    expect(session.pending(TEXT)).toEqual([]);
    expect(session.cacheSummary(TEXT)).toEqual({ hits: 2, total: 2 });
    expect(session.holdsBack(TEXT)).toBe(true);
    expect(session.leavesOut(TEXT)).toBe(true);
    expect(session.holdsBack(FIRST)).toBe(false);
  });

  it("holds the rest of the text after an open key block", () => {
    const session = new SentenceCheckSession();
    expect(session.take(`${FIRST}\n${PEM}\nThis line may be a part of it.`)?.sentences).toEqual([FIRST]);
  });

  it("sends the sentence once the person turned the filter off, and holds it again after", () => {
    const session = new SentenceCheckSession();
    session.applySettings(withSecretFilter("abc", false));
    expect(session.holdsBack(TEXT)).toBe(false);
    expect(session.take(TEXT)?.sentences).toContain(HELD);
    session.applySettings("abc");
    expect(session.holdsBack(TEXT)).toBe(true);
  });
});
