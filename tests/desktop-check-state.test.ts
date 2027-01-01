import { describe, expect, it } from "vitest";
import type { Suggestion } from "../src/shared/contracts";
import { CHECK_DETACH_EVENT, CHECK_RESET_EVENT, CHECK_RETRY_EVENT } from "../desktop/src/automatic-check";
import { windowStatus, type ProblemView } from "../desktop/src/status-view";
import { CHECK_PAUSE_MS } from "../src/shared/writing/check-pipeline";
import { macCheck, type AskedCheck, type ShownCheck } from "./helpers/mac-check-harness";

// What the Mac window is told at every moment of a check. "All good" is only
// true when nothing is pending, nothing waits for the person and no note says
// that a part of the text was left alone.

const TEXT = "She go to school today.";
const FIXED = "She goes to school today.";
const EDIT = { start: 4, end: 6, replacement: "goes" };

const fix = (text: string, source: Suggestion["source"], original: string, replacement: string): Suggestion[] => {
  const start = text.indexOf(original);
  return start < 0 ? [] : [{
    id: `${source}-${original}`, source, category: "error", start, end: start + original.length, original, replacement,
    reason: "Agreement.", meaningChange: false, meaning: null,
  }];
};
const local = (text: string) => fix(text, "local", "go ", "goes ");
const allGood = ({ pending, aiWaits, notChecked }: ShownCheck) => !pending && !aiWaits && notChecked === null;
const ready = (suggestions: Suggestion[]) => ({ status: "ready", suggestions, textHash: "h" });

describe("the state of a check on the Mac", () => {
  it("shows the device fix at once and says it checks until a late AI answers", async () => {
    const mac = macCheck({ local, answerMs: 9000, answer: ({ text }) => ready(fix(text, "ai", "today", "every day")) });
    await mac.field(TEXT, { elapsedMs: 220 });
    // Before AI was even asked.
    expect(mac.paid()).toHaveLength(0);
    expect(mac.last().suggestions.map(({ replacement }) => replacement)).toEqual(["goes "]);
    expect(mac.last().pending).toBe(true);
    await mac.advance(9000);
    expect(mac.answered).toHaveLength(0);
    expect(mac.shown.every(({ pending }) => pending)).toBe(true);
    await mac.advance(1000);
    expect(mac.last().suggestions.map(({ replacement }) => replacement)).toEqual(["goes ", "every day"]);
    expect(allGood(mac.last())).toBe(true);
    // The pause counts from the last key, not from the moment the app saw it.
    expect(mac.paid()[0].at - mac.shown[0].at).toBe(CHECK_PAUSE_MS - 220);
    mac.stop();
  });

  it("never calls a text good while a sentence of it has no answer", async () => {
    const mac = macCheck();
    for (const text of ["We was there.", "We was there. They likes", "We was there. They likes it."]) {
      await mac.field(text);
      await mac.advance(1100);
    }
    await mac.advance(10_000);
    const answeredAt = mac.answered[mac.answered.length - 1];
    expect(mac.shown.filter(({ at }) => at < answeredAt).some(allGood)).toBe(false);
    expect(allGood(mac.last())).toBe(true);
    mac.stop();
  });

  it("keeps the check of typed text when the person leaves the field for a moment", async () => {
    const mac = macCheck();
    await mac.field(TEXT);
    await mac.emit(CHECK_DETACH_EVENT, 5);
    await mac.advance(5000);
    expect(mac.paid()).toHaveLength(0);
    await mac.field(TEXT, { origin: "focus" });
    expect(mac.last().pending).toBe(true);
    await mac.advance(5000);
    expect(mac.paid().map(({ sentences }) => sentences)).toEqual([[TEXT]]);
    expect(allGood(mac.last())).toBe(true);
    mac.stop();
  });

  it.each([["before AI is asked", 100, FIXED, 0], ["while AI answers", 1000, TEXT, 0], ["while AI answers, after a forget", 1000, TEXT, 1]] as const)(
    "sends one request when a device fix is accepted %s", async (_name, wait, sent, textEpoch) => {
      const mac = macCheck({ local, answer: ({ batchText }: AskedCheck & { batchText?: string }) =>
        ready(fix(String(batchText), "ai", "today", "every day")) });
      await mac.field(TEXT, { textEpoch });
      await mac.advance(wait);
      await mac.field(FIXED, { origin: "focus", textEpoch, applied: { before: TEXT, edits: [EDIT] } });
      expect(mac.last().pending).toBe(true);
      await mac.advance(10_000);
      expect(mac.paid().map(({ sentences }) => sentences)).toEqual([[sent]]);
      expect(mac.last().suggestions.map(({ start, replacement }) => [start, replacement])).toEqual([[FIXED.indexOf("today"), "every day"]]);
      expect(allGood(mac.last())).toBe(true);
      mac.stop();
    });

  it("still asks AI about an unfinished sentence after two device fixes in it", async () => {
    const mac = macCheck({ local });
    const first = "She go to school and they likes it";
    const second = "She goes to school and they likes it";
    const third = "She goes to school and they like it";
    await mac.field(first);
    await mac.advance(300);
    await mac.field(second, { origin: "focus", applied: { before: first, edits: [EDIT] } });
    await mac.advance(300);
    const start = second.indexOf("likes");
    await mac.field(third, { origin: "focus", applied: { before: second, edits: [{ start, end: start + 5, replacement: "like" }] } });
    // The app reports the same text once more after its own write.
    await mac.field(third, { origin: "focus" });
    await mac.advance(10_000);
    expect(mac.paid().map(({ sentences }) => sentences)).toEqual([[third]]);
    expect(allGood(mac.last())).toBe(true);
    mac.stop();
  });

  it("offers Check with AI for a text AI was never asked about", async () => {
    const mac = macCheck();
    await mac.field(TEXT, { origin: "focus" });
    // gloss may know the answer already: until it has looked, it checks.
    expect(mac.last()).toMatchObject({ pending: true, aiWaits: false });
    await mac.advance(100);
    expect(mac.last()).toMatchObject({ pending: false, aiWaits: true, notChecked: null });
    await mac.emit(CHECK_RETRY_EVENT, 5);
    await mac.advance(5000);
    expect(mac.paid()).toHaveLength(1);
    expect(allGood(mac.last())).toBe(true);
    mac.stop();
  });

  it("sends a real request on Try again during a provider pause", async () => {
    let calls = 0;
    const mac = macCheck({
      answer: ({ at }) => (++calls === 1
        ? { status: "deferred", retryAtMs: at + 60_000 }
        : ready([])),
    });
    await mac.field(TEXT);
    await mac.advance(5000);
    expect(mac.paid()).toHaveLength(1);
    await mac.emit(CHECK_RETRY_EVENT, 5);
    await mac.advance(5000);
    expect(mac.paid()).toHaveLength(2);
    expect(allGood(mac.last())).toBe(true);
    mac.stop();
  });

  it("ignores a late provider pause answer from before the Try again that superseded it", async () => {
    let calls = 0;
    const mac = macCheck({
      answer: ({ at }) => (++calls === 1
        ? { status: "deferred", retryAtMs: at + 60_000 }
        : ready([])),
    });
    await mac.field(TEXT);
    await mac.advance(1500);
    expect(mac.paid()).toHaveLength(1);
    // The second request is asked for while the paused answer is still out.
    await mac.emit(CHECK_RETRY_EVENT, 5);
    await mac.advance(10_000);
    expect(mac.paid()).toHaveLength(2);
    expect(allGood(mac.last())).toBe(true);
    mac.stop();
  });

  it("does not carry a provider pause across a writing-context reset", async () => {
    let calls = 0;
    const mac = macCheck({
      answer: ({ at }) => (++calls === 1
        ? { status: "deferred", retryAtMs: at + 60_000 }
        : ready([])),
    });
    await mac.field(TEXT);
    await mac.advance(5000);
    expect(mac.paid()).toHaveLength(1);
    // A successful key or model change resets the check generation.
    await mac.emit(CHECK_RESET_EVENT, 2);
    await mac.field(TEXT, { generation: 2 });
    await mac.advance(5000);
    expect(mac.paid()).toHaveLength(2);
    expect(allGood(mac.last())).toBe(true);
    mac.stop();
  });

  it("offers Try again for a provider pause that has no other action", () => {
    const bothAsked = windowStatus({
      providerPauseUntil: Date.now() + 60_000,
      providerPauseFallbackConfigured: true,
    });
    expect(bothAsked?.action).toEqual({ id: "retry", label: "Try again" });
    // An existing fallback action is kept, not replaced.
    const noFallback = windowStatus({
      providerPauseUntil: Date.now() + 60_000,
      providerPauseFallbackConfigured: false,
    });
    expect(noFallback?.action).toEqual({ id: "fallback", label: "Set a fallback" });
  });

  it("offers Check with AI again after a check that failed", async () => {
    const mac = macCheck({ answer: ({ memoryOnly }) => memoryOnly ? undefined : { status: "failed" } });
    await mac.field(TEXT);
    await mac.advance(5000);
    expect(mac.last()).toMatchObject({ pending: false, aiWaits: true });
    mac.stop();
  });

  it.each([
    ["AI is off", TEXT, "AI checking isn't available today. Checks on this device still work."],
    ["another language", "Hola amigo, muchas gracias por todo.", "Spanish isn't selected for checking."],
    ["English and another language", "We were there. Hola amigo, muchas gracias por todo.", "Spanish isn't selected for checking."],
    ["nothing to read", "Kubernetes ingress", "No English sentences to check yet."],
  ])("says plainly what was left alone: %s", async (name, text, note) => {
    const mac = macCheck({ answer: ({ memoryOnly }) => name === "AI is off" && !memoryOnly ? { status: "failed", aiOff: true } : undefined });
    await mac.field(text);
    await mac.advance(5000);
    expect(mac.last()).toMatchObject({ pending: false, aiWaits: false, notChecked: note });
    mac.stop();
  });

  it("keeps an empty text good", async () => {
    const mac = macCheck();
    await mac.field("");
    await mac.advance(5000);
    expect(allGood(mac.last())).toBe(true);
    mac.stop();
  });

  it("does not call a short text good when AI never read it", async () => {
    const mac = macCheck();
    await mac.field("Thanks again.");
    await mac.advance(5000);
    expect(mac.paid()).toHaveLength(0);
    expect(mac.last()).toMatchObject({
      pending: false, aiWaits: false,
      notChecked: "Too short for an AI check.",
    });
    mac.stop();
  });

  it("keeps a short text good when a saved answer already covers it", async () => {
    const mac = macCheck({ answer: ({ memoryOnly }) => memoryOnly ? { ...ready([]), unknown: [] } : undefined });
    await mac.field("Thanks again.", { origin: "focus" });
    await mac.advance(5000);
    expect(mac.paid()).toHaveLength(0);
    expect(allGood(mac.last())).toBe(true);
    mac.stop();
  });

  it("does not call a single overlong fragment good when AI never read it", async () => {
    const mac = macCheck();
    const long = `${"word ".repeat(1400).trim()}.`;
    await mac.field(long);
    await mac.advance(5000);
    expect(mac.paid()).toHaveLength(0);
    expect(mac.last()).toMatchObject({
      pending: false, aiWaits: false,
      notChecked: "Too long for one AI check.",
    });
    mac.stop();
  });

  it("says AI is off, not too short, for a short text when AI is off", async () => {
    const mac = macCheck({ answer: ({ memoryOnly }) => memoryOnly ? undefined : { status: "failed", aiOff: true } });
    await mac.field(TEXT);
    await mac.advance(5000);
    await mac.field("Thanks again.");
    await mac.advance(5000);
    expect(mac.last()).toMatchObject({
      pending: false, aiWaits: false,
      notChecked: "AI checking isn't available today. Checks on this device still work.",
    });
    mac.stop();
  });
  it("blames the device, not AI, when the check on this Mac fails", () => {
    const view = { problem: { kind: "local_failed" } } satisfies ProblemView;
    expect(windowStatus(view, 0)).toMatchObject({ text: "Device checks off" });
    expect(windowStatus(view, 0)?.reason).not.toContain("AI check");
    const failedAi = { problem: { kind: "check_failed" } } satisfies ProblemView;
    expect(windowStatus(failedAi, 0)?.reason).toContain("AI check");
  });
});
