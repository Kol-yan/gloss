// What the extension adds to typing and scrolling on heavy pages. The pages, the
// typed text and the counters are shared by the CI check, which counts work, and
// by the measurement in milliseconds (tests/extension-typing-cost.ts).
import type { CDPSession, Page } from "@playwright/test";
import { cp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ApiRequest, ApiResponse } from "./harness";
import { hasResolvedLine, nextFrame, passFrames, HANG_MS } from "./settling";

const PROSE = "The team met on Monday to talk about the new plan for the garden. Some people wanted more trees near the gate, "
  + "and others asked for a longer path. She goed to the libary to read about roses. We agreed to meet again next week.";
const STYLE = `<style>
  body { margin: 16px; font: 16px/24px Arial, sans-serif; }
  textarea, [contenteditable] { display: block; box-sizing: border-box; width: 640px; margin: 12px 0; padding: 8px; border: 1px solid #667; font: 16px/24px Arial; }
  textarea { height: 150px; }
</style>`;
const page = (body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Heavy page</title>${STYLE}</head><body>${body}</body></html>`;
const many = (count: number, make: (index: number) => string) => Array.from({ length: count }, (_, index) => make(index)).join("\n");
const TARGET = `<textarea id="target">${PROSE}</textarea>`;

export const EDITOR_PARAGRAPHS = 200;

export const HEAVY_PAGES = {
  "5000 paragraphs": page(`${TARGET}${many(5000, (index) => `<p>Paragraph ${index}. ${PROSE}</p>`)}`),
  "50 fields": page(many(50, (index) => index === 0 ? TARGET : `<textarea class="other">${PROSE}</textarea>`)),
  "long rich editor": page(`<div id="target" contenteditable="true">${many(EDITOR_PARAGRAPHS, (index) =>
    `<p${index === 3 ? ' id="here"' : ""}>Part <b>${index}</b>. ${PROSE}</p>`)}</div>`),
  "self-changing page": page(`${TARGET}<p id="clock"></p><ul id="feed"></ul>${many(500, (index) => `<p class="row">Row ${index}. ${PROSE}</p>`)}
    <script>
      const rows = document.querySelectorAll(".row"), feed = document.querySelector("#feed");
      let step = 0;
      setInterval(() => {
        step += 1;
        document.querySelector("#clock").textContent = "Update " + step;
        for (let index = 0; index < 10; index += 1) rows[(step * 10 + index) % rows.length].className = "row s" + step % 2;
        const item = document.createElement("li");
        item.textContent = "Message " + step;
        feed.prepend(item);
        if (feed.childElementCount > 20) feed.lastElementChild.remove();
      }, 10);
    </script>`),
} as const;
export type HeavyPage = keyof typeof HEAVY_PAGES;
export const HEAVY_PAGE_NAMES = Object.keys(HEAVY_PAGES) as HeavyPage[];

// A person who has learned with gloss for a while: a hundred words of their own.
const WORDS = ["letter", "take off", "bring up", "get along with", ...many(96, (index) =>
  `${["gather", "wonder", "travel", "borrow", "notice", "answer", "garden", "market"][index % 8]}${"abcdefghijkl"[Math.floor(index / 8)]}`).split("\n")]
  .map((text, index) => ({ id: `word-${index}`, text, reason: "A saved word.", usedToday: false }));

/** The account of that person, for the pages here. */
export function learnerAnswer(request: ApiRequest): ApiResponse | undefined {
  if (request.path !== "/api/words/today") return undefined;
  const day = { day: "2026-12-26", words: WORDS.slice(0, 4) };
  return { body: request.method === "GET" ? { ...day, ownWords: WORDS.map(({ id, text }) => ({ id, text })) }
    : { ...day, recorded: (request.body as { wordIds?: string[] } | null)?.wordIds ?? [] } };
}

/** Puts the caret at the end of a paragraph, after a visit to every field. */
export async function enterField(target: Page): Promise<void> {
  for (const other of await target.locator("textarea.other").all()) await other.focus();
  await target.evaluate(() => {
    const field = document.querySelector<HTMLElement>("#target")!;
    window.scrollTo(0, 0);
    field.focus({ preventScroll: true });
    if (field instanceof HTMLTextAreaElement) field.setSelectionRange(field.value.length, field.value.length);
    else document.getSelection()!.collapse(document.querySelector("#here")!.lastChild, document.querySelector("#here")!.lastChild!.textContent!.length);
  });
}

/** Returns once the mistakes that were in the field are underlined. */
export async function linesDrawn(target: Page, session: CDPSession): Promise<void> {
  const deadline = Date.now() + HANG_MS;
  while (Date.now() < deadline) {
    const { root } = await session.send("DOM.getDocument", { depth: -1, pierce: true });
    if (hasResolvedLine(root as Parameters<typeof hasResolvedLine>[0])) return;
    for (let frame = 0; frame < 10; frame += 1) await nextFrame(target);
  }
  throw new Error("The mistakes in the field were not underlined");
}

export const TYPED = " Then he goed home and wrote a letter to his freind.";

/** What the extension did, counted in its own world. */
export type Work = {
  /** UTF-16 units handed to the browser's sentence and letter splitters. */
  splitUnits: number;
  /** UTF-16 units searched for words. */
  searchedUnits: number;
  /** Forced style and layout reads. */
  styles: number;
  boxes: number;
  /** Nodes whose children were listed: a walk through a rich editor. */
  nodesWalked: number;
  messages: number;
  observers: number;
};

/** `lateAnswerMs` holds back the answers of the check on this device, as a
 * slow computer does. */
const counters = (lateAnswerMs: number) => `(() => {
  const later = globalThis.setTimeout.bind(globalThis);
  const work = { splitUnits: 0, searchedUnits: 0, styles: 0, boxes: 0, nodesWalked: 0, messages: 0, observers: 0 };
  globalThis.__glossWork = work;
  globalThis.__glossUnanswered = 0;
  const segment = Intl.Segmenter.prototype.segment;
  Intl.Segmenter.prototype.segment = function (text) { work.splitUnits += String(text).length; return segment.call(this, text); };
  const matchAll = String.prototype.matchAll;
  String.prototype.matchAll = function (pattern) { work.searchedUnits += this.length; return matchAll.call(this, pattern); };
  const style = globalThis.getComputedStyle;
  globalThis.getComputedStyle = (...args) => { work.styles += 1; return style.apply(globalThis, args); };
  for (const [type, name] of [[Element, "getBoundingClientRect"], [Range, "getBoundingClientRect"], [Range, "getClientRects"], [Element, "getClientRects"]]) {
    const read = type.prototype[name];
    type.prototype[name] = function () { work.boxes += 1; return read.call(this); };
  }
  const children = Object.getOwnPropertyDescriptor(Node.prototype, "childNodes");
  Object.defineProperty(Node.prototype, "childNodes", { ...children, get() { work.nodesWalked += 1; return children.get.call(this); } });
  const send = chrome.runtime.sendMessage.bind(chrome.runtime);
  const counted = (...args) => {
    work.messages += 1;
    const sent = send(...args);
    if (typeof sent?.then !== "function") return sent;
    globalThis.__glossUnanswered += 1;
    const answer = ${lateAnswerMs} && args[0]?.type === "local-check"
      ? sent.then((value) => new Promise((resolve) => later(() => resolve(value), ${lateAnswerMs}))) : sent;
    const answered = () => { globalThis.__glossUnanswered -= 1; };
    answer.then(answered, answered);
    return answer;
  };
  try { chrome.runtime.sendMessage = counted; } catch { /* Counted as none. */ }
  for (const name of ["MutationObserver", "ResizeObserver"]) {
    const observe = globalThis[name].prototype.observe;
    globalThis[name].prototype.observe = function (...args) { work.observers += 1; return observe.apply(this, args); };
  }
})();`;

/** A copy of a built package whose content scripts count their work. `change`
 * rewrites one content script, to prove that the check sees a slowdown. */
export async function countingPackage(
  source: string, output: string, change?: { file: string; from: string; to: string }, lateAnswerMs = 0,
): Promise<string> {
  await cp(source, output, { recursive: true });
  const manifestPath = path.join(output, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { content_scripts: { js: string[] }[] };
  await writeFile(path.join(output, "work-counters.js"), counters(lateAnswerMs));
  manifest.content_scripts[0].js.unshift("work-counters.js");
  await writeFile(manifestPath, JSON.stringify(manifest));
  if (change) {
    const file = path.join(output, change.file);
    const text = await readFile(file, "utf8");
    if (!text.includes(change.from)) throw new Error(`Nothing to change in ${change.file}`);
    await writeFile(file, text.replace(change.from, change.to));
  }
  return output;
}

/** The extension's own world in this page. */
export async function extensionWorld(session: CDPSession): Promise<(expression: string) => Promise<unknown>> {
  const worlds: number[] = [];
  const note = ({ context }: { context: { id: number; auxData?: unknown } }) => {
    if ((context.auxData as { isDefault?: boolean } | undefined)?.isDefault === false) worlds.push(context.id);
  };
  session.on("Runtime.executionContextCreated", note);
  await session.send("Runtime.enable");
  session.off("Runtime.executionContextCreated", note);
  const evaluate = async (contextId: number, expression: string) => {
    const { result } = await session.send("Runtime.evaluate", { contextId, expression, returnByValue: true, awaitPromise: true });
    return result.value as unknown;
  };
  for (const id of worlds) {
    if (await evaluate(id, "Boolean(globalThis.glossWritingChecks)") === true) return (expression) => evaluate(id, expression);
  }
  throw new Error("The extension does not run in this page");
}

export async function workDuring(world: (expression: string) => Promise<unknown>, action: () => Promise<void>): Promise<Work> {
  const read = async () => await world("({ ...globalThis.__glossWork })") as Work;
  const before = await read();
  await action();
  const after = await read();
  return Object.fromEntries(Object.entries(after).map(([key, value]) => [key, value - before[key as keyof Work]])) as Work;
}

/** Returns once the work that typing started has ended: every question the
 * extension asked is answered, and its next pauses ask nothing more. */
export async function typingWorkEnded(
  target: Page, world: (expression: string) => Promise<unknown>, runFor: (ms: number) => Promise<unknown>,
): Promise<void> {
  const asked = async () => await world("[globalThis.__glossUnanswered, globalThis.__glossWork.messages]") as [number, number];
  const deadline = Date.now() + HANG_MS;
  while (Date.now() < deadline) {
    const [unanswered, before] = await asked();
    if (unanswered > 0) {
      // Only real time brings an answer. The clock of the extension waits, or
      // it would give up on the answer and ask again.
      await nextFrame(target);
      continue;
    }
    await passFrames(target);
    // Longer than any pause of the extension: a long text has more than one question.
    await runFor(3_000);
    await passFrames(target);
    const [open, messages] = await asked();
    if (open === 0 && messages === before) return;
  }
  throw new Error("The extension did not finish the work of the typed letters");
}

/** One letter at a time, each drawn before the next. */
export async function typeLetters(target: Page, text: string): Promise<void> {
  for (const letter of text) {
    await target.keyboard.type(letter);
    await passFrames(target, 2);
  }
}
