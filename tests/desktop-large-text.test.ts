import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHECK_DETACH_EVENT,
  CHECK_RELEASE_EVENT,
  CHECK_RETRY_EVENT,
  LOCAL_CHECK_EVENT,
  startAutomaticCheck,
  type AutomaticCheckDeps,
  type CheckWorker,
} from "../desktop/src/automatic-check";
import { prose } from "./helpers/large-text";

// The Mac app's check with a scripted reader: a large text goes to the model
// only after "Check with AI" in the window. No Tauri, no model.
type Call = { command: string; args: Record<string, unknown> };

function harness() {
  vi.useFakeTimers();
  const calls: Call[] = [];
  const handlers = new Map<string, (payload: unknown) => void>();
  const checked: string[] = [];
  const worker: CheckWorker = {
    postMessage: (message) => {
      checked.push(message.text);
      queueMicrotask(() => worker.onmessage?.({ data: { id: message.id, suggestions: [] } }));
    },
    terminate: () => undefined,
    onmessage: null,
    onerror: null,
  };
  const running = startAutomaticCheck({
    invoke: ((command: string, args: Record<string, unknown> = {}) => {
      calls.push({ command, args });
      if (command !== "proofread_auto_check") return Promise.resolve(undefined);
      const all = (args.sentences as string[]).map((_, index) => index);
      return Promise.resolve({ status: "ready", suggestions: [], textHash: "h", ...(args.memoryOnly ? { unknown: all } : {}) });
    }) as AutomaticCheckDeps["invoke"],
    listen: ((event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return Promise.resolve(() => handlers.delete(event));
    }) as AutomaticCheckDeps["listen"],
    createWorker: () => worker,
  });
  const show = async (text: string, origin: "focus" | "typing", token = 1, more: Record<string, unknown> = {}) => {
    handlers.get(LOCAL_CHECK_EVENT)?.({ token, generation: 1, text, elapsedMs: 220, origin, ...more });
    await vi.advanceTimersByTimeAsync(10_000);
  };
  return {
    show,
    checked,
    stop: () => running.dispose(),
    leave: (token: number) => handlers.get(CHECK_DETACH_EVENT)?.(token),
    async press(token = 1, release = true) {
      if (release) handlers.get(CHECK_RELEASE_EVENT)?.(token);
      handlers.get(CHECK_RETRY_EVENT)?.(token);
      await vi.advanceTimersByTimeAsync(10_000);
    },
    sent: () => calls.filter(({ command, args }) => command === "proofread_auto_check" && args.memoryOnly !== true)
      .flatMap(({ args }) => args.sentences as string[]),
    shown: () => calls.filter(({ command }) => command === "complete_auto_check").at(-1)!.args,
  };
}

afterEach(() => vi.useRealTimers());

describe("a large text in another app", () => {
  it("a paste waits, the window offers the check, and it goes once", async () => {
    const h = harness();
    const text = prose(2600);
    await h.show(text, "typing");
    expect(h.sent()).toEqual([]);
    expect(h.checked).toContain(text);
    expect(h.shown()).toMatchObject({ aiWaits: true, pending: false });
    await h.press();
    const once = h.sent();
    expect(once.length).toBeGreaterThan(25);
    expect(new Set(once).size).toBe(once.length);
    expect(h.shown()).toMatchObject({ aiWaits: false, pending: false });
    await h.show("", "typing");
    await h.show(text, "typing");
    expect(h.sent()).toEqual(once);
    h.stop();
  });

  it("an opened document waits although the person types in it", async () => {
    const h = harness();
    const text = prose(2600);
    await h.show(text, "focus");
    await h.show(`${text} She go home yesterday.`, "typing");
    expect(h.sent()).toEqual(["She go home yesterday."]);
    expect(h.shown()).toMatchObject({ aiWaits: true });
    h.stop();
  });

  it("switching fields neither sends it nor loses the question", async () => {
    const h = harness();
    const text = prose(2600);
    await h.show(text, "typing", 1);
    h.leave(1);
    await h.show("He have a new bicycle.", "typing", 2);
    h.leave(2);
    // The app gave the same field a new name.
    await h.show(text, "focus", 3);
    await h.show(`${text} `, "typing", 3);
    expect(h.sent()).toEqual(["He have a new bicycle."]);
    expect(h.shown()).toMatchObject({ aiWaits: true });
    h.stop();
  });

  it("Try again after a problem does not send it", async () => {
    const h = harness();
    await h.show(prose(2600), "typing");
    await h.press(1, false);
    expect(h.sent()).toEqual([]);
    h.stop();
  });

  it("a long dictation and a long typed text go by themselves", async () => {
    const h = harness();
    const spoken = prose(2600, "spoken");
    await h.show(spoken, "typing", 1, { spoken });
    const count = h.sent().length;
    expect(count).toBeGreaterThan(25);
    let typed = "";
    for (const sentence of prose(2600, "typed").split(/(?<=\.) /u)) {
      typed += `${sentence} `;
      await h.show(typed, "typing", 2);
    }
    expect(h.sent().length).toBeGreaterThan(count + 25);
    expect(h.shown()).toMatchObject({ aiWaits: false });
    h.stop();
  });
});
