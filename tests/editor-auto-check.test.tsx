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
import { CHECK_PAUSE_MS, type CheckBatch } from "@/shared/writing/check-pipeline";
import { prose } from "./helpers/large-text";

type Harness = {
  auto: AutoCheck;
  batches: CheckBatch[];
  setText(text: string, caret?: number): void;
  type(text: string, caret?: number): void;
};

function useHarness(wait: () => Promise<void> = async () => undefined): Harness {
  (ReactMock as unknown as { __resetReactMock(): void }).__resetReactMock();
  (ReactMock as unknown as { __beginRender(): void }).__beginRender();
  const state = { text: "", caret: 0 };
  const batches: CheckBatch[] = [];
  const send = async (batch: CheckBatch) => {
    batches.push({ text: batch.text, sentences: [...batch.sentences] });
    await wait();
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
      auto.observe(text);
      auto.arm();
    },
  };
}

const FULL = "I has a cat. She go to school. We was happy.";

describe("useAutoCheck", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("W1: a finished sentence leaves while the next is typed, the rest after the pause, each once", async () => {
    const h = useHarness();
    h.type(FULL.slice(0, 10));
    await vi.advanceTimersByTimeAsync(200);
    h.type(FULL.slice(0, 28));
    await vi.advanceTimersByTimeAsync(200);
    h.type(FULL);
    await vi.advanceTimersByTimeAsync(CHECK_PAUSE_MS - 1);
    expect(h.batches.map(({ sentences }) => sentences)).toEqual([["I has a cat."]]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.batches.map(({ sentences }) => sentences)).toEqual([["I has a cat."], ["She go to school.", "We was happy."]]);
  });

  it("keeps two requests out at once, and a third sentence waits for an answer", async () => {
    const answers: (() => void)[] = [];
    const h = useHarness(() => new Promise<void>((resolve) => { answers.push(resolve); }));
    const sent = () => h.batches.map(({ sentences }) => sentences);
    for (const text of ["I has a cat. S", "I has a cat. She go to school. W", `${FULL} T`]) {
      h.type(text);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(sent()).toEqual([["I has a cat."], ["She go to school."]]);
    answers[1]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual([["I has a cat."], ["She go to school."], ["We was happy."]]);
    for (const answer of answers) answer();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toHaveLength(3);
  });

  it("does not send a sentence corrected while its check is out, also when a place is free", async () => {
    const answers: (() => void)[] = [];
    const h = useHarness(() => new Promise<void>((resolve) => { answers.push(resolve); }));
    const before = "I has a cat. She go";
    h.type(before);
    await vi.advanceTimersByTimeAsync(0);
    const after = "I have a cat. She go";
    h.setText(after);
    h.auto.recordApplied(before, after, [{ start: 2, end: 5, replacement: "have" }]);
    h.type(`${after} to`);
    await vi.advanceTimersByTimeAsync(CHECK_PAUSE_MS);
    expect(h.batches.map(({ sentences }) => sentences)).toEqual([["I has a cat."]]);
    answers[0]!();
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.batches.flatMap(({ sentences }) => sentences)).not.toContain("I have a cat.");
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

  it("a large paste sends nothing until Check with AI, then goes once", async () => {
    const h = useHarness();
    h.type(prose(2600));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.batches).toHaveLength(0);
    h.type(`${prose(2600)} She go home.`);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.batches.flatMap((batch) => batch.sentences)).toEqual(["She go home."]);
    await h.auto.checkNow();
    const sent = h.batches.flatMap((batch) => batch.sentences);
    expect(sent.length).toBeGreaterThan(25);
    expect(new Set(sent).size).toBe(sent.length);
    await h.auto.checkNow();
    expect(h.batches.flatMap((batch) => batch.sentences)).toEqual(sent);
  });

  it("a check of the selection sends that part of a large paste only", async () => {
    const h = useHarness();
    const text = prose(2600);
    h.type(text);
    await h.auto.checkSelection(0, text.indexOf(".") + 1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.batches.flatMap((batch) => batch.sentences)).toEqual([text.slice(0, text.indexOf(".") + 1)]);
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

  it("selection: checked while another check runs, the rest of the text is still checked afterwards", async () => {
    let answer: (() => void) | undefined;
    const h = useHarness(() => new Promise<void>((resolve) => { answer = resolve; }));
    const typed = "She go to school. We was late again.";
    h.type(typed);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches).toHaveLength(1);
    // The person selects the first sentence and presses Check with AI meanwhile.
    await h.auto.checkSelection(0, typed.indexOf(".") + 1);
    answer?.();
    await vi.advanceTimersByTimeAsync(0);
    h.type(`${typed} He do not know it.`);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.batches.slice(1).flatMap((batch) => batch.sentences)).toEqual(["He do not know it."]);
  });

  it("selection: a sentence typed outside it while its check runs is checked too", async () => {
    const answers: (() => void)[] = [];
    const h = useHarness(() => new Promise<void>((resolve) => { answers.push(resolve); }));
    const text = "She go to school. We was late again.";
    h.setText(text);
    const selected = h.auto.checkSelection(0, text.indexOf(".") + 1);
    h.type(`${text} He do not know it.`);
    await vi.advanceTimersByTimeAsync(5000);
    for (const answer of answers) answer();
    await vi.advanceTimersByTimeAsync(5000);
    for (const answer of answers) answer();
    await selected;
    expect(h.batches.flatMap((batch) => batch.sentences)).toContain("He do not know it.");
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

describe("check memory in the editor (T33c, dismiss, applied derive)", () => {
  const KEY1 = "1".padStart(64, "0");
  const KEY2 = "2".padStart(64, "0");
  const KEY3 = "3".padStart(64, "0");
  const KEY4 = "4".padStart(64, "0");

  function useMemoryHarness() {
    (ReactMock as unknown as { __resetReactMock(): void }).__resetReactMock();
    (ReactMock as unknown as { __beginRender(): void }).__beginRender();
    const state = { text: "", caret: 0 };
    const batches: CheckBatch[] = [];
    const memoryBatches: CheckBatch[] = [];
    const suggested: Array<{ text: string; replacements: string[] }> = [];
    const postedDismissed: string[] = [];
    const postedApplied: Array<{ before: string; edits: Array<{ start: number; end: number; replacement: string }>; settingsRevision?: string }> = [];
    const revisions = { decisions: 4, settings: "settings-a", keys: [] as string[] };
    const at = (word: string) => FULL.indexOf(word);
    const send = async (batch: CheckBatch) => {
      batches.push({ text: batch.text, sentences: [...batch.sentences] });
      const fix = (id: string, word: string, replacement: string, decisionKey: string) => ({
        id, source: "ai" as const, category: "error" as const,
        start: at(word), end: at(word) + word.length,
        original: word, replacement, reason: "t", meaningChange: false, meaning: null, decisionKey,
      });
      return {
        ok: true as const,
        suggestions: batch.sentences.includes("I has a cat.")
          ? [
              fix("m-has", "has", "have", KEY1),
              fix("m-go", "go", "goes", KEY2),
              fix("m-school", "school", "schools", KEY3),
              fix("m-was", "was", "were", KEY4),
            ]
          : [],
        decisionsRevision: revisions.decisions,
        settingsRevision: revisions.settings,
      };
    };
    const auto = useAutoCheck({
      enabled: true,
      getText: () => state.text,
      getCaret: () => state.caret,
      send,
      sendMemory: async (batch) => {
        memoryBatches.push({ text: batch.text, sentences: [...batch.sentences] });
        return { ok: true as const, suggestions: [], unknown: batch.sentences.map((_, i) => i) };
      },
      onSuggestions: (text, suggestions) => {
        suggested.push({ text, replacements: suggestions.map((s) => s.replacement) });
      },
      checkMemory: {
        knownEpoch: () => 0,
        getState: async () => {
          states.push(1);
          return { textEpoch: 0, decisionsRevision: revisions.decisions, settingsRevision: revisions.settings };
        },
        getDismissed: async (since) => {
          dismissedReads.push(since);
          return { textEpoch: 0, decisionsRevision: revisions.decisions, keys: revisions.keys };
        },
        postDismissed: async (key) => { postedDismissed.push(key); },
        postApplied: async (before, edits, settingsRevision) => { postedApplied.push({ before, edits, settingsRevision }); },
        onEpochConflict: () => undefined,
      },
    });
    const states: number[] = [];
    const dismissedReads: number[] = [];
    return {
      auto, batches, memoryBatches, suggested, postedDismissed, postedApplied, states, dismissedReads, state,
      setDecisions(revision: number, keys: string[]) { revisions.decisions = revision; revisions.keys = keys; },
      setSettings(revision: string) { revisions.settings = revision; },
      type(text: string) { state.text = text; state.caret = text.length; auto.arm(); },
    };
  }

  it("T33c: one state read and one dismissed read hide the remote dismissal, with no proofread or detect traffic", async () => {
    const h = useMemoryHarness();
    h.type(FULL);
    await vi.advanceTimersByTimeAsync(CHECK_PAUSE_MS);
    expect(h.batches).toHaveLength(1);
    expect(h.suggested.at(-1)?.replacements).toContain("have");

    // The Mac dismisses the sentence-1 fix (revision 4 -> 5) right after.
    h.setDecisions(5, [KEY1]);
    await vi.advanceTimersByTimeAsync(9999);
    expect(h.states).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.states).toHaveLength(1);
    expect(h.dismissedReads).toEqual([4]);
    expect(h.suggested.at(-1)?.replacements).not.toContain("have");
    expect(h.suggested.at(-1)?.replacements).toEqual(expect.arrayContaining(["goes", "were"]));
    expect(h.batches).toHaveLength(1); // the poll sent no proofread batch
    h.auto.reset();
  });

  it("dismiss hides the fix at once and posts the decision key, with no new dispatch", async () => {
    const h = useMemoryHarness();
    h.type(FULL);
    await vi.advanceTimersByTimeAsync(1500);
    h.auto.dismiss(KEY1);
    expect(h.postedDismissed).toEqual([KEY1]);
    expect(h.suggested.at(-1)?.replacements).not.toContain("have");
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.batches).toHaveLength(1);
    h.auto.reset();
  });

  it("recordApplied derives the checked sentence, posts applied once, and undo derives back", async () => {
    const h = useMemoryHarness();
    h.type(FULL);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches).toHaveLength(1);

    const after = FULL.replace("She go ", "She goes ");
    const start = FULL.indexOf("go");
    expect(h.auto.recordApplied(FULL, after, [{ start, end: start + 2, replacement: "goes" }])).toBe(true);
    expect(h.postedApplied).toEqual([
      { before: "She go to school.", edits: [{ start: 4, end: 6, replacement: "goes" }], settingsRevision: "settings-a" },
    ]);
    const replacements = h.suggested.at(-1)?.replacements ?? [];
    expect(replacements).not.toContain("goes");
    expect(replacements).toEqual(expect.arrayContaining(["have", "schools", "were"]));

    h.state.text = after;
    h.auto.arm();
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.batches).toHaveLength(1); // derived sentences are never re-sent

    const undoStart = after.indexOf("goes");
    expect(h.auto.recordApplied(after, FULL, [{ start: undoStart, end: undoStart + 4, replacement: "go" }])).toBe(true);
    expect(h.suggested.at(-1)?.replacements).toContain("goes");
    h.auto.reset();
  });

  it("recordApplied never uploads a sentence that was not previously checked", async () => {
    const h = useMemoryHarness();
    const other = "They plays football every day now.";
    const changed = other.replace("plays", "play");
    const start = other.indexOf("plays");
    expect(h.auto.recordApplied(other, changed, [{ start, end: start + 5, replacement: "play" }])).toBe(false);
    expect(h.postedApplied).toEqual([]);
    h.auto.reset();
  });

  it("a settings revision change drops answers into a cache-only lookup, never a model batch", async () => {
    const h = useMemoryHarness();
    h.type(FULL);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.batches).toHaveLength(1);
    h.setSettings("settings-b");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.memoryBatches).toHaveLength(1);
    expect(h.batches).toHaveLength(1);
    h.auto.reset();
  });
});
