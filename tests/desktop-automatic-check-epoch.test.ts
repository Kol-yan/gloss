import { describe, expect, it } from "vitest";
import { splitSentences } from "../src/shared/writing/text";
import {
  CHECK_RETRY_EVENT,
  LOCAL_CHECK_EVENT,
  parseLocalCheckRequest,
  parseProofreadOutcome,
  startAutomaticCheck,
  type AutomaticCheckDeps,
  type CheckWorker,
} from "../desktop/src/automatic-check";

// The epoch half of the Mac production path: at a positive text epoch
// ambient batches wait for a fresh qualifying action, a deliberate retry
// re-authorizes its exact scope by reason and never sends fresh, and a 409 drops every
// answer from the forgotten texts. No network, no model, no Tauri.

const TEXT = "She go home. We was there.";
const SENTENCES = splitSentences(TEXT).map((sentence) => sentence.text);

type Call = { command: string; args: Record<string, unknown> };

function harness(proofread: (args: Record<string, unknown>) => unknown) {
  const calls: Call[] = [];
  const handlers = new Map<string, (payload: unknown) => void>();
  const queue = new Map<number, { run: () => void; at: number }>();
  let clock = 1_000_000;
  let nextTimer = 0;

  // One shared fake worker: the checker and the closure below must meet on
  // the same `onmessage`, or local checks never resolve.
  const worker: CheckWorker = {
    postMessage: (message) => queueMicrotask(() => worker.onmessage?.({ data: { id: message.id, suggestions: [] } })),
    terminate: () => undefined,
    onmessage: null,
    onerror: null,
  };

  const deps: AutomaticCheckDeps = {
    invoke: ((command: string, args?: Record<string, unknown>) => {
      calls.push({ command, args: args ?? {} });
      if (command === "proofread_auto_check") return Promise.resolve().then(() => proofread(args ?? {}));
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
    for (let round = 0; round < 25; round += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const runTimers = (through = Number.POSITIVE_INFINITY) => {
    for (let guard = 0; guard < 20 && queue.size > 0; guard += 1) {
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
    runTimers,
    advance(ms: number) {
      const through = clock + ms;
      runTimers(through);
      clock = through;
    },
    stop,
    proofreads: () => calls.filter((call) => call.command === "proofread_auto_check"),
  };
}

function request(over: Record<string, unknown> = {}) {
  return { token: 5, generation: 1, text: TEXT, elapsedMs: 900, origin: "typing", ...over };
}

const readyEmpty = () => ({ status: "ready", suggestions: [], textHash: "h" });

describe("epoch and authorization on the wire", () => {
  it("parses the epoch fields and rejects malformed ones", () => {
    expect(parseLocalCheckRequest(request())).toEqual({
      token: 5,
      generation: 1,
      text: TEXT,
      elapsedMs: 900,
      origin: "typing",
    });
    expect(parseLocalCheckRequest(request({ textEpoch: 2, authorized: [{ sentence: "a.", occurrence: 0 }] }))).toMatchObject({
      textEpoch: 2,
      authorized: [{ sentence: "a.", occurrence: 0 }],
    });
    expect(parseLocalCheckRequest(request({ textEpoch: -1 }))).toBeNull();
    expect(parseLocalCheckRequest(request({ textEpoch: 1.5 }))).toBeNull();
    expect(parseLocalCheckRequest(request({ authorized: ["a."] }))).toBeNull();
    expect(parseLocalCheckRequest(request({ authorized: [{ sentence: "a.", occurrence: -1 }] }))).toBeNull();
    expect(parseLocalCheckRequest(request({ authorized: [{ sentence: "a.", occurrence: 1.5 }] }))).toBeNull();
  });

  it("reads a 409 epoch off a failed answer and rejects a bad one", () => {
    expect(parseProofreadOutcome({ status: "failed", epoch: 3 })).toEqual({ status: "failed", epoch: 3 });
    expect(parseProofreadOutcome({ status: "failed" })).toEqual({ status: "failed" });
    expect(parseProofreadOutcome({ status: "failed", epoch: -1 })).toEqual({ status: "failed" });
    expect(parseProofreadOutcome({ status: "failed", epoch: "3" })).toEqual({ status: "failed" });
  });
});

describe("ambient sends at a positive epoch", () => {
  it("sends the other sentence at 1500 ms and the caret sentence at 4000 ms", async () => {
    const h = harness(readyEmpty);
    const unfinished = "She go home. We was there";
    const unfinishedSentences = splitSentences(unfinished).map((sentence) => sentence.text);
    h.emit(LOCAL_CHECK_EVENT, request({ text: unfinished, elapsedMs: 0, caret: unfinished.length }));
    await h.flush();
    h.advance(1499);
    expect(h.proofreads()).toHaveLength(0);
    h.advance(1);
    await h.flush();
    expect(h.proofreads().map(({ args }) => args.sentences)).toEqual([[unfinishedSentences[0]]]);
    h.advance(2499);
    expect(h.proofreads()).toHaveLength(1);
    h.advance(1);
    await h.flush();
    expect(h.proofreads().map(({ args }) => args.sentences)).toEqual([[unfinishedSentences[0]], [unfinishedSentences[1]]]);
    h.stop.dispose();
  });

  it("holds a 501-sentence field at a restored epoch and checks only the authorized occurrence", async () => {
    const h = harness(readyEmpty);
    const sentences = Array.from({ length: 501 }, (_, index) => `W${index.toString().padStart(3, "0")} I go.`);
    const hidden = sentences.join(" ");
    expect(hidden.length).toBeLessThan(6000);
    // The last sentence is typed; the rest was there and waits for the person.
    h.emit(LOCAL_CHECK_EVENT, request({ text: sentences.slice(0, 500).join(" "), textEpoch: 1 }));
    await h.flush();
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toEqual([]);
    h.emit(LOCAL_CHECK_EVENT, request({
      text: hidden, textEpoch: 1, authorized: [{ sentence: sentences[500], occurrence: 0 }],
    }));
    await h.flush();
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toMatchObject([{ args: { batchText: sentences[500], sentences: [sentences[500]], knownEpoch: 1 } }]);
    h.stop.dispose();
    // About 2 s alone, but over 5 s while other builds share the machine.
  }, 30_000);

  it("sends unchanged text once, then reuses the answers", async () => {
    const h = harness(readyEmpty);
    h.emit(LOCAL_CHECK_EVENT, request());
    await h.flush();
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(1);
    expect(h.proofreads()[0].args).toMatchObject({ knownEpoch: 0 });
    expect(h.proofreads()[0].args).not.toHaveProperty("fresh");

    h.emit(LOCAL_CHECK_EVENT, request());
    await h.flush();
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(1);
    h.stop.dispose();
  });

  it("holds every ambient batch past a forget until an exact scope is authorized", async () => {
    const h = harness(readyEmpty);
    h.emit(LOCAL_CHECK_EVENT, request({ textEpoch: 1, authorized: [] }));
    await h.flush();
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(0);

    // Only the authorized occurrence goes out, with its epoch and no fresh flag.
    h.emit(LOCAL_CHECK_EVENT, request({ textEpoch: 1, authorized: [{ sentence: SENTENCES[0], occurrence: 0 }] }));
    await h.flush();
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(1);
    expect(h.proofreads()[0].args).toMatchObject({
      knownEpoch: 1,
      sentences: [SENTENCES[0]],
      batchText: SENTENCES[0],
    });
    expect(h.proofreads()[0].args).not.toHaveProperty("fresh");
    h.stop.dispose();
  });

  it("a deliberate retry re-authorizes its exact scope without fresh (T11)", async () => {
    const h = harness(readyEmpty);
    h.emit(LOCAL_CHECK_EVENT, request({ textEpoch: 1, authorized: [] }));
    await h.flush();
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(0);

    h.emit(CHECK_RETRY_EVENT, 5);
    await h.flush();
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(1);
    expect(h.proofreads()[0].args).toMatchObject({ knownEpoch: 1, sentences: SENTENCES, reason: "retry" });
    expect(h.proofreads()[0].args).not.toHaveProperty("fresh");
    expect(h.proofreads()[0].args).not.toHaveProperty("memoryOnly");
    h.stop.dispose();
  });

  it("an unapproved twin in the same field never receives the fix", async () => {
    const twin = "She go home. She go home.";
    const twinSentences = splitSentences(twin).map((sentence) => sentence.text);
    expect(twinSentences).toEqual([twinSentences[0], twinSentences[0]]);
    const answers = (args: Record<string, unknown>) => args.sentences !== undefined
      ? {
        status: "ready",
        suggestions: [{
          id: "m1", source: "ai", category: "error", start: 4, end: 6,
          original: "go", replacement: "went", reason: "Past.", meaningChange: false, meaning: null,
        }],
        textHash: "twin",
      }
      : readyEmpty();
    const h2 = harness(answers);
    h2.emit(LOCAL_CHECK_EVENT, request({ text: twin, textEpoch: 1, authorized: [{ sentence: twinSentences[0], occurrence: 0 }] }));
    await h2.flush();
    h2.runTimers();
    await h2.flush();
    const sent = h2.proofreads();
    expect(sent).toHaveLength(1);
    expect(sent[0].args.sentences).toEqual([twinSentences[0]]);
    // The batch carries the sentence once; the published rows fix only the
    // approved occurrence, never the twin.
    const published = h2.calls.filter((call) => call.command === "complete_auto_check");
    const last = published[published.length - 1].args as { suggestions: Array<{ start: number; end: number }> };
    expect(last.suggestions).toHaveLength(1);
    expect(last.suggestions[0]).toMatchObject({ start: 4, end: 6 });
    h2.stop.dispose();
  });

  it("a 409 drops the forgotten answers and equal text in unapproved occurrences stays home", async () => {
    let first = true;
    const h = harness(() => {
      if (first) {
        first = false;
        return { status: "failed", epoch: 2 };
      }
      return readyEmpty();
    });
    h.emit(LOCAL_CHECK_EVENT, request());
    await h.flush();
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(1);

    // The epoch advanced: the failed answers are gone, ambient sends hold.
    h.emit(LOCAL_CHECK_EVENT, request({ textEpoch: 2, authorized: [] }));
    await h.flush();
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(1);

    // Only the one authorized occurrence is sent; its twin stays out of the payload.
    h.emit(LOCAL_CHECK_EVENT, request({ textEpoch: 2, authorized: [{ sentence: SENTENCES[1], occurrence: 0 }] }));
    await h.flush();
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(2);
    expect(h.proofreads()[1].args).toMatchObject({ knownEpoch: 2, sentences: [SENTENCES[1]] });
    h.stop.dispose();
  });
});
