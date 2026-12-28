import { describe, expect, it } from "vitest";
import { CHECK_PAUSE_MS, UNFINISHED_PAUSE_MS } from "../src/shared/writing/check-pipeline";
import { splitSentences } from "../src/shared/writing/text";
import {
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
  it("sends the other sentence after the short pause and the caret sentence after the longer one", async () => {
    const h = harness(readyEmpty);
    const unfinished = "She go home. We was there";
    const unfinishedSentences = splitSentences(unfinished).map((sentence) => sentence.text);
    h.emit(LOCAL_CHECK_EVENT, request({ text: unfinished, elapsedMs: 0, caret: unfinished.length }));
    await h.flush();
    h.advance(CHECK_PAUSE_MS - 1);
    expect(h.proofreads()).toHaveLength(0);
    h.advance(1);
    await h.flush();
    expect(h.proofreads().map(({ args }) => args.sentences)).toEqual([[unfinishedSentences[0]]]);
    h.advance(UNFINISHED_PAUSE_MS - CHECK_PAUSE_MS - 1);
    expect(h.proofreads()).toHaveLength(1);
    h.advance(1);
    await h.flush();
    expect(h.proofreads().map(({ args }) => args.sentences)).toEqual([[unfinishedSentences[0]], [unfinishedSentences[1]]]);
    h.stop.dispose();
  });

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

  it("goes on checking after a forget, under the new epoch", async () => {
    const h = harness(readyEmpty);
    h.emit(LOCAL_CHECK_EVENT, request({ textEpoch: 1, authorized: [] }));
    await h.flush();
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(1);
    expect(h.proofreads()[0].args).toMatchObject({ knownEpoch: 1, sentences: SENTENCES });
    expect(h.proofreads()[0].args).not.toHaveProperty("fresh");
    h.stop.dispose();
  });

  it("drops the answers from before a forget and does not repeat the interrupted request", async () => {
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

    // The next edit sends every sentence again, under the new epoch.
    const edited = `${SENTENCES.join(" ")} I am here.`;
    h.emit(LOCAL_CHECK_EVENT, request({ text: edited, textEpoch: 2, authorized: [] }));
    await h.flush();
    h.runTimers();
    await h.flush();
    expect(h.proofreads()).toHaveLength(2);
    expect(h.proofreads()[1].args).toMatchObject({ knownEpoch: 2, sentences: [...SENTENCES, "I am here."] });
    h.stop.dispose();
  });
});
