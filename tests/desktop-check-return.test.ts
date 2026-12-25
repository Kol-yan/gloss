import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHECK_DETACH_EVENT,
  CHECK_RESET_EVENT,
  LOCAL_CHECK_EVENT,
  REPLACED_CHECK_GRACE_MS,
  startAutomaticCheck,
  type AutomaticCheckDeps,
  type CheckWorker,
} from "../desktop/src/automatic-check";

// Coming back to a text that was already checked always brings its findings
// back: from another field, from another app, and after a long text that keeps
// the offline checker busy for minutes. The worker is a fake; no model runs.

const SHORT = "She go to work yesterday and buyed a apple. Their is many reason why we should of left earlier. This sentence is only here for its length.";
const LONG = "const value = readFile(path); // a log and code\n".repeat(365);

const finding = (text: string) => [{
  id: "local-go", source: "local", category: "error", start: text.indexOf("go"), end: text.indexOf("go") + 2,
  original: "go", replacement: "goes", reason: "Agreement.", meaningChange: false, meaning: null,
}];

type Worker = CheckWorker & { posted: string[]; terminated: boolean };

function harness() {
  const handlers = new Map<string, (payload: unknown) => void>();
  const published: { token: number; text: string; rows: number }[] = [];
  const workers: Worker[] = [];
  const check = startAutomaticCheck({
    invoke: ((command: string, args: Record<string, unknown> = {}) => {
      if (command === "complete_auto_check") {
        published.push({ token: args.token as number, text: args.text as string, rows: (args.rows as unknown[]).length });
      }
      if (command === "proofread_auto_check") {
        return Promise.resolve({ status: "ready", suggestions: [], unknown: [], textHash: "h", textEpoch: 0 });
      }
      return Promise.resolve(undefined);
    }) as AutomaticCheckDeps["invoke"],
    listen: ((event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return Promise.resolve(() => undefined);
    }) as AutomaticCheckDeps["listen"],
    createWorker: () => {
      const worker: Worker = {
        posted: [],
        terminated: false,
        // A real worker is one thread: behind the long text nothing answers.
        postMessage({ id, text }) {
          worker.posted.push(text);
          if (worker.posted.includes(LONG)) return;
          setTimeout(() => {
            if (!worker.terminated) worker.onmessage?.({ data: { id, suggestions: text === SHORT ? finding(text) as never : [] } });
          }, 20);
        },
        terminate: () => { worker.terminated = true; },
        onmessage: null,
        onerror: null,
      };
      workers.push(worker);
      setTimeout(() => worker.onmessage?.({ data: { ready: true } }), 0);
      return worker;
    },
  });
  let current: number | null = null;
  const leave = () => {
    if (current !== null) handlers.get(CHECK_DETACH_EVENT)?.(current);
    current = null;
  };
  return {
    published,
    workers,
    check,
    leave,
    reset: (generation: number) => handlers.get(CHECK_RESET_EVENT)?.(generation),
    async focus(token: number, text: string, generation = 1) {
      leave();
      current = token;
      published.length = 0;
      handlers.get(LOCAL_CHECK_EVENT)?.({ token, generation, text, elapsedMs: 0, origin: "focus" });
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

describe("a return to a checked text", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("shows its findings again behind a long check, from another field and from another app", async () => {
    const h = harness();
    await h.focus(1, SHORT);
    await vi.advanceTimersByTimeAsync(100);
    expect(h.published.at(-1)).toEqual({ token: 1, text: SHORT, rows: 1 });

    // Another field with a long text, one second, then back to the first.
    await h.focus(2, LONG);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.published).toEqual([]);
    await h.focus(1, SHORT);
    expect(h.published.at(-1)).toEqual({ token: 1, text: SHORT, rows: 1 });

    // Away to another app and back, many times. The field can get a new token.
    for (let round = 0; round < 12; round += 1) {
      h.leave();
      await vi.advanceTimersByTimeAsync(700);
      await h.focus(round % 2 ? 1 : 10 + round, SHORT);
      expect(h.published.at(-1), `round ${round}`).toMatchObject({ text: SHORT, rows: 1 });
    }
    h.check.dispose();
  });

  it("checks a new text without waiting for the long one that was left", async () => {
    const h = harness();
    await h.focus(2, LONG);
    await h.focus(3, SHORT);
    expect(h.published).toEqual([]);
    await vi.advanceTimersByTimeAsync(REPLACED_CHECK_GRACE_MS + 50);
    expect(h.published.at(-1)).toEqual({ token: 3, text: SHORT, rows: 1 });
    expect(h.workers.map((worker) => worker.terminated)).toEqual([true, false]);
    h.check.dispose();
  });

  it("keeps the running check when the person comes back to its text in time", async () => {
    const h = harness();
    await h.focus(2, LONG);
    await h.focus(3, SHORT);
    await vi.advanceTimersByTimeAsync(REPLACED_CHECK_GRACE_MS - 100);
    await h.focus(2, LONG);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.workers).toHaveLength(1);
    expect(h.workers[0].terminated).toBe(false);
    h.check.dispose();
  });

  it("forgets the texts with a reset", async () => {
    const h = harness();
    await h.focus(1, SHORT);
    await vi.advanceTimersByTimeAsync(100);
    h.reset(2);
    await h.focus(1, SHORT, 2);
    expect(h.published).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(h.published.at(-1)?.rows).toBe(1);
    expect(h.workers[0].posted.filter((text) => text === SHORT)).toHaveLength(2);
    h.check.dispose();
  });
});
