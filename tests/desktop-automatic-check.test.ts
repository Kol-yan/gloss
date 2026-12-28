import { describe, expect, it, vi } from "vitest";
import type { Suggestion } from "../src/shared/contracts";
import {
  type CheckWorker,
  REPLACED_CHECK_GRACE_MS,
  completeAutoCheckArgs,
  createGenerationGate,
  createLocalChecker,
  createPublishSequence,
  nextPublishSequence,
  parseLocalCheckRequest,
  parseProofreadOutcome,
} from "../desktop/src/automatic-check";

// The Mac settings bridge's pure parts, with a fake worker standing in for the
// Harper Web Worker. No model, network or Tauri call happens here.

const SUGGESTION = { id: "s-1", source: "local", start: 0, end: 2, original: "Sh", replacement: "She" } as unknown as Suggestion;

type FakeWorker = CheckWorker & { posted: Array<{ id: number; text: string }>; terminated: boolean };

function fakeWorker(): FakeWorker {
  const worker: FakeWorker = {
    posted: [],
    terminated: false,
    postMessage(message) {
      worker.posted.push(message);
    },
    terminate() {
      worker.terminated = true;
    },
    onmessage: null,
    onerror: null,
  };
  return worker;
}

function answer(worker: FakeWorker, index: number, suggestions: Suggestion[]): void {
  worker.onmessage?.({ data: { id: worker.posted[index].id, suggestions } });
}

describe("parseLocalCheckRequest", () => {
  it("reads a complete request and rejects anything less", () => {
    expect(parseLocalCheckRequest({ token: 4, generation: 2, text: "Sh go", elapsedMs: 820 }))
      .toEqual({ token: 4, generation: 2, text: "Sh go", elapsedMs: 820 });
    expect(parseLocalCheckRequest({ token: 4, text: "x", elapsedMs: 0 })).toBeNull();
    expect(parseLocalCheckRequest({ token: 1.5, generation: 1, text: "x", elapsedMs: 0 })).toBeNull();
    expect(parseLocalCheckRequest({ token: 1, generation: 1, text: 7, elapsedMs: 0 })).toBeNull();
    expect(parseLocalCheckRequest({ token: 1, generation: 1, text: "x", elapsedMs: -1 })).toBeNull();
    expect(parseLocalCheckRequest(null)).toBeNull();
  });
});

describe("generation gate", () => {
  it("refuses requests and resets from an earlier generation", () => {
    const gate = createGenerationGate();
    expect(gate.admit(3)).toBe(true);
    expect(gate.admit(2)).toBe(false);
    expect(gate.admit(3)).toBe(true);
    expect(gate.reset(2)).toBe(false);
    expect(gate.reset(5)).toBe(true);
    expect(gate.admit(4)).toBe(false);
    expect(gate.admit(Number.NaN)).toBe(false);
  });
});

describe("local checker", () => {
  it("resolves each check with the worker answer for its own id and reuses one worker", async () => {
    const workers: FakeWorker[] = [];
    const checker = createLocalChecker(() => {
      const worker = fakeWorker();
      workers.push(worker);
      return worker;
    });
    const first = checker.check("Sh go");
    const second = checker.verify("Sh");
    answer(workers[0], 1, []);
    answer(workers[0], 0, [SUGGESTION]);
    await expect(first).resolves.toEqual([SUGGESTION]);
    await expect(second).resolves.toEqual([]);
    expect(workers).toHaveLength(1);
  });

  it("runs one check at a time and skips every text that was replaced while waiting", async () => {
    const worker = fakeWorker();
    const checker = createLocalChecker(() => worker);
    const first = checker.check("one");
    const replaced = checker.check("one two");
    const newest = checker.check("one two three");
    await expect(replaced).resolves.toEqual([]);
    answer(worker, 0, []);
    await expect(first).resolves.toEqual([]);
    answer(worker, 1, [SUGGESTION]);
    await expect(newest).resolves.toEqual([SUGGESTION]);
    expect(worker.posted.map(({ text }) => text)).toEqual(["one", "one two three"]);
  });

  it("releases the running check with an empty list on a worker error and checks the waiting text in a new worker", async () => {
    const workers: FakeWorker[] = [];
    const checker = createLocalChecker(() => {
      const worker = fakeWorker();
      workers.push(worker);
      return worker;
    });
    const waitingA = checker.check("a");
    const waitingB = checker.check("b");
    workers[0].onerror?.(new Event("error"));
    await expect(waitingA).resolves.toEqual([]);
    expect(workers[0].terminated).toBe(true);
    expect(workers).toHaveLength(2);
    answer(workers[1], 0, [SUGGESTION]);
    await expect(waitingB).resolves.toEqual([SUGGESTION]);
  });

  it("answers null, never an empty list, when the worker cannot be created or cannot take a message", async () => {
    // The pauses between the attempts pass at once.
    const timers = {
      setTimer: (run: () => void, ms: number) => (ms < 10_000 ? setTimeout(run, 0) : null),
      clearTimer: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    const broken = createLocalChecker(() => {
      throw new Error("no worker");
    }, timers);
    await expect(broken.check("x")).resolves.toBeNull();

    const refusing = createLocalChecker(() => {
      const worker = fakeWorker();
      worker.postMessage = () => {
        throw new Error("closed");
      };
      return worker;
    }, timers);
    await expect(refusing.check("x")).resolves.toBeNull();
  });

  it("starts loading the checker before the first text, in the worker that checks it", async () => {
    const workers: FakeWorker[] = [];
    const checker = createLocalChecker(() => {
      const worker = fakeWorker();
      workers.push(worker);
      return worker;
    });
    checker.warm();
    expect(workers).toHaveLength(1);
    const first = checker.check("Sh go");
    answer(workers[0], 0, [SUGGESTION]);
    await expect(first).resolves.toEqual([SUGGESTION]);
    expect(workers).toHaveLength(1);
  });

  it("does not stop a checker that is still loading when the person types on", async () => {
    vi.useFakeTimers();
    try {
      const workers: FakeWorker[] = [];
      const checker = createLocalChecker(() => {
        const worker = fakeWorker();
        workers.push(worker);
        return worker;
      });
      const first = checker.check("one");
      const newest = checker.check("one two");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(workers).toHaveLength(1);
      expect(workers[0].terminated).toBe(false);
      answer(workers[0], 0, []);
      await expect(first).resolves.toEqual([]);
      answer(workers[0], 1, [SUGGESTION]);
      await expect(newest).resolves.toEqual([SUGGESTION]);

      // Loaded: an old text that takes long makes way as before.
      const long = checker.check("one two three");
      void checker.check("one two three four");
      await vi.advanceTimersByTimeAsync(REPLACED_CHECK_GRACE_MS);
      expect(workers[0].terminated).toBe(true);
      await expect(long).resolves.toEqual([]);
      checker.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes way for the newest text once the checker has loaded behind a long one", async () => {
    vi.useFakeTimers();
    try {
      const worker = fakeWorker();
      const checker = createLocalChecker(() => worker);
      const long = checker.check("long");
      void checker.check("short");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(worker.terminated).toBe(false);
      worker.onmessage?.({ data: { ready: true } });
      await vi.advanceTimersByTimeAsync(REPLACED_CHECK_GRACE_MS);
      expect(worker.terminated).toBe(true);
      await expect(long).resolves.toEqual([]);
      checker.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose stops the worker and releases the waiting checks", async () => {
    const workers: FakeWorker[] = [];
    const checker = createLocalChecker(() => {
      const worker = fakeWorker();
      workers.push(worker);
      return worker;
    });
    const waiting = checker.check("x");
    checker.dispose();
    await expect(waiting).resolves.toEqual([]);
    expect(workers[0].terminated).toBe(true);
  });
});

describe("proofread outcome", () => {
  it("reads the three answers of proofread_auto_check and treats anything else as failed", () => {
    expect(parseProofreadOutcome({ status: "ready", suggestions: [SUGGESTION], textHash: "abc" }))
      .toEqual({ status: "ready", suggestions: [SUGGESTION], textHash: "abc" });
    expect(parseProofreadOutcome({ status: "deferred", retryAtMs: 1_700_000_000_000 }))
      .toEqual({ status: "deferred", retryAtMs: 1_700_000_000_000 });
    expect(parseProofreadOutcome({ status: "deferred" })).toEqual({ status: "deferred" });
    expect(parseProofreadOutcome({ status: "failed" })).toEqual({ status: "failed" });
    expect(parseProofreadOutcome({ status: "ready", suggestions: [] })).toEqual({ status: "failed" });
    expect(parseProofreadOutcome({ status: "ready", suggestions: [], textHash: 3 })).toEqual({ status: "failed" });
    expect(parseProofreadOutcome("ready")).toEqual({ status: "failed" });
    expect(parseProofreadOutcome(undefined)).toEqual({ status: "failed" });
  });
});

describe("publish sequence", () => {
  it("counts up by one and never goes back", () => {
    const sequence = createPublishSequence();
    expect([sequence(), sequence(), sequence()]).toEqual([1, 2, 3]);
    const first = nextPublishSequence();
    expect(nextPublishSequence()).toBeGreaterThan(first);
  });
});

describe("complete_auto_check arguments", () => {
  it("flattens the publish and sets pending from the pending ranges", () => {
    const base = {
      token: 9,
      generation: 2,
      text: "She go.",
      localSuggestions: [SUGGESTION],
      suggestions: [],
      rows: [],
      fixableIds: ["s-1"],
      heldBack: false,
      aiWaits: false, notChecked: null,
      skipped: [],
    };
    const idle = completeAutoCheckArgs({ ...base, pendingRanges: [] }, 7);
    expect(Object.keys(idle).sort()).toEqual(
      ["aiWaits", "fixableIds", "generation", "heldBack", "localSuggestions", "notChecked", "pending", "rows", "sequence", "skipped", "suggestions", "text", "token"],
    );
    expect(idle.pending).toBe(false);
    expect(idle.sequence).toBe(7);
    const waiting = completeAutoCheckArgs({ ...base, pendingRanges: [{ start: 0, end: 7 }] }, 8);
    expect(waiting.pending).toBe(true);
  });
});
