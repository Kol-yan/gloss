// Scrolled single-line inputs keep their underlines on the flagged words.
//
// The owner's sentence is longer than the field. The test sets the caret to
// the end with the real End key, then walks the field through six states:
// caret at the end, the first flagged word brought to the left edge and to the
// right edge, the second flagged word brought to the left edge and to the
// right edge, and back to the end. Each state measures every flagged word that
// is visible in it. On a phone the first word is hidden at the end, so it is
// measured only after the scroll that brings it into view.
//
// Oracle (independent of the extension mirror): CDP DOM.getDocument with
// pierce reaches the field's user-agent shadow text node; a DOM Range over the
// word, run through Runtime.callFunctionOn, gives the browser's own layout.
// The range is clipped to the field's content box from DOM.getBoxModel, the
// same clip the native paint uses. The extension's underline boxes (.gs-line)
// must match that clipped range within 1 CSS px on the left and on the right.
// No underline may be drawn outside the content box.
//
// Browser zoom 100% and 125%, device scale 1 and 2, desktop 1440x960 and phone
// 390x844. The board field is input[name="newRef"] from the backlog board
// fixture; the plain field is #plain-input from scrolled-input-fixture.ts.
// Proofreading is mocked for "Their" and "should of" only.
//
// Log each state before asserting so a failing run still records the matrix.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { startHarness, type ApiRequest, type ApiResponse, type Harness } from "./harness";
import { HANG_MS, nextFrame, withinFrames } from "./settling";
import { SCROLLED_INPUT_SENTENCE, buildScrolledInputFixture, proofreadBody } from "./scrolled-input-fixture";

type Rect = { x: number; y: number; width: number; height: number };
type CdpNode = {
  nodeName?: string;
  backendNodeId?: number;
  attributes?: string[];
  children?: CdpNode[];
  shadowRoots?: CdpNode[];
};
type ViewportCase = { name: "desktop" | "phone"; size: { width: number; height: number } };
// "bundled-legacy" is the Chromium that ships with Playwright: input clientLeft
// is the border only. "chrome-159-native" is the installed Chrome 159, where
// clientLeft includes the padding (InputClientRectWithoutInlinePadding). The
// spec asserts which mode each browser runs in before it measures anything.
type BrowserCase = {
  name: "bundled-legacy" | "chrome-159-native";
  channel: "chromium" | "chrome";
  args: string[];
  cdpLoad: boolean;
  nativeClient: boolean;
};
type FieldCase = { name: "board" | "plain"; selector: string; tag: "INPUT"; attr: "name" | "id"; value: string };
type Target = "Their" | "should of";
type Entry = "fill" | "type" | "type-lifecycle";
type StateStep =
  | { name: string; kind: "caret-end" }
  | { name: string; kind: "edge"; target: Target; edge: "left" | "right" }
  | { name: string; kind: "back-to-end" }
  | { name: string; kind: "hover" }
  | { name: string; kind: "type-char"; text: string }
  | { name: string; kind: "backspace" };
type Sample = {
  browser: string;
  viewport: string;
  zoom: number;
  dpr: number;
  field: string;
  entry: Entry;
  state: string;
  target: Target;
  status: "pass" | "fail" | "hidden";
  visibleWidth: number;
  raw: Rect | null;
  expected: Rect | null;
  line: Rect | null;
  errLeft: number | null;
  errRight: number | null;
  // Result of the first read, before any polling: a later pass with a first
  // fail means the underline was stale for a moment (elapsedMs says how long).
  firstPass: boolean | null;
  elapsedMs: number;
};
type StateLog = {
  state: string;
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
  lines: number;
  phantomLines: number;
  cardOpen: boolean;
  measured: Target[];
};
type CaseContext = { page: Page; cdp: CDPSession; field: FieldCase };
type Snapshot = {
  raw: Rect | null;
  expected: Rect | null;
  line: Rect | null;
  errLeft: number | null;
  errRight: number | null;
  pass: boolean;
};

const BROWSERS: BrowserCase[] = [
  { name: "bundled-legacy", channel: "chromium", args: [], cdpLoad: false, nativeClient: false },
  {
    name: "chrome-159-native",
    channel: "chrome",
    args: ["--enable-blink-features=InputClientRectWithoutInlinePadding"],
    cdpLoad: true,
    nativeClient: true,
  },
];
const VIEWPORTS: ViewportCase[] = [
  { name: "desktop", size: { width: 1440, height: 960 } },
  { name: "phone", size: { width: 390, height: 844 } },
];
const ZOOMS = [1, 1.25] as const;
const DEVICE_SCALES = [1, 2] as const;
const FIELDS: FieldCase[] = [
  { name: "board", selector: 'input[name="newRef"]', tag: "INPUT", attr: "name", value: "newRef" },
  { name: "plain", selector: "#plain-input", tag: "INPUT", attr: "id", value: "plain-input" },
];
// Scroll states. The field starts at the caret end. Scrolling left from the end
// brings the first flagged word into view; "left edge" and "right edge" name
// where the word sits after the move. Targets are absolute and clamped by the
// browser, so a word near the end of the text may not reach the left edge.
// Every state logs before and after scrollLeft and whether it was clamped.
const STEPS: StateStep[] = [
  { name: "caret-end", kind: "caret-end" },
  { name: "Their-right-edge", kind: "edge", target: "Their", edge: "right" },
  { name: "Their-left-edge", kind: "edge", target: "Their", edge: "left" },
  { name: "back-to-end-1", kind: "back-to-end" },
  { name: "should-of-right-edge", kind: "edge", target: "should of", edge: "right" },
  { name: "should-of-left-edge", kind: "edge", target: "should of", edge: "left" },
  { name: "back-to-end-2", kind: "back-to-end" },
];
// "fill" sets the value in one step. "type" sends one key press per character
// with the caret at the end, which is how the owner wrote the sentence: each
// keystroke scrolls the field to keep the caret visible.
// "type-lifecycle" types the sentence, then hovers a flagged word to open its
// card, types one character at the caret end and deletes it. No scroll is set
// by the test and no extra event is sent: each state is read as it stands.
const ENTRIES: Entry[] = ["fill", "type", "type-lifecycle"];
const LIFECYCLE_STEPS: StateStep[] = [
  { name: "typed-caret-end", kind: "caret-end" },
  { name: "hover-card-open", kind: "hover" },
  { name: "type-last-char", kind: "type-char", text: "x" },
  { name: "delete-last-char", kind: "backspace" },
];
const TARGETS: Target[] = ["Their", "should of"];
const TOLERANCE_PX = 1;
const MIN_VISIBLE_PX = 4;
const EDGE_MARGIN_PX = 16;
const SHOTS_DIR = process.env.GLOSS_E_SHOTS_DIR?.trim() ?? "";
const SHOT_PHASE = process.env.GLOSS_E_SHOT_PHASE?.trim() || "after";
const SHOT_STATES = new Set(["caret-end", "Their-right-edge"]);
const runFile = promisify(execFile);

let packageParent = "";
let packageDirectory = "";
let boardHtml = "";
let boardCss = "";

test.describe.configure({ timeout: 900_000 });

test.beforeAll(async () => {
  boardHtml = await readFile(path.resolve("tests/fixtures/backlog-board-page.html"), "utf8");
  boardCss = await readFile(path.resolve("tests/fixtures/backlog-board-page.css"), "utf8");
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-scrolled-input-package-"));
  packageDirectory = path.join(packageParent, "extension");
  await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "",
      NODE_ENV: "test",
      GLOSS_EXTENSION_PACKAGE_OUT: packageDirectory,
    },
  });
  // The isolated test package uses the tabs API to set real browser zoom.
  // This permission is test-only and never enters the product.
  const manifestPath = path.join(packageDirectory, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { permissions: string[] };
  manifest.permissions = [...new Set([...manifest.permissions, "tabs"])];
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
});

test.afterAll(async () => {
  if (packageParent) await rm(packageParent, { recursive: true, force: true });
});

for (const browser of BROWSERS) {
  for (const viewport of VIEWPORTS) {
    for (const zoom of ZOOMS) {
      for (const dpr of DEVICE_SCALES) {
        for (const field of FIELDS) {
          for (const entry of ENTRIES) {
            test(`E- ${browser.name} ${field.name} input keeps underlines on scrolled flagged words (${viewport.name}, ${zoom * 100}% zoom, DPR ${dpr}, ${entry})`, async () => {
              let problems: string[];
              try {
                problems = await runCase(browser, viewport, zoom, dpr, field, entry);
              } catch (error) {
                // CI installs only the bundled Chromium: when the installed
                // Chrome distribution is absent the native browser cannot
                // launch at all. Skip those cases with a clear reason; any
                // other error (including a mode or geometry mismatch) fails.
                if (browser.nativeClient && isMissingChromeDistribution(error)) {
                  test.skip(true, `Installed Chrome is unavailable: ${(error as Error).message.split("\n")[0]}`);
                  return;
                }
                throw error;
              }
              expect(problems, `${browser.name} scrolled ${field.name} input (${viewport.name}, ${zoom * 100}% zoom, DPR ${dpr}, ${entry})`).toEqual([]);
            });
          }
        }
      }
    }
  }
}

function isMissingChromeDistribution(error: unknown): boolean {
  // Only a missing browser distribution skips: a mode or geometry mismatch,
  // a failed assertion or a DevTools protocol error always fails.
  const message = error instanceof Error ? error.message : String(error);
  return /Chromium distribution .* is not found|executable doesn't exist.*[Cc]hrome/i.test(message);
}

function proofreadMock(request: ApiRequest): ApiResponse | undefined {
  if (request.path !== "/api/proofread") return undefined;
  const body = request.body as { text?: unknown; sentences?: unknown; memoryOnly?: unknown } | null;
  // Wave 2 activation sends one memory-only lookup carrying sentences and no
  // text. The engine does not know them, so every index comes back unknown
  // and the sentences stay pending for the first real edit.
  if (body?.memoryOnly === true) {
    const sentences = Array.isArray(body.sentences) ? body.sentences : [];
    return { body: { textHash: "a".repeat(64), suggestions: [], unknown: sentences.map((_, index) => index) } };
  }
  const text = body?.text;
  if (typeof text !== "string") return { status: 400, body: { error: { code: "invalid_request" } } };
  return { body: proofreadBody(text) };
}

async function runCase(
  browser: BrowserCase,
  viewport: ViewportCase,
  zoom: 1 | 1.25,
  dpr: 1 | 2,
  field: FieldCase,
  entry: Entry,
): Promise<string[]> {
  const instance = await startHarness({
    checkerReady: true,
    extensionPath: packageDirectory,
    fixtureHtml: field.name === "board" ? boardHtml : buildScrolledInputFixture(),
    fixturePages: field.name === "board" ? { "/backlog-board-page.css": boardCss } : undefined,
    viewport: viewport.size,
    deviceScaleFactor: dpr,
    onApiRequest: proofreadMock,
    browserChannel: browser.channel,
    browserArgs: browser.args,
    loadExtensionWithCdp: browser.cdpLoad,
  });
  const problems: string[] = [];
  const samples: Sample[] = [];
  const states: StateLog[] = [];
  let cdp: CDPSession | null = null;
  try {
    cdp = await instance.context.newCDPSession(instance.page);
    const ctx: CaseContext = { page: instance.page, cdp, field };
    await instance.page.evaluate(() => document.fonts.ready.then(() => undefined));
    await setBrowserZoom(instance, zoom, viewport.size.width);
    if (entry === "fill") {
      await instance.page.locator(field.selector).fill(SCROLLED_INPUT_SENTENCE);
      await instance.page.locator(field.selector).focus();
      // A programmatic fill is not an edit, so wave 2 sends only the
      // memory-only lookup for it. One trusted typed character and its
      // deletion restore the exact sentence and arm the model check the
      // geometry assertions need.
      await instance.page.keyboard.press("End");
      await instance.page.keyboard.type("x");
      await instance.page.keyboard.press("Backspace");
    } else {
      await instance.page.locator(field.selector).fill("");
      await instance.page.locator(field.selector).focus();
      await instance.page.keyboard.type(SCROLLED_INPUT_SENTENCE, { delay: 0 });
    }
    await instance.page.keyboard.press("End");
    await settle(instance.page);

    const setup = await scrollState(ctx);
    const caret = await instance.page.locator(field.selector).evaluate((node, sentence) => {
      const input = node as HTMLInputElement;
      const style = getComputedStyle(input);
      return {
        selectionStart: input.selectionStart,
        selectionEnd: input.selectionEnd,
        exactSentence: input.value === sentence,
        devicePixelRatio: window.devicePixelRatio,
        clientLeft: input.clientLeft,
        clientWidth: input.clientWidth,
        paddingLeft: parseFloat(style.paddingLeft),
        borderLeft: parseFloat(style.borderLeftWidth),
      };
    }, SCROLLED_INPUT_SENTENCE);
    const apiPaths: Record<string, number> = {};
    for (const request of instance.apiRequests) apiPaths[request.path] = (apiPaths[request.path] ?? 0) + 1;
    console.log(`[scrolled-input-setup] ${JSON.stringify({ browser: browser.name, viewport: viewport.name, zoom: zoom * 100, dpr, field: field.name, entry, ...setup, ...caret, apiPaths })}`);
    // Client mode: legacy clientLeft is the border; native clientLeft also holds the padding.
    const expectedClientLeft = browser.nativeClient ? caret.borderLeft + caret.paddingLeft : caret.borderLeft;
    if (Math.abs(caret.clientLeft - expectedClientLeft) > 0.5) {
      problems.push(`setup: ${browser.name} expects clientLeft ${expectedClientLeft} px but the field reports ${caret.clientLeft} px`);
    }
    if (!(setup.scrollWidth > setup.clientWidth && setup.scrollLeft > 0)) {
      problems.push(`setup: caret at the end did not scroll the field (${JSON.stringify(setup)})`);
    }
    if (!caret.exactSentence || caret.selectionStart !== SCROLLED_INPUT_SENTENCE.length
      || caret.selectionEnd !== SCROLLED_INPUT_SENTENCE.length) {
      problems.push("setup: expected the exact sentence with the caret at the end");
    }
    if (Math.abs(caret.devicePixelRatio - dpr * zoom) > 0.01) {
      problems.push(`setup: expected devicePixelRatio ${dpr * zoom}, received ${caret.devicePixelRatio}`);
    }
    if (!await waitForLines(ctx)) problems.push("no answered underline over the field");
    const proofreadSeen = instance.apiRequests.filter((request) => request.path === "/api/proofread").length;
    console.log(`[scrolled-input-setup-lines] ${JSON.stringify({ viewport: viewport.name, zoom: zoom * 100, dpr, field: field.name, entry, proofreadSeen, lines: (await overlappingLines(cdp, await fieldBoxOf(instance.page, field))).length })}`);

    for (const step of entry === "type-lifecycle" ? LIFECYCLE_STEPS : STEPS) {
      const startedAt = Date.now();
      await runStep(ctx, step);
      await settle(instance.page);
      const stateSamples: Sample[] = [];
      for (const target of TARGETS) {
        const sample = await measureTarget(ctx, target, startedAt);
        stateSamples.push({
          browser: browser.name,
          viewport: viewport.name,
          zoom: zoom * 100,
          dpr,
          field: field.name,
          entry,
          state: step.name,
          target,
          ...sample,
        });
        console.log(`[scrolled-input] ${JSON.stringify(stateSamples[stateSamples.length - 1])}`);
      }
      samples.push(...stateSamples);

      const content = await contentBox(cdp, field);
      const lines = await overlappingLines(cdp, await fieldBoxOf(instance.page, field), true);
      const phantomLines = lines.filter((line) =>
        line.x < content.x - TOLERANCE_PX || line.x + line.width > content.x + content.width + TOLERANCE_PX).length;
      const scroll = await scrollState(ctx);
      const stateLog: StateLog = {
        state: step.name,
        scrollLeft: scroll.scrollLeft,
        scrollWidth: scroll.scrollWidth,
        clientWidth: scroll.clientWidth,
        lines: lines.length,
        phantomLines,
        cardOpen: await cardOpen(cdp),
        measured: stateSamples.filter((sample) => sample.status !== "hidden").map((sample) => sample.target),
      };
      states.push(stateLog);
      if (stateLog.measured.length === 0) problems.push(`${step.name}: no flagged word is visible to measure`);
      if (phantomLines > 0) problems.push(`${step.name}: ${phantomLines} underline(s) drawn outside the content box`);
      for (const sample of stateSamples) {
        if (sample.status === "fail") {
          problems.push(`${step.name} ${sample.target}: left edge off by ${sample.errLeft?.toFixed(2) ?? "n/a"} px, right edge off by ${sample.errRight?.toFixed(2) ?? "n/a"} px (tolerance ${TOLERANCE_PX} px)`);
        }
      }
      if (entry === "type" && SHOT_STATES.has(step.name)) {
        await saveShot(instance, browser, field, viewport, zoom, dpr, step.name);
      }
    }

    // The lifecycle entry never scrolls on purpose, so a word hidden at the
    // end of a phone field stays hidden; only the scroll matrix must cover both.
    if (entry !== "type-lifecycle") {
      const deltas = states.slice(1).map((state, index) => state.scrollLeft - states[index].scrollLeft);
      if (!deltas.some((delta) => delta < -1) || !deltas.some((delta) => delta > 1)) {
        problems.push("expected the field to scroll in both directions");
      }
      for (const target of TARGETS) {
        if (!samples.some((sample) => sample.target === target && sample.status !== "hidden")) {
          problems.push(`${target}: never visible in any state`);
        }
      }
    }
  } finally {
    console.log(`[scrolled-input-case] ${JSON.stringify({ browser: browser.name, viewport: viewport.name, zoom: zoom * 100, dpr, field: field.name, entry, states, problems })}`);
    await cdp?.detach().catch(() => undefined);
    await setBrowserZoom(instance, 1, viewport.size.width).catch(() => undefined);
    await instance.close();
  }
  return problems;
}

async function runStep(ctx: CaseContext, step: StateStep): Promise<void> {
  if (step.kind === "caret-end") {
    await ctx.page.keyboard.press("End");
    return;
  }
  if (step.kind === "type-char") {
    await ctx.page.keyboard.type(step.text);
    return;
  }
  if (step.kind === "backspace") {
    await ctx.page.keyboard.press("Backspace");
    return;
  }
  if (step.kind === "hover") {
    // Hover the underline of the first flagged word that is visible: the card
    // opens from the underline's hit area, not from the glyphs.
    for (const target of TARGETS) {
      const snap = await readSnapshot(ctx, target);
      if (snap.line && snap.expected && snap.expected.width >= MIN_VISIBLE_PX) {
        await ctx.page.mouse.move(snap.line.x + snap.line.width / 2, snap.line.y + snap.line.height / 2);
        const deadline = Date.now() + HANG_MS;
        while (!await cardOpen(ctx.cdp) && Date.now() < deadline) await nextFrame(ctx.page);
        console.log(`[scrolled-input-hover] ${JSON.stringify({ target, line: snap.line, cardOpen: await cardOpen(ctx.cdp) })}`);
        return;
      }
    }
    console.log("[scrolled-input-hover] no visible underline to hover");
    return;
  }
  if (step.kind === "back-to-end") {
    await ctx.page.locator(ctx.field.selector).evaluate((node) => {
      (node as HTMLInputElement).scrollLeft = (node as HTMLInputElement).scrollWidth;
    });
    return;
  }
  // Absolute target: the word's start (left edge) or end (right edge) sits
  // EDGE_MARGIN_PX inside the content box. Start and end in content coordinates
  // come from the oracle at the current scroll: the content box's left edge plus
  // the word offset minus scrollLeft gives the viewport position.
  const raw = (await oracleRects(ctx.cdp, ctx.field, step.target))[0];
  if (!raw) throw new Error(`The oracle cannot find "${step.target}" in ${ctx.field.selector}`);
  const content = await contentBox(ctx.cdp, ctx.field);
  const before = await scrollState(ctx);
  const startInContent = raw.x - content.x + before.scrollLeft;
  const endInContent = startInContent + raw.width;
  const wanted = step.edge === "left"
    ? startInContent - EDGE_MARGIN_PX
    : endInContent - content.width + EDGE_MARGIN_PX;
  await ctx.page.locator(ctx.field.selector).evaluate((node, value) => {
    (node as HTMLInputElement).scrollLeft = value;
  }, wanted);
  const after = await scrollState(ctx);
  console.log(`[scrolled-input-scroll] ${JSON.stringify({
    target: step.target,
    edge: step.edge,
    scrollLeftBefore: before.scrollLeft,
    wanted,
    scrollLeftAfter: after.scrollLeft,
    clamped: Math.abs(after.scrollLeft - wanted) > TOLERANCE_PX,
  })}`);
}

async function measureTarget(ctx: CaseContext, target: Target, startedAt: number): Promise<Omit<Sample, "browser" | "viewport" | "zoom" | "dpr" | "field" | "entry" | "state" | "target">> {
  const first = await readSnapshot(ctx, target);
  const visible = (value: Snapshot): boolean => value.expected !== null && value.expected.width >= MIN_VISIBLE_PX;
  const snap = first.pass || !visible(first) ? first
    : await withinFrames(ctx.page, () => readSnapshot(ctx, target), (value) => !visible(value) || value.pass);
  const status: Sample["status"] = !visible(snap) ? "hidden" : snap.pass ? "pass" : "fail";
  return {
    status,
    visibleWidth: snap.expected?.width ?? 0,
    raw: snap.raw,
    expected: snap.expected,
    line: snap.line,
    errLeft: snap.errLeft,
    errRight: snap.errRight,
    firstPass: visible(first) ? first.pass : null,
    elapsedMs: Date.now() - startedAt,
  };
}

async function readSnapshot(ctx: CaseContext, target: Target): Promise<Snapshot> {
  const raw = (await oracleRects(ctx.cdp, ctx.field, target))[0] ?? null;
  const content = await contentBox(ctx.cdp, ctx.field);
  const view = await ctx.page.evaluate(() => ({ x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }));
  // A word hidden by the content box or the viewport has no expected rect.
  const clipped = raw ? intersect(raw, content) : null;
  const expected = clipped ? intersect(clipped, view) : null;
  const lines = await overlappingLines(ctx.cdp, await fieldBoxOf(ctx.page, ctx.field));
  let line: Rect | null = null;
  let bestScore = -Infinity;
  if (expected) {
    for (const candidate of lines) {
      const overlap = Math.max(0, Math.min(candidate.x + candidate.width, expected.x + expected.width) - Math.max(candidate.x, expected.x));
      const edgeError = Math.abs(candidate.x - expected.x) + Math.abs((candidate.x + candidate.width) - (expected.x + expected.width));
      if (overlap - edgeError > bestScore) {
        bestScore = overlap - edgeError;
        line = candidate;
      }
    }
  }
  const errLeft = expected && line ? Math.abs(line.x - expected.x) : null;
  const errRight = expected && line ? Math.abs((line.x + line.width) - (expected.x + expected.width)) : null;
  const pass = errLeft !== null && errRight !== null && errLeft <= TOLERANCE_PX && errRight <= TOLERANCE_PX;
  return { raw, expected, line, errLeft, errRight, pass };
}

// The model has answered: words are underlined and no sentence waits any more.
async function waitForLines(ctx: CaseContext): Promise<boolean> {
  const deadline = Date.now() + HANG_MS;
  while (Date.now() < deadline) {
    const box = await fieldBoxOf(ctx.page, ctx.field);
    const [words, all] = [await overlappingLines(ctx.cdp, box), await overlappingLines(ctx.cdp, box, true)];
    if (words.length > 0 && all.length === words.length) return true;
    await nextFrame(ctx.page);
  }
  return false;
}

async function overlappingLines(cdp: CDPSession, fieldBox: Rect, withWaiting = false): Promise<Rect[]> {
  return (await underlineRects(cdp, withWaiting)).filter((line) =>
    line.x + line.width > fieldBox.x && line.x < fieldBox.x + fieldBox.width
    && line.y >= fieldBox.y - 2 && line.y <= fieldBox.y + fieldBox.height + 2);
}

// The suggestion card is a dialog inside the extension's closed UI shadow root.
async function cardOpen(cdp: CDPSession): Promise<boolean> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpNode };
  const attr = (node: CdpNode, name: string): string | undefined => {
    const attrs = node.attributes ?? [];
    const index = attrs.indexOf(name);
    return index >= 0 ? attrs[index + 1] : undefined;
  };
  return descendants(root).some((node) =>
    node.nodeName === "DIV" && attr(node, "role") === "dialog" && attr(node, "aria-label") === "Writing suggestion");
}

async function scrollState(ctx: CaseContext): Promise<{ scrollLeft: number; scrollWidth: number; clientWidth: number }> {
  return ctx.page.locator(ctx.field.selector).evaluate((node) => ({
    scrollLeft: (node as HTMLInputElement).scrollLeft,
    scrollWidth: (node as HTMLInputElement).scrollWidth,
    clientWidth: (node as HTMLInputElement).clientWidth,
  }));
}

async function fieldBoxOf(page: Page, field: FieldCase): Promise<Rect> {
  const box = await page.locator(field.selector).boundingBox();
  if (!box) throw new Error(`The field ${field.selector} is not visible`);
  return box;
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
  await expect.poll(() => page.evaluate((width) => width / window.innerWidth, viewportWidth), { timeout: HANG_MS })
    .toBeCloseTo(factor, 1);
}

async function settle(page: Page): Promise<void> {
  await nextFrame(page);
  await nextFrame(page);
}

async function saveShot(
  instance: Harness,
  browser: BrowserCase,
  field: FieldCase,
  viewport: ViewportCase,
  zoom: 1 | 1.25,
  dpr: 1 | 2,
  state: string,
): Promise<void> {
  if (!SHOTS_DIR) return;
  await mkdir(SHOTS_DIR, { recursive: true });
  const name = `E-scrolled-input-${SHOT_PHASE}-${browser.name}-${field.name}-${viewport.name}-z${zoom * 100}-dpr${dpr}-${state}.png`;
  // Capture the viewport in device pixels. Cropping with CSS coordinates
  // would cut out the field when browser zoom differs from 100%.
  await instance.page.screenshot({ path: path.join(SHOTS_DIR, name) });
}

function descendants(node: CdpNode): CdpNode[] {
  return [...(node.children ?? []), ...(node.shadowRoots ?? [])]
    .flatMap((child) => [child, ...descendants(child)]);
}

function findField(root: CdpNode, field: FieldCase): CdpNode | null {
  return descendants(root).find((node) => {
    if (node.nodeName !== field.tag) return false;
    const attrs = node.attributes ?? [];
    const index = attrs.indexOf(field.attr);
    return index >= 0 && attrs[index + 1] === field.value;
  }) ?? null;
}

// Oracle: a DOM Range over the word inside the field's own UA shadow text node.
// Only CDP can reach that node (the UA root is closed to page script).
async function oracleRects(cdp: CDPSession, field: FieldCase, needle: string): Promise<Rect[]> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpNode };
  const node = findField(root, field);
  if (!node) throw new Error(`The oracle cannot find ${field.selector} in the CDP tree`);
  const textNodes = descendants(node).filter((child) => child.nodeName === "#text" && child.backendNodeId);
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
        functionDeclaration: `function () {
          const needle = ${JSON.stringify(needle)};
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

// The native paint clip: the content box from the browser's box model. Input
// glyphs are painted inside it, not under the padding or border.
async function contentBox(cdp: CDPSession, field: FieldCase): Promise<Rect> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpNode };
  const node = findField(root, field);
  if (!node?.backendNodeId) throw new Error(`No CDP node for ${field.selector}`);
  const model = await cdp.send("DOM.getBoxModel", { backendNodeId: node.backendNodeId }) as {
    model?: { content?: number[] };
  };
  const quad = model.model?.content;
  if (!quad || quad.length < 8) throw new Error(`No content box for ${field.selector}`);
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

// A sentence that waits for its answer has one marker over its whole length.
// It is no underline of a word, but it must stay inside the field as well.
async function underlineRects(cdp: CDPSession, withWaiting: boolean): Promise<Rect[]> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpNode };
  const lines = descendants(root).filter((node) => {
    const attrs = node.attributes ?? [];
    const index = attrs.indexOf("class");
    const classes = index >= 0 ? attrs[index + 1]?.split(/\s+/u) ?? [] : [];
    return node.backendNodeId && classes.includes("gs-line") && (withWaiting || !classes.includes("is-waiting"));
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

function dedupe(rects: Rect[]): Rect[] {
  const seen = new Set<string>();
  return rects.filter((rect) => {
    const key = [rect.x, rect.y, rect.width, rect.height].map((n) => n.toFixed(3)).join(",");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function intersect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}
