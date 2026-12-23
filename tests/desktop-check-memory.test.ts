import { describe, expect, it } from "vitest";
import {
  LOCAL_CHECK_EVENT,
  DECISIONS_POLL_MS,
  parseProofreadOutcome,
  startAutomaticCheck,
  type AutomaticCheckDeps,
  type CheckWorker,
} from "../desktop/src/automatic-check";

// D-plan wave 4 step 4 on the production JS path (the same entry Rust drives):
// a dismissal made elsewhere hides here within one poll interval (T33), a
// settings change drops session answers into a memory-only lookup (T34), and
// a verified write-back derives instead of arming a model dispatch. No
// network, no model, no Tauri: the invoke seam is scripted.

const STANDARD = "I has a cat. She go to school. We was happy.";
const KEY1 = "1".padStart(64, "0");
const KEY2 = "2".padStart(64, "0");
const KEY3 = "3".padStart(64, "0");
const KEY4 = "4".padStart(64, "0");

type Call = { command: string; args: Record<string, unknown> };

function modelFixes(text: string) {
  const at = (word: string) => text.indexOf(word);
  return [
    { id: "m-has", source: "ai", category: "error", start: at("has"), end: at("has") + 3, original: "has", replacement: "have", reason: "t", meaningChange: false, meaning: null, decisionKey: KEY1 },
    { id: "m-go", source: "ai", category: "error", start: at("go"), end: at("go") + 2, original: "go", replacement: "goes", reason: "t", meaningChange: false, meaning: null, decisionKey: KEY2 },
    { id: "m-school", source: "ai", category: "error", start: at("school"), end: at("school") + 6, original: "school", replacement: "schools", reason: "t", meaningChange: false, meaning: null, decisionKey: KEY3 },
    { id: "m-was", source: "ai", category: "error", start: at("was"), end: at("was") + 3, original: "was", replacement: "were", reason: "t", meaningChange: false, meaning: null, decisionKey: KEY4 },
  ];
}

function harness(options: {
  text?: string;
  fixes?: (text: string) => unknown[];
  memory?: (settings: string, sentences: string[]) => { suggestions: unknown[]; unknown: number[] };
} = {}) {
  const calls: Call[] = [];
  const handlers = new Map<string, (payload: unknown) => void>();
  const queue = new Map<number, { run: () => void; at: number }>();
  let clock = 1_000_000;
  let nextTimer = 0;
  let decisionsRevision = 4;
  let settingsRevision = "settings-a";
  let dismissedKeys: string[] = [];
  let dismissedFailures = 0;

  const worker: CheckWorker = {
    postMessage: (message) => queueMicrotask(() => worker.onmessage?.({ data: { id: message.id, suggestions: [] } })),
    terminate: () => undefined,
    onmessage: null,
    onerror: null,
  };

  const fixesFor = options.fixes ?? ((text: string) => modelFixes(text));

  const deps: AutomaticCheckDeps = {
    invoke: ((command: string, args?: Record<string, unknown>) => {
      calls.push({ command, args: args ?? {} });
      if (command === "proofread_auto_check") {
        const text = String((args ?? {}).text ?? "");
        const memory = args?.memoryOnly === true && options.memory
          ? options.memory(settingsRevision, args.sentences as string[])
          : { suggestions: fixesFor(text), unknown: [] };
        return Promise.resolve({
          status: "ready",
          ...memory,
          textHash: "h",
          textEpoch: 0,
          decisionsRevision,
          settingsRevision,
        });
      }
      if (command === "check_memory_state") {
        return Promise.resolve({ textEpoch: 0, decisionsRevision, settingsRevision });
      }
      if (command === "check_memory_dismissed") {
        if (dismissedFailures > 0) {
          dismissedFailures -= 1;
          return Promise.reject(new Error("down"));
        }
        return Promise.resolve({ textEpoch: 0, decisionsRevision, keys: dismissedKeys });
      }
      return Promise.resolve(undefined);
    }) as AutomaticCheckDeps["invoke"],
    listen: ((event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return Promise.resolve(() => handlers.delete(event));
    }) as AutomaticCheckDeps["listen"],
    createWorker: () => worker,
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
    for (let round = 0; round < 30; round += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const runTimers = (through = Number.POSITIVE_INFINITY) => {
    for (let guard = 0; guard < 40 && queue.size > 0; guard += 1) {
      const [id, next] = [...queue.entries()].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (next.at > through) break;
      queue.delete(id);
      clock = Math.max(clock, next.at);
      next.run();
    }
  };
  return {
    calls,
    emit,
    flush,
    stop,
    get clock() { return clock; },
    failNextDismissedReads(count: number) { dismissedFailures = count; },
    setDecisions(revision: number, keys: string[]) {
      decisionsRevision = revision;
      dismissedKeys = keys;
    },
    setSettings(revision: string) { settingsRevision = revision; },
    runTimers,
    advance(ms: number) {
      const through = clock + ms;
      runTimers(through);
      clock = through;
    },
    proofreads: () => calls.filter((call) => call.command === "proofread_auto_check"),
    modelProofreads: () => calls.filter((call) => call.command === "proofread_auto_check" && call.args.memoryOnly !== true),
    states: () => calls.filter((call) => call.command === "check_memory_state"),
    dismissedReads: () => calls.filter((call) => call.command === "check_memory_dismissed"),
    published: () => calls.filter((call) => call.command === "complete_auto_check"),
    lastPublishedReplacements: () => {
      const published = calls.filter((call) => call.command === "complete_auto_check");
      const last = published[published.length - 1]?.args as { suggestions?: Array<{ replacement: string }> } | undefined;
      return (last?.suggestions ?? []).map((suggestion) => suggestion.replacement);
    },
  };
}

function request(over: Record<string, unknown> = {}) {
  return { token: 7, generation: 1, text: STANDARD, elapsedMs: 0, origin: "typing", ...over };
}

describe("check-memory polling (T33)", () => {
  it("A: hides a remotely dismissed fix within one poll and keeps polling while fixes remain", async () => {
    const h = harness({ fixes: (text) => modelFixes(text).filter(({ replacement }) => replacement !== "schools") });
    h.emit(LOCAL_CHECK_EVENT, request());
    await h.flush();
    h.advance(1500); // the model dispatch answers with revision 4
    await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);
    expect(h.lastPublishedReplacements()).toEqual(["have", "goes", "were"]);
    expect(h.states()).toHaveLength(0);

    // Another client dismisses the sentence-1 fix at t=+1s (revision 4 -> 5).
    h.advance(1000);
    h.setDecisions(5, [KEY1]);
    h.advance(DECISIONS_POLL_MS - 1000);
    await h.flush();
    // Exactly one state read and one dismissed read at the poll instant.
    expect(h.states()).toHaveLength(1);
    expect(h.dismissedReads()).toHaveLength(1);
    expect(h.dismissedReads()[0].args).toMatchObject({ since: 4 });
    expect(h.lastPublishedReplacements()).not.toContain("have");
    expect(h.lastPublishedReplacements()).toEqual(["goes", "were"]);
    expect(h.modelProofreads()).toHaveLength(1); // polling never re-checks

    // Fixes remain, so the poll goes on at 10s cadence with no more reads of keys.
    for (let step = 0; step < 6; step += 1) {
      h.advance(DECISIONS_POLL_MS);
      await h.flush();
    }
    expect(h.states()).toHaveLength(1 + 6);
    expect(h.dismissedReads()).toHaveLength(1);
    expect(h.modelProofreads()).toHaveLength(1);
    expect(h.proofreads()).toHaveLength(1);
    h.stop.dispose();
  });

  it("B: stops polling once the dismissed fix was the only one shown", async () => {
    const single = "I has a cat.";
    const h = harness({
      fixes: (text) => modelFixes(text).filter((fix) => fix.replacement === "have"),
    });
    h.emit(LOCAL_CHECK_EVENT, request({ text: single }));
    await h.flush();
    h.advance(1500);
    await h.flush();
    expect(h.lastPublishedReplacements()).toContain("have");

    h.advance(1000);
    h.setDecisions(5, [KEY1]);
    h.advance(DECISIONS_POLL_MS - 1000);
    await h.flush();
    expect(h.states()).toHaveLength(1);
    expect(h.dismissedReads()).toHaveLength(1);
    expect(h.lastPublishedReplacements()).not.toContain("have");

    h.advance(60_000);
    await h.flush();
    expect(h.states()).toHaveLength(1); // no model fix left: the poll stopped
    expect(h.modelProofreads()).toHaveLength(1);
    expect(h.proofreads()).toHaveLength(1);
    h.stop.dispose();
  });

  it("C: never polls while the field shows no model fix", async () => {
    const h = harness({ fixes: () => [] });
    h.emit(LOCAL_CHECK_EVENT, request());
    await h.flush();
    h.advance(1500);
    await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);
    h.setDecisions(5, [KEY1]);
    h.advance(69_000);
    await h.flush();
    expect(h.states()).toHaveLength(0);
    expect(h.dismissedReads()).toHaveLength(0);
    h.stop.dispose();
  });


  it("a failed dismissed read keeps the applied revision and retries with the same since", async () => {
    const h = harness();
    h.emit(LOCAL_CHECK_EVENT, request());
    await h.flush();
    h.advance(1500);
    await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);

    h.setDecisions(5, [KEY1]);
    h.failNextDismissedReads(1);
    h.advance(DECISIONS_POLL_MS);
    await h.flush();
    expect(h.dismissedReads()).toHaveLength(1);
    expect(h.lastPublishedReplacements()).toContain("have"); // not hidden yet, never skipped

    // The retry (pending seen revision) fetches with the same since=4.
    h.advance(1000);
    await h.flush();
    expect(h.dismissedReads().map((call) => call.args.since)).toEqual([4, 4]);
    expect(h.lastPublishedReplacements()).not.toContain("have");
    expect(h.lastPublishedReplacements()).toEqual(expect.arrayContaining(["goes", "were"]));
    h.stop.dispose();
  });

  it("parses revision fields on proofread replies and rejects malformed ones", () => {
    expect(parseProofreadOutcome({
      status: "ready", suggestions: [], textHash: "h",
      textEpoch: 2, decisionsRevision: 5, settingsRevision: "s1",
    })).toMatchObject({ textEpoch: 2, decisionsRevision: 5, settingsRevision: "s1" });
    expect(parseProofreadOutcome({
      status: "ready", suggestions: [], textHash: "h", decisionsRevision: -1,
    })).toEqual({ status: "failed" });
    expect(parseProofreadOutcome({
      status: "ready", suggestions: [], textHash: "h", settingsRevision: 7,
    })).toEqual({ status: "failed" });
    expect(DECISIONS_POLL_MS).toBe(10_000);
  });
});

describe("settings change and write-back derive (T34)", () => {
  it("a new settings revision drops session answers into a memory-only lookup, never the model", async () => {
    const h = harness();
    h.emit(LOCAL_CHECK_EVENT, request());
    await h.flush();
    h.advance(1500);
    await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);
    expect(h.lastPublishedReplacements()).toContain("have");

    h.setSettings("settings-b");
    h.advance(DECISIONS_POLL_MS);
    await h.flush();
    // Memory-only lookup under the new settings; still exactly one model call.
    expect(h.proofreads().some((call) => call.args.memoryOnly === true)).toBe(true);
    expect(h.modelProofreads()).toHaveLength(1);
    h.stop.dispose();
  });

  it("T34: A to B sends all three on the first typing pause, B to A reads only memory", async () => {
    const changed = STANDARD.replace("school.", "schools.");
    const h = harness({ memory(settings, sentences) {
      if (settings === "settings-b") return { suggestions: [], unknown: [0, 1, 2] };
      return {
        suggestions: modelFixes(sentences.join(" ")).filter((fix) => ["have", "were"].includes(fix.replacement)),
        unknown: [1],
      };
    } });
    h.emit(LOCAL_CHECK_EVENT, request());
    await h.flush();
    h.advance(1500);
    await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);

    h.setSettings("settings-b");
    h.emit(LOCAL_CHECK_EVENT, request({ origin: "focus" }));
    h.advance(DECISIONS_POLL_MS);
    await h.flush();
    expect(h.states()).toHaveLength(1);
    expect(h.proofreads().filter(({ args }) => args.memoryOnly === true)).toHaveLength(1);
    expect(h.modelProofreads()).toHaveLength(1);
    expect(h.lastPublishedReplacements()).toEqual([]);

    h.emit(LOCAL_CHECK_EVENT, request({ text: changed }));
    h.advance(1500);
    await h.flush();
    expect(h.modelProofreads()).toHaveLength(2);
    expect(h.modelProofreads()[1].args.sentences).toEqual(["I has a cat.", "She go to schools.", "We was happy."]);

    h.setSettings("settings-a");
    h.advance(DECISIONS_POLL_MS);
    await h.flush();
    expect(h.states()).toHaveLength(2);
    const lookups = h.proofreads().filter(({ args }) => args.memoryOnly === true);
    expect(lookups).toHaveLength(2);
    expect(lookups[1].args.sentences).toEqual(["I has a cat.", "She go to schools.", "We was happy."]);
    expect(h.modelProofreads()).toHaveLength(2);
    expect(h.lastPublishedReplacements()).toEqual(["have", "were"]);
    h.stop.dispose();
  });

  it("a verified write-back derives the sentence and arms no model dispatch", async () => {
    const h = harness();
    h.emit(LOCAL_CHECK_EVENT, request());
    await h.flush();
    h.advance(1500);
    await h.flush();
    expect(h.modelProofreads()).toHaveLength(1);

    const after = STANDARD.replace("She go ", "She goes ");
    const start = STANDARD.indexOf("go");
    h.emit(LOCAL_CHECK_EVENT, request({
      text: after,
      applied: { before: STANDARD, edits: [{ start, end: start + 2, replacement: "goes" }] },
    }));
    await h.flush();
    h.advance(10_000);
    await h.flush();
    expect(h.modelProofreads()).toHaveLength(1); // derived, not re-sent
    const replacements = h.lastPublishedReplacements();
    expect(replacements).not.toContain("goes"); // the applied model fix is consumed
    expect(replacements).toEqual(expect.arrayContaining(["have", "schools", "were"]));
    h.stop.dispose();
  });
});

describe("languages to check", () => {
  const SPANISH = "Ma\u00f1ana voy a la playa con mis amigos.";

  it("leaves a text in another language alone", async () => {
    const h = harness();
    h.emit(LOCAL_CHECK_EVENT, request({ text: SPANISH, origin: "focus" }));
    await h.flush();
    h.emit(LOCAL_CHECK_EVENT, request({ text: `${SPANISH} ` }));
    await h.flush();
    h.advance(60_000);
    await h.flush();
    expect(h.proofreads()).toHaveLength(0);
    expect((h.published().at(-1)?.args as { pending: boolean }).pending).toBe(false);
    h.stop.dispose();
  });

  it("checks a language added in another app, once, and English is not sent again", async () => {
    const h = harness({ fixes: () => [] });
    const text = `${STANDARD} ${SPANISH}`;
    h.emit(LOCAL_CHECK_EVENT, request({ text }));
    await h.flush();
    h.advance(1500);
    await h.flush();
    expect(h.modelProofreads().map(({ args }) => args.sentences)).toEqual([["I has a cat.", "She go to school.", "We was happy."]]);
    h.setSettings("settings-a+es");
    h.advance(DECISIONS_POLL_MS);
    // The engine knows the English sentences; the added one waits for typing.
    h.emit(LOCAL_CHECK_EVENT, request({ text, origin: "focus" }));
    await h.flush();
    const lookup = h.proofreads().filter(({ args }) => args.memoryOnly === true).at(-1);
    expect(lookup?.args.sentences).toContain(SPANISH);
    h.stop.dispose();
  });

  it("checks a text in an added language from the first pause", async () => {
    const h = harness({ fixes: () => [] });
    h.setSettings("settings-a+es");
    h.emit(LOCAL_CHECK_EVENT, request({ text: SPANISH }));
    await h.flush();
    h.advance(1500);
    await h.flush();
    expect(h.modelProofreads().map(({ args }) => args.sentences)).toEqual([[SPANISH]]);
    h.stop.dispose();
  });
});
