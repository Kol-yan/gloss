// Native fields keep underlines on the flagged letters.
//
// Independent geometry oracle (not a copy of the extension mirror): for
// plain <input>/<textarea> the test opens a CDP session with DOM.getDocument
// pierce:true, descends into the field's shadowRoots to the actual UA text
// node, resolves that text node's backendNodeId and runs a DOM Range
// getClientRects with the text node as `this` via Runtime.callFunctionOn.
// JS in the page can never reach that node (closed UA root), so the whole
// traversal stays in CDP. For contenteditable the oracle uses an ordinary
// DOM Range over the text node. Both read the browser's own layout of the
// real field, including padding, borders, text-indent, letter-spacing, the
// web font, scroll offsets and text alignment. Extension underline boxes
// (.gs-line, see extension/content/ui.js) come from the same CDP tree and
// must match the oracle glyph range left and right within 1 CSS px at 100%
// and 125% real browser zoom.
//
// Only the focused field draws underlines, so each field is focused,
// measured and released in turn. Scroll positions keep the flagged word
// partially visible and clipped to the real field box.

import { expect as baseExpect, test, type CDPSession } from "@playwright/test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { startHarness, type Harness } from "./harness";
import { HANG_MS, nextFrame, withinFrames } from "./settling";
import { buildNativeFieldOffsetsFixture } from "./native-field-offsets-fixture";

type Rect = { x: number; y: number; width: number; height: number };
type CdpNode = {
  nodeName?: string;
  nodeValue?: string;
  backendNodeId?: number;
  attributes?: string[];
  children?: CdpNode[];
  shadowRoots?: CdpNode[];
};
type Scope = "input" | "textarea" | "rich" | "short";

// A poll ends when its condition holds; the limit only stops a hang.
const expect = baseExpect.configure({ timeout: HANG_MS });

const TARGET = "Thnks";
const VIEWPORTS = [
  { name: "desktop", size: { width: 1100, height: 850 } },
  { name: "phone", size: { width: 390, height: 844 } },
] as const;
const TOLERANCE_PX = 1;
const SHOTS_DIR = process.env.GLOSS_E_SHOTS_DIR?.trim() ?? "";
const runFile = promisify(execFile);

let packageParent = "";
let packageDirectory = "";
let harness: Harness | null = null;
let fixtureHtml = "";

const FIELDS: Array<{ selector: string; scope: Scope; kind: "native" | "rich" }> = [
  { selector: "#board-input", scope: "input", kind: "native" },
  { selector: "#board-input-center", scope: "input", kind: "native" },
  { selector: "#board-input-right", scope: "input", kind: "native" },
  { selector: "#board-area", scope: "textarea", kind: "native" },
  { selector: "#board-rich", scope: "rich", kind: "rich" },
  { selector: "#short-left", scope: "short", kind: "native" },
  { selector: "#short-center", scope: "short", kind: "native" },
  { selector: "#short-right", scope: "short", kind: "native" },
  { selector: "#short-indent", scope: "short", kind: "native" },
  { selector: "#short-trail", scope: "short", kind: "native" },
  { selector: "#short-upper", scope: "short", kind: "native" },
  { selector: "#short-caps", scope: "short", kind: "native" },
  { selector: "#short-csszoom", scope: "short", kind: "native" },
  { selector: "#norm-nfc", scope: "short", kind: "native" },
  { selector: "#norm-nfd", scope: "short", kind: "native" },
];

test.describe.configure({ timeout: 600_000 });

test.beforeAll(async () => {
  const font = await readFile(path.resolve("public/fonts/brygada-1918.woff2"));
  const dataUrl = `data:font/woff2;base64,${font.toString("base64")}`;
  fixtureHtml = buildNativeFieldOffsetsFixture(dataUrl);
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-native-offsets-package-"));
  packageDirectory = path.join(packageParent, "extension");
  await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "",
      NODE_ENV: "test",
      GLOSS_EXTENSION_PACKAGE_OUT: packageDirectory,
    },
  });
  const manifestPath = path.join(packageDirectory, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { permissions: string[] };
  manifest.permissions = [...new Set([...manifest.permissions, "tabs"])];
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
});

test.beforeEach(async () => {
  harness = await startHarness({
    checkerReady: true,
    extensionPath: packageDirectory,
    fixtureHtml,
    viewport: { ...VIEWPORTS[0].size },
  });
  await harness.page.goto(harness.fixtureOrigin, { waitUntil: "domcontentloaded" });
  await harness.page.evaluate(() => document.fonts.ready.then(() => undefined));
});

test.afterEach(async () => {
  await harness?.close();
  harness = null;
});

test.afterAll(async () => {
  if (packageParent) await rm(packageParent, { recursive: true, force: true });
});

function activeHarness(): Harness {
  if (!harness) throw new Error("The native offsets harness is not running");
  return harness;
}

async function settle(): Promise<void> {
  const page = activeHarness().page;
  await nextFrame(page);
  await nextFrame(page);
}

function descendants(node: CdpNode): CdpNode[] {
  return [...(node.children ?? []), ...(node.shadowRoots ?? [])]
    .flatMap((child) => [child, ...descendants(child)]);
}

function findById(root: CdpNode, id: string): CdpNode | null {
  return descendants(root).find((node) => {
    const attrs = node.attributes ?? [];
    const index = attrs.indexOf("id");
    return index >= 0 && attrs[index + 1] === id;
  }) ?? null;
}

// Oracle rects for the target word from the browser's own layout of the real
// field, in viewport CSS px. Native fields: traverse the CDP tree into the
// field's shadowRoots, resolve the actual text node and range over it.
async function oracleTargetRects(cdp: CDPSession, selector: string, kind: "native" | "rich"): Promise<Rect[]> {
  if (kind === "rich") {
    return activeHarness().page.evaluate(({ fieldSelector, needle }) => {
      const field = document.querySelector(fieldSelector);
      if (!field) return [];
      const out: Rect[] = [];
      const walker = document.createTreeWalker(field, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.nodeValue ?? "";
        const at = text.indexOf(needle);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        for (const rect of range.getClientRects()) {
          out.push({ x: rect.left, y: rect.top, width: rect.width, height: rect.height });
        }
      }
      return out;
    }, { fieldSelector: selector, needle: TARGET });
  }
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpNode };
  const field = findById(root, selector.slice(1));
  if (!field) throw new Error(`The oracle cannot find ${selector} in the CDP tree`);
  const shadowScope = [...(field.shadowRoots ?? []), ...descendants(field)];
  const textNodes = shadowScope.flatMap((node) => [node, ...descendants(node)])
    .filter((node) => node.nodeName === "#text" && node.backendNodeId);
  const rects: Rect[] = [];
  for (const text of textNodes) {
    const resolved = await cdp.send("DOM.resolveNode", { backendNodeId: text.backendNodeId }) as {
      object?: { objectId?: string };
    };
    const objectId = resolved.object?.objectId;
    if (!objectId) continue;
    try {
      const result = await cdp.send("Runtime.callFunctionOn", {
        objectId,
        // `this` is the UA shadow text node itself: the only handle JS has.
        functionDeclaration: `function () {
          const needle = ${JSON.stringify(TARGET)};
          const value = this.nodeValue ?? "";
          const at = value.indexOf(needle);
          if (at < 0) return [];
          const range = document.createRange();
          range.setStart(this, at);
          range.setEnd(this, at + needle.length);
          return Array.from(range.getClientRects(), (r) => ({ x: r.left, y: r.top, width: r.width, height: r.height }));
        }`,
        returnByValue: true,
      }) as { result?: { value?: Rect[] } };
      rects.push(...(result.result?.value ?? []));
    } finally {
      await cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
    }
  }
  return dedupe(rects);
}

async function ensureTargetVisible(
  cdp: CDPSession,
  selector: string,
  kind: "native" | "rich",
  fieldBox: Rect,
  clipBox?: Rect,
): Promise<Rect[]> {
  const page = activeHarness().page;
  const clip = clipBox ?? fieldBox;
  let oracle = await oracleTargetRects(cdp, selector, kind);
  for (let step = 0; step < 5 && oracle.length > 0; step += 1) {
    const word = oracle[0];
    const overflowRight = word.x + word.width - (clip.x + clip.width);
    const overflowLeft = clip.x - word.x;
    if (overflowRight <= 0 && overflowLeft <= 0) break;
    const delta = overflowRight > 0 ? overflowRight + 8 : overflowLeft - 8;
    await page.locator(selector).evaluate((node, dx) => {
      if (node instanceof HTMLInputElement) node.scrollLeft += dx;
      else node.scrollBy(dx, 0);
    }, delta);
    await settle();
    oracle = await oracleTargetRects(cdp, selector, kind);
  }
  return oracle;
}

function dedupe(rects: Rect[]): Rect[] {
  // The UA shadow tree repeats the same text node; identical rects collapse.
  const seen = new Set<string>();
  return rects.filter((rect) => {
    const key = [rect.x, rect.y, rect.width, rect.height].map((n) => n.toFixed(3)).join(",");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function underlineRects(cdp: CDPSession): Promise<Rect[]> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpNode };
  const lines = descendants(root).filter((node) => {
    const attrs = node.attributes ?? [];
    const index = attrs.indexOf("class");
    const classes = index >= 0 ? attrs[index + 1]?.split(/\s+/u) ?? [] : [];
    // A pending sentence marker spans the whole sentence and may overlap the
    // target word while a fresh fixture response is still running. Compare
    // geometry only after the resolved suggestion underline appears.
    return node.backendNodeId && classes.includes("gs-line") && !classes.includes("is-waiting");
  });
  const boxes: Rect[] = [];
  for (const node of lines) {
    const resolved = await cdp.send("DOM.resolveNode", { backendNodeId: node.backendNodeId }) as {
      object?: { objectId?: string };
    };
    const objectId = resolved.object?.objectId;
    if (!objectId) continue;
    try {
      const result = await cdp.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: "function () { const r = this.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }",
        returnByValue: true,
      }) as { result?: { value?: Rect } };
      if (result.result?.value) boxes.push(result.result.value);
    } finally {
      await cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
    }
  }
  return boxes;
}

async function setBrowserZoom(instance: Harness, factor: 1 | 1.25, viewportWidth: number): Promise<void> {
  const page = instance.page;
  await page.bringToFront();
  await instance.worker.evaluate(async (zoom) => {
    const api = (globalThis as typeof globalThis & {
      chrome: {
        tabs: {
          query(query: { active: boolean }): Promise<Array<{ id?: number }>>;
          setZoom(tabId: number, zoom: number): Promise<void>;
        };
      };
    }).chrome;
    const [tab] = await api.tabs.query({ active: true });
    if (!Number.isInteger(tab?.id)) throw new Error("The active fixture tab is unavailable");
    await api.tabs.setZoom(tab.id as number, zoom);
  }, factor);
  await expect.poll(() => page.evaluate((width) => width / window.innerWidth, viewportWidth))
    .toBeCloseTo(factor, 1);
}

// The checker has underlined something in the field. Then the page has its
// frames to draw a line on the edges of `word`; the caller asserts on them.
async function waitForUnderline(cdp: CDPSession, fieldBox: Rect, word: Rect): Promise<Rect[]> {
  const read = async () => (await underlineRects(cdp)).filter((line) =>
    line.x + line.width > fieldBox.x && line.x < fieldBox.x + fieldBox.width
    && line.y >= fieldBox.y - 2 && line.y <= fieldBox.y + fieldBox.height + 2);
  await expect.poll(async () => (await read()).length).toBeGreaterThan(0);
  return withinFrames(activeHarness().page, read, (lines) => lines.some((line) =>
    Math.abs(line.x - word.x) <= TOLERANCE_PX && Math.abs((line.x + line.width) - (word.x + word.width)) <= TOLERANCE_PX));
}

for (const viewport of VIEWPORTS) {
for (const zoom of [1, 1.25] as const) {
  test(`X- native fields keep underlines on the flagged letters (${viewport.name}, ${zoom * 100}% zoom)`, async () => {
    const previous = activeHarness();
    await previous.close();
    harness = null;
    const instance = await startHarness({
      checkerReady: true,
      extensionPath: packageDirectory,
      fixtureHtml,
      viewport: { ...viewport.size },
    });
    harness = instance;
    const page = instance.page;
    await page.goto(instance.fixtureOrigin, { waitUntil: "domcontentloaded" });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const cdp = await instance.context.newCDPSession(page);
    try {
      await setBrowserZoom(instance, zoom, viewport.size.width);
      for (const field of FIELDS) {
        await page.locator(field.selector).scrollIntoViewIfNeeded();
        await page.locator(field.selector).focus();
        if (field.kind === "native") {
          // Keep the flagged word visible: caret just before it scrolls the
          // input, a small scroll keeps it inside textareas on narrow screens.
          await page.locator(field.selector).evaluate((node, needle) => {
            if (node instanceof HTMLInputElement) {
              // Caret at the end of the flagged word: the browser scrolls the
              // caret (and the word) into view on any viewport width.
              const at = node.value.indexOf(needle) + needle.length;
              node.setSelectionRange(at, at);
            } else {
              node.scrollTop = 8;
              node.dispatchEvent(new Event("scroll", { bubbles: true }));
            }
          }, TARGET);
        }
        await settle();
        const fieldBox = await page.locator(field.selector).boundingBox();
        if (!fieldBox) throw new Error(`The field ${field.selector} is not visible`);
        const isSingleLineInput = await page.locator(field.selector).evaluate((node) => node instanceof HTMLInputElement);
        const textClip = field.kind === "native" && isSingleLineInput
          ? (await trueNativeTextClip(cdp, field.selector)).clip : undefined;
        const oracle = await ensureTargetVisible(cdp, field.selector, field.kind, fieldBox, textClip);
        expect(oracle.length, `${field.selector}: the shadow-DOM oracle must find ${TARGET}`).toBeGreaterThan(0);
        const lines = await waitForUnderline(cdp, fieldBox, oracle[0]);
        // The checker may flag other words (e.g. accented tokens); the
        // assertion targets the line over the known word: the line with the
        // largest overlap must sit on its glyph edges.
        const word = oracle[0];
        const ranked = lines.map((line) => {
          const overlap = Math.max(0, Math.min(line.x + line.width, word.x + word.width) - Math.max(line.x, word.x));
          const edgeError = Math.abs(line.x - word.x)
            + Math.abs((line.x + line.width) - (word.x + word.width));
          return { line, overlap, score: overlap - edgeError };
        }).sort((a, b) => b.score - a.score);
        const best = ranked[0];
        const scrollState = await page.locator(field.selector).evaluate((node) => ({
          scrollLeft: (node as HTMLInputElement).scrollLeft ?? (node as HTMLElement).scrollTop ?? 0,
          scrollWidth: (node as HTMLElement).scrollWidth ?? 0,
          clientWidth: (node as HTMLElement).clientWidth ?? 0,
        }));
        console.log(`[native-offsets] ${JSON.stringify({ viewport: viewport.name, zoom, field: field.selector, oracle, lines, scrollState })}`);
        expect(best.overlap, `${field.selector} (${viewport.name}, ${zoom * 100}%): an underline must cover ${TARGET}`).toBeGreaterThan(0);
        expect(Math.abs(best.line.x - word.x), `${field.selector} (${viewport.name}, ${zoom * 100}%): underline left must match the glyph range`).toBeLessThanOrEqual(TOLERANCE_PX);
        expect(Math.abs((best.line.x + best.line.width) - (word.x + word.width)), `${field.selector} (${viewport.name}, ${zoom * 100}%): underline right must match the glyph range`).toBeLessThanOrEqual(TOLERANCE_PX);
        if (SHOTS_DIR) {
          await mkdir(SHOTS_DIR, { recursive: true });
          const box = await page.locator(field.selector).boundingBox();
          if (box) {
            const shotClip = (r: Rect): { x: number; y: number; width: number; height: number } => ({
              x: Math.max(0, r.x - 22),
              y: Math.max(0, r.y - 22),
              width: r.width + 44,
              height: r.height + 44,
            });
            await page.screenshot({
              path: path.join(SHOTS_DIR, `X-native-field-offsets-${field.selector.slice(1)}-${viewport.name}-${String(zoom * 100)}.png`),
              clip: shotClip(box),
            });
          }
        }
        await page.mouse.move(8, 8);
      }
    } finally {
      await setBrowserZoom(instance, 1, viewport.size.width);
      await cdp.detach().catch(() => undefined);
      await instance.close();
      harness = null;
    }
  });
}
}

async function trueNativeTextClip(cdp: CDPSession, selector: string): Promise<{ clip: Rect; log: unknown }> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpNode };
  const field = findById(root, selector.slice(1));
  if (!field?.backendNodeId) throw new Error(`No CDP node for ${selector}`);
  const model = await cdp.send("DOM.getBoxModel", { backendNodeId: field.backendNodeId }) as {
    model?: { content?: number[]; padding?: number[]; border?: number[] };
  };
  const quad = (q: number[] | undefined): Rect | null => {
    if (!q || q.length < 8) return null;
    const xs = [q[0], q[2], q[4], q[6]];
    const ys = [q[1], q[3], q[5], q[7]];
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
  };
  // The UA paints input text inside the content box, not the padding box:
  // scrolled glyphs disappear under the padding edge. Prefer the content
  // quad; fall back to the UA inner editor node inside the field shadow root.
  let clip = quad(model.model?.content);
  let via = "content-quad";
  if (!clip) {
    const inner = [...(field.shadowRoots ?? []), ...descendants(field)]
      .find((node) => node.nodeName === "DIV" && node.backendNodeId);
    if (!inner?.backendNodeId) throw new Error(`No text clip for ${selector}`);
    const innerModel = await cdp.send("DOM.getBoxModel", { backendNodeId: inner.backendNodeId }) as {
      model?: { content?: number[]; border?: number[] };
    };
    clip = quad(innerModel.model?.content) ?? quad(innerModel.model?.border);
    via = "inner-editor";
  }
  if (!clip) throw new Error(`No text clip for ${selector}`);
  const resolved = await cdp.send("DOM.resolveNode", { backendNodeId: field.backendNodeId }) as {
    object?: { objectId?: string };
  };
  const objectId = resolved.object?.objectId;
  let ancestors: unknown = null;
  if (objectId) {
    try {
      const result = await cdp.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function () {
          const out = [];
          for (let el = this.parentElement; el; el = el.parentElement) {
            const style = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            out.push({ overflowX: style.overflowX, overflowY: style.overflowY,
              x: r.x, y: r.y, width: r.width, height: r.height });
          }
          return out;
        }`,
        returnByValue: true,
      }) as { result?: { value?: unknown } };
      ancestors = result.result?.value ?? null;
    } finally {
      await cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
    }
  }
  return { clip, log: { via, content: quad(model.model?.content), padding: quad(model.model?.padding), border: quad(model.model?.border), ancestors } };
}

function intersect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

for (const viewport of VIEWPORTS) {
for (const zoom of [1, 1.25] as const) {
test(`X- paint clip: scrolled input underlines stop at the text viewport (${viewport.name}, ${zoom * 100}%)`, async () => {
  const previous = activeHarness();
  await previous.close();
  harness = null;
  const instance = await startHarness({
    checkerReady: true,
    extensionPath: packageDirectory,
    fixtureHtml,
    viewport: { ...viewport.size },
  });
  harness = instance;
  const page = instance.page;
  await page.goto(instance.fixtureOrigin, { waitUntil: "domcontentloaded" });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const cdp = await instance.context.newCDPSession(page);
  try {
    await setBrowserZoom(instance, zoom, viewport.size.width);
    const selector = "#board-input";
    await page.locator(selector).scrollIntoViewIfNeeded();
    await page.locator(selector).focus();
    // Lengthen the line so the word overflows the content box on wide
    // viewports too: both clip sides must actually execute, never skip.
    // A real fill (with input events) keeps the controller snapshot fresh.
    const before = await page.locator(selector).inputValue();
    await page.locator(selector).fill(`More writing before. ${before}`);
    await settle();
    const fieldBox = await page.locator(selector).boundingBox();
    if (!fieldBox) throw new Error(`The field ${selector} is not visible`);
    const { clip: paint, log: paintLog } = await trueNativeTextClip(cdp, selector);
    console.log(`[native-offsets] ${JSON.stringify({ viewport: viewport.name, zoom, paintClip: { selector, fieldBox, paint, boxes: paintLog } })}`);
    // The native text viewport is the content box, strictly inside the border box.
    expect(paint.x, "paint clip starts inside the border").toBeGreaterThan(fieldBox.x + 1);
    expect(paint.x + paint.width, "paint clip ends inside the border").toBeLessThan(fieldBox.x + fieldBox.width - 1);

    for (const [side, visiblePx] of [["left", 20], ["left", 3], ["right", 20], ["right", 3]] as const) {
      // Scroll so only `visiblePx` of the word stays visible on the given side.
      await page.locator(selector).evaluate((node) => {
        (node as HTMLInputElement).scrollLeft = 0;
      });
      await settle();
      const full = (await oracleTargetRects(cdp, selector, "native"))[0];
      const shift = side === "left"
        ? (full.x + full.width - visiblePx) - paint.x
        : full.x - (paint.x + paint.width - visiblePx);
      if (shift <= 0) throw new Error(`Test setup cannot hide the word on the ${side} side (${visiblePx}px case)`);
      await page.locator(selector).evaluate((node, dx) => {
        (node as HTMLInputElement).scrollLeft += dx;
      }, shift);
      await settle();
      const scrolledBox = await page.locator(selector).boundingBox();
      if (!scrolledBox) throw new Error(`The field ${selector} is not visible`);
      const raw = (await oracleTargetRects(cdp, selector, "native"))[0];
      const visible = intersect(raw, paint);
      expect(visible, "part of the word must stay visible").not.toBeNull();
      console.log(`[native-offsets] ${JSON.stringify({ viewport: viewport.name, zoom, paintClipCase: { side, visiblePx, raw, visible } })}`);
      expect(Math.abs(visible!.width - visiblePx), "test setup must leave the planned fragment").toBeLessThanOrEqual(2);
      const lineList = await waitForUnderline(cdp, scrolledBox, visible!);
      const word = raw;
      const ranked = lineList.map((line) => {
        const overlap = Math.max(0, Math.min(line.x + line.width, word.x + word.width) - Math.max(line.x, word.x));
        const edgeError = Math.abs(line.x - word.x) + Math.abs((line.x + line.width) - (word.x + word.width));
        return { line, overlap, score: overlap - edgeError };
      }).sort((a, b) => b.score - a.score);
      const best = ranked[0].line;
      console.log(`[native-offsets] ${JSON.stringify({ viewport: viewport.name, zoom, paintClipCase: { side, visiblePx, best } })}`);
      expect(Math.abs(best.x - visible!.x), `left edge must match the visible text (${side} ${visiblePx}px)`).toBeLessThanOrEqual(TOLERANCE_PX);
      expect(Math.abs((best.x + best.width) - (visible!.x + visible!.width)), `right edge must match the visible text (${side} ${visiblePx}px)`).toBeLessThanOrEqual(TOLERANCE_PX);
      if (SHOTS_DIR) {
        await mkdir(SHOTS_DIR, { recursive: true });
        await page.screenshot({
              path: path.join(SHOTS_DIR, `X-native-paint-clip-${side}-${visiblePx}px-${viewport.name}-${String(zoom * 100)}.png`),
          clip: { x: Math.max(0, scrolledBox.x - 8), y: Math.max(0, scrolledBox.y - 8), width: scrolledBox.width + 16, height: scrolledBox.height + 16 },
        });
      }
      await page.mouse.move(8, 8);
    }
  } finally {
    await setBrowserZoom(instance, 1, viewport.size.width);
    await cdp.detach().catch(() => undefined);
    await instance.close();
    harness = null;
  }
});
}
}

test("X- ancestor clip: input half hidden by an overflow ancestor keeps the underline inside both clips", async () => {
  const previous = activeHarness();
  await previous.close();
  harness = null;
  const instance = await startHarness({
    checkerReady: true,
    extensionPath: packageDirectory,
    fixtureHtml,
    viewport: { width: 1100, height: 850 },
  });
  harness = instance;
  const page = instance.page;
  await page.goto(instance.fixtureOrigin, { waitUntil: "domcontentloaded" });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const cdp = await instance.context.newCDPSession(page);
  try {
    const selector = "#board-input";
    // Narrow an overflow-hidden wrapper around the field so its right half is
    // cut by the ancestor, then scroll the word into the remaining window.
    await page.evaluate((fieldSelector) => {
      const field = document.querySelector(fieldSelector);
      if (!field) throw new Error("field missing");
      const wrap = document.createElement("div");
      wrap.id = "ancestor-clip-wrap";
      wrap.style.cssText = "width:220px;overflow:hidden;border:1px solid #999;";
      field.parentElement?.insertBefore(wrap, field);
      wrap.append(field);
      (field as HTMLElement).style.width = "420px";
    }, selector);
    await page.locator(selector).scrollIntoViewIfNeeded();
    await page.locator(selector).focus();
    await settle();
    const fieldBox = await page.locator(selector).boundingBox();
    if (!fieldBox) throw new Error(`The field ${selector} is not visible`);
    const { clip: paint } = await trueNativeTextClip(cdp, selector);
    const ancestorInner = await page.evaluate(() => {
      const wrap = document.getElementById("ancestor-clip-wrap");
      if (!wrap) throw new Error("wrap missing");
      const r = wrap.getBoundingClientRect();
      return {
        x: r.x + wrap.clientLeft, y: r.y + wrap.clientTop,
        width: wrap.clientWidth, height: wrap.clientHeight,
      };
    });
    const clip = intersect(paint, ancestorInner);
    if (!clip) throw new Error("The ancestor leaves no visible text");
    console.log(`[native-offsets] ${JSON.stringify({ ancestorClip: { selector, fieldBox, paint, ancestorInner, clip } })}`);
    expect(clip.width, "the ancestor must leave part of the text visible").toBeGreaterThan(40);
    // Push the word across the ancestor's right edge: hidden by the ancestor
    // while still inside the content box. A double-inset clip would cut the
    // wrong side here.
    const raw0 = (await oracleTargetRects(cdp, selector, "native"))[0];
    await page.locator(selector).evaluate((node, dx) => {
      (node as HTMLInputElement).scrollLeft += dx;
    }, (raw0.x + raw0.width) - (clip.x + clip.width) - 15);
    await settle();
    const oracleRaw = (await oracleTargetRects(cdp, selector, "native"))[0];
    const clipped = intersect(oracleRaw, clip);
    if (!clipped) throw new Error("Part of the word must stay visible");
    const oracle = [clipped];
    const lines = await waitForUnderline(cdp, fieldBox, clipped);
    const word = oracle[0];
    const ranked = lines.map((line) => {
      const overlap = Math.max(0, Math.min(line.x + line.width, word.x + word.width) - Math.max(line.x, word.x));
      const edgeError = Math.abs(line.x - word.x) + Math.abs((line.x + line.width) - (word.x + word.width));
      return { line, overlap, score: overlap - edgeError };
    }).sort((a, b) => b.score - a.score);
    const best = ranked[0];
    console.log(`[native-offsets] ${JSON.stringify({ ancestorClip: { word, lines, best: best.line } })}`);
    expect(best.overlap, "an underline must cover the word").toBeGreaterThan(0);
    expect(best.line.x, "underline respects both clips on the left").toBeGreaterThanOrEqual(clip.x - TOLERANCE_PX);
    expect(best.line.x + best.line.width, "underline respects both clips on the right").toBeLessThanOrEqual(clip.x + clip.width + TOLERANCE_PX);
    if (SHOTS_DIR) {
      await mkdir(SHOTS_DIR, { recursive: true });
      await page.screenshot({
        path: path.join(SHOTS_DIR, "X-native-ancestor-clip-desktop-100.png"),
        clip: { x: Math.max(0, fieldBox.x - 8), y: Math.max(0, fieldBox.y - 8), width: fieldBox.width + 16, height: fieldBox.height + 16 },
      });
    }
  } finally {
    await cdp.detach().catch(() => undefined);
    await instance.close();
    harness = null;
  }
});

test("X- decomposed accents normalise to the same glyph range as NFC", async () => {
  const instance = activeHarness();
  const page = instance.page;
  const cdp = await instance.context.newCDPSession(page);
  try {
    await page.locator("#norm-nfc").scrollIntoViewIfNeeded();
    await settle();
    const relative = async (selector: string): Promise<Rect> => {
      const rects = await oracleTargetRects(cdp, selector, "native");
      expect(rects.length, `${selector}: the shadow-DOM oracle must find ${TARGET}`).toBeGreaterThan(0);
      const box = await page.locator(selector).boundingBox();
      if (!box) throw new Error(`The field ${selector} is not visible`);
      return { x: rects[0].x - box.x, y: rects[0].y - box.y, width: rects[0].width, height: rects[0].height };
    };
    const nfc = await relative("#norm-nfc");
    const nfd = await relative("#norm-nfd");
    console.log(`[native-offsets] ${JSON.stringify({ norm: { nfc, nfd } })}`);
    expect(Math.abs(nfd.x - nfc.x), "decomposed accents must start at the same glyph offset").toBeLessThanOrEqual(0.5);
    expect(Math.abs(nfd.width - nfc.width), "decomposed accents must end at the same glyph edge").toBeLessThanOrEqual(0.5);
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});
