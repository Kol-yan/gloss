// Geometry regression for writing underlines and the inline suggestion card.
//
// The test loads the real packaged extension into Playwright's packaged
// Chromium, serves every page from a loopback fixture server, and reads the
// production closed UI shadow root through CDP. Word positions are measured
// independently: a textarea mirror for plain fields and a DOM Range for rich
// fields. The underline's top edge must be within 3 px of a typographic
// baseline measured by a zero-height inline-block aligned to that baseline.
// A real mouse move over the word must open its card. Applying a suggestion is
// also a real mouse click.
//
// The fixture has no server or model calls: the extension's device-local
// spelling checker finds the misspelled word, and the harness answers only
// loopback requests.

import { expect as baseExpect, test, type CDPSession, type Frame, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness, type Harness } from "./harness";
import { connectionAnswered, HANG_MS, lastCheckedText, nextFrame, passFrames, withinFrames } from "./settling";
import { E_LAYOUT_FIXTURE_HTML, GEOMETRY_FIXTURE_HTML } from "./geometry-fixture";

type Rect = { x: number; y: number; width: number; height: number };
type WordRect = Rect & { baselineY: number; text: string };
type Scope = "main" | "iframe";
type CdpNode = {
  nodeName?: string;
  backendNodeId?: number;
  attributes?: string[];
  children?: CdpNode[];
  shadowRoots?: CdpNode[];
  contentDocument?: CdpNode;
};
type Measurement = {
  line: Rect;
  word: WordRect;
  overlapRatio: number;
  baselineOffset: number;
};
type AxNode = {
  role?: { value?: string };
  name?: { value?: string };
  backendDOMNodeId?: number;
  ignored?: boolean;
};

// A poll ends when its condition holds; the limit only stops a hang.
const expect = baseExpect.configure({ timeout: HANG_MS });

const WORD = "somthing";
const FIXED = "something";
const VIEWPORT = { width: 1000, height: 800 };
const SHOTS_DIR = process.env.GLOSS_E_SHOTS_DIR?.trim() ?? "";
const SHOT_PHASE = process.env.GLOSS_E_SHOT_PHASE?.trim() || "after";
const runFile = promisify(execFile);

let packageParent = "";
let packageDirectory = "";
let harness: Harness | null = null;

test.describe.configure({ timeout: 600_000 });

test.beforeAll(async () => {
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-geometry-package-"));
  packageDirectory = path.join(packageParent, "extension");
  await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "",
      NODE_ENV: "test",
      GLOSS_EXTENSION_PACKAGE_OUT: packageDirectory,
    },
  });
  // The isolated test package uses the tabs API to set real Chromium browser
  // zoom levels. This permission is test-only and never enters the product.
  const manifestPath = path.join(packageDirectory, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { permissions: string[] };
  manifest.permissions = [...new Set([...manifest.permissions, "tabs"])];
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
});

test.beforeEach(async () => {
  harness = await startHarness({
    checkerReady: true,
    extensionPath: packageDirectory,
    fixtureHtml: GEOMETRY_FIXTURE_HTML,
    viewport: VIEWPORT,
  });
  await harness.page.goto(harness.fixtureOrigin, { waitUntil: "domcontentloaded" });
});

test.afterEach(async () => {
  await harness?.close();
  harness = null;
});

test.afterAll(async () => {
  if (packageParent) await rm(packageParent, { recursive: true, force: true });
});

function activeHarness(): Harness {
  if (!harness) throw new Error("The geometry harness is not running");
  return harness;
}

async function waitForLines(cdp: CDPSession, scope: Scope = "main", atLeast = 1): Promise<void> {
  await expect.poll(async () => (await cdpLineBoxes(cdp)).filter((entry) => entry.scope === scope).length).toBeGreaterThanOrEqual(atLeast);
}

async function accessibilityNodes(cdp: CDPSession): Promise<AxNode[]> {
  await cdp.send("Accessibility.enable");
  const result = await cdp.send("Accessibility.getFullAXTree") as { nodes: AxNode[] };
  return result.nodes.filter((node) => node.ignored !== true);
}

async function axBox(cdp: CDPSession, node: AxNode): Promise<Rect> {
  if (!node.backendDOMNodeId) throw new Error("The accessible node has no backend id");
  const result = await cdp.send("DOM.getBoxModel", { backendNodeId: node.backendDOMNodeId }) as {
    model?: { border?: number[] };
  };
  const quad = result.model?.border;
  if (!quad || quad.length < 8) throw new Error("The accessible node has no box model");
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return { x: left, y: top, width: Math.max(...xs) - left, height: Math.max(...ys) - top };
}

async function waitForCard(cdp: CDPSession): Promise<void> {
  await expect.poll(async () => (await accessibilityNodes(cdp)).some((node) =>
    node.role?.value === "dialog" && node.name?.value === "Writing suggestion")).toBe(true);
  await expect.poll(async () => (await accessibilityNodes(cdp)).some((node) =>
    node.role?.value === "button" && node.name?.value === `Accept: ${WORD} to ${FIXED}`)).toBe(true);
}

async function frameCardIsOpen(cdp: CDPSession): Promise<boolean> {
  const result = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpNode };
  const attr = (node: CdpNode, name: string): string | undefined => {
    const index = node.attributes?.indexOf(name) ?? -1;
    return index >= 0 ? node.attributes?.[index + 1] : undefined;
  };
  const descendants = (node: CdpNode): CdpNode[] => [
    ...(node.children ?? []),
    ...(node.shadowRoots ?? []),
    ...(node.contentDocument ? [node.contentDocument] : []),
  ].flatMap((child) => [child, ...descendants(child)]);
  const nodes = descendants(result.root);
  return nodes.some((node) => node.nodeName === "DIV"
    && attr(node, "role") === "dialog"
    && attr(node, "aria-label") === "Writing suggestion"
    && descendants(node).some((child) => child.nodeName === "BUTTON"
      && attr(child, "aria-label") === `Accept: ${WORD} to ${FIXED}`));
}

async function waitForFrameCard(cdp: CDPSession): Promise<void> {
  await expect.poll(() => frameCardIsOpen(cdp)).toBe(true);
}

async function clickApplyWithMouse(page: Page, cdp: CDPSession): Promise<void> {
  await waitForCard(cdp);
  const button = (await accessibilityNodes(cdp)).find((node) =>
    node.role?.value === "button" && node.name?.value === `Accept: ${WORD} to ${FIXED}`);
  if (!button) throw new Error("The Apply control was not found in the accessibility tree");
  const box = await axBox(cdp, button);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

// After an edit, the local recheck lands a moment later and replaces the
// suggestions; a card that was opened for the old ones closes when it does.
// A person simply hovers again, so the test does the same: it opens the card,
// waits until the checker was asked about the current text, gives the page the
// frames to show the answer, and only goes on once the card is still there.
async function hoverWordUntilCardSettles(
  page: Page,
  target: Page | Frame,
  words: Rect[],
  scope: Scope,
  cdp: CDPSession,
  text: string,
): Promise<void> {
  await expect.poll(() => lastCheckedText(activeHarness())).toBe(text);
  const acceptName = `Accept: ${WORD} to ${FIXED}`;
  const cardStays = async () => (await accessibilityNodes(cdp)).some((node) =>
    node.role?.value === "button" && node.name?.value === acceptName);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await page.mouse.move(2, 2);
    await hoverWord(page, target, words, scope);
    try {
      await expect.poll(cardStays, { timeout: 10_000 }).toBe(true);
      await passFrames(page, 60);
      if (await cardStays()) return;
    } catch {
      // The card did not open or closed again: hover once more.
    }
  }
  throw new Error("The suggestion card did not stay open after the recheck");
}

async function settle(target: Page | Frame): Promise<void> {
  await nextFrame(target);
  await nextFrame(target);
}

async function saveFieldShot(page: Page, selector: string, name: string): Promise<void> {
  if (!SHOTS_DIR) return;
  await mkdir(SHOTS_DIR, { recursive: true });
  const box = await page.locator(selector).boundingBox();
  if (!box) throw new Error(`Cannot capture a screenshot without field ${selector}`);
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("The harness page has no viewport");
  const margin = 22;
  const x = Math.max(0, box.x - margin);
  const y = Math.max(0, box.y - margin);
  await page.screenshot({
    path: path.join(SHOTS_DIR, name),
    clip: {
      x,
      y,
      width: Math.max(1, Math.min(viewport.width - x, box.width + margin * 2)),
      height: Math.max(1, Math.min(viewport.height - y, box.height + margin * 2)),
    },
  });
}

async function focusField(target: Page | Frame, selector: string): Promise<void> {
  await target.locator(selector).focus();
}

async function badgeMatchesFieldCorner(page: Page, cdp: CDPSession, selector: string): Promise<boolean> {
  const badge = (await accessibilityNodes(cdp)).find((node) =>
    node.role?.value === "button" && node.name?.value?.startsWith("Open gloss writing suggestions"));
  const [badgeBox, fieldBox] = await Promise.all([
    badge ? axBox(cdp, badge) : Promise.resolve(null), page.locator(selector).boundingBox(),
  ]);
  if (!badgeBox || !fieldBox) return false;
  const viewportSize = page.viewportSize();
  if (!viewportSize) return false;
  const width = 28;
  const margin = 8;
  const short = fieldBox.height < 38;
  let left = short ? fieldBox.x + fieldBox.width - width : fieldBox.x + fieldBox.width - width / 2;
  let top = short ? fieldBox.y + fieldBox.height + 4 : fieldBox.y + fieldBox.height - width / 2;
  if (top + width > viewportSize.height - margin) top = fieldBox.y - width - 4;
  left = Math.max(margin, Math.min(left, viewportSize.width - width - margin));
  top = Math.max(margin, Math.min(top, viewportSize.height - width - margin));
  return Math.abs(badgeBox.x - left) <= 1 && Math.abs(badgeBox.y - top) <= 1;
}

async function drawInitialLines(instance: Harness, target: Page | Frame, scope: Scope = "main"): Promise<CDPSession> {
  const cdp = await instance.context.newCDPSession(instance.page);
  await waitForLines(cdp, scope);
  await settle(target);
  return cdp;
}

type HeldAnswers = { release(): Promise<void>; delivered(): Promise<unknown> };

// Holds back the answers of the on-device checker in the content script, so a
// step can happen between an edit and its recheck on a machine of any speed.
async function holdLocalAnswers(cdp: CDPSession, selector: string): Promise<HeldAnswers> {
  const worlds: number[] = [];
  cdp.on("Runtime.executionContextCreated", ({ context }) => {
    const details = context.auxData as { isDefault?: boolean } | undefined;
    if (details?.isDefault === false) worlds.push(context.id);
  });
  await cdp.send("Runtime.enable");
  for (const contextId of worlds) {
    const evaluate = async (expression: string): Promise<unknown> =>
      (await cdp.send("Runtime.evaluate", { contextId, expression, returnByValue: true })).result.value;
    const held = await evaluate(`(() => {
      const checks = globalThis.glossWritingChecks;
      // The frames of the fixture have a controller of their own.
      if (!checks?.isEnabled() || !document.querySelector(${JSON.stringify(selector)})) return false;
      const { runtime } = globalThis.GlossExtensionApi.api;
      const opened = new Promise((resolve) => { globalThis.glossTestRelease = resolve; });
      checks.setEnabled(true, async (message) => {
        const answer = await runtime.sendMessage(message);
        if (message.type === "local-check") {
          await opened;
          globalThis.glossTestDelivered = answer?.ok ? answer.text : null;
        }
        return answer;
      });
      return true;
    })()`);
    if (held === true) {
      return {
        release: async () => { await evaluate("globalThis.glossTestRelease()"); },
        delivered: () => evaluate("globalThis.glossTestDelivered"),
      };
    }
  }
  throw new Error("No writing controller in the fixture page");
}

async function oracleWordRects(
  target: Page | Frame,
  selector: string,
  word: string,
): Promise<{ words: Rect[]; field: Rect | null }> {
  return target.evaluate(({ selector: fieldSelector, word: needle }) => {
    const COPIED_STYLES = [
      "direction", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
      "fontStyle", "fontVariant", "fontWeight", "fontStretch", "fontSize", "fontFamily",
      "fontFeatureSettings", "fontKerning", "fontVariantLigatures", "lineHeight", "letterSpacing",
      "wordSpacing", "textTransform", "textIndent", "textAlign", "tabSize", "wordBreak",
      "overflowWrap", "hyphens",
    ];

    function clip(rect: DOMRect, field: Element): Rect | null {
      const box = field.getBoundingClientRect();
      const style = getComputedStyle(field);
      // Native input text paints inside the content box, not the padding box.
      const padL = field instanceof HTMLInputElement ? Number.parseFloat(style.paddingLeft) : 0;
      const padR = field instanceof HTMLInputElement ? Number.parseFloat(style.paddingRight) : 0;
      const left = Math.max(rect.left, box.left + field.clientLeft + padL, 0);
      const top = Math.max(rect.top, box.top + field.clientTop, 0);
      const right = Math.min(rect.right, box.left + field.clientLeft + field.clientWidth - padR, window.innerWidth);
      const bottom = Math.min(rect.bottom, box.top + field.clientTop + field.clientHeight, window.innerHeight);
      if (right <= left || bottom <= top) return null;
      return { x: left, y: top, width: right - left, height: bottom - top };
    }

    const field = document.querySelector(fieldSelector);
    if (!field) return { words: [], field: null };
    const fieldBox = field.getBoundingClientRect();
    const fieldInfo = { x: fieldBox.x, y: fieldBox.y, width: fieldBox.width, height: fieldBox.height };

    if (field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) {
      const style = getComputedStyle(field);
      const mirror = document.createElement("div");
      mirror.setAttribute("aria-hidden", "true");
      mirror.style.position = "fixed";
      mirror.style.left = "0";
      mirror.style.top = "0";
      mirror.style.visibility = "hidden";
      mirror.style.pointerEvents = "none";
      mirror.style.margin = "0";
      mirror.style.border = "0";
      mirror.style.boxSizing = "content-box";
      for (const name of COPIED_STYLES) {
        const value = (style as unknown as Record<string, string>)[name] ?? "";
        (mirror.style as unknown as Record<string, string>)[name] = value;
      }
      mirror.style.width = `${field.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight)}px`;
      if (field instanceof HTMLInputElement) {
        const inner = field.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom);
        mirror.style.whiteSpace = "pre";
        mirror.style.lineHeight = `${Math.max(inner, 0)}px`;
      } else {
        mirror.style.whiteSpace = field.wrap === "off" || style.whiteSpace === "pre" ? "pre" : "pre-wrap";
        mirror.style.overflowWrap = style.overflowWrap === "normal" ? "break-word" : style.overflowWrap;
        mirror.style.wordBreak = style.wordBreak === "normal" ? "break-word" : style.wordBreak;
      }

      const words: Rect[] = [];
      let from = 0;
      while (from <= field.value.length) {
        const at = field.value.indexOf(needle, from);
        if (at < 0) break;
        const span = document.createElement("span");
        span.textContent = needle;
        mirror.replaceChildren(
          document.createTextNode(field.value.slice(0, at)),
          span,
          document.createTextNode(field.value.slice(at + needle.length)),
        );
        document.body.append(mirror);
        const origin = mirror.getBoundingClientRect();
        for (const rect of span.getClientRects()) {
          const local = {
            left: fieldBox.left + field.clientLeft + (rect.left - origin.left) - field.scrollLeft,
            top: fieldBox.top + field.clientTop + (rect.top - origin.top) - field.scrollTop,
            width: rect.width,
            height: rect.height,
          };
          const clipped = clip(new DOMRect(local.left, local.top, local.width, local.height), field);
          if (clipped) words.push(clipped);
        }
        mirror.remove();
        from = at + needle.length;
      }
      return { words, field: fieldInfo };
    }

    const words: Rect[] = [];
    const walker = document.createTreeWalker(field, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.nodeValue ?? "";
      let from = 0;
      while (from <= text.length) {
        const at = text.indexOf(needle, from);
        if (at < 0) break;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        for (const rect of range.getClientRects()) {
          const clipped = clip(rect, field);
          if (clipped) words.push(clipped);
        }
        from = at + needle.length;
      }
    }
    return { words, field: fieldInfo };
  }, { selector, word });
}

async function oracleAllWordRects(target: Page | Frame, selector: string): Promise<WordRect[]> {
  return target.evaluate((fieldSelector) => {
    const field = document.querySelector(fieldSelector);
    if (!field) return [];
    const visible = (rect: DOMRect): Rect | null => {
      let left = Math.max(rect.left, 0);
      let top = Math.max(rect.top, 0);
      let right = Math.min(rect.right, window.innerWidth);
      let bottom = Math.min(rect.bottom, window.innerHeight);
      for (let ancestor = field.parentElement; ancestor; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor);
        if (style.overflowX !== "visible" || style.overflowY !== "visible") {
          const box = ancestor.getBoundingClientRect();
          const clipLeft = box.left + ancestor.clientLeft;
          const clipTop = box.top + ancestor.clientTop;
          if (style.overflowX !== "visible") {
            left = Math.max(left, clipLeft);
            right = Math.min(right, clipLeft + ancestor.clientWidth);
          }
          if (style.overflowY !== "visible") {
            top = Math.max(top, clipTop);
            bottom = Math.min(bottom, clipTop + ancestor.clientHeight);
          }
        }
      }
      const box = field.getBoundingClientRect();
      const fieldStyle = getComputedStyle(field);
      // Native input text paints inside the content box, not the padding box.
      const padL = field instanceof HTMLInputElement ? Number.parseFloat(fieldStyle.paddingLeft) : 0;
      const padR = field instanceof HTMLInputElement ? Number.parseFloat(fieldStyle.paddingRight) : 0;
      left = Math.max(left, box.left + field.clientLeft + padL);
      top = Math.max(top, box.top + field.clientTop);
      right = Math.min(right, box.left + field.clientLeft + field.clientWidth - padR);
      bottom = Math.min(bottom, box.top + field.clientTop + field.clientHeight);
      return right > left && bottom > top
        ? { x: left, y: top, width: right - left, height: bottom - top }
        : null;
    };
    const rects: WordRect[] = [];
    if (field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) {
      const style = getComputedStyle(field);
      const mirror = document.createElement("div");
      mirror.setAttribute("aria-hidden", "true");
      mirror.style.cssText = "position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;margin:0;border:0;box-sizing:content-box";
      const copied = [
        "direction", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
        "fontStyle", "fontVariant", "fontWeight", "fontStretch", "fontSize", "fontFamily",
        "fontFeatureSettings", "fontKerning", "fontVariantLigatures", "lineHeight", "letterSpacing",
        "wordSpacing", "textTransform", "textIndent", "textAlign", "tabSize", "wordBreak",
        "overflowWrap", "hyphens",
      ];
      for (const name of copied) {
        (mirror.style as unknown as Record<string, string>)[name] = (style as unknown as Record<string, string>)[name] ?? "";
      }
      mirror.style.width = `${field.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight)}px`;
      if (field instanceof HTMLInputElement) {
        const inner = field.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom);
        mirror.style.whiteSpace = "pre";
        mirror.style.lineHeight = `${Math.max(inner, 0)}px`;
      } else {
        mirror.style.whiteSpace = field.wrap === "off" || style.whiteSpace === "pre" ? "pre" : "pre-wrap";
        mirror.style.overflowWrap = style.overflowWrap === "normal" ? "break-word" : style.overflowWrap;
        mirror.style.wordBreak = style.wordBreak === "normal" ? "break-word" : style.wordBreak;
      }
      const words: Array<{ span: HTMLSpanElement; baseline: HTMLSpanElement; text: string }> = [];
      let cursor = 0;
      for (const match of field.value.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’\-][\p{L}\p{M}\p{N}]+)*/gu)) {
        const at = match.index ?? 0;
        mirror.append(document.createTextNode(field.value.slice(cursor, at)));
        const span = document.createElement("span");
        span.textContent = match[0];
        const baseline = document.createElement("span");
        baseline.setAttribute("aria-hidden", "true");
        baseline.style.cssText = "display:inline-block;width:0;height:0;margin:0;padding:0;border:0;vertical-align:baseline";
        mirror.append(span, baseline);
        words.push({ span, baseline, text: match[0] });
        cursor = at + match[0].length;
      }
      mirror.append(document.createTextNode(field.value.slice(cursor)));
      document.body.append(mirror);
      const origin = mirror.getBoundingClientRect();
      const box = field.getBoundingClientRect();
      for (const { span, baseline, text } of words) {
        const baselineY = box.top + field.clientTop + (baseline.getBoundingClientRect().top - origin.top) - field.scrollTop;
        for (const rect of span.getClientRects()) {
          const mapped = new DOMRect(
            box.left + field.clientLeft + (rect.left - origin.left) - field.scrollLeft,
            box.top + field.clientTop + (rect.top - origin.top) - field.scrollTop,
            rect.width,
            rect.height,
          );
          const clipped = visible(mapped);
          if (clipped) rects.push({ ...clipped, baselineY, text });
        }
      }
      mirror.remove();
      return rects;
    }
    const walker = document.createTreeWalker(field, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.nodeValue ?? "";
      for (const match of text.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’\-][\p{L}\p{M}\p{N}]+)*/gu)) {
        const start = match.index ?? 0;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + match[0].length);
        const marker = document.createElement("span");
        marker.setAttribute("aria-hidden", "true");
        marker.style.cssText = "display:inline-block;width:0;height:0;margin:0;padding:0;border:0;vertical-align:baseline";
        const markerRange = document.createRange();
        markerRange.setStart(node, start + match[0].length);
        markerRange.collapse(true);
        markerRange.insertNode(marker);
        const baselineY = marker.getBoundingClientRect().top;
        marker.remove();
        node.parentNode?.normalize();
        for (const rect of range.getClientRects()) {
          const clipped = visible(rect);
          if (clipped) rects.push({ ...clipped, baselineY, text: match[0] });
        }
      }
    }
    return rects;
  }, selector);
}

function collectLineNodes(node: CdpNode, scope: Scope, out: Array<{ node: CdpNode; scope: Scope }>): void {
  if (node.nodeName === "GLOSS-WRITING-PANEL" || node.nodeName === "GLOSS-UI") {
    for (const shadow of node.shadowRoots ?? []) collectLineNodes(shadow, scope, out);
  }
  for (const child of node.children ?? []) collectLineNodes(child, scope, out);
  if (node.contentDocument) collectLineNodes(node.contentDocument, "iframe", out);
  const attributes = node.attributes ?? [];
  const index = attributes.indexOf("class");
  const classes = index >= 0 ? attributes[index + 1]?.split(/\s+/u) ?? [] : [];
  // Pending sentence markers can satisfy a line-count wait before the
  // resolved word suggestion arrives. Geometry checks must measure the
  // committed underline, not that temporary whole-sentence status marker.
  if (node.backendNodeId && classes.includes("gs-line") && !classes.includes("is-waiting")) {
    out.push({ node, scope });
  }
}

async function cdpLineBoxes(cdp: CDPSession): Promise<Array<{ scope: Scope; rect: Rect }>> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpNode };
  const nodes: Array<{ node: CdpNode; scope: Scope }> = [];
  collectLineNodes(root, "main", nodes);
  const boxes: Array<{ scope: Scope; rect: Rect }> = [];
  for (const { node, scope } of nodes) {
    if (!node.backendNodeId) continue;
    try {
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
        if (result.result?.value) boxes.push({ scope, rect: result.result.value });
      } finally {
        await cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
      }
    } catch {
      // A redraw can replace a line while Chromium walks the closed tree.
    }
  }
  return boxes;
}

// Every underline belongs to one hint, and a hint owns the range of its own
// word. Only the rectangles of that word are candidates, so an underline that
// drifted onto a neighboring word cannot be matched to that word and pass.
function measure(allWords: WordRect[], boxes: Rect[], hint: string = WORD): Measurement[] {
  const words = allWords.filter((word) => word.text === hint);
  return boxes.map((line) => {
    let best = words[0];
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const word of words) {
      const overlap = Math.max(0, Math.min(line.x + line.width, word.x + word.width) - Math.max(line.x, word.x));
      const ratio = word.width > 0 ? overlap / word.width : 0;
      const baseline = Math.abs(line.y - word.baselineY);
      const score = ratio * 1000 - baseline;
      if (score > bestScore) {
        bestScore = score;
        best = word;
      }
    }
    if (!best) throw new Error(`The word oracle returned no rectangles for the hint "${hint}"`);
    const overlap = Math.max(0, Math.min(line.x + line.width, best.x + best.width) - Math.max(line.x, best.x));
    return {
      line,
      word: best,
      overlapRatio: best.width > 0 ? overlap / best.width : 0,
      baselineOffset: Math.abs(line.y - best.baselineY),
    };
  });
}

async function measureField(
  cdp: CDPSession,
  target: Page | Frame,
  selector: string,
  scope: Scope,
  scenario: string,
): Promise<{ measurements: Measurement[]; words: Rect[]; field: Rect | null }> {
  await waitForLines(cdp, scope);
  await settle(target);
  const { oracle, allWords, boxes, measurements } = await withinFrames(target, async () => {
    const oracle = await oracleWordRects(target, selector, WORD);
    const allWords = await oracleAllWordRects(target, selector);
    const boxes = (await cdpLineBoxes(cdp)).filter((entry) => entry.scope === scope).map((entry) => entry.rect);
    return { oracle, allWords, boxes, measurements: allWords.length ? measure(allWords, boxes) : [] };
  }, (sample) => sample.oracle.words.length > 0 && sample.measurements.length > 0 && !misplaced(sample.measurements).length);
  console.log(`[geometry] ${JSON.stringify({
    scenario,
    scope,
    field: selector,
    words: oracle.words,
    allWordCount: allWords.length,
    lines: boxes,
    measurements,
  })}`);
  expect(oracle.words.length, `${scenario}: the independent oracle must find the word`).toBeGreaterThan(0);
  expect(measurements.length, `${scenario}: the extension must draw at least one underline`).toBeGreaterThan(0);
  return { measurements, words: oracle.words, field: oracle.field };
}

function misplaced(measurements: Measurement[]): Measurement[] {
  return measurements.filter((entry) => entry.overlapRatio < 0.9 || entry.baselineOffset > 3);
}

function expectStable(measurements: Measurement[], scenario: string): void {
  const failures = misplaced(measurements);
  expect(failures, `${scenario}: underline geometry ${JSON.stringify(measurements)}`).toEqual([]);
}

async function hoverWord(
  page: Page,
  target: Page | Frame,
  words: Rect[],
  scope: Scope,
): Promise<void> {
  const word = words[0];
  let offset = { x: 0, y: 0 };
  if (scope === "iframe") {
    const frameBox = await page.locator("#frame").boundingBox();
    const frameElement = page.locator("#frame");
    const border = await frameElement.evaluate((element) => ({ left: element.clientLeft, top: element.clientTop }));
    if (!frameBox) throw new Error("The iframe has no viewport box");
    offset = { x: frameBox.x + border.left, y: frameBox.y + border.top };
  }
  // The clickable mark sits on the word's baseline, so hover the measured
  // word edge where its underline is rendered rather than its glyph center.
  await page.mouse.move(offset.x + word.x + word.width / 2, offset.y + word.y + word.height - 1);
}

// Set Chromium's per-tab zoom through the extension API in the isolated test
// package. This exercises browser zoom, not a CSS transform or page scale.
async function setBrowserZoom(instance: Harness, page: Page, factor: number): Promise<void> {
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
  const viewportWidth = page.viewportSize()?.width ?? VIEWPORT.width;
  await expect.poll(() => page.evaluate((width) => width / window.innerWidth, viewportWidth))
    .toBeCloseTo(factor, 1);
}

async function resetBrowserZoom(instance: Harness, page: Page): Promise<void> {
  await setBrowserZoom(instance, page, 1);
}

test("matches an underline only with the range of its own hint", () => {
  const word = (x: number, text: string): WordRect => ({ x, y: 10, width: 60, height: 16, baselineY: 24, text });
  const words = [word(100, WORD), word(300, "other")];
  const underline = (x: number): Rect => ({ x, y: 24, width: 60, height: 2 });
  expect(() => expectStable(measure(words, [underline(100)]), "own range")).not.toThrow();
  // An underline drawn under a neighboring word must fail, not match that word.
  expect(() => expectStable(measure(words, [underline(300)]), "neighbor range")).toThrow();
});

test("E1 keeps the badge and the remaining underline after card dismissal", async () => {
  const previous = activeHarness();
  await previous.close();
  harness = null;
  for (const viewport of [
    { name: "desktop", size: { width: 1440, height: 960 } },
    { name: "phone", size: { width: 390, height: 844 } },
  ]) {
    const instance = await startHarness({
      checkerReady: true,
      extensionPath: packageDirectory,
      fixtureHtml: GEOMETRY_FIXTURE_HTML,
      viewport: viewport.size,
    });
    harness = instance;
    const page = instance.page;
    const cdp = await instance.context.newCDPSession(page);
    try {
      const field = page.locator("#zoom-field");
      await field.focus();
      await field.fill(`I typed ${WORD} here. I typed wrd there.`);
      await expect.poll(async () => (await cdpLineBoxes(cdp)).filter((entry) => entry.scope === "main").length).toBeGreaterThanOrEqual(2);
      await expect.poll(async () => (await accessibilityNodes(cdp)).some((node) =>
        node.role?.value === "button" && node.name?.value === "Open gloss writing suggestions, 2 corrections"),
      ).toBe(true);

      // Known gap: the first answer about the connection brings a suggestion
      // back that was dismissed before it. This test is about the drawing, so
      // it dismisses after that answer and does not cover the early case.
      await connectionAnswered(page);
      const first = await oracleWordRects(page, "#zoom-field", WORD);
      await hoverWord(page, page, first.words, "main");
      await waitForCard(cdp);
      const dismiss = (await accessibilityNodes(cdp)).find((node) =>
        node.role?.value === "button" && node.name?.value?.includes("Dismiss"));
      if (!dismiss) throw new Error("The suggestion card has no Dismiss button in the accessibility tree");
      const dismissBox = await axBox(cdp, dismiss);
      await page.mouse.click(dismissBox.x + dismissBox.width / 2, dismissBox.y + dismissBox.height / 2);

      await expect.poll(async () => !(await accessibilityNodes(cdp)).some((node) =>
        node.role?.value === "dialog" && node.name?.value === "Writing suggestion"),
      ).toBe(true);
      await expect.poll(async () => (await accessibilityNodes(cdp)).some((node) =>
        node.role?.value === "button" && node.name?.value === "Open gloss writing suggestions, 1 correction"),
      ).toBe(true);
      await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.id))
        .toBe("zoom-field");
      await expect.poll(async () => (await cdpLineBoxes(cdp)).filter((entry) => entry.scope === "main").length)
        .toBe(1);
      const allWords = await oracleAllWordRects(page, "#zoom-field");
      const remaining = measure(allWords, (await cdpLineBoxes(cdp)).map((entry) => entry.rect), "wrd");
      expect(remaining).toHaveLength(1);
      expectStable(remaining, "remaining word after card dismissal");

      const remainingWord = await oracleWordRects(page, "#zoom-field", "wrd");
      await hoverWord(page, page, remainingWord.words, "main");
      await expect.poll(async () => (await accessibilityNodes(cdp)).some((node) =>
        node.role?.value === "dialog" && node.name?.value === "Writing suggestion"),
      ).toBe(true);
      await page.keyboard.press("Escape");
      await expect.poll(async () => !(await accessibilityNodes(cdp)).some((node) =>
        node.role?.value === "dialog" && node.name?.value === "Writing suggestion"),
      ).toBe(true);
      await expect.poll(async () => (await accessibilityNodes(cdp)).some((node) =>
        node.role?.value === "button" && node.name?.value === "Open gloss writing suggestions, 1 correction"),
      ).toBe(true);
      await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.id))
        .toBe("zoom-field");
      await saveFieldShot(page, "#zoom-field", `E-badge-after-card-dismiss-${viewport.name}.png`);
    } finally {
      await cdp.detach().catch(() => undefined);
      await instance.close();
      harness = null;
    }
  }
});

test("E2 aligns the underlines in three input and textarea layouts on desktop and phone widths", async () => {
  const previous = activeHarness();
  await previous.close();
  harness = null;
  for (const viewport of [
    { name: "desktop", size: { width: 1440, height: 960 } },
    { name: "phone", size: { width: 390, height: 844 } },
  ]) {
    const instance = await startHarness({
      checkerReady: true,
      extensionPath: packageDirectory,
      fixtureHtml: E_LAYOUT_FIXTURE_HTML,
      viewport: viewport.size,
    });
    harness = instance;
    const page = instance.page;
    const cdp = await instance.context.newCDPSession(page);
    try {
      const samples = [
        { selector: "#e-flow", value: "I typed somthing inside this wrapped field." },
        { selector: "#e-nested", value: "A short somthing note in the nested textarea." },
        { selector: "#e-single", value: "A long single-line note before somthing at the end." },
      ];
      for (const [index, sample] of samples.entries()) {
        const field = page.locator(sample.selector);
        await field.fill(sample.value);
        await field.focus();
        if (sample.selector === "#e-single") {
          await field.evaluate((node) => {
            const input = node as HTMLInputElement;
            input.setSelectionRange(input.value.length, input.value.length);
            input.scrollLeft = input.scrollWidth;
          });
        }
        await expect.poll(async () => (await cdpLineBoxes(cdp)).filter((entry) => entry.scope === "main").length).toBeGreaterThanOrEqual(index + 1);
      }
      await expect.poll(async () => (await cdpLineBoxes(cdp)).filter((entry) => entry.scope === "main").length).toBeGreaterThanOrEqual(3);
      for (const sample of samples) {
        const allWords = await oracleAllWordRects(page, sample.selector);
        const fieldBox = await page.locator(sample.selector).boundingBox();
        if (!fieldBox) throw new Error(`The layout field ${sample.selector} is not visible`);
        const lines = (await cdpLineBoxes(cdp)).map((entry) => entry.rect).filter((line) =>
          line.x < fieldBox.x + fieldBox.width && line.x + line.width > fieldBox.x
          && line.y >= fieldBox.y && line.y <= fieldBox.y + fieldBox.height);
        const measurements = measure(allWords, lines);
        expect(measurements.length, `${viewport.name} ${sample.selector} must have a measured underline`).toBeGreaterThan(0);
        expectStable(measurements, `${viewport.name} ${sample.selector}`);
      }
      await page.mouse.move(8, 8);
      if (SHOTS_DIR) {
        await mkdir(SHOTS_DIR, { recursive: true });
        await page.screenshot({
          path: path.join(SHOTS_DIR, `E-underlines-three-layouts-${viewport.name}.png`),
          fullPage: true,
        });
      }
    } finally {
      await cdp.detach().catch(() => undefined);
      await instance.close();
      harness = null;
    }
  }
});

test("Backlog reference field and task title control stay within one pixel at each zoom and device scale", async () => {
  const previous = activeHarness();
  await previous.close();
  harness = null;
  const fixtureHtml = await readFile(path.resolve("tests/fixtures/backlog-board-page.html"), "utf8");
  const fixtureCss = await readFile(path.resolve("tests/fixtures/backlog-board-page.css"), "utf8");
  const text = "A clear note: somthing.";
  const results: Array<{
    viewport: string;
    field: string;
    deviceScaleFactor: number;
    zoom: number;
    wordLeft: number;
    underlineLeft: number | null;
    offsetPx: number | null;
    absoluteOffsetPx: number | null;
    missing: boolean;
    devicePixelRatio: number;
  }> = [];

  for (const viewport of [
    { name: "desktop", size: { width: 1440, height: 960 } },
    { name: "phone", size: { width: 390, height: 844 } },
  ]) {
    for (const deviceScaleFactor of [1, 2]) {
      for (const field of [
        { name: "reference", selector: 'input[name="newRef"]' },
        { name: "task-title-control", selector: 'input[aria-label="Task title"]' },
      ]) {
        const instance = await startHarness({
          checkerReady: true,
          extensionPath: packageDirectory,
          fixtureHtml,
          fixturePages: { "/backlog-board-page.css": fixtureCss },
          viewport: viewport.size,
          deviceScaleFactor,
        });
        harness = instance;
        const page = instance.page;
        const cdp = await instance.context.newCDPSession(page);
        try {
          const locator = page.locator(field.selector);
          await locator.fill(text);
          await locator.focus();
          await expect.poll(async () => (await cdpLineBoxes(cdp)).filter((entry) => entry.scope === "main").length).toBe(1);

          for (const zoom of [0.9, 1, 1.1, 1.25]) {
            await setBrowserZoom(instance, page, zoom);
            await settle(page);
            const { word, line } = await withinFrames(page, async () => {
              const word = (await oracleWordRects(page, field.selector, "somthing")).words[0];
              if (!word) throw new Error("The independent word oracle did not find the neutral typo");
              return { word, line: (await cdpLineBoxes(cdp)).find((entry) => entry.scope === "main")?.rect ?? null };
            }, (sample) => sample.line !== null && Math.abs(sample.line.x - sample.word.x) <= 1);
            const offsetPx = line ? line.x - word.x : null;
            const result = {
              viewport: viewport.name,
              field: field.name,
              deviceScaleFactor,
              zoom,
              wordLeft: word.x,
              underlineLeft: line?.x ?? null,
              offsetPx,
              absoluteOffsetPx: offsetPx === null ? null : Math.abs(offsetPx),
              missing: !line,
              devicePixelRatio: await page.evaluate(() => window.devicePixelRatio),
            };
            results.push(result);
            console.log(`[board geometry] ${JSON.stringify(result)}`);

            if (field.name === "reference" && deviceScaleFactor === 1 && (zoom === 1 || zoom === 1.1) && SHOTS_DIR) {
              await mkdir(SHOTS_DIR, { recursive: true });
              const zoomLabel = zoom === 1 ? "100" : "110";
              await page.screenshot({
                path: path.join(SHOTS_DIR, `E-backlog-fixture-${SHOT_PHASE}-${zoomLabel}-${viewport.name}.png`),
                fullPage: true,
              });
            }
          }
        } finally {
          await cdp.detach().catch(() => undefined);
          await instance.close();
          harness = null;
        }
      }
    }
  }

  expect(results).toHaveLength(32);
  const failures = results.filter((result) => result.missing || (result.absoluteOffsetPx ?? Infinity) > 1);
  expect(failures, `Board input underline offsets over 1 px: ${JSON.stringify(results)}`).toEqual([]);
});

test("E3 keeps the badge at the field corner after scroll, resize and a late layout shift", async () => {
  const previous = activeHarness();
  await previous.close();
  harness = null;
  for (const viewport of [
    { name: "desktop", size: { width: 1440, height: 960 } },
    { name: "phone", size: { width: 390, height: 844 } },
  ]) {
    const instance = await startHarness({
      checkerReady: true,
      extensionPath: packageDirectory,
      fixtureHtml: GEOMETRY_FIXTURE_HTML,
      viewport: viewport.size,
    });
    harness = instance;
    const page = instance.page;
    const cdp = await instance.context.newCDPSession(page);
    try {
      await focusField(page, "#move-field");
      const field = page.locator("#move-field");
      const matchesCorner = () => badgeMatchesFieldCorner(page, cdp, "#move-field");
      await expect.poll(matchesCorner).toBe(true);

      await page.evaluate(() => window.scrollBy(0, 180));
      expect(await withinFrames(page, matchesCorner, Boolean), "badge after a scroll").toBe(true);
      await page.setViewportSize({ width: Math.min(viewport.size.width, 520), height: 760 });
      expect(await withinFrames(page, matchesCorner, Boolean), "badge after a resize").toBe(true);

      const before = await field.boundingBox();
      await page.evaluate(() => {
        const layout = document.getElementById("move-wrap");
        if (!layout) throw new Error("The layout wrapper is missing");
        layout.style.transition = "transform 180ms linear";
        layout.style.transform = "translateY(0px)";
        void layout.getBoundingClientRect().top;
        layout.style.transform = "translateY(90px)";
        for (const move of layout.getAnimations()) move.pause();
      });
      const moveTo = (point: number | null) => page.evaluate((time) => {
        const moves = document.getElementById("move-wrap")?.getAnimations() ?? [];
        if (moves.length !== 1) throw new Error("The layout is not moving");
        if (time === null) moves[0].finish();
        else moves[0].currentTime = time;
      }, point);
      // The badge follows the field during the move, not only after it: the
      // move stands still at each of these points until it was looked at.
      for (const point of [40, 80, 120, 160]) {
        await moveTo(point);
        expect(await withinFrames(page, matchesCorner, Boolean), `badge at ${point} ms of the move`).toBe(true);
      }
      await moveTo(null);
      expect(await withinFrames(page, matchesCorner, Boolean), "badge after the move").toBe(true);
      const after = await field.boundingBox();
      expect(after?.y ?? 0).toBeGreaterThan((before?.y ?? 0) + 40);
      await saveFieldShot(page, "#move-field", `E-badge-late-layout-${viewport.name}.png`);
    } finally {
      await cdp.detach().catch(() => undefined);
      await instance.close();
      harness = null;
    }
  }
});

test("E3 keeps the badge pinned when late text reflows above the focused field", async () => {
  const previous = activeHarness();
  await previous.close();
  harness = null;
  for (const viewport of [
    { name: "desktop", size: { width: 1440, height: 960 } },
    { name: "phone", size: { width: 390, height: 844 } },
  ]) {
    const instance = await startHarness({
      checkerReady: true,
      extensionPath: packageDirectory,
      fixtureHtml: GEOMETRY_FIXTURE_HTML,
      viewport: viewport.size,
    });
    harness = instance;
    const page = instance.page;
    const cdp = await instance.context.newCDPSession(page);
    try {
      const field = page.locator("#late-field");
      await focusField(page, "#late-field");
      await waitForLines(cdp);
      await settle(page);
      await page.evaluate(() => {
        const active = document.querySelector("#late-field");
        if (!active) throw new Error("The late-layout field is missing");
        window.scrollBy(0, active.getBoundingClientRect().top - 180);
      });
      await expect.poll(() => badgeMatchesFieldCorner(page, cdp, "#late-field")).toBe(true);
      const before = await field.boundingBox();
      if (!before) throw new Error("The late-layout field is not visible");

      await page.evaluate(() => {
        const message = document.querySelector("#late-copy")?.firstChild;
        if (!message || message.nodeType !== Node.TEXT_NODE) throw new Error("The late text node is missing");
        message.nodeValue = "The page is preparing an update for this form before you can continue. ".repeat(5);
      });

      await expect.poll(async () => {
        const after = await field.boundingBox();
        return (after?.y ?? 0) - before.y;
      }).toBeGreaterThan(140);
      expect(await withinFrames(page, () => badgeMatchesFieldCorner(page, cdp, "#late-field"), Boolean),
        "badge after late text").toBe(true);
      if (SHOTS_DIR) {
        await mkdir(SHOTS_DIR, { recursive: true });
        await page.screenshot({
          path: path.join(SHOTS_DIR, `E-badge-late-text-${viewport.name}.png`),
          fullPage: true,
        });
      }
    } finally {
      await cdp.detach().catch(() => undefined);
      await instance.close();
      harness = null;
    }
  }
});

test("textarea scrolled inside itself keeps its underline under the word", async () => {
  const instance = activeHarness();
  const page = instance.page;
  const field = page.locator("#self-textarea");
  await focusField(page, "#self-textarea");
  await field.fill(Array.from({ length: 40 }, (_, index) =>
    index === 1 ? `I see line ${index}: ${WORD}.` : `I see line ${index}: plain text.`).join("\n"));
  await field.evaluate((element) => { element.scrollTop = 0; });
  const cdp = await drawInitialLines(instance, page);
  try {
    await field.evaluate((element) => { element.scrollTop = 24; });
    await field.evaluate((element) => element.dispatchEvent(new Event("scroll", { bubbles: true })));
    await settle(page);
    const { measurements, words } = await measureField(cdp, page, "#self-textarea", "main", "textarea self-scroll");
    await hoverWord(page, page, words, "main");
    await waitForCard(cdp);
    expectStable(measurements, "textarea self-scroll");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

test("contenteditable scrolled inside itself keeps its underline under the word", async () => {
  const instance = activeHarness();
  const page = instance.page;
  const field = page.locator("#self-rich");
  await focusField(page, "#self-rich");
  await field.fill(Array.from({ length: 30 }, (_, index) =>
    index === 1 ? `I see line ${index}: ${WORD}.` : `I see line ${index}: plain text.`).join("\n"));
  await field.evaluate((element) => { element.scrollTop = 0; });
  const cdp = await drawInitialLines(instance, page);
  try {
    await field.evaluate((element) => { element.scrollTop = 24; });
    await field.evaluate((element) => element.dispatchEvent(new Event("scroll", { bubbles: true })));
    await settle(page);
    const { measurements, words } = await measureField(cdp, page, "#self-rich", "main", "contenteditable self-scroll");
    await hoverWord(page, page, words, "main");
    await waitForCard(cdp);
    expectStable(measurements, "contenteditable self-scroll");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

test("scrolling the page keeps underlines under their words", async () => {
  const instance = activeHarness();
  const page = instance.page;
  await page.evaluate(() => window.scrollTo(0, 600));
  await focusField(page, "#page-field");
  const cdp = await drawInitialLines(instance, page);
  try {
    await page.evaluate(() => window.scrollTo(0, 720));
    await settle(page);
    const { measurements, words } = await measureField(cdp, page, "#page-field", "main", "page scroll");
    await hoverWord(page, page, words, "main");
    await waitForCard(cdp);
    expectStable(measurements, "page scroll");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

test("a field inside a scrolling container keeps its underline under the word", async () => {
  const instance = activeHarness();
  const page = instance.page;
  await focusField(page, "#scroller-field");
  const field = page.locator("#scroller-field");
  await field.fill(`I typed ${WORD} in a nested field.`);
  await field.evaluate((element) => { element.scrollTop = 0; });
  const cdp = await drawInitialLines(instance, page);
  try {
    await page.locator("#scroller").evaluate((element) => {
      element.scrollTop = 24;
      element.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await settle(page);
    const { measurements, words } = await measureField(cdp, page, "#scroller-field", "main", "scrolling container");
    await hoverWord(page, page, words, "main");
    await waitForCard(cdp);
    expectStable(measurements, "scrolling container");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

test("a field inside an iframe keeps its underline under the word", async () => {
  const instance = activeHarness();
  const page = instance.page;
  await expect.poll(() => page.frames().some((candidate) => candidate.url().includes("frame=1"))).toBe(true);
  const frame = page.frame({ url: /frame=1/u });
  if (!frame) throw new Error("The loopback iframe did not load");
  await frame.locator("#frame-field").focus();
  await expect.poll(() => frame.locator("gloss-writing-panel").count(), {
    message: "the extension content script must run inside the loopback iframe",
  }).toBeGreaterThan(0);
  const cdp = await instance.context.newCDPSession(page);
  try {
    const { measurements, words } = await measureField(cdp, frame, "#frame-field", "iframe", "iframe field");
    await hoverWord(page, frame, words, "iframe");
    await waitForFrameCard(cdp);
    expectStable(measurements, "iframe field");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

for (const factor of [0.8, 1.5] as const) {
  test(`browser zoom ${factor * 100}% keeps underlines under their words`, async () => {
    const instance = activeHarness();
    const page = instance.page;
    await focusField(page, "#zoom-field");
    const cdp = await drawInitialLines(instance, page);
    try {
      await setBrowserZoom(instance, page, factor);
      const zoom = await page.evaluate(() => ({
        dpr: window.devicePixelRatio,
        width: window.innerWidth,
      }));
      const effective = VIEWPORT.width / zoom.width;
      expect(Math.abs(effective - factor), `browser zoom must be real: ${JSON.stringify(zoom)}`).toBeLessThan(0.03);
      await settle(page);
      try {
        const { measurements, words } = await measureField(cdp, page, "#zoom-field", "main", `browser zoom ${factor * 100}%`);
        await hoverWord(page, page, words, "main");
        await waitForCard(cdp);
        expectStable(measurements, `browser zoom ${factor * 100}%`);
      } finally {
        await cdp.detach().catch(() => undefined);
      }
    } finally {
      await resetBrowserZoom(instance, page);
    }
  });
}

test("window resize keeps underlines under their words", async () => {
  const instance = activeHarness();
  const page = instance.page;
  await focusField(page, "#resize-field");
  const cdp = await drawInitialLines(instance, page);
  try {
    await page.setViewportSize({ width: 460, height: 700 });
    await settle(page);
    const { measurements, words } = await measureField(cdp, page, "#resize-field", "main", "window resize");
    await hoverWord(page, page, words, "main");
    await waitForCard(cdp);
    expectStable(measurements, "window resize");
  } finally {
    await cdp.detach().catch(() => undefined);
    await page.setViewportSize(VIEWPORT);
  }
});

test("editing above the word keeps the underline under the word", async () => {
  const instance = activeHarness();
  const page = instance.page;
  const field = page.locator("#edit-field");
  await focusField(page, "#edit-field");
  const cdp = await drawInitialLines(instance, page);
  try {
    await field.evaluate((element) => (element as HTMLTextAreaElement).setSelectionRange(0, 0));
    await page.keyboard.type("Today was long. ");
    await settle(page);
    const { measurements, words } = await measureField(cdp, page, "#edit-field", "main", "edit above");
    await hoverWord(page, page, words, "main");
    await waitForCard(cdp);
    expectStable(measurements, "edit above");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

test("the open card stays when the recheck after an edit finds the same mistake", async () => {
  const instance = activeHarness();
  const page = instance.page;
  const field = page.locator("#edit-field");
  await focusField(page, "#edit-field");
  const cdp = await drawInitialLines(instance, page);
  try {
    const answers = await holdLocalAnswers(cdp, "#edit-field");
    await field.evaluate((element) => (element as HTMLTextAreaElement).setSelectionRange(0, 0));
    await page.keyboard.type("Today was long. ");
    await settle(page);
    const text = await field.inputValue();
    const { words } = await measureField(cdp, page, "#edit-field", "main", "recheck under the pointer");
    await hoverWord(page, page, words, "main");
    await waitForCard(cdp);

    // The pointer does not move again before the press on Accept.
    await answers.release();
    await expect.poll(answers.delivered).toBe(text);
    await passFrames(page, 10);
    expect((await accessibilityNodes(cdp)).some((node) =>
      node.role?.value === "button" && node.name?.value === `Accept: ${WORD} to ${FIXED}`),
    "the card is still open after the recheck").toBe(true);
    await clickApplyWithMouse(page, cdp);
    await expect(field).toHaveValue(text.replace(WORD, FIXED));
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

test("a growing field keeps underlines under their words", async () => {
  const instance = activeHarness();
  const page = instance.page;
  const field = page.locator("#grow-field");
  await focusField(page, "#grow-field");
  const cdp = await drawInitialLines(instance, page);
  try {
    const before = await field.evaluate((element) => element.getBoundingClientRect().height);
    await field.evaluate((element) => {
      const textarea = element as HTMLTextAreaElement;
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    });
    await page.keyboard.press("Enter");
    await page.keyboard.type("More words make the field grow taller.");
    const after = await field.evaluate((element) => element.getBoundingClientRect().height);
    expect(after, "the fixture field must actually grow").toBeGreaterThan(before);
    await settle(page);
    const { measurements, words } = await measureField(cdp, page, "#grow-field", "main", "growing field");
    await hoverWord(page, page, words, "main");
    await waitForCard(cdp);
    expectStable(measurements, "growing field");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

test("a banner above the field keeps underlines under their words", async () => {
  const instance = activeHarness();
  const page = instance.page;
  await focusField(page, "#move-field");
  const cdp = await drawInitialLines(instance, page);
  try {
    const before = await page.locator("#move-field").boundingBox();
    await page.evaluate(() => {
      const banner = document.createElement("div");
      banner.className = "banner";
      banner.textContent = "A banner appeared above the field";
      document.getElementById("move-marker")?.after(banner);
    });
    await settle(page);
    const after = await page.locator("#move-field").boundingBox();
    expect(after?.y ?? 0, "the layout change must move the field").toBeGreaterThan((before?.y ?? 0) + 40);
    const { measurements, words } = await measureField(cdp, page, "#move-field", "main", "layout banner");
    await hoverWord(page, page, words, "main");
    await waitForCard(cdp);
    expectStable(measurements, "layout banner");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

test("mouse Apply changes the right text in a scrolled textarea", async () => {
  const instance = activeHarness();
  const page = instance.page;
  const field = page.locator("#apply-scroll-textarea");
  await focusField(page, "#apply-scroll-textarea");
  await field.evaluate((element) => {
    const textarea = element as HTMLTextAreaElement;
    const lineHeight = Number.parseFloat(getComputedStyle(textarea).lineHeight);
    textarea.scrollTop = Math.max(0, lineHeight * 14 - 24);
    element.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  await settle(page);
  const cdp = await instance.context.newCDPSession(page);
  try {
    const { words } = await measureField(cdp, page, "#apply-scroll-textarea", "main", "apply scrolled textarea");
    const before = await field.inputValue();
    await hoverWord(page, page, words, "main");
    await waitForCard(cdp);
    await clickApplyWithMouse(page, cdp);
    await expect(field).toHaveValue(before.replace(WORD, FIXED));
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

test("mouse Apply changes the right text in a scrolled contenteditable", async () => {
  const instance = activeHarness();
  const page = instance.page;
  const field = page.locator("#apply-scroll-rich");
  await focusField(page, "#apply-scroll-rich");
  await field.evaluate((element) => {
    element.scrollTop = 260;
    element.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  await settle(page);
  const cdp = await instance.context.newCDPSession(page);
  try {
    const { words } = await measureField(cdp, page, "#apply-scroll-rich", "main", "apply scrolled contenteditable");
    const before = await field.evaluate((element) => element.textContent ?? "");
    await hoverWord(page, page, words, "main");
    await waitForCard(cdp);
    await clickApplyWithMouse(page, cdp);
    await expect.poll(() => field.evaluate((element) => element.textContent ?? ""))
      .toBe(before.replace(WORD, FIXED));
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

test("mouse Apply changes the right text in a horizontally scrolled input", async () => {
  const instance = activeHarness();
  const page = instance.page;
  const field = page.locator("#apply-scroll-input");
  await focusField(page, "#apply-scroll-input");
  await field.evaluate((element) => {
    const input = element as HTMLInputElement;
    input.setSelectionRange(input.value.length, input.value.length);
    input.scrollLeft = input.scrollWidth;
    input.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  await expect.poll(() => field.evaluate((element) => (element as HTMLInputElement).scrollLeft))
    .toBeGreaterThan(0);
  await settle(page);
  const cdp = await instance.context.newCDPSession(page);
  try {
    const { measurements, words } = await measureField(cdp, page, "#apply-scroll-input", "main", "apply scrolled input");
    const before = await field.inputValue();
    await hoverWord(page, page, words, "main");
    await waitForCard(cdp);
    await clickApplyWithMouse(page, cdp);
    await expect(field).toHaveValue(before.replace(WORD, FIXED));
    expectStable(measurements, "apply scrolled input");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

test("mouse Apply changes the right text after an edit above in a textarea", async () => {
  const instance = activeHarness();
  const page = instance.page;
  const field = page.locator("#apply-edit-textarea");
  await focusField(page, "#apply-edit-textarea");
  const cdp = await drawInitialLines(instance, page);
  try {
    await field.evaluate((element) => (element as HTMLTextAreaElement).setSelectionRange(0, 0));
    await page.keyboard.type("A new first line. ");
    await settle(page);
    const { words } = await measureField(cdp, page, "#apply-edit-textarea", "main", "apply edited textarea");
    const before = await field.inputValue();
    await hoverWordUntilCardSettles(page, page, words, "main", cdp, before);
    await clickApplyWithMouse(page, cdp);
    await expect(field).toHaveValue(before.replace(WORD, FIXED));
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

test("mouse Apply changes the right text after an edit above in a contenteditable", async () => {
  const instance = activeHarness();
  const page = instance.page;
  const field = page.locator("#apply-edit-rich");
  await focusField(page, "#apply-edit-rich");
  const cdp = await drawInitialLines(instance, page);
  try {
    await field.evaluate((element) => {
      element.focus();
      const range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(true);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await page.keyboard.type("A new first line. ");
    await settle(page);
    const { words } = await measureField(cdp, page, "#apply-edit-rich", "main", "apply edited contenteditable");
    const before = await field.evaluate((element) => element.textContent ?? "");
    await hoverWordUntilCardSettles(page, page, words, "main", cdp, before);
    await clickApplyWithMouse(page, cdp);
    await expect.poll(() => field.evaluate((element) => element.textContent ?? ""))
      .toBe(before.replace(WORD, FIXED));
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

test("mouse Apply changes the right text after a trusted edit before the word in an input", async () => {
  const instance = activeHarness();
  const page = instance.page;
  const field = page.locator("#apply-edit-input");
  await focusField(page, "#apply-edit-input");
  const cdp = await drawInitialLines(instance, page);
  try {
    await field.evaluate((element) => (element as HTMLInputElement).setSelectionRange(0, 0));
    await page.keyboard.type("Earlier note. ");
    await settle(page);
    const { measurements, words } = await measureField(cdp, page, "#apply-edit-input", "main", "apply input edit above");
    const before = await field.inputValue();
    await hoverWordUntilCardSettles(page, page, words, "main", cdp, before);
    await clickApplyWithMouse(page, cdp);
    await expect(field).toHaveValue(before.replace(WORD, FIXED));
    expectStable(measurements, "apply input edit above");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});
