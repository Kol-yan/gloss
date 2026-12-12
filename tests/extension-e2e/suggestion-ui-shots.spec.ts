import { chromium, expect, test, type BrowserContext, type CDPSession, type Page } from "@playwright/test";
import { build } from "esbuild";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// Shots of the suggestion card, the suggestion window and the field badge as
// the browser extension draws them: the real content scripts (ui.js and
// panel.js) with the shared renderers bundled the way the package bundles
// them, on a local fixture page with fixed suggestion data. No server, no
// model call, no network. Each shot can be paired with the approved frame of
// the same state.
//
// Run from a clean copy of the repository:
//   GLOSS_UI_SHOTS_DIR=<dir> [GLOSS_UI_SHOTS_FRAMES_DIR=<dir with approved frames>] \
//   [GLOSS_UI_SHOTS_PREFIX=extension-] npx playwright test \
//   --config tests/extension-e2e/playwright.config.ts suggestion-ui-shots

const SHOT_DIR = process.env.GLOSS_UI_SHOTS_DIR?.trim() ?? "";
const FRAMES_DIR = process.env.GLOSS_UI_SHOTS_FRAMES_DIR?.trim() ?? "";
const PREFIX = process.env.GLOSS_UI_SHOTS_PREFIX?.trim() || "extension-";
const ONLY = (process.env.GLOSS_UI_SHOTS_ONLY?.trim() ?? "").split(",").map((name) => name.trim()).filter(Boolean);
const ROOT = process.cwd();

type Box = { x: number; y: number; width: number; height: number };
type Part = { kind: "same" | "removed" | "inserted"; text: string };
type Suggestion = Record<string, unknown> & { id: string };
type Item = { id: string; tab: string; group: boolean; suggestion: Suggestion };
type CdpNode = {
  nodeName?: string;
  backendNodeId?: number;
  attributes?: string[];
  children?: CdpNode[];
  shadowRoots?: CdpNode[];
};
type AxNode = { role?: { value?: string }; name?: { value?: string }; backendDOMNodeId?: number; ignored?: boolean };

const S1 = "She go to work yesterday and buyed a apple.";
const S2 = "I want to explain you the situation.";
const S3 = "Their is many reasons why we should of left earlier.";
const SAMPLE = `${S1} ${S2} ${S3}`;
const AI_SENTENCE = "The meeting was moved to a later time because of the fact that the manager was not able to come.";
const AI_ORIGINAL = "moved to a later time because of the fact that the manager was not able to come";
const LEARN_SENTENCE = "After the long trip I was very tired and went straight to bed.";

function group(id: string, text: string, sentence: string, corrected: string, parts: Part[], members: string[]): Suggestion {
  const start = text.indexOf(sentence);
  if (start < 0) throw new Error(`Sentence not in text: ${sentence}`);
  return {
    id,
    sentenceGroup: true,
    memberIds: members,
    source: "ai",
    category: "error",
    start,
    end: start + sentence.length,
    sentenceStart: start,
    sentenceEnd: start + sentence.length,
    original: sentence,
    sentenceOriginal: sentence,
    replacement: corrected,
    sentenceCorrected: corrected,
    sentenceParts: parts,
    reason: "Grammar fixes in this sentence.",
  };
}

function sentenceOne(text: string): Suggestion {
  return group("sentence:1", text, S1, "She went to work yesterday and bought an apple.", [
    { kind: "same", text: "She " },
    { kind: "removed", text: "go" },
    { kind: "inserted", text: "went" },
    { kind: "same", text: " to work yesterday and " },
    { kind: "removed", text: "buyed a" },
    { kind: "inserted", text: "bought an" },
    { kind: "same", text: " apple." },
  ], ["h1", "h2"]);
}

function sentenceTwo(text: string): Suggestion {
  return group("sentence:2", text, S2, "I want to explain the situation to you.", [
    { kind: "same", text: "I want to explain " },
    { kind: "removed", text: "you" },
    { kind: "same", text: " the situation " },
    { kind: "inserted", text: "to you" },
    { kind: "same", text: "." },
  ], ["h3"]);
}

function sentenceThree(text: string): Suggestion {
  return group("sentence:3", text, S3, "There are many reasons why we should have left earlier.", [
    { kind: "removed", text: "Their is" },
    { kind: "inserted", text: "There are" },
    { kind: "same", text: " many reasons why we should " },
    { kind: "removed", text: "of" },
    { kind: "inserted", text: "have" },
    { kind: "same", text: " left earlier." },
  ], ["h4", "h5"]);
}

function aiSuggestion(text: string): Suggestion {
  const start = text.indexOf(AI_ORIGINAL);
  const sentenceStart = text.indexOf(AI_SENTENCE);
  return {
    id: "ai:shorter",
    source: "ai",
    category: "style",
    start,
    end: start + AI_ORIGINAL.length,
    // The rest of the sentence, as the writing controller passes it.
    contextBefore: text.slice(sentenceStart, start),
    contextAfter: text.slice(start + AI_ORIGINAL.length, sentenceStart + AI_SENTENCE.length),
    original: AI_ORIGINAL,
    replacement: "postponed because the manager couldn't come",
    reason: "Shorter and clearer.",
    meaningChange: false,
  };
}

function learningSuggestion(text: string): Suggestion {
  const start = text.indexOf("very tired");
  return {
    id: "learning:exhausted",
    source: "ai",
    origin: "learning",
    category: "expression",
    start,
    end: start + "very tired".length,
    original: "very tired",
    replacement: "exhausted",
    reason: "A word from My words fits here.",
    meaning: "extremely tired",
    ipa: "/ɪɡˈzɔːstɪd/",
    meaningChange: false,
  };
}

function item(suggestion: Suggestion, tab = "ai"): Item {
  return { id: suggestion.id, tab, group: suggestion.sentenceGroup === true, suggestion };
}

// The page-side helpers: measure words in the fixture field, draw
// underlines, open the card and render the window through the real
// content-script APIs (globalThis.glossUi and globalThis.glossPanel).
const PAGE_HELPERS = String.raw`
(() => {
  const field = document.getElementById("field");
  const calls = [];
  const plain = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
  function range(sub, nth) {
    const text = field.textContent;
    let at = -1;
    for (let i = 0; i <= (nth || 0); i += 1) at = text.indexOf(sub, at + 1);
    if (at < 0) throw new Error("Text not found: " + sub);
    const node = field.firstChild;
    const r = document.createRange();
    r.setStart(node, at);
    r.setEnd(node, at + sub.length);
    return r;
  }
  // One rectangle per visual line of the marked text.
  function rects(sub, nth) {
    const lines = [];
    for (const r of range(sub, nth).getClientRects()) {
      if (r.width < 1) continue;
      const line = lines.find((entry) => Math.abs(entry.top - r.top) < 3);
      if (line) {
        line.left = Math.min(line.left, r.left);
        line.right = Math.max(line.right, r.right);
        line.bottom = Math.max(line.bottom, r.bottom);
        line.width = line.right - line.left;
        line.height = line.bottom - line.top;
      } else lines.push(plain(r));
    }
    return lines;
  }
  const handlers = {
    onApply: (id) => calls.push("apply:" + id),
    onDismiss: (id) => calls.push("dismiss:" + id),
    onUndo: () => calls.push("undo"),
    onOpenWords: (id) => calls.push("words:" + id),
    onSetup: () => calls.push("settings"),
    onCompactPreview: () => undefined,
    onTab: () => undefined,
  };
  window.shots = {
    calls,
    setText(text, width) {
      field.textContent = text;
      if (width) field.style.width = width;
    },
    underline(marks) {
      globalThis.glossUi.setLines(field, marks.flatMap((mark) => rects(mark.text, mark.nth).map((rect) => ({ rect, kind: mark.kind }))));
    },
    highlight(text) {
      globalThis.glossUi.showSentenceHighlight(rects(text));
    },
    flash(texts) {
      globalThis.glossUi.flashRanges(texts.flatMap((text) => rects(text)));
    },
    card(anchorText, suggestion, kind) {
      const anchor = rects(anchorText)[0];
      const close = () => globalThis.glossUi.hideCard();
      let cardHandlers = { close, hover: () => undefined };
      if (kind === "learning") {
        cardHandlers = { ...cardHandlers, dismiss: () => calls.push("card:not-now"), openWords: () => calls.push("card:words"),
          listen: () => calls.push("card:listen"), listenAvailable: true };
      } else if (kind !== "checking") {
        cardHandlers = { ...cardHandlers, apply: () => calls.push("card:apply"), dismiss: () => calls.push("card:dismiss"),
          seeMore: () => calls.push("card:see-more") };
      }
      globalThis.glossUi.showCard(anchor, suggestion, cardHandlers, { avoid: () => globalThis.glossPanel.widgetBounds() });
    },
    panel(model) {
      globalThis.glossPanel.setEnabled(true);
      globalThis.glossPanel.setField(field);
      globalThis.glossPanel.render({ tab: "checks", counts: {}, suggestions: [], dismissedSuggestions: [], dismissedAll: [],
        flags: [], todayWords: [], flagCount: 0, lastAction: null, checksNotice: "", ...model }, handlers);
    },
    badge() {
      return globalThis.glossPanel.widgetBounds();
    },
    reset() {
      globalThis.glossUi.hideCard();
      globalThis.glossUi.hideSentenceHighlight();
      globalThis.glossUi.setLines(field, []);
      globalThis.glossPanel.close(false);
      globalThis.glossPanel.setEnabled(false);
      field.style.width = "";
      calls.length = 0;
    },
  };
})();
`;

const FIXTURE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Suggestion shots</title>
<style>
html, body { margin: 0; background: #fff; }
#stage { padding: 24px; }
#field {
  position: relative; box-sizing: border-box; width: min(560px, 100%); min-height: 96px; padding: 10px 12px;
  border: 1px solid #c9ccd0; border-radius: 6px; background: #fff; color: #1f2328;
  font: 16px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; outline: none; white-space: pre-wrap;
}
#field.small { width: 160px; height: 64px; min-height: 0; font-size: 14px; display: flex; align-items: center; }
</style></head>
<body><div id="stage"><div id="field" contenteditable="true" aria-label="Message"></div></div></body></html>`;

async function bundleSharedApi(): Promise<string> {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: [path.join(ROOT, "extension/packaging/writing-api.ts")],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "chrome128",
    legalComments: "none",
  });
  return result.outputFiles[0].text;
}

function attr(node: CdpNode, name: string): string | undefined {
  const index = node.attributes?.indexOf(name) ?? -1;
  return index >= 0 ? node.attributes?.[index + 1] : undefined;
}

function descendants(node: CdpNode): CdpNode[] {
  return [...(node.children ?? []), ...(node.shadowRoots ?? [])].flatMap((child) => [child, ...descendants(child)]);
}

async function boxOf(cdp: CDPSession, backendNodeId: number): Promise<Box | null> {
  try {
    const { model } = (await cdp.send("DOM.getBoxModel", { backendNodeId })) as { model: { border: number[] } };
    const xs = model.border.filter((_, i) => i % 2 === 0);
    const ys = model.border.filter((_, i) => i % 2 === 1);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
  } catch {
    return null;
  }
}

// Boxes of the card, the window and the badge inside the closed shadow roots.
async function overlayBoxes(cdp: CDPSession): Promise<Box[]> {
  const { root } = (await cdp.send("DOM.getDocument", { depth: -1, pierce: true })) as { root: CdpNode };
  const hosts = descendants(root).filter((node) => node.nodeName === "GLOSS-UI" || node.nodeName === "GLOSS-WRITING-PANEL");
  const targets = hosts.flatMap((host) => descendants(host)).filter((node) => {
    const label = attr(node, "aria-label") ?? "";
    const classes = (attr(node, "class") ?? "").split(/\s+/u);
    if (attr(node, "role") === "dialog" && (label === "Writing suggestion" || label === "Writing suggestions")) return true;
    return classes.includes("widget") && attr(node, "hidden") === undefined;
  });
  const boxes: Box[] = [];
  for (const node of targets) {
    if (typeof node.backendNodeId !== "number") continue;
    const box = await boxOf(cdp, node.backendNodeId);
    if (box && box.width > 0 && box.height > 0) boxes.push(box);
  }
  return boxes;
}

async function axNodes(cdp: CDPSession): Promise<AxNode[]> {
  await cdp.send("Accessibility.enable");
  const { nodes } = (await cdp.send("Accessibility.getFullAXTree")) as { nodes: AxNode[] };
  return nodes.filter((node) => node.ignored !== true);
}

async function axCenter(cdp: CDPSession, role: string, matches: (name: string) => boolean): Promise<{ x: number; y: number }> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const node = (await axNodes(cdp)).find((entry) => entry.role?.value === role && matches(entry.name?.value ?? "")
      && typeof entry.backendDOMNodeId === "number");
    const box = node ? await boxOf(cdp, node.backendDOMNodeId as number) : null;
    if (box) return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    if (Date.now() > deadline) throw new Error(`No accessible ${role} found`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.waitForTimeout(120);
}

async function shoot(page: Page, cdp: CDPSession, name: string, viewport: number): Promise<string> {
  await settle(page);
  const field = await page.locator("#field").boundingBox();
  if (!field) throw new Error("The fixture field is not visible");
  const boxes = [field, ...(await overlayBoxes(cdp))];
  const pad = 20;
  const left = Math.max(0, Math.min(...boxes.map((box) => box.x)) - pad);
  const top = Math.max(0, Math.min(...boxes.map((box) => box.y)) - pad);
  const right = Math.min(viewport, Math.max(...boxes.map((box) => box.x + box.width)) + pad);
  const bottom = Math.max(...boxes.map((box) => box.y + box.height)) + pad;
  const file = path.join(SHOT_DIR, `${PREFIX}${name}.png`);
  await page.screenshot({ path: file, clip: { x: left, y: top, width: right - left, height: bottom - top } });
  return file;
}

async function openWindow(page: Page): Promise<void> {
  const badge = await page.evaluate(() => shots.badge());
  if (!badge) throw new Error("The badge is not on screen");
  await page.mouse.click((badge.left + badge.right) / 2, (badge.top + badge.bottom) / 2);
  await settle(page);
}

type Shots = {
  setText(text: string, width?: string): void;
  underline(marks: Array<{ text: string; kind: string; nth?: number }>): void;
  highlight(text: string): void;
  flash(texts: string[]): void;
  card(anchor: string, suggestion: Suggestion, kind?: string): void;
  panel(model: Record<string, unknown>): void;
  badge(): { left: number; top: number; right: number; bottom: number } | null;
  reset(): void;
  calls: string[];
};

// Steps run inside the page, where the helpers above are the global `shots`.
declare const shots: Shots;

async function run(page: Page, step: (arg: unknown) => void, arg: unknown): Promise<void> {
  await page.evaluate(step, arg);
}

const SAMPLE_MARKS = [
  { text: "go", kind: "correction" },
  { text: "buyed a", kind: "correction" },
  { text: "explain you", kind: "correction" },
  { text: "Their is", kind: "correction" },
  { text: "should of", kind: "correction" },
];

type Frame = { name: string; frame: string | null; phone?: boolean; draw: (page: Page, cdp: CDPSession) => Promise<void> };

const SPACING_DIFFS = [
  { name: "extra-space-inside", original: "Hello  world.", replacement: "Hello world.", anchor: "world.", marker: "DEL" },
  { name: "extra-space-at-end", original: "We are done.  ", replacement: "We are done. ", anchor: "done.", marker: "DEL" },
  { name: "space-after-comma", original: "Hello,world.", replacement: "Hello, world.", anchor: "world.", marker: "INS" },
];

const spacingFrames: Frame[] = SPACING_DIFFS.flatMap((example) => ["card", "panel"].map((surface) => ({
  name: `${example.name}-${surface}`, frame: null, phone: true,
  draw: async (page, cdp) => {
    await run(page, (arg) => {
      const { original, replacement, anchor, surface } = arg as typeof example & { surface: string };
      const start = original.indexOf("  ");
      const usesContext = start >= 0;
      const suggestion = {
        id: "spacing-fix", source: "local", category: "error",
        original: usesContext ? "  " : original,
        replacement: usesContext ? " " : replacement,
        contextBefore: usesContext ? original.slice(0, start) : "",
        contextAfter: usesContext ? original.slice(start + 2) : "",
      };
      shots.setText(original);
      shots.underline([{ text: usesContext ? "  " : original, kind: "correction" }]);
      if (surface === "card") shots.card(anchor, suggestion);
      else shots.panel({ compactItems: [{ id: suggestion.id, tab: "checks", group: false, suggestion }] });
    }, { ...example, surface });
    if (surface === "panel") await openWindow(page);
    await settle(page);
    const { root } = (await cdp.send("DOM.getDocument", { depth: -1, pierce: true })) as { root: CdpNode };
    const markers = descendants(root).filter((node) => attr(node, "data-diff-space") !== undefined);
    expect(markers.map((node) => node.nodeName)).toEqual([example.marker]);
    const box = await boxOf(cdp, markers[0].backendNodeId!);
    expect(box?.width).toBeGreaterThan(0);
  },
})));

const multiFixFrames: Frame[] = ["card", "panel"].map((surface) => ({
  name: `separate-highlights-after-accept-${surface}`, frame: null, phone: true,
  draw: async (page) => {
    await run(page, (arg) => {
      const text = "First. Look, an owl is watching the garden. Thnks!";
      shots.setText(text);
      shots.underline([{ text: "Thnks", kind: "correction" }]);
      if (arg === "panel") {
        const suggestion = { id: "next-fix", original: "Thnks", replacement: "Thanks", source: "local", category: "error" };
        shots.panel({
          compactItems: [{ id: suggestion.id, tab: "checks", group: false, suggestion }],
          lastAction: { kind: "fixed", count: 1 },
        });
      }
    }, surface);
    if (surface === "panel") await openWindow(page);
    await run(page, () => shots.flash(["an", "garden"]), null);
  },
}));

const rewriteFrames: Frame[] = ["card", "panel"].map((surface) => ({
  name: `whole-sentence-rewrite-${surface}`, frame: null, phone: true,
  draw: async (page) => {
    await run(page, (arg) => {
      const original = "The sky is interesting.";
      const replacement = "A story was fascinating!";
      const writing = Reflect.get(globalThis, "GlossWriting") as { diffSentenceWords: (a: string, b: string) => Part[] };
      const suggestion = {
        id: "whole-sentence-rewrite", sentenceGroup: true, source: "ai", category: "correction",
        original, sentenceOriginal: original, replacement, sentenceCorrected: replacement,
        sentenceParts: writing.diffSentenceWords(original, replacement),
      };
      shots.setText(original);
      shots.underline([{ text: original, kind: "correction" }]);
      if (arg === "card") shots.card("interesting", suggestion);
      else shots.panel({ compactItems: [{ id: suggestion.id, tab: "checks", group: true, suggestion }] });
    }, surface);
    if (surface === "panel") await openWindow(page);
  },
}));

const COUNTER_TEXT = `${SAMPLE} ${AI_SENTENCE} ${LEARN_SENTENCE}`;
const counterItems = () => [
  item(sentenceOne(COUNTER_TEXT)), item(sentenceTwo(COUNTER_TEXT)), item(sentenceThree(COUNTER_TEXT)),
  item(aiSuggestion(COUNTER_TEXT)), item(learningSuggestion(COUNTER_TEXT), "learning"),
];
const COUNTER_MARKS = [...SAMPLE_MARKS, { text: AI_ORIGINAL, kind: "ai" }, { text: "very tired", kind: "learning" }];

async function preparePendingIdentity(page: Page): Promise<void> {
  const text = "I typed alpha. A second sentence changed.";
  await run(page, (arg) => {
    const { value } = arg as { value: string };
    shots.setText(value);
    shots.underline([]);
    shots.panel({
      tab: "ai",
      counts: Reflect.get(globalThis, "GlossWriting").railIndicators([], 0, 0),
      compactItems: [],
      suggestions: [],
      dismissedSuggestions: [],
      dismissedAll: [],
      flags: [],
      flagCount: 0,
      todayWords: [],
      status: "Checking your account…",
      setup: null,
      empty: "",
    });
  }, { value: text });
  await openWindow(page);
}

const FRAMES: Frame[] = [
  ...spacingFrames,
  ...multiFixFrames,
  ...rewriteFrames,
  {
    name: "01-card-three-suggestions", frame: "M-01-card-three-suggestions", phone: true,
    draw: async (page) => {
      await run(page, (arg) => {
        const { text, marks, items, s1 } = arg as { text: string; marks: never[]; items: Item[]; s1: Suggestion };
        shots.setText(text);
        shots.underline(marks);
        shots.panel({ compactItems: items });
        shots.card("go", s1);
        shots.highlight(s1.original as string);
      }, { text: SAMPLE, marks: SAMPLE_MARKS, s1: sentenceOne(SAMPLE),
        items: [item(sentenceOne(SAMPLE)), item(sentenceTwo(SAMPLE)), item(sentenceThree(SAMPLE))] });
    },
  },
  {
    name: "punctuation-fragment-card", frame: null, phone: true,
    draw: async (page) => {
      await run(page, () => {
        const text = "Very interesting";
        const suggestion = {
          id: "punctuation-fragment", source: "ai", category: "error",
          start: 5, end: text.length, original: "interesting", replacement: "interesting.",
          contextBefore: "Very ",
        };
        shots.setText(text);
        shots.underline([{ text: "interesting", kind: "correction" }]);
        shots.card("interesting", suggestion);
      }, null);
    },
  },
  {
    name: "punctuation-fragment-panel", frame: null, phone: true,
    draw: async (page) => {
      await run(page, () => {
        const text = "Very interesting";
        const suggestion = {
          id: "punctuation-fragment", source: "ai", category: "error",
          start: 5, end: text.length, original: "interesting", replacement: "interesting.",
          contextBefore: "Very ",
        };
        shots.setText(text);
        shots.underline([{ text: "interesting", kind: "correction" }]);
        shots.panel({ tab: "checks", compactItems: [{ id: suggestion.id, tab: "checks", group: false, suggestion }] });
      }, null);
      await openWindow(page);
    },
  },
  {
    name: "sentence-diff-card", frame: null, phone: true,
    draw: async (page) => {
      await run(page, () => {
        const text = "She go to work. Very interesting";
        const original = "Very interesting";
        const corrected = "Very interesting.";
        const start = text.indexOf(original);
        const end = start + original.length;
        const writing = Reflect.get(globalThis, "GlossWriting") as { diffSentenceWords: (a: string, b: string) => Part[] };
        const suggestion = {
          id: `sentence:${start}:${end}`, sentenceGroup: true, source: "ai", category: "correction",
          start, end, sentenceStart: start, sentenceEnd: end,
          original, sentenceOriginal: original, replacement: corrected, sentenceCorrected: corrected,
          sentenceParts: writing.diffSentenceWords(original, corrected),
        };
        shots.setText(text);
        shots.underline([{ text: "interesting", kind: "correction" }]);
        shots.card("interesting", suggestion);
      }, null);
    },
  },
  {
    name: "sentence-diff-panel", frame: null, phone: true,
    draw: async (page) => {
      await run(page, () => {
        const text = "She go to work. Very interesting";
        const original = "Very interesting";
        const corrected = "Very interesting.";
        const start = text.indexOf(original);
        const end = start + original.length;
        const writing = Reflect.get(globalThis, "GlossWriting") as { diffSentenceWords: (a: string, b: string) => Part[] };
        const suggestion = {
          id: `sentence:${start}:${end}`, sentenceGroup: true, source: "ai", category: "correction",
          start, end, sentenceStart: start, sentenceEnd: end,
          original, sentenceOriginal: original, replacement: corrected, sentenceCorrected: corrected,
          sentenceParts: writing.diffSentenceWords(original, corrected),
        };
        shots.setText(text);
        shots.underline([{ text: "interesting", kind: "correction" }]);
        shots.panel({ tab: "checks", compactItems: [{ id: suggestion.id, tab: "checks", group: true, suggestion }] });
      }, null);
      await openWindow(page);
    },
  },
  {
    name: "rework1-whitespace-card", frame: null, phone: true,
    draw: async (page) => {
      await run(page, () => {
        const text = "Hello  world.";
        const original = text;
        const corrected = "Hello world.";
        const writing = Reflect.get(globalThis, "GlossWriting") as { diffSentenceWords: (a: string, b: string) => Part[] };
        const suggestion = {
          id: "rework1-whitespace", sentenceGroup: true, source: "ai", category: "correction",
          start: 0, end: original.length, sentenceStart: 0, sentenceEnd: original.length,
          original, sentenceOriginal: original, replacement: corrected, sentenceCorrected: corrected,
          sentenceParts: writing.diffSentenceWords(original, corrected),
        };
        shots.setText(text);
        shots.underline([{ text: "Hello  world.", kind: "correction" }]);
        shots.card("world.", suggestion);
      }, null);
    },
  },
  {
    name: "rework1-whitespace-panel", frame: null, phone: true,
    draw: async (page) => {
      await run(page, () => {
        const text = "Hello  world.";
        const original = text;
        const corrected = "Hello world.";
        const writing = Reflect.get(globalThis, "GlossWriting") as { diffSentenceWords: (a: string, b: string) => Part[] };
        const suggestion = {
          id: "rework1-whitespace", sentenceGroup: true, source: "ai", category: "correction",
          start: 0, end: original.length, sentenceStart: 0, sentenceEnd: original.length,
          original, sentenceOriginal: original, replacement: corrected, sentenceCorrected: corrected,
          sentenceParts: writing.diffSentenceWords(original, corrected),
        };
        shots.setText(text);
        shots.underline([{ text: "Hello  world.", kind: "correction" }]);
        shots.panel({ tab: "checks", compactItems: [{ id: suggestion.id, tab: "checks", group: true, suggestion }] });
      }, null);
      await openWindow(page);
    },
  },
  {
    name: "rework1-word-punctuation-card", frame: null, phone: true,
    draw: async (page) => {
      await run(page, () => {
        const text = "Very interesting.";
        const original = text;
        const corrected = "Very compelling!";
        const writing = Reflect.get(globalThis, "GlossWriting") as { diffSentenceWords: (a: string, b: string) => Part[] };
        const suggestion = {
          id: "rework1-word-punctuation", sentenceGroup: true, source: "ai", category: "correction",
          start: 0, end: original.length, sentenceStart: 0, sentenceEnd: original.length,
          original, sentenceOriginal: original, replacement: corrected, sentenceCorrected: corrected,
          sentenceParts: writing.diffSentenceWords(original, corrected),
        };
        shots.setText(text);
        shots.underline([{ text: "interesting", kind: "correction" }]);
        shots.card("interesting", suggestion);
      }, null);
    },
  },
  {
    name: "rework1-word-punctuation-panel", frame: null, phone: true,
    draw: async (page) => {
      await run(page, () => {
        const text = "Very interesting.";
        const original = text;
        const corrected = "Very compelling!";
        const writing = Reflect.get(globalThis, "GlossWriting") as { diffSentenceWords: (a: string, b: string) => Part[] };
        const suggestion = {
          id: "rework1-word-punctuation", sentenceGroup: true, source: "ai", category: "correction",
          start: 0, end: original.length, sentenceStart: 0, sentenceEnd: original.length,
          original, sentenceOriginal: original, replacement: corrected, sentenceCorrected: corrected,
          sentenceParts: writing.diffSentenceWords(original, corrected),
        };
        shots.setText(text);
        shots.underline([{ text: "interesting", kind: "correction" }]);
        shots.panel({ tab: "checks", compactItems: [{ id: suggestion.id, tab: "checks", group: true, suggestion }] });
      }, null);
      await openWindow(page);
    },
  },
  {
    name: "rework2-after-accept-card", frame: null, phone: true,
    draw: async (page) => {
      await run(page, () => {
        shots.setText("First. Very compelling. Thnks!");
        shots.underline([{ text: "Thnks", kind: "correction" }]);
        shots.flash(["compelling"]);
      }, null);
    },
  },
  {
    name: "rework2-after-accept-panel", frame: null, phone: true,
    draw: async (page) => {
      await run(page, () => {
        const text = "First. Very compelling. Thnks!";
        const start = text.indexOf("Thnks");
        const suggestion = {
          id: "ai-thnks", source: "ai", category: "error", start, end: start + "Thnks".length,
          original: "Thnks", replacement: "Thanks", contextBefore: "First. Very compelling. ", contextAfter: "!",
        };
        shots.setText(text);
        shots.underline([{ text: "Thnks", kind: "correction" }]);
        shots.panel({ tab: "ai", compactItems: [{ id: suggestion.id, tab: "ai", group: false, suggestion }],
          lastAction: { kind: "fixed", count: 1 } });
      }, null);
      await openWindow(page);
      await run(page, (texts) => shots.flash(texts as string[]), ["compelling"]);
    },
  },
  {
    name: "B1-accept-click-sentence", frame: "M-B1-accept-click-sentence",
    draw: async (page, cdp) => {
      await run(page, (arg) => {
        const { text, marks, items, s1 } = arg as { text: string; marks: never[]; items: Item[]; s1: Suggestion };
        shots.setText(text);
        shots.underline(marks);
        shots.panel({ compactItems: items });
        shots.card("go", s1);
        shots.highlight(s1.original as string);
      }, { text: SAMPLE, marks: SAMPLE_MARKS, s1: sentenceOne(SAMPLE),
        items: [item(sentenceOne(SAMPLE)), item(sentenceTwo(SAMPLE)), item(sentenceThree(SAMPLE))] });
      const block = await axCenter(cdp, "button", (name) => name.startsWith("Accept:"));
      await page.mouse.move(block.x, block.y);
      await page.waitForTimeout(250);
    },
  },
  {
    name: "B1-checking-fix", frame: null,
    draw: async (page) => {
      await run(page, (arg) => {
        const { text, marks, items, s1 } = arg as { text: string; marks: never[]; items: Item[]; s1: Suggestion };
        shots.setText(text);
        shots.underline(marks);
        shots.panel({ compactItems: items, scanning: true });
        shots.card("go", { ...s1, checking: true });
        shots.highlight(s1.original as string);
      }, { text: SAMPLE, marks: SAMPLE_MARKS, s1: sentenceOne(SAMPLE),
        items: [item(sentenceOne(SAMPLE)), item(sentenceTwo(SAMPLE)), item(sentenceThree(SAMPLE))] });
    },
  },
  {
    name: "02-window-three-suggestions", frame: "M-02-window-three-suggestions", phone: true,
    draw: async (page) => {
      await run(page, (arg) => {
        const { text, marks, items } = arg as { text: string; marks: never[]; items: Item[] };
        shots.setText(text);
        shots.underline(marks);
        shots.panel({ compactItems: items });
      }, { text: SAMPLE, marks: SAMPLE_MARKS,
        items: [item(sentenceOne(SAMPLE)), item(sentenceTwo(SAMPLE)), item(sentenceThree(SAMPLE))] });
      await openWindow(page);
    },
  },
  {
    name: "C1-one-at-a-time", frame: "M-C1-one-at-a-time", phone: true,
    draw: async (page, cdp) => {
      await run(page, (arg) => {
        const { text, marks, items } = arg as { text: string; marks: never[]; items: Item[] };
        shots.setText(text);
        shots.underline(marks);
        shots.panel({ compactItems: items });
      }, { text: SAMPLE, marks: SAMPLE_MARKS,
        items: [item(sentenceOne(SAMPLE)), item(sentenceTwo(SAMPLE)), item(sentenceThree(SAMPLE))] });
      await openWindow(page);
      const next = await axCenter(cdp, "button", (name) => name === "Next suggestion");
      await page.mouse.click(next.x, next.y);
    },
  },
  {
    name: "C2-show-more-list", frame: "M-C2-list-first-open", phone: true,
    draw: async (page, cdp) => {
      await run(page, (arg) => {
        const { text, marks, items } = arg as { text: string; marks: never[]; items: Item[] };
        shots.setText(text);
        shots.underline(marks);
        shots.panel({ compactItems: items });
      }, { text: SAMPLE, marks: SAMPLE_MARKS,
        items: [item(sentenceOne(SAMPLE)), item(sentenceTwo(SAMPLE)), item(sentenceThree(SAMPLE))] });
      await openWindow(page);
      const more = await axCenter(cdp, "button", (name) => name.startsWith("Show more"));
      await page.mouse.click(more.x, more.y);
    },
  },
  {
    name: "04-checking", frame: "M-04-checking",
    draw: async (page) => {
      const text = "She go to work yesterday. I want to explain you the situation.";
      await run(page, (arg) => {
        const { text: value, go } = arg as { text: string; go: Suggestion };
        shots.setText(value);
        shots.underline([{ text: "go", kind: "correction" }, { text: "I want to explain you the situation.", kind: "waiting" }]);
        shots.panel({ compactItems: [{ id: go.id, tab: "checks", group: false, suggestion: go }], scanning: true });
        shots.card("explain you", { id: "checking:2", checking: true, original: "I want to explain you the situation." }, "checking");
      }, { text, go: { id: "local:go", source: "local", category: "error", start: 4, end: 6, original: "go", replacement: "went", reason: "Verb tense." } });
    },
  },
  {
    name: "05-all-good", frame: "M-05-all-good", phone: true,
    draw: async (page) => {
      await run(page, () => {
        shots.setText("She went to work yesterday and bought an apple.");
        shots.panel({ compactItems: [] });
      }, null);
      await openWindow(page);
    },
  },
  {
    name: "privacy-pending-identity-compact", frame: null, phone: true,
    draw: preparePendingIdentity,
  },
  {
    name: "privacy-pending-identity-details", frame: null, phone: true,
    draw: async (page, cdp) => {
      await preparePendingIdentity(page);
      const more = await axCenter(cdp, "button", (name) => name === "Show more");
      await page.mouse.click(more.x, more.y);
    },
  },
  {
    name: "privacy-pending-badge-hover", frame: null, phone: true,
    draw: async (page, cdp) => {
      await preparePendingIdentity(page);
      const more = await axCenter(cdp, "button", (name) => name === "Show more");
      await page.mouse.click(more.x, more.y);
      const badge = await page.evaluate(() => shots.badge());
      if (!badge) throw new Error("The badge is not on screen");
      await page.mouse.move((badge.left + badge.right) / 2, (badge.top + badge.bottom) / 2);
    },
  },
  {
    name: "privacy-pending-daily-reminder", frame: null, phone: true,
    draw: async (page) => {
      await run(page, () => {
        shots.setText("A new paragraph starts here.");
        shots.panel({ compactItems: [], scanning: true, todayWords: [] });
      }, null);
    },
  },
  {
    name: "06-only-ai", frame: "M-06-only-ai", phone: true,
    draw: async (page) => {
      await run(page, (arg) => {
        const { text, ai } = arg as { text: string; ai: Suggestion };
        shots.setText(text);
        shots.underline([{ text: ai.original as string, kind: "ai" }]);
        shots.panel({ compactItems: [{ id: ai.id, tab: "ai", group: false, suggestion: ai }] });
      }, { text: AI_SENTENCE, ai: aiSuggestion(AI_SENTENCE) });
      await openWindow(page);
    },
  },
  {
    name: "07-learning-word", frame: "M-07-learning-word", phone: true,
    draw: async (page) => {
      await run(page, (arg) => {
        const { text, word } = arg as { text: string; word: Suggestion };
        shots.setText(text);
        shots.underline([{ text: "very tired", kind: "learning" }]);
        shots.panel({ compactItems: [{ id: word.id, tab: "learning", group: false, suggestion: word }] });
        shots.card("very tired", word, "learning");
      }, { text: LEARN_SENTENCE, word: learningSuggestion(LEARN_SENTENCE) });
    },
  },
  {
    name: "08-after-accept", frame: "M-08-after-accept", phone: true,
    draw: async (page) => {
      const text = `She went to work yesterday and bought an apple. ${S2} ${S3}`;
      await run(page, (arg) => {
        const { text: value, items } = arg as { text: string; items: Item[] };
        shots.setText(value);
        shots.underline([
          { text: "explain you", kind: "correction" }, { text: "Their is", kind: "correction" }, { text: "should of", kind: "correction" },
        ]);
        shots.panel({ compactItems: items, lastAction: { kind: "fixed", count: 1 } });
      }, { text, items: [item(sentenceTwo(text)), item(sentenceThree(text))] });
      await openWindow(page);
      await run(page, (texts) => shots.flash(texts as string[]), ["went", "bought an"]);
    },
  },
  {
    name: "09-after-dismiss", frame: "M-09-after-dismiss", phone: true,
    draw: async (page) => {
      await run(page, (arg) => {
        const { text, items } = arg as { text: string; items: Item[] };
        shots.setText(text);
        shots.underline([
          { text: "explain you", kind: "correction" }, { text: "Their is", kind: "correction" }, { text: "should of", kind: "correction" },
        ]);
        shots.panel({ compactItems: items, lastAction: { kind: "dismissed", count: 1 } });
      }, { text: SAMPLE, items: [item(sentenceTwo(SAMPLE)), item(sentenceThree(SAMPLE))] });
      await openWindow(page);
    },
  },
  {
    name: "10-same-window", frame: "M-10-same-in-both", phone: true,
    draw: async (page) => {
      await run(page, (arg) => {
        const { text, items } = arg as { text: string; items: Item[] };
        shots.setText(text);
        shots.underline([{ text: "explain you", kind: "correction" }]);
        shots.panel({ compactItems: items });
      }, { text: S2, items: [item(sentenceTwo(S2))] });
      await openWindow(page);
    },
  },
  {
    name: "A4-counters-correction-current", frame: "M-A4-stream-with-kind-counters", phone: true,
    draw: async (page) => {
      await run(page, (arg) => {
        const { text, marks, items } = arg as { text: string; marks: never[]; items: Item[] };
        shots.setText(text);
        shots.underline(marks);
        shots.panel({ compactItems: items });
      }, { text: COUNTER_TEXT, marks: COUNTER_MARKS, items: counterItems() });
      await openWindow(page);
    },
  },
  {
    name: "A4-counters-ai-current", frame: "M-A4-stream-with-kind-counters", phone: true,
    draw: async (page, cdp) => {
      await run(page, (arg) => {
        const { text, marks, items } = arg as { text: string; marks: never[]; items: Item[] };
        shots.setText(text);
        shots.underline(marks);
        shots.panel({ compactItems: items });
      }, { text: COUNTER_TEXT, marks: COUNTER_MARKS, items: counterItems() });
      await openWindow(page);
      const sparkle = await axCenter(cdp, "button", (name) => name === "1 AI suggestion");
      await page.mouse.click(sparkle.x, sparkle.y);
    },
  },
  {
    name: "A4-counters-word-current", frame: "M-A4-stream-with-kind-counters", phone: true,
    draw: async (page, cdp) => {
      await run(page, (arg) => {
        const { text, marks, items } = arg as { text: string; marks: never[]; items: Item[] };
        shots.setText(text);
        shots.underline(marks);
        shots.panel({ compactItems: items });
      }, { text: COUNTER_TEXT, marks: COUNTER_MARKS, items: counterItems() });
      await openWindow(page);
      const book = await axCenter(cdp, "button", (name) => name === "1 word to learn");
      await page.mouse.click(book.x, book.y);
    },
  },
  {
    name: "A4-only-corrections", frame: "M-A4-stream-with-kind-counters", phone: true,
    draw: async (page) => {
      await run(page, (arg) => {
        const { text, marks, items } = arg as { text: string; marks: never[]; items: Item[] };
        shots.setText(text);
        shots.underline(marks);
        shots.panel({ compactItems: items });
      }, { text: SAMPLE, marks: SAMPLE_MARKS,
        items: [item(sentenceOne(SAMPLE)), item(sentenceTwo(SAMPLE)), item(sentenceThree(SAMPLE))] });
      await openWindow(page);
    },
  },
  {
    name: "provider-pause-no-fallback", frame: null, phone: true,
    draw: async (page, cdp) => {
      await run(page, () => {
        const writing = Reflect.get(globalThis, "GlossWriting") as {
          providerPauseNoticeMessage(retryAt: number, now: number, fallbackConfigured: boolean): string | null;
        };
        const now = Date.now();
        const status = writing.providerPauseNoticeMessage(now + 60 * 60 * 1000, now, false);
        shots.setText("The meeting was moved to a later time.");
        shots.panel({ tab: "ai", status, statusAction: "Set a fallback" });
      }, undefined);
      await openWindow(page);
      const showMore = await axCenter(cdp, "button", (name) => name === "Show more");
      await page.mouse.click(showMore.x, showMore.y);
    },
  },
  {
    name: "provider-fallback-served", frame: null, phone: true,
    draw: async (page) => {
      const suggestion = aiSuggestion(AI_SENTENCE);
      await run(page, (arg) => {
        const { sentence, original, item: cardItem } = arg as { sentence: string; original: string; item: Item };
        shots.setText(sentence);
        shots.underline([{ text: original, kind: "ai" }]);
        shots.panel({ tab: "ai", compactItems: [cardItem] });
        shots.card(original, cardItem.suggestion);
      }, { sentence: AI_SENTENCE, original: AI_ORIGINAL, item: item(suggestion) });
      await openWindow(page);
    },
  },
];

// Frame 3: the three badge faces on a small field, shot one by one.
const BADGES = [
  { name: "03-badge-count", model: () => ({ compactItems: [item(sentenceOne(SAMPLE)), item(sentenceTwo(SAMPLE)), item(sentenceThree(SAMPLE))] }) },
  { name: "03-badge-nothing-to-fix", model: () => ({ compactItems: [] }) },
  { name: "03-badge-checking", model: () => ({ compactItems: [], scanning: true }) },
];

async function pagePair(context: BrowserContext, files: Array<{ label: string; file: string }>, out: string): Promise<void> {
  const page = await context.newPage();
  try {
    const images = await Promise.all(files.map(async ({ label, file }) => ({
      label,
      src: `data:image/png;base64,${(await readFile(file)).toString("base64")}`,
    })));
    await page.setViewportSize({ width: 2400, height: 800 });
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
      body { margin: 0; padding: 16px; background: #f3f4f2; font: 600 13px/1.4 system-ui, sans-serif; color: #203139; }
      .row { display: inline-flex; gap: 24px; align-items: flex-start; }
      figure { margin: 0; } figcaption { margin: 0 0 6px; }
      img { display: block; background: #fff; border: 1px solid #e2e4e1; border-radius: 8px; }
    </style></head><body><div class="row">${images.map((image) => `<figure><figcaption>${image.label}</figcaption><img src="${image.src}"></figure>`).join("")}</div></body></html>`);
    await page.evaluate(() => Promise.all([...document.images].map((img) => img.decode().then(() => {
      img.style.width = `${img.naturalWidth / 2}px`;
    }))));
    const row = page.locator(".row");
    await row.screenshot({ path: out });
  } finally {
    await page.close();
  }
}

test.describe("suggestion UI shots from the extension content scripts", () => {
  test.skip(!SHOT_DIR, "Set GLOSS_UI_SHOTS_DIR to write the shots.");
  test.setTimeout(240_000);

  test("draws every approved state on desktop and phone widths", async () => {
    await mkdir(SHOT_DIR, { recursive: true });
    const sharedApi = await bundleSharedApi();
    const uiScript = await readFile(path.join(ROOT, "extension/content/ui.js"), "utf8");
    const panelScript = await readFile(path.join(ROOT, "extension/content/panel.js"), "utf8");
    const profile = await mkdtemp(path.join(tmpdir(), "gloss-ui-shots-"));
    let context: BrowserContext | null = null;
    const pairs: Array<{ product: string; frame: string | null; phone: boolean }> = [];
    const selectedFrames = ONLY.length ? FRAMES.filter((frame) => ONLY.includes(frame.name)) : FRAMES;
    if (selectedFrames.length !== ONLY.length && ONLY.length) throw new Error("An unknown screenshot state was requested");
    try {
      for (const viewport of [{ label: "", width: 1440, height: 900 }, { label: "-phone", width: 390, height: 844 }]) {
        context = await chromium.launchPersistentContext(profile, {
          headless: true,
          viewport: { width: viewport.width, height: viewport.height },
          deviceScaleFactor: 2,
          colorScheme: "light",
        });
        const requests: string[] = [];
        await context.route(/^https?:/u, (route) => {
          requests.push(route.request().url());
          return route.abort();
        });
        const page = context.pages()[0] ?? await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("console", (message) => {
          if (message.type() === "error") errors.push(message.text());
        });
        const cdp = await context.newCDPSession(page);
        const phone = viewport.label === "-phone";
        const prepare = async () => {
          await page.setContent(FIXTURE);
          await page.addScriptTag({ content: sharedApi });
          await page.addScriptTag({ content: uiScript });
          await page.addScriptTag({ content: panelScript });
          await page.addScriptTag({ content: PAGE_HELPERS });
        };
        for (const frame of selectedFrames) {
          if (phone && !frame.phone) continue;
          await prepare();
          await frame.draw(page, cdp);
          const file = await shoot(page, cdp, `${frame.name}${viewport.label}`, viewport.width);
          pairs.push({ product: file, frame: frame.frame ? `${frame.frame}${viewport.label}` : null, phone });
        }
        if (!phone && !ONLY.length) {
          const badgeFiles: Array<{ label: string; file: string }> = [];
          for (const [index, badge] of BADGES.entries()) {
            await prepare();
            await page.locator("#field").evaluate((node) => node.classList.add("small"));
            await run(page, (arg) => {
              shots.setText("Hello there");
              shots.panel(arg as Record<string, unknown>);
            }, badge.model());
            const file = await shoot(page, cdp, badge.name, viewport.width);
            badgeFiles.push({ label: ["3 suggestions", "nothing to fix", "checking"][index], file });
          }
          const row = path.join(SHOT_DIR, `${PREFIX}03-badge-states.png`);
          await pagePair(context, badgeFiles, row);
          pairs.push({ product: row, frame: "M-03-badge-states", phone: false });
        }
        expect(errors, "page errors").toEqual([]);
        expect(requests, "network requests").toEqual([]);
        await context.close();
        context = null;
      }
      if (FRAMES_DIR) {
        // Each shot beside the approved frame of the same state.
        await (async () => {
          context = await chromium.launchPersistentContext(profile, { headless: true, deviceScaleFactor: 2 });
          for (const pair of pairs) {
            if (!pair.frame) continue;
            const frameFile = path.join(FRAMES_DIR, `${pair.frame}.png`);
            if (!existsSync(frameFile)) continue;
            const name = path.basename(pair.product, ".png").slice(PREFIX.length);
            await pagePair(context, [
              { label: "Approved frame", file: frameFile },
              { label: "Extension", file: pair.product },
            ], path.join(SHOT_DIR, `${PREFIX}pair-${name}.png`));
          }
        })();
      }
      await writeFile(path.join(SHOT_DIR, `${PREFIX}index.txt`), `${pairs.map((pair) => `${path.basename(pair.product)}\t${pair.frame ?? "-"}`).join("\n")}\n`);
    } finally {
      await (context as BrowserContext | null)?.close().catch(() => undefined);
      await rm(profile, { recursive: true, force: true });
    }
  });
});
