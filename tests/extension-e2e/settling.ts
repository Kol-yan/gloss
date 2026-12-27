// Waiting for what happens in the page instead of for time to pass, so a busy
// machine changes how long a test takes and not its result.

import { expect, type CDPSession, type Frame, type Page } from "@playwright/test";
import type { Harness } from "./harness";

/** Stops a test that hangs. No step is expected to need this long. */
export const HANG_MS = 90_000;

/**
 * How many animation frames of its own page the extension has to follow a
 * change: about half a second on an idle machine. The extension draws in the
 * same thread that produces the frames, so a slow machine slows both.
 */
const FRAME_BUDGET = 30;

type FrameWindow = Window & { __glossFrames?: number };

function framesOf(target: Page | Frame): Promise<number> {
  return target.evaluate(() => {
    const view = window as FrameWindow;
    if (view.__glossFrames === undefined) {
      view.__glossFrames = 0;
      const tick = () => {
        view.__glossFrames = (view.__glossFrames ?? 0) + 1;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }
    return view.__glossFrames;
  });
}

/**
 * Reads until `ok` holds and returns that reading. When the frame budget is
 * used up it returns one last reading, taken after the budget, for the caller
 * to assert on: drawing that stays wrong or comes late still fails.
 */
export async function withinFrames<T>(target: Page | Frame, read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  const start = await framesOf(target);
  for (;;) {
    const used = await framesOf(target) - start;
    const value = await read();
    if (ok(value) || used >= FRAME_BUDGET) return value;
    await nextFrame(target);
  }
}

export async function nextFrame(target: Page | Frame): Promise<void> {
  await target.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); }));
}

export async function passFrames(target: Page | Frame, count = FRAME_BUDGET): Promise<void> {
  const start = await framesOf(target);
  while (await framesOf(target) - start < count) await nextFrame(target);
}

type Node = { attributes?: string[]; children?: Node[]; shadowRoots?: Node[] };

export function hasResolvedLine(node: Node): boolean {
  const attributes = node.attributes ?? [];
  const at = attributes.indexOf("class");
  const classes = at >= 0 ? attributes[at + 1].split(/\s+/u) : [];
  return (classes.includes("gs-line") && !classes.includes("is-waiting"))
    || [...(node.children ?? []), ...(node.shadowRoots ?? [])].some(hasResolvedLine);
}

export const CHECKER_READY_PATH = "/checker-ready.html";
export const CHECKER_READY_HTML = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Checker</title>
<textarea aria-label="Checker" style="width:400px;height:80px"></textarea></html>`;

const CHECKER_READY_TEXT = "I typed somthing";

/** The field below is typed in like any other, so AI may be asked about it too. */
export function isCheckerReadyRequest(body: unknown): boolean {
  return JSON.stringify(body ?? null).includes(CHECKER_READY_TEXT);
}

/**
 * Returns once the on-device checker has underlined a word. Its first start
 * compiles a large WebAssembly file. The extension stops asking after a while
 * and asks again after the next edit, so the field gets one.
 */
export async function waitForChecker(page: Page, cdp: CDPSession): Promise<void> {
  const field = page.locator("textarea");
  const deadline = Date.now() + HANG_MS;
  for (let round = 0; Date.now() < deadline; round += 1) {
    await field.fill(`${CHECKER_READY_TEXT} ${"again ".repeat(round)}here.`);
    await field.focus();
    const giveUp = Date.now() + 10_000;
    while (Date.now() < giveUp) {
      const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: Node };
      if (hasResolvedLine(root)) return;
      await nextFrame(page);
    }
  }
  throw new Error("The on-device checker did not start");
}

type AskedWorker = typeof globalThis & {
  __glossAsked?: string;
  chrome: { runtime: { onMessage: { addListener(listener: (message: { type?: string; text?: string }) => void): void } } };
};

/** Remembers the last text a field sent to the on-device checker. */
export async function recordChecks(instance: Pick<Harness, "worker">): Promise<void> {
  await instance.worker.evaluate(() => {
    const scope = globalThis as AskedWorker;
    scope.chrome.runtime.onMessage.addListener((message) => {
      if (message?.type === "local-check") scope.__glossAsked = message.text;
    });
  });
}

export function lastCheckedText(instance: Pick<Harness, "worker">): Promise<string | undefined> {
  return instance.worker.evaluate(() => (globalThis as AskedWorker).__glossAsked);
}

/** Wait for the document-idle controller to finish reading the site setting. */
export async function waitForWritingChecks(page: Page): Promise<void> {
  await page.bringToFront();
  const cdp = await page.context().newCDPSession(page);
  const worlds = new Set<number>();
  cdp.on("Runtime.executionContextCreated", ({ context }) => {
    const details = context.auxData as { isDefault?: boolean } | undefined;
    if (details?.isDefault === false) worlds.add(context.id);
  });
  cdp.on("Runtime.executionContextDestroyed", ({ executionContextId }) => worlds.delete(executionContextId));
  try {
    await cdp.send("Runtime.enable");
    await expect.poll(async () => {
      for (const contextId of worlds) {
        const { result } = await cdp.send("Runtime.evaluate", {
          contextId,
          expression: "globalThis.glossWritingChecks?.isEnabled() === true",
          returnByValue: true,
        });
        if (result.value === true) return true;
      }
      return false;
      // The answer waits in line while the checker starts in the background worker.
    }, { message: "writing checks enabled in this page", timeout: HANG_MS }).toBe(true);
  } finally {
    await cdp.detach();
  }
}

/**
 * Returns once the extension in this page has its first answer about the
 * connection to the app. A focused field asks for it. This asks the same
 * question again from the extension's own world; the answers come in order.
 */
export async function connectionAnswered(page: Page): Promise<void> {
  const session = await page.context().newCDPSession(page);
  const worlds: number[] = [];
  session.on("Runtime.executionContextCreated", ({ context }) => {
    if ((context.auxData as { isDefault?: boolean } | undefined)?.isDefault === false) worlds.push(context.id);
  });
  try {
    await session.send("Runtime.enable");
    let answered = false;
    for (const contextId of worlds) {
      const { result } = await session.send("Runtime.evaluate", {
        contextId,
        awaitPromise: true,
        returnByValue: true,
        expression: `globalThis.chrome?.runtime?.id
          ? chrome.runtime.sendMessage({ type: "status" }).then((answer) => typeof answer?.ok === "boolean") : false`,
      });
      answered ||= result.value === true;
    }
    if (!answered) throw new Error("The extension did not answer about its connection");
  } finally {
    await session.detach();
  }
  // The page handles its own answer and redraws.
  await passFrames(page, 3);
}

/**
 * Stops the clock of the extension's own world in this page and returns the
 * function that moves it on. Playwright's `page.clock` replaces the timers of
 * the page only: the extension would go on in real time, and on a slow computer
 * its pauses would end in the middle of a step.
 */
export async function stopExtensionClock(page: Page): Promise<(ms: number) => Promise<void>> {
  const session = await page.context().newCDPSession(page);
  const worlds: number[] = [];
  session.on("Runtime.executionContextCreated", ({ context }) => {
    if ((context.auxData as { isDefault?: boolean } | undefined)?.isDefault === false) worlds.push(context.id);
  });
  await session.send("Runtime.enable");
  const evaluate = async (contextId: number, expression: string): Promise<unknown> => {
    const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
      contextId, expression, awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const stopped: number[] = [];
  for (const contextId of worlds) {
    const found = await evaluate(contextId, `(() => {
      if (!globalThis.glossWritingChecks) return false;
      const realSetTimeout = globalThis.setTimeout.bind(globalThis);
      const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
      const timers = new Map();
      let now = Date.now();
      let last = 1e9;
      Date.now = () => now;
      globalThis.setTimeout = (callback, delay = 0, ...args) => {
        timers.set(last += 1, { at: now + Math.max(0, Number(delay) || 0), run: () => callback(...args) });
        return last;
      };
      globalThis.clearTimeout = (id) => { if (!timers.delete(id)) realClearTimeout(id); };
      globalThis.__glossRunClock = async (ms) => {
        const end = now + ms;
        for (;;) {
          const due = [...timers].filter(([, timer]) => timer.at <= end).sort(([a, x], [b, y]) => x.at - y.at || a - b)[0];
          if (!due) break;
          timers.delete(due[0]);
          now = Math.max(now, due[1].at);
          due[1].run();
          // What the callback started goes on before the next timer.
          await new Promise((resolve) => { realSetTimeout(resolve, 0); });
        }
        now = end;
      };
      return true;
    })()`);
    if (found === true) stopped.push(contextId);
  }
  if (stopped.length !== 1) throw new Error("The extension does not run in this page");
  return async (ms) => { await evaluate(stopped[0], `globalThis.__glossRunClock(${ms})`); };
}
