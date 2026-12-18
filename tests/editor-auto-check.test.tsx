import { beforeEach, describe, expect, it, vi } from "vitest";

// Minimal hooks shim: the test environment has no DOM renderer, so the hook is
// exercised directly with persistent refs/state and effects run immediately.
vi.mock("react", () => {
  let refValues: Array<{ current: unknown }> = [];
  let stateValues: unknown[] = [];
  let cleanups: Array<(() => void) | undefined> = [];
  let refIndex = 0;
  let stateIndex = 0;
  let effectIndex = 0;
  return {
    useRef(initial: unknown) {
      const index = refIndex++;
      if (!refValues[index]) refValues[index] = { current: initial };
      return refValues[index];
    },
    useState(initial: unknown) {
      const index = stateIndex++;
      if (!(index in stateValues)) stateValues[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      const setState = (value: unknown) => {
        stateValues[index] = typeof value === "function" ? (value as (prev: unknown) => unknown)(stateValues[index]) : value;
      };
      return [stateValues[index], setState];
    },
    useCallback(fn: unknown) {
      refIndex += 0;
      return fn;
    },
    useEffect(fn: () => void | (() => void)) {
      const index = effectIndex++;
      const cleanup = fn();
      cleanups[index] = typeof cleanup === "function" ? cleanup : undefined;
    },
    __resetReactMock() {
      refValues = [];
      stateValues = [];
      cleanups = [];
      refIndex = 0;
      stateIndex = 0;
      effectIndex = 0;
    },
    __beginRender() {
      refIndex = 0;
      stateIndex = 0;
      effectIndex = 0;
    },
  };
});

import * as ReactMock from "react";
import { sentencesTouchedBy, useAutoCheck, type AutoCheck } from "@/features/editor/use-auto-check";
import type { CheckBatch } from "@/shared/writing/check-pipeline";

type Harness = {
  auto: AutoCheck;
  batches: CheckBatch[];
  setText(text: string, caret?: number): void;
  type(text: string, caret?: number): void;
};

function useHarness(): Harness {
  (ReactMock as unknown as { __resetReactMock(): void }).__resetReactMock();
  (ReactMock as unknown as { __beginRender(): void }).__beginRender();
  const state = { text: "", caret: 0 };
  const batches: CheckBatch[] = [];
  const send = async (batch: CheckBatch) => {
    batches.push({ text: batch.text, sentences: [...batch.sentences] });
    return { ok: true as const, suggestions: [] };
  };
  const auto = useAutoCheck({
    enabled: true,
    getText: () => state.text,
    getCaret: () => state.caret,
    send,
    onSuggestions: () => undefined,
  });
  return {
    auto,
    batches,
    setText: (text, caret) => {
      state.text = text;
      state.caret = caret ?? text.length;
    },
    type: (text, caret) => {
      state.text = text;
      state.caret = caret ?? text.length;
      auto.arm();
    },
  };
}

const FULL = "I has a cat. She go to school. We was happy.";

describe("useAutoCheck", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("W1: typing pause sends all three finished sentences once", async () => {
    const h = useHarness();
    h.type(FULL.slice(0, 10));
    await vi.advanceTimersByTimeAsync(200);
    h.type(FULL.slice(0, 28));
    await vi.advanceTimersByTimeAsync(200);
    h.type(FULL);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches).toHaveLength(1);
    expect(h.batches[0].sentences).toHaveLength(3);
  });

  it("W2: editing one sentence resends only that sentence", async () => {
    const h = useHarness();
    h.type(FULL);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches).toHaveLength(1);

    const edited = FULL.replace("school.", "schools.");
    const caret = edited.indexOf("schools.") + "schools".length;
    h.type(edited, caret);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches).toHaveLength(2);
    expect(h.batches[1].sentences).toEqual(["She go to schools."]);
  });

  it("W3/W4: caret moves and visibility changes without text edits send nothing", async () => {
    const h = useHarness();
    h.setText(FULL, 0);
    h.setText(FULL, 5);
    // No arm() on caret/visibility changes: nothing is scheduled.
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.batches).toHaveLength(0);
  });

  it("W5: checkNow on unchanged answered text sends nothing and returns false", async () => {
    const h = useHarness();
    h.type(FULL);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches).toHaveLength(1);
    const sent = await h.auto.checkNow();
    expect(sent).toBe(false);
    expect(h.batches).toHaveLength(1);
  });

  it("W6: a short closing sentence is never sent", async () => {
    const h = useHarness();
    h.type(FULL);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches).toHaveLength(1);
    h.type(`${FULL}\nThanks again.`);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.batches).toHaveLength(1);
  });

  it("selection: already answered sentence sends nothing, unanswered range sends only it", async () => {
    const h = useHarness();
    h.type(FULL);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches).toHaveLength(1);
    const first = FULL.indexOf(".") + 1;
    await h.auto.checkSelection(0, first);
    expect(h.batches).toHaveLength(1);
  });

  it("selection: a range under three words is never sent", async () => {
    const h = useHarness();
    const text = "Thanks again. She go to school now.";
    h.setText(text);
    const shortEnd = text.indexOf(".") + 1;
    await h.auto.checkSelection(0, shortEnd);
    expect(h.batches).toHaveLength(0);
    await h.auto.checkSelection(shortEnd + 1, text.length);
    expect(h.batches).toHaveLength(1);
    expect(h.batches[0].sentences).toEqual(["She go to school now."]);
  });

  it("apply: a corrected sentence recorded as checked is not resent on later typing", async () => {
    const h = useHarness();
    const original = "We need to fix the problem soon.";
    h.type(original);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches).toHaveLength(1);
    const corrected = "We need to resolve the problem soon.";
    h.auto.recordChecked(corrected, ["We need to resolve the problem soon."]);
    h.type(`${corrected} The parcel arrived last Tuesday.`);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches).toHaveLength(2);
    expect(h.batches[1].sentences).toEqual(["The parcel arrived last Tuesday."]);
  });

  it("apply while a batch is queued: disarm cancels the queued follow-up", async () => {
    // Deferred send: first batch stays in flight while the 4000 ms timer
    // queues a follow-up dispatch; disarm (Apply) must cancel that follow-up
    // and the corrected sentence must not go out afterwards.
    (ReactMock as unknown as { __resetReactMock(): void }).__resetReactMock();
    (ReactMock as unknown as { __beginRender(): void }).__beginRender();
    const state = { text: "We need to fix the red problem soon.", caret: 0 };
    const batches: CheckBatch[] = [];
    let release: ((v: { ok: true; suggestions: never[] }) => void) | undefined;
    const send = (batch: CheckBatch) => {
      batches.push({ text: batch.text, sentences: [...batch.sentences] });
      if (batches.length === 1) return new Promise<{ ok: true; suggestions: never[] }>((r) => { release = r; });
      return Promise.resolve({ ok: true as const, suggestions: [] });
    };
    const auto = useAutoCheck({ enabled: true, getText: () => state.text, getCaret: () => state.caret, send, onSuggestions: () => undefined });
    auto.arm();
    await vi.advanceTimersByTimeAsync(1500);
    expect(batches).toHaveLength(1);
    state.text = "We need to fix the red problem soon. The yellow parcel arrived.";
    auto.arm();
    await vi.advanceTimersByTimeAsync(4000);
    // Apply at the queued moment: corrected text, seeded, disarmed.
    state.text = "We need to resolve the red problem soon. The yellow parcel arrived.";
    auto.recordChecked(state.text, ["We need to resolve the red problem soon."]);
    auto.disarm();
    release!({ ok: true, suggestions: [] });
    await vi.advanceTimersByTimeAsync(5000);
    // The second sentence may still go out on a later arm, but never the
    // corrected sentence, and no batch fires from the queued follow-up alone.
    expect(batches.flatMap((b) => b.sentences)).not.toContain("We need to resolve the red problem soon.");
    state.text = `${state.text}`;
    auto.arm();
    await vi.advanceTimersByTimeAsync(1500);
    const later = batches.slice(1).flatMap((b) => b.sentences);
    expect(later).toEqual(["The yellow parcel arrived."]);
  });

  it("regression A: a deletion at the very start of a sentence seeds that sentence as checked", async () => {
    // Sol scenario (a): suggestion [0,8) with an empty replacement on
    // "recieve The parcel arrived on Tuesday." leaves the text below; the
    // empty range at offset 0 must still identify the touched sentence.
    const fixed = "The parcel arrived on Tuesday.";
    expect(sentencesTouchedBy(fixed, [{ start: 0, end: 0 }])).toEqual([fixed]);
    const h = useHarness();
    h.type("recieve The parcel arrived on Tuesday.");
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches).toHaveLength(1);
    h.auto.recordChecked(fixed, sentencesTouchedBy(fixed, [{ start: 0, end: 0 }]));
    h.type(`${fixed} The team can review it later.`);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches).toHaveLength(2);
    expect(h.batches[1].sentences).toEqual(["The team can review it later."]);
  });

  it("regression B: Fix all for nine sentences seeds every corrected sentence, beyond one request batch", async () => {
    // Sol scenario (b): nine corrected sentences exceed the 8-sentence
    // request limit; seeding must cover all nine, not one batch only.
    const words = ["report", "letter", "package", "parcel", "notice", "invoice", "contract", "sample", "reply"];
    const originals = words.map((w) => `I will recieve the ${w} tomorrow.`);
    const corrected = words.map((w) => `I will receive the ${w} tomorrow.`);
    const h = useHarness();
    h.type(originals.join(" "));
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches.flatMap((b) => b.sentences)).toEqual(originals);
    h.auto.recordChecked(corrected.join(" "), corrected);
    h.type(`${corrected.join(" ")} The team can review it later.`);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches.at(-1)?.sentences).toEqual(["The team can review it later."]);
    expect(h.batches.flatMap((b) => b.sentences)).not.toContain("I will receive the reply tomorrow.");
  });

  it("W7: unfinished sentence under the caret waits for the longer pause", async () => {
    const h = useHarness();
    h.type("She go to school. My brother have two");
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches).toHaveLength(1);
    expect(h.batches[0].sentences).toEqual(["She go to school."]);
    await vi.advanceTimersByTimeAsync(2500);
    expect(h.batches).toHaveLength(2);
    expect(h.batches[1].sentences).toEqual(["My brother have two"]);
  });
});
