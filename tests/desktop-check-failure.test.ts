import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLocalChecker,
  LOCAL_CHECK_EVENT,
  LOCAL_CHECK_LIMIT_MS,
  LOCAL_CHECK_RETRY_MS,
  startAutomaticCheck,
  type AutomaticCheckDeps,
  type CheckWorker,
  type LocalCheckReport,
} from "../desktop/src/automatic-check";

// A check that could not run is never shown as a text without mistakes: it
// starts again in a new worker, and after the last attempt the app is told.

type Answer = "load" | "crash" | "silent" | "fine";

function workers(answers: Answer[]) {
  const made: { terminated: boolean; posted: string[] }[] = [];
  const create = (): CheckWorker => {
    const how = answers[Math.min(made.length, answers.length - 1)];
    const state = { terminated: false, posted: [] as string[] };
    made.push(state);
    const worker: CheckWorker = {
      postMessage({ id, text }) {
        state.posted.push(text);
        if (how === "silent") return;
        queueMicrotask(() => {
          if (state.terminated) return;
          if (how === "crash") worker.onerror?.({});
          else worker.onmessage?.({ data: { id, suggestions: [], ok: how === "fine" } });
        });
      },
      terminate: () => { state.terminated = true; },
      onmessage: null,
      onerror: null,
    };
    return worker;
  };
  return { made, create };
}

const PAUSES = LOCAL_CHECK_RETRY_MS.reduce((sum, ms) => sum + ms, 0);

describe("a local check that cannot run", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("starts again in a new worker and then answers", async () => {
    const { made, create } = workers(["load", "crash", "fine"]);
    const reports: LocalCheckReport[] = [];
    const checker = createLocalChecker(create, undefined, (report) => reports.push(report));
    const found = checker.check("She go.");
    await vi.advanceTimersByTimeAsync(PAUSES);
    await expect(found).resolves.toEqual([]);
    expect(reports).toEqual([
      { state: "retrying", attempt: 1, reason: "load" },
      { state: "retrying", attempt: 2, reason: "worker" },
    ]);
    expect(made.map((worker) => worker.terminated)).toEqual([true, true, false]);
    expect(checker.failing()).toBe(false);
  });

  it("reports a failure after the last attempt and says when it works again", async () => {
    const { create } = workers(["load", "load", "load", "fine"]);
    const reports: LocalCheckReport[] = [];
    const checker = createLocalChecker(create, undefined, (report) => reports.push(report));
    const found = checker.check("She go.");
    await vi.advanceTimersByTimeAsync(PAUSES);
    await expect(found).resolves.toBeNull();
    expect(reports.at(-1)).toEqual({ state: "failed", reason: "load" });
    expect(checker.failing()).toBe(true);
    await expect(checker.check("She go.")).resolves.toEqual([]);
    expect(reports.at(-1)).toEqual({ state: "working" });
    expect(JSON.stringify(reports)).not.toContain("She");
  });

  it("gives a new attempt the newest text", async () => {
    const { made, create } = workers(["crash", "fine"]);
    const checker = createLocalChecker(create);
    const old = checker.check("old");
    await vi.advanceTimersByTimeAsync(10);
    const newer = checker.check("newer");
    await vi.advanceTimersByTimeAsync(PAUSES);
    await expect(old).resolves.toEqual([]);
    await expect(newer).resolves.toEqual([]);
    expect(made[1].posted).toEqual(["newer"]);
  });

  it("does not wait forever for a worker that never answers", async () => {
    const { create } = workers(["silent"]);
    const reports: LocalCheckReport[] = [];
    const checker = createLocalChecker(create, undefined, (report) => reports.push(report));
    const found = checker.check("She go.");
    await vi.advanceTimersByTimeAsync(LOCAL_CHECK_LIMIT_MS);
    await expect(found).resolves.toBeNull();
    expect(reports).toEqual([{ state: "failed", reason: "timeout" }]);
  });

  it("stops its timers with dispose", async () => {
    const { made, create } = workers(["load"]);
    const checker = createLocalChecker(create);
    void checker.check("She go.");
    await vi.advanceTimersByTimeAsync(10);
    checker.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(made).toHaveLength(1);
  });

  it("confirms each request, tells the app about the failure first and checks the same text again later", async () => {
    const { create } = workers(["load", "load", "load", "fine"]);
    const calls: { command: string; args: Record<string, unknown> }[] = [];
    let onRequest: (payload: unknown) => void = () => undefined;
    const check = startAutomaticCheck({
      invoke: ((command: string, args: Record<string, unknown> = {}) => {
        calls.push({ command, args });
        return Promise.resolve(undefined);
      }) as AutomaticCheckDeps["invoke"],
      listen: ((event: string, handler: (payload: unknown) => void) => {
        if (event === LOCAL_CHECK_EVENT) onRequest = handler;
        return Promise.resolve(() => undefined);
      }) as AutomaticCheckDeps["listen"],
      createWorker: create,
    });
    const request = { token: 5, generation: 1, text: "She go.", elapsedMs: 0, origin: "focus" };
    const reports = () => calls.filter((call) => call.command === "report_local_check").map((call) => call.args.report);
    onRequest(request);
    expect(reports()).toEqual([{ state: "received", token: 5, failing: false }]);
    await vi.advanceTimersByTimeAsync(PAUSES);
    const order = calls.map((call) => (call.args.report as LocalCheckReport | undefined)?.state ?? call.command);
    expect(order.indexOf("failed")).toBeGreaterThan(-1);
    expect(order.indexOf("failed")).toBeLessThan(order.indexOf("complete_auto_check"));
    onRequest(request);
    await vi.advanceTimersByTimeAsync(10);
    expect(reports().slice(-2)).toEqual([{ state: "received", token: 5, failing: true }, { state: "working" }]);
    check.dispose();
  });
});
