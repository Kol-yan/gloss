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

function hasResolvedLine(node: Node): boolean {
  const attributes = node.attributes ?? [];
  const at = attributes.indexOf("class");
  const classes = at >= 0 ? attributes[at + 1].split(/\s+/u) : [];
  return (classes.includes("gs-line") && !classes.includes("is-waiting"))
    || [...(node.children ?? []), ...(node.shadowRoots ?? [])].some(hasResolvedLine);
}

export const CHECKER_READY_PATH = "/checker-ready.html";
export const CHECKER_READY_HTML = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Checker</title>
<textarea aria-label="Checker" style="width:400px;height:80px"></textarea></html>`;

/**
 * Returns once the on-device checker has underlined a word. Its first start
 * compiles a large WebAssembly file. The extension stops asking after a while
 * and asks again after the next edit, so the field gets one.
 */
export async function waitForChecker(page: Page, cdp: CDPSession): Promise<void> {
  const field = page.locator("textarea");
  const deadline = Date.now() + HANG_MS;
  for (let round = 0; Date.now() < deadline; round += 1) {
    await field.fill(`I typed somthing ${"again ".repeat(round)}here.`);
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
    }, { message: "writing checks enabled in this page" }).toBe(true);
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
