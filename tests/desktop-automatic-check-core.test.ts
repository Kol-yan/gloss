import { describe, expect, it } from "vitest";
import fixture from "./fixtures/sentence-proofread-response.json";
import { PYTHON_SCRIPT, RUSSIAN_ASK } from "./fixtures/checked-text/script";
import { MAX_TEXT_LENGTH, type Suggestion } from "../src/shared/contracts";
import { CHECK_PAUSE_MS, UNFINISHED_PAUSE_MS } from "../src/shared/writing/check-pipeline";
import {
  CHECK_DETACH_EVENT,
  CHECK_RESET_EVENT,
  CHECK_RETRY_EVENT,
  CHECK_DISMISSED_EVENT,
  LOCAL_CHECK_EVENT,
  projectCheck,
  startAutomaticCheck,
  type AutomaticCheckDeps,
  type CheckWorker,
} from "../desktop/src/automatic-check";

// The real entry of the Mac settings webview (startAutomaticCheck) with the
// shared check pipeline underneath, on the sample of the repository fixture
// plus four trailing spaces. The worker answers with the fixture's local
// findings and the proofreader is a fake that answers with the fixture's model
// fixes. No network, no model, no Tauri.

type FixtureHunk = {
  original: string;
  replacement: string;
  start: number;
  end: number;
  reason: string;
  category: string;
  meaningChange: boolean;
};
type FixtureData = {
  text: string;
  sentences: { local: FixtureHunk[]; model: FixtureHunk[] }[];
};
const sample = fixture as unknown as FixtureData;
const TEXT = `${sample.text}    `;
const TRAILING_START = sample.text.length;

type Publish = {
  token: number;
  generation: number;
  text: string;
  sequence: number;
  localSuggestions: Suggestion[];
  suggestions: Array<Suggestion & { checking: boolean }>;
  rows: Array<{
    id: string;
    tab: string;
    group: boolean;
    memberIds: string[];
    sentenceStart: number;
    sentenceEnd: number;
    suggestion: Suggestion & { checking: boolean };
  }>;
  fixableIds: string[];
  skipped: Array<[number, number]>;
  pending: boolean;
};

function fromHunk(hunk: FixtureHunk, id: string, source: Suggestion["source"]): Suggestion {
  return {
    id,
    source,
    category: hunk.category as Suggestion["category"],
    start: hunk.start,
    end: hunk.end,
    original: hunk.original,
    replacement: hunk.replacement,
    reason: hunk.reason,
    meaningChange: hunk.meaningChange,
    meaning: null,
  };
}

function localFindings(text: string): Suggestion[] {
  const findings = sample.sentences.flatMap((s, i) => s.local.map((hunk, k) => fromHunk(hunk, `local-${i}-${k}`, "local")));
  if (text.endsWith("    ")) {
    findings.push({
      id: "local-trailing",
      source: "local",
      category: "error",
      start: text.length - 4,
      end: text.length,
      original: "    ",
      replacement: "",
      reason: "Remove the extra spaces",
      meaningChange: false,
      meaning: null,
    } as Suggestion);
  }
  // Any text is checked now, also the one advice would leave behind.
  return findings.filter(({ start, end, original }) => text.slice(start, end) === original);
}

function modelAnswers(): Suggestion[] {
  return sample.sentences.flatMap((s, i) => s.model.map((hunk, k) => fromHunk(hunk, `model-${i}-${k}`, "ai")));
}

function fakeWorker(): CheckWorker {
  const worker: CheckWorker = {
    postMessage(message) {
      queueMicrotask(() => worker.onmessage?.({ data: { id: message.id, suggestions: localFindings(message.text) } }));
    },
    terminate() {},
    onmessage: null,
    onerror: null,
  };
  return worker;
}

type Harness = ReturnType<typeof harness>;

function harness(proofread: (args: Record<string, unknown>) => unknown = () => ({
  status: "ready",
  suggestions: modelAnswers(),
  textHash: "fixture-hash",
}), readDictionary?: AutomaticCheckDeps["readDictionary"]) {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const handlers = new Map<string, (payload: unknown) => void>();
  const queue = new Map<number, { run: () => void; at: number }>();
  let clock = 1_000_000;
  let nextTimer = 0;

  const fakeInvoke = (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    const recorded = args ?? {};
    calls.push({ command, args: recorded });
    if (command === "proofread_auto_check") return Promise.resolve().then(() => proofread(recorded));
    return Promise.resolve(undefined);
  };
  const fakeListen = (event: string, handler: (payload: unknown) => void): Promise<() => void> => {
    handlers.set(event, handler);
    return Promise.resolve(() => handlers.delete(event));
  };

  const deps: AutomaticCheckDeps = {
    invoke: fakeInvoke as AutomaticCheckDeps["invoke"],
    listen: fakeListen as AutomaticCheckDeps["listen"],
    createWorker: fakeWorker,
    readDictionary,
    timers: {
      setTimer: (run, ms) => {
        nextTimer += 1;
        queue.set(nextTimer, { run, at: clock + ms });
        return nextTimer;
      },
      clearTimer: (handle) => {
        queue.delete(handle as number);
      },
      now: () => clock,
    },
  };
  const stop = startAutomaticCheck(deps);

  const emit = (event: string, payload: unknown) => handlers.get(event)?.(payload);
  const flush = async () => {
    for (let round = 0; round < 25; round += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const runTimers = (through = Number.POSITIVE_INFINITY) => {
    for (let guard = 0; guard < 60 && queue.size > 0; guard += 1) {
      const [id, next] = [...queue.entries()].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (next.at > through) break;
      queue.delete(id);
      clock = Math.max(clock, next.at);
      next.run();
    }
  };
  const advance = (ms: number) => {
    const through = clock + ms;
    runTimers(through);
    clock = through;
  };
  return {
    calls,
    emit,
    flush,
    runTimers,
    advance,
    pendingTimers: () => queue.size,
    now: () => clock,
    stop,
    publishes: (): Publish[] => calls
      .filter((call) => call.command === "complete_auto_check")
      .map((call) => call.args as unknown as Publish),
    proofreads: () => calls.filter((call) => call.command === "proofread_auto_check"),
    modelProofreads: () => calls.filter((call) => call.command === "proofread_auto_check" && call.args.memoryOnly !== true),
    memoryProofreads: () => calls.filter((call) => call.command === "proofread_auto_check" && call.args.memoryOnly === true),
    cacheHitNotes: () => calls.filter((call) => call.command === "note_auto_cache_hit"),
  };
}

function localRequest(text: string, over: Partial<{ token: number; generation: number; elapsedMs: number; origin: "focus" | "typing"; caret: number; applied: { before: string; edits: { start: number; end: number; replacement: string }[] } }> = {}) {
  return { token: 5, generation: 1, text, elapsedMs: 900, origin: "typing", ...over };
}

describe("the Mac check on pasted code", () => {
  it("asks nobody about a text of only code and tells the app what is left alone", async () => {
    const h = harness();
    for (const text of [PYTHON_SCRIPT, `${RUSSIAN_ASK}\n${PYTHON_SCRIPT}`]) {
      h.emit(LOCAL_CHECK_EVENT, localRequest(text));
      await h.flush();
      h.runTimers();
      await h.flush();
      const last = h.publishes().at(-1)!;
      expect(last).toMatchObject({ text, pending: false, rows: [], suggestions: [], fixableIds: [] });
      expect(last.skipped.at(-1)![1]).toBe(text.length);
    }
    expect(h.proofreads()).toEqual([]);
    h.stop.dispose();
  });
});

describe("the Mac check on the owner sample with four trailing spaces", () => {
  it("publishes the local answer first, then the model fixes, and sends each sentence once", async () => {
    const h: Harness = harness();
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT));
    await h.flush();

    const [first] = h.publishes();
    expect(first.pending).toBe(true);
    expect(first.localSuggestions.map((s) => s.id)).toContain("local-trailing");
    const trailing = first.rows.find((row) => row.id === "local-trailing");
    expect(trailing).toMatchObject({ tab: "checks", group: false, sentenceStart: TRAILING_START, sentenceEnd: TEXT.length });
    expect(trailing?.suggestion.checking).toBe(false);

    h.runTimers();
    await h.flush();

    const proofreads = h.proofreads();
    expect(proofreads).toHaveLength(1);
    expect(proofreads[0].args).toMatchObject({ token: 5, generation: 1, text: TEXT, batchText: sample.text });
    expect(proofreads[0].args.sentences).toEqual(sample.text.split(/(?<=\.) /u));

    const publishes = h.publishes();
    const final = publishes.at(-1)!;
    expect(final.pending).toBe(false);
    expect(final.sequence).toBeGreaterThan(first.sequence);
    expect(final.suggestions.every((s) => s.checking === false)).toBe(true);
    const ids = new Set(final.suggestions.map((s) => s.id));
    for (const row of final.rows) {
      expect(row.memberIds.every((id) => ids.has(id))).toBe(true);
      expect(typeof row.sentenceStart).toBe("number");
      expect(typeof row.sentenceEnd).toBe("number");
    }
    expect(final.fixableIds).toContain("local-trailing");
    expect(final.fixableIds.every((id) => id.startsWith("local-"))).toBe(true);
    h.stop.dispose();
  });

  it("takes a dictionary word out of the AI answer at once, without asking again", async () => {
    const h = harness(undefined, async () => []);
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT));
    h.runTimers();
    await h.flush();
    // A fix of the model that respells exactly one word.
    const wrong = modelAnswers().find((item) => /^\p{L}+$/u.test(item.original) && /^\p{L}+$/u.test(item.replacement))!;
    const shown = () => h.publishes().at(-1)!.suggestions.filter((item) => item.original === wrong.original && item.start === wrong.start);
    expect(shown()).toHaveLength(1);
    h.stop.setDictionary([wrong.original]);
    await h.flush();
    expect(shown()).toEqual([]);
    expect(h.modelProofreads()).toHaveLength(1);
    h.stop.setDictionary([]);
    await h.flush();
    expect(shown()).toHaveLength(1);
    expect(h.modelProofreads()).toHaveLength(1);
    h.stop.dispose();
  });

  it("never sends an unchanged sentence again", async () => {
    const h = harness();
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT));
    h.runTimers();
    await h.flush();
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT));
    h.runTimers();
    await h.flush();

    expect(h.proofreads()).toHaveLength(1);
    const last = h.publishes().at(-1);
    expect(last?.suggestions.some((s) => s.id.startsWith("ai-"))).toBe(true);
    expect(last?.pending).toBe(false);
    h.stop.dispose();
  });

  it("a refocus on answered text sends nothing and reports one full hit", async () => {
    const h: Harness = harness();
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT));
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(1);
    expect(h.proofreads()[0].args.reason).toBe("typing");
    expect(h.cacheHitNotes()).toHaveLength(0);

    // The same capture in another field: every sentence is already
    // answered, so no HTTP attempt goes out and one bounded numeric call
    // reports the full hit.
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT, { token: 6, origin: "focus", elapsedMs: 0 }));
    h.advance(10_000);
    await h.flush();

    expect(h.proofreads()).toHaveLength(1);
    expect(h.cacheHitNotes()).toHaveLength(1);
    expect(h.cacheHitNotes()[0].args).toMatchObject({ token: 6, generation: 1 });
    expect(h.cacheHitNotes()[0].args.hits).toBeGreaterThan(0);

    // Draining again for the same capture duplicates nothing.
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(1);
    expect(h.cacheHitNotes()).toHaveLength(1);
    h.stop.dispose();
  });

  it("a changed capture sends only the new sentence and counts the cached ones", async () => {
    const h: Harness = harness();
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT));
    h.runTimers();
    await h.flush();

    const unchanged = "She go to work yesterday and buyed a apple.";
    const added = "This is a brand new sentence.";
    h.emit(LOCAL_CHECK_EVENT, localRequest(`${unchanged} ${added}`, { elapsedMs: 220 }));
    h.runTimers();
    await h.flush();

    expect(h.proofreads()).toHaveLength(2);
    const fresh = h.proofreads()[1];
    expect(fresh.args.sentences).toEqual([added]);
    expect(fresh.args.reason).toBe("typing");
    expect(fresh.args.cacheHits).toBeGreaterThan(0);
    expect(fresh.args).not.toHaveProperty("unfinished");
    h.stop.dispose();
  });

  it("ignores requests and resets from an older generation and drops the cache on a newer one", async () => {
    const h = harness();
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT));
    h.runTimers();
    await h.flush();
    const published = h.publishes().length;

    h.emit(CHECK_RESET_EVENT, 3);
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT, { generation: 2 }));
    h.runTimers();
    await h.flush();
    expect(h.publishes()).toHaveLength(published);

    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT, { generation: 3 }));
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(2);
    h.stop.dispose();
  });

  it("stops publishing on a soft detach and reuses the answer in another field", async () => {
    let release: ((value: unknown) => void) | undefined;
    const h = harness(() => new Promise((resolve) => {
      release = resolve;
    }));
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT));
    h.runTimers();
    await h.flush();
    const before = h.publishes().length;

    h.emit(CHECK_DETACH_EVENT, 5);
    expect(h.pendingTimers()).toBe(0);
    release?.({ status: "ready", suggestions: modelAnswers(), textHash: "fixture-hash" });
    await h.flush();
    expect(h.publishes()).toHaveLength(before);

    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT, { token: 6 }));
    await h.flush();
    const again = h.publishes().at(-1);
    expect(again?.token).toBe(6);
    expect(again?.pending).toBe(false);
    expect(again?.suggestions.some((s) => s.id.startsWith("ai-"))).toBe(true);
    expect(h.proofreads()).toHaveLength(1);
    h.stop.dispose();
  });

  it("keeps the cached answer across an AX detach and checks only the new sentence after the 220 ms debounce", async () => {
    const h = harness();
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT));
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(1);
    const settled = h.publishes().at(-1);
    expect(settled?.pending).toBe(false);
    expect(settled?.suggestions.some((s) => s.id.startsWith("ai-"))).toBe(true);

    // Rust sends the detach as soon as the AX value changes, for the same token.
    h.emit(CHECK_DETACH_EVENT, 5);
    await h.flush();
    expect(h.pendingTimers()).toBe(0);
    // Nothing is dispatched while the field is detached.
    expect(h.proofreads()).toHaveLength(1);

    // After the native 220 ms debounce a new local check arrives: the first
    // sentence is unchanged, the second one is new.
    const unchanged = "She go to work yesterday and buyed a apple.";
    const added = "This is a brand new sentence.";
    const nextText = `${unchanged} ${added}`;
    h.emit(LOCAL_CHECK_EVENT, localRequest(nextText, { elapsedMs: 220, origin: "typing" }));
    h.runTimers();
    await h.flush();

    // Exactly one new model request, and it carries only the new sentence.
    expect(h.proofreads()).toHaveLength(2);
    const fresh = h.proofreads()[1];
    expect(fresh.args.sentences).toEqual([added]);
    expect(fresh.args.text).toBe(nextText);
    expect(fresh.args.batchText).toBe(added);
    expect(fresh.args.sentences).not.toContain(unchanged);
    // The detach before this request must not relabel typing as focus.
    expect(fresh.args.reason).toBe("typing");
    // The cached answer for the unchanged sentence is still shown.
    expect(h.publishes().at(-1)?.suggestions.some((s) => s.id.startsWith("ai-"))).toBe(true);
    h.stop.dispose();
  });

  it("labels a return to a field with unanswered text as focus", async () => {
    const h = harness();
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT, { origin: "focus" }));
    await h.flush();
    h.emit(CHECK_DETACH_EVENT, 5);
    await h.flush();
    h.emit(LOCAL_CHECK_EVENT, localRequest("", { token: 6, origin: "focus" }));
    await h.flush();
    h.emit(CHECK_DETACH_EVENT, 6);
    expect(h.modelProofreads()).toHaveLength(0);
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT, { token: 5, origin: "focus" }));
    h.runTimers();
    await h.flush();
    // T2/T4: a return to unanswered text gets one memory-only lookup, never a model due time.
    expect(h.modelProofreads()).toHaveLength(0);
    expect(h.memoryProofreads().length).toBeGreaterThanOrEqual(1);
    for (const call of h.memoryProofreads()) expect(call.args).toMatchObject({ reason: "focus", memoryOnly: true });
    h.stop.dispose();
  });

  it("discards an outstanding model answer when the native reader resets the check session", async () => {
    let reply!: (value: unknown) => void;
    const delayed = new Promise((resolve) => { reply = resolve; });
    const h = harness(() => delayed);
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT));
    h.runTimers();
    await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);

    h.emit(CHECK_DETACH_EVENT, 5);
    h.emit(CHECK_RESET_EVENT, 2);
    const before = h.publishes().length;
    reply({ status: "ready", suggestions: modelAnswers(), textHash: "old-answer" });
    await h.flush();
    expect(h.publishes()).toHaveLength(before);

    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT, { generation: 2, origin: "focus" }));
    await h.flush();
    expect(h.publishes().at(-1)?.suggestions.some((suggestion) => suggestion.source === "ai")).toBe(false);
    expect(h.modelProofreads()).toHaveLength(1);
    h.stop.dispose();
  });

  it("ignores a local request with an unknown origin", async () => {
    const h = harness();
    h.emit(LOCAL_CHECK_EVENT, { ...localRequest(TEXT), origin: "bogus" });
    await h.flush();
    expect(h.publishes()).toHaveLength(0);
    expect(h.proofreads()).toHaveLength(0);
    h.stop.dispose();
  });

  it("waits for a deferred batch's retry time and never sends a failed sentence again until reset", async () => {
    let calls = 0;
    const h = harness(() => {
      calls += 1;
      return calls === 1 ? { status: "deferred", retryAtMs: 0 } : { status: "failed" };
    });
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT));
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(1);
    expect(h.pendingTimers()).toBe(1);

    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(2);

    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT));
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(2);

    h.emit(CHECK_RESET_EVENT, 2);
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT, { generation: 2 }));
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(3);
    h.stop.dispose();
  });

  it("stops auto-retrying a sentence deferred three times, but a manual retry still sends it", async () => {
    let now = () => 1_000_000;
    const h = harness(() => ({ status: "deferred", retryAtMs: now() + 5_000 }));
    now = () => h.now();
    const text = "I has a cat.";
    h.emit(LOCAL_CHECK_EVENT, localRequest(text, { elapsedMs: 0 }));
    await h.flush();
    h.advance(CHECK_PAUSE_MS - 1); await h.flush();
    expect(h.modelProofreads()).toHaveLength(0);
    h.advance(1); await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);
    expect(h.pendingTimers()).toBe(1);

    // The first automatic retry.
    h.advance(5_000); await h.flush();
    expect(h.modelProofreads()).toHaveLength(2);
    expect(h.pendingTimers()).toBe(1);

    // The second automatic retry is the last automatic one for this sentence.
    h.advance(5_000); await h.flush();
    expect(h.modelProofreads()).toHaveLength(3);
    expect(h.pendingTimers()).toBe(0);
    // The reader learns with the last one that a pause now leaves the text unchecked.
    expect(h.modelProofreads().map((call) => call.args.lastAttempt)).toEqual([undefined, undefined, true]);

    h.advance(60_000); await h.flush();
    expect(h.modelProofreads()).toHaveLength(3);

    // A deliberate retry is not capped by the automatic attempts.
    h.emit(CHECK_RETRY_EVENT, 5);
    await h.flush(); h.runTimers(); await h.flush();
    expect(h.modelProofreads()).toHaveLength(4);
    for (const call of h.modelProofreads()) expect(call.args.sentences).toEqual([text]);
    h.stop.dispose();
  });

  it("ignores malformed events and checks oversized sentences only on the device", async () => {
    const h = harness();
    h.emit(LOCAL_CHECK_EVENT, { token: "5", generation: 1, text: TEXT, elapsedMs: 0 });
    h.emit(LOCAL_CHECK_EVENT, localRequest("x".repeat(MAX_TEXT_LENGTH + 1)));
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toEqual([]);
    expect(h.publishes()).not.toHaveLength(0);
    h.stop.dispose();
  });
});


describe("wave 2 dispatch policy (Mac harness)", () => {
  const STD = "I has a cat. She go to school. We was happy.";
  const STD_SENTENCES = ["I has a cat.", "She go to school.", "We was happy."];

  it("T1: typing s in a finished sentence sends only it after the pause, nothing more", async () => {
    const h = harness();
    h.emit(LOCAL_CHECK_EVENT, localRequest(STD, { elapsedMs: 0 }));
    await h.flush(); h.advance(1500); await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);
    const changed = "I has a cat. She go to schools. We was happy.";
    const caret = changed.indexOf("schools") + "schools".length;
    h.emit(LOCAL_CHECK_EVENT, localRequest(changed, { elapsedMs: 0, caret }));
    await h.flush(); h.advance(CHECK_PAUSE_MS - 1); await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);
    h.advance(1); await h.flush();
    expect(h.modelProofreads()).toHaveLength(2);
    expect(h.modelProofreads()[1].args.sentences).toEqual(["She go to schools."]);
    h.advance(3500); await h.flush();
    expect(h.modelProofreads()).toHaveLength(2);
    h.stop.dispose();
  });

  it("T2/T3/T4: focus away and back and caret-only moves send no model call and no proofread HTTP", async () => {
    const h = harness();
    h.emit(LOCAL_CHECK_EVENT, localRequest(STD, { origin: "focus", elapsedMs: 0 }));
    await h.flush();
    expect(h.memoryProofreads()).toHaveLength(1);
    h.emit(CHECK_DETACH_EVENT, 5); await h.flush();
    h.emit(LOCAL_CHECK_EVENT, localRequest(STD, { origin: "focus", elapsedMs: 0 }));
    await h.flush();
    h.emit(LOCAL_CHECK_EVENT, localRequest(STD, { caret: 3, elapsedMs: 0 }));
    await h.flush(); h.advance(10_000); await h.flush();
    expect(h.proofreads()).toHaveLength(1);
    h.emit(LOCAL_CHECK_EVENT, localRequest("", { token: 6, origin: "focus", elapsedMs: 0 }));
    await h.flush();
    h.emit(LOCAL_CHECK_EVENT, localRequest(STD, { origin: "focus", elapsedMs: 0 }));
    await h.flush(); h.advance(10_000); await h.flush();
    expect(h.modelProofreads()).toHaveLength(0);
    expect(h.proofreads()).toHaveLength(1);
    h.stop.dispose();
  });

  it("T5: each finished sentence leaves once, while the next one is being typed", async () => {
    const h = harness();
    const sentAt: number[] = [];
    for (let i = 1; i <= STD.length; i += 1) {
      const text = STD.slice(0, i);
      h.emit(LOCAL_CHECK_EVENT, localRequest(text, { elapsedMs: 0, caret: text.length }));
      await h.flush();
      h.advance(0); await h.flush();
      if (h.modelProofreads().length > sentAt.length) sentAt.push(i);
      if (i < STD.length) {
        h.advance(200);
        await h.flush();
      }
    }
    // The first letter of the next sentence sends the one before it.
    const second = STD.indexOf(STD_SENTENCES[1]) + 1;
    const third = STD.indexOf(STD_SENTENCES[2]) + 1;
    expect(sentAt).toEqual([second, third]);
    h.advance(CHECK_PAUSE_MS - 1); await h.flush();
    expect(h.modelProofreads()).toHaveLength(2);
    h.advance(1); await h.flush();
    expect(h.modelProofreads().map((c) => c.args.sentences)).toEqual(STD_SENTENCES.map((sentence) => [sentence]));
    h.stop.dispose();
  });

  it("lines without a full stop leave at once too, and a list does not slow the next sentence", async () => {
    const h = harness();
    const text = "Things to buy today\nMilk and two breads\nWe goes at five. T";
    h.emit(LOCAL_CHECK_EVENT, localRequest(text, { elapsedMs: 0, caret: text.length }));
    await h.flush(); h.advance(0); await h.flush();
    expect(h.modelProofreads().map((c) => c.args.sentences))
      .toEqual([["Things to buy today", "Milk and two breads", "We goes at five."]]);
    h.stop.dispose();
  });

  it("does not check a sentence corrected while its check is out, also when a place is free", async () => {
    const release: (() => void)[] = [];
    const h = harness(() => new Promise((resolve) => {
      release.push(() => resolve({ status: "ready", suggestions: [], textHash: "h" }));
    }));
    const before = "I has a cat. She go";
    const after = "I have a cat. She go";
    h.emit(LOCAL_CHECK_EVENT, localRequest(before, { elapsedMs: 0, caret: before.length }));
    await h.flush(); h.advance(0); await h.flush();
    h.emit(LOCAL_CHECK_EVENT, localRequest(after, {
      elapsedMs: 0, caret: after.length, applied: { before, edits: [{ start: 2, end: 5, replacement: "have" }] },
    }));
    await h.flush(); h.advance(0); await h.flush();
    h.emit(LOCAL_CHECK_EVENT, localRequest(`${after} to`, { elapsedMs: 0, caret: after.length + 3 }));
    await h.flush(); h.advance(CHECK_PAUSE_MS); await h.flush();
    expect(h.modelProofreads().map((c) => c.args.sentences)).toEqual([["I has a cat."]]);
    release[0]!(); await h.flush(); h.advance(UNFINISHED_PAUSE_MS); await h.flush();
    expect(h.modelProofreads().flatMap((c) => c.args.sentences)).not.toContain("I have a cat.");
    h.stop.dispose();
  });

  it("does not hold a finished sentence back while another check is out, and keeps to two at once", async () => {
    const release: (() => void)[] = [];
    const h = harness(() => new Promise((resolve) => {
      release.push(() => resolve({ status: "ready", suggestions: [], textHash: "h" }));
    }));
    const parts = ["I has a cat.", "She go to school.", "We was very happy."];
    // Each step ends on the first letter of the next sentence.
    for (const next of ["I has a cat. S", "I has a cat. She go to school. W", "I has a cat. She go to school. We was very happy. T"]) {
      h.emit(LOCAL_CHECK_EVENT, localRequest(next, { elapsedMs: 0, caret: next.length }));
      await h.flush(); h.advance(0); await h.flush();
      h.advance(100); await h.flush();
    }
    expect(h.modelProofreads().map((c) => c.args.sentences)).toEqual([[parts[0]], [parts[1]]]);
    release[0]!(); await h.flush(); h.advance(0); await h.flush();
    expect(h.modelProofreads().map((c) => c.args.sentences)).toEqual([[parts[0]], [parts[1]], [parts[2]]]);
    h.stop.dispose();
  });

  it("T6: unfinished caret sentence waits for the longer pause", async () => {
    const h = harness();
    const text = "She go to school. My brother have two";
    h.emit(LOCAL_CHECK_EVENT, localRequest(text, { elapsedMs: 0, caret: text.length }));
    await h.flush(); h.advance(CHECK_PAUSE_MS); await h.flush();
    expect(h.modelProofreads().map((c) => c.args.sentences)).toEqual([["She go to school."]]);
    h.advance(UNFINISHED_PAUSE_MS - CHECK_PAUSE_MS - 1); await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);
    h.advance(1); await h.flush();
    expect(h.modelProofreads().map((c) => c.args.sentences)).toEqual([
      ["She go to school."],
      ["My brother have two"],
    ]);
    h.stop.dispose();
  });

  it("T6b: finishing the sentence moves it to the next short pause", async () => {
    const h = harness();
    const text = "She go to school. My brother have two";
    h.emit(LOCAL_CHECK_EVENT, localRequest(text, { elapsedMs: 0, caret: text.length }));
    await h.flush(); h.advance(CHECK_PAUSE_MS); await h.flush();
    expect(h.modelProofreads().map((c) => c.args.sentences)).toEqual([["She go to school."]]);
    h.advance(UNFINISHED_PAUSE_MS - CHECK_PAUSE_MS - 1); await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);
    const t6b = `${text} cats.`;
    h.emit(LOCAL_CHECK_EVENT, localRequest(t6b, { elapsedMs: 0, caret: t6b.length }));
    await h.flush(); h.advance(CHECK_PAUSE_MS - 1); await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);
    h.advance(1); await h.flush();
    expect(h.modelProofreads().map((c) => c.args.sentences)).toEqual([
      ["She go to school."],
      ["My brother have two cats."],
    ]);
    h.stop.dispose();
  });

  it("T7: a two-word sentence is never sent to the model", async () => {
    const h = harness();
    h.emit(LOCAL_CHECK_EVENT, localRequest("Thanks again.", { elapsedMs: 0 }));
    await h.flush(); h.advance(5000); await h.flush();
    expect(h.modelProofreads()).toHaveLength(0);
    expect(h.publishes().length).toBeGreaterThan(0);
    h.stop.dispose();
  });

  it("T8: pasting 41 sentences sends six 8-sentence batches (8,8,8,8,8,1) at the kept batch gate", async () => {
    const h = harness();
    const sentences = Array.from({ length: 41 }, (_, i) => `Sentence number ${i} has four.`);
    const text = sentences.join(" ");
    h.emit(LOCAL_CHECK_EVENT, localRequest(text, { elapsedMs: 0 }));
    await h.flush(); h.advance(1500); await h.flush();
    expect(h.modelProofreads().map((c) => (c.args.sentences as unknown[]).length)).toEqual([8, 8, 8, 8, 8, 1]);
    h.stop.dispose();
  });

  it("T9: focus on 12 unknown sentences sends one memory-only HTTP and no model; typing then sends 8+4", async () => {
    const h = harness((args) => args.memoryOnly === true
      ? { status: "ready", suggestions: [], textHash: "h", unknown: (args.sentences as unknown[]).map((_, i) => i) }
      : { status: "ready", suggestions: [], textHash: "h" });
    const sentences = Array.from({ length: 12 }, (_, i) => `Field sentence ${i} is here.`);
    const text = sentences.join(" ");
    h.emit(LOCAL_CHECK_EVENT, localRequest(text, { origin: "focus", elapsedMs: 0 }));
    await h.flush(); h.advance(10_000); await h.flush();
    expect(h.memoryProofreads()).toHaveLength(1);
    expect(h.memoryProofreads()[0].args.sentences).toEqual(sentences);
    expect(h.modelProofreads()).toHaveLength(0);
    const changed = text.replace(/here\.(?=[^.]*$)/u, "heres.");
    h.emit(LOCAL_CHECK_EVENT, localRequest(changed, { elapsedMs: 0, caret: changed.length }));
    await h.flush(); h.advance(1500); await h.flush();
    expect(h.modelProofreads().map((c) => (c.args.sentences as unknown[]).length)).toEqual([8, 4]);
    expect(h.modelProofreads().at(-1)?.args.sentences).toContain(sentences[11].replace("here.", "heres."));
    h.stop.dispose();
  });

  it("T11: deliberate retry resends only the failed sentences, without fresh", async () => {
    let call = 0;
    const h = harness(() => {
      call += 1;
      if (call === 2) return { status: "failed" };
      return { status: "ready", suggestions: [], textHash: "h" };
    });
    h.emit(LOCAL_CHECK_EVENT, localRequest("I has a cat.", { elapsedMs: 0 }));
    await h.flush(); h.advance(1500); await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);
    expect(h.modelProofreads()[0].args.sentences).toEqual(["I has a cat."]);
    const text = "I has a cat. She go to school. We was happy.";
    h.emit(LOCAL_CHECK_EVENT, localRequest(text, { elapsedMs: 0 }));
    await h.flush(); h.advance(1500); await h.flush();
    expect(h.modelProofreads()).toHaveLength(2);
    expect(h.modelProofreads()[1].args.sentences).toEqual(["She go to school.", "We was happy."]);
    h.emit(CHECK_RETRY_EVENT, 5);
    await h.flush(); h.runTimers(); await h.flush();
    expect(h.modelProofreads()).toHaveLength(3);
    expect(h.modelProofreads()[2].args.sentences).toEqual(["She go to school.", "We was happy."]);
    expect(h.modelProofreads()[2].args).not.toHaveProperty("fresh");
    expect(h.modelProofreads()[2].args).not.toHaveProperty("memoryOnly");
    h.stop.dispose();
  });

  it("T12 (Mac): the same text in a second field of the same session sends nothing", async () => {
    const h = harness();
    h.emit(LOCAL_CHECK_EVENT, localRequest(STD, { elapsedMs: 0 }));
    await h.flush(); h.advance(1500); await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);
    h.emit(LOCAL_CHECK_EVENT, localRequest("", { token: 6, origin: "focus", elapsedMs: 0 }));
    await h.flush(); h.advance(5000); await h.flush();
    expect(h.proofreads()).toHaveLength(1);
    h.emit(LOCAL_CHECK_EVENT, localRequest(STD, { token: 6, elapsedMs: 0 }));
    await h.flush(); h.advance(5000); await h.flush();
    expect(h.proofreads()).toHaveLength(1);
    expect(h.modelProofreads()).toHaveLength(1);
    h.stop.dispose();
  });

  it("T26: after a restart, focus sends exactly one memory-only HTTP and shows the fixes", async () => {
    const h = harness((args) => args.memoryOnly === true
      ? { status: "ready", suggestions: modelAnswers(), textHash: "fixture-hash", unknown: [] }
      : { status: "ready", suggestions: [], textHash: "h" });
    h.emit(LOCAL_CHECK_EVENT, localRequest(TEXT, { origin: "focus", elapsedMs: 0 }));
    await h.flush(); h.advance(5000); await h.flush();
    expect(h.memoryProofreads()).toHaveLength(1);
    expect(h.memoryProofreads()[0].args.sentences).toHaveLength(3);
    expect(h.modelProofreads()).toHaveLength(0);
    expect(h.publishes().at(-1)?.suggestions.some((s) => s.source === "ai")).toBe(true);
    h.stop.dispose();
  });
});

describe("projectCheck on the owner sample", () => {
  it("marks a waiting model fix as checking and keeps local fixes actionable", () => {
    const locals = localFindings(TEXT);
    const pending = [{ start: 0, end: sample.text.indexOf(". ") + 1 }];
    const projection = projectCheck(TEXT, locals, modelAnswers().slice(0, 1), pending);
    const firstSentence = projection.rows.filter((row) => row.sentenceStart < pending[0].end);
    expect(firstSentence.length).toBeGreaterThan(0);
    expect(firstSentence.find((row) => row.suggestion.replacement === "went")?.suggestion.checking).toBe(true);
    expect(firstSentence.filter((row) => row.suggestion.source === "local").every((row) => !row.suggestion.checking)).toBe(true);
    const trailing = projection.rows.find((row) => row.id === "local-trailing");
    expect(trailing?.suggestion.checking).toBe(false);
    expect(projection.fixableIds).toContain("local-trailing");
    expect(projection.fixableIds.some((id) => firstSentence.some((row) => row.id === id))).toBe(true);
  });
});

describe("a word to learn on the Mac", () => {
  const text = "We have to move the meeting to a later date. She go home.";
  const original = "move the meeting to a later date";
  const word: Suggestion = {
    id: "remote-word", source: "ai", origin: "learning", category: "expression", start: text.indexOf(original), end: text.indexOf(original) + original.length,
    original, replacement: "postpone the meeting", reason: "One word says it.", meaningChange: false, meaning: "move something to a later date",
    word: { text: "postpone", rank: 0 },
  };
  const fix: Suggestion = {
    id: "remote-fix", source: "ai", category: "error", start: text.indexOf("go"), end: text.indexOf("go") + 2,
    original: "go", replacement: "goes", reason: "Verb form.", meaningChange: false, meaning: null,
  };

  it("comes with the answer of the check, on the Learning tab, beside the mistake, from one request", async () => {
    const h = harness(() => ({ status: "ready", suggestions: [word, fix], textHash: "h" }));
    h.emit(LOCAL_CHECK_EVENT, localRequest(text, { elapsedMs: 0 }));
    await h.flush(); h.advance(1500); await h.flush();
    const rows = h.publishes().at(-1)?.rows ?? [];
    expect(rows.map((row) => [row.tab, row.suggestion.replacement])).toEqual([["learning", "postpone the meeting"], ["checks", "goes"]]);
    // Fix all is for mistakes.
    expect(h.publishes().at(-1)?.fixableIds).not.toContain("remote-word");
    h.advance(60_000); await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);
    h.stop.dispose();
  });
});

describe("a clearer version of a sentence on the Mac", () => {
  const HEAVY = "Due to the fact that the parts were late, we did not start yet.";
  const CLEAR = "The parts were late, so we did not start yet.";
  const wording = (original: string, replacement: string, category: Suggestion["category"]): Suggestion => ({
    id: `remote-${category}`, source: "ai", category, start: HEAVY.indexOf(original), end: HEAVY.indexOf(original) + original.length,
    original, replacement, reason: "Too long.", meaningChange: false, meaning: null,
  });
  const rewrite = wording(HEAVY, CLEAR, "style");
  const answer = (suggestions: Suggestion[]) => () => ({ status: "ready", suggestions, textHash: "h" });
  const shown = (h: Harness) => h.publishes().at(-1)?.rows.map((row) => [row.tab, row.suggestion.replacement]);

  it("appears by itself after the pause, on the AI tab, from one request", async () => {
    const h = harness(answer([rewrite]));
    h.emit(LOCAL_CHECK_EVENT, localRequest(HEAVY, { elapsedMs: 0 }));
    await h.flush(); h.advance(1500); await h.flush();
    expect(shown(h)).toEqual([["ai", CLEAR]]);
    h.advance(60_000); await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);
    h.stop.dispose();
  });

  it("keeps the rewrite visible when Rust dismisses or restores a correction", async () => {
    const correction = wording("late", "delayed", "error");
    const h = harness(answer([correction, rewrite]));
    h.emit(LOCAL_CHECK_EVENT, localRequest(HEAVY));
    h.runTimers(); await h.flush();
    expect(shown(h)).toEqual([["checks", "delayed"], ["ai", CLEAR]]);
    const { start, end, original, replacement } = correction;
    const change = { token: 5, text: HEAVY, restored: false, fixes: [{ start, end, original, replacement }] };
    h.emit(CHECK_DISMISSED_EVENT, { ...change, token: 6 });
    expect(shown(h)).toEqual([["checks", "delayed"], ["ai", CLEAR]]);
    h.emit(CHECK_DISMISSED_EVENT, change);
    expect(shown(h)).toEqual([["ai", CLEAR]]);
    h.emit(CHECK_DISMISSED_EVENT, { ...change, restored: true });
    expect(shown(h)).toEqual([["checks", "delayed"], ["ai", CLEAR]]);
    expect(h.modelProofreads()).toHaveLength(1);
    h.stop.dispose();
  });

  it("asks for an answer of the older build again only together with changed text", async () => {
    const h = harness((args) => args.memoryOnly === true
      ? { status: "ready", suggestions: [], textHash: "h", unknown: [], outdated: [0] }
      : { status: "ready", suggestions: [], textHash: "h" });
    h.emit(LOCAL_CHECK_EVENT, localRequest(HEAVY, { origin: "focus", elapsedMs: 0 }));
    await h.flush(); h.advance(5000); await h.flush();
    expect(h.modelProofreads()).toHaveLength(0);
    h.emit(LOCAL_CHECK_EVENT, localRequest(`${HEAVY} She go home now.`, { elapsedMs: 0 }));
    await h.flush(); h.advance(5000); await h.flush();
    expect(h.modelProofreads().map((call) => call.args.sentences)).toEqual([["She go home now.", HEAVY]]);
    h.stop.dispose();
  });
});
