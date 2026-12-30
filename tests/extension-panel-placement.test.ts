import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, it } from "vitest";

const ROOT = process.cwd();
const FIXTURE = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><style>" +
  "* { box-sizing: border-box; } body { margin: 0; font: 14px/1.4 system-ui, sans-serif; } " +
  "#field { position: fixed; z-index: 0; margin: 0; padding: 8px; border: 1px solid #d6cec1; border-radius: 12px; font: inherit; resize: none; }" +
  "</style></head><body><textarea id=\"field\" aria-label=\"Writing field\"></textarea></body></html>";

const SHARED_ENTRY = [
  "import { SUGGESTION_UI_CSS } from './src/shared/suggestions/ui/styles';",
  "import { renderBadgeFace } from './src/shared/suggestions/ui/badge-face';",
  "import { renderSuggestionCard } from './src/shared/suggestions/ui/suggestion-card';",
  "import { renderSuggestionWindow } from './src/shared/suggestions/ui/suggestion-window';",
  "import { renderStatusLine } from './src/shared/suggestions/ui/status-line';",
  "import { badgeAccessibleName, badgeTitle, openSuggestionCounts } from './src/shared/suggestions/view-model';",
  "globalThis.GlossWriting = { SUGGESTION_UI_CSS, renderBadgeFace, renderSuggestionCard, renderSuggestionWindow, renderStatusLine, badgeAccessibleName, badgeTitle, openSuggestionCounts };",
].join("\n");

const SHADOW_CAPTURE = "(() => { const attach = Element.prototype.attachShadow; const roots = new WeakMap(); " +
  "Element.prototype.attachShadow = function (options) { const root = attach.call(this, options); if (options && options.mode === 'closed') roots.set(this, root); return root; }; " +
  "globalThis.__panelRoot = () => roots.get(document.querySelector('gloss-writing-panel')) || null; " +
  "globalThis.__cardRoot = () => roots.get(document.querySelector('gloss-ui')) || null; })();";

type PlacementScope = {
  glossUi: {
    setTheme(value: "light" | "dark"): void;
    showCard(anchor: DOMRect, suggestion: object, handlers: object): void;
  };
  glossPanel: {
    setEnabled(value: boolean): void;
    setField(field: HTMLTextAreaElement | null): void;
    render(model: unknown): void;
    showInList(id: string): void;
    widgetElement(): HTMLElement;
  };
  __panelRoot: () => ShadowRoot | null;
  __cardRoot: () => ShadowRoot | null;
};

type Layout = {
  viewport: { width: number; height: number };
  rail: { top: number; left: number; right: number; bottom: number; clientHeight: number; scrollHeight: number; scrollTop: number };
  header: { top: number; bottom: number };
  title: { top: number; bottom: number };
  toggle: { top: number; bottom: number } | null;
  action: { top: number; bottom: number } | null;
  list: { clientHeight: number; scrollHeight: number; scrollTop: number; overflowY: string } | null;
};

const sharedScriptPromise = build({
  stdin: { contents: SHARED_ENTRY, resolveDir: ROOT, sourcefile: "extension-panel-placement-fixture.js", loader: "js" },
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2020",
  write: false,
});

let profile = "";
let context: BrowserContext | null = null;

async function installPanel(page: Page, viewport: { width: number; height: number }, field: { left: number; top: number; width: number; height: number }): Promise<void> {
  await page.setViewportSize(viewport);
  await page.setContent(FIXTURE);
  await page.addScriptTag({ content: (await sharedScriptPromise).outputFiles[0].text });
  await page.addScriptTag({ content: SHADOW_CAPTURE });
  await page.addScriptTag({ path: path.join(ROOT, "extension/content/ui.js") });
  await page.addScriptTag({ path: path.join(ROOT, "extension/content/panel.js") });
  await page.evaluate((frame) => {
    const scope = globalThis as unknown as PlacementScope;
    const field = document.querySelector("#field");
    if (!(field instanceof HTMLTextAreaElement)) throw new Error("Missing fixture field");
    field.style.left = String(frame.left) + "px";
    field.style.top = String(frame.top) + "px";
    field.style.width = String(frame.width) + "px";
    field.style.height = String(frame.height) + "px";
    scope.glossUi.setTheme("light");
    scope.glossPanel.setEnabled(true);
    scope.glossPanel.setField(field);
    scope.glossPanel.render({ compactItems: Array.from({ length: 28 }, (_, index) => ({
      id: "finding-" + index,
      suggestion: {
        id: "finding-" + index,
        category: "error",
        start: 5,
        end: 13,
        original: "somthing",
        replacement: "something " + index,
        reason: "Use the correct spelling.",
        meaningChange: false,
      },
    })), canCheckAll: false });
    scope.glossPanel.widgetElement().click();
  }, field);
}

async function layout(page: Page): Promise<Layout> {
  return page.evaluate(() => {
    const scope = globalThis as unknown as PlacementScope;
    const root = scope.__panelRoot();
    const rail = root?.querySelector(".rail") as HTMLElement | null;
    if (!rail) throw new Error("Suggestion window was not rendered");
    const rect = (element: Element | null): { top: number; bottom: number } | null => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom };
    };
    const box = rail.getBoundingClientRect();
    const list = rail.querySelector(".gs-list") as HTMLElement | null;
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      rail: { top: box.top, left: box.left, right: box.right, bottom: box.bottom, clientHeight: rail.clientHeight, scrollHeight: rail.scrollHeight, scrollTop: rail.scrollTop },
      header: rect(rail.querySelector(".gs-head"))!,
      title: rect(rail.querySelector(".gs-titlerow"))!,
      toggle: rect(rail.querySelector(".gs-more")),
      action: rect(rail.querySelector(".gs-actions button")),
      list: list ? { clientHeight: list.clientHeight, scrollHeight: list.scrollHeight, scrollTop: list.scrollTop, overflowY: getComputedStyle(list).overflowY } : null,
    };
  });
}

async function expand(page: Page): Promise<void> {
  await page.evaluate(() => {
    const root = (globalThis as unknown as PlacementScope).__panelRoot();
    const button = root?.querySelector(".gs-more") as HTMLButtonElement | null;
    if (!button) throw new Error("Show more was not rendered");
    button.click();
  });
}

async function exerciseInternalListScroll(page: Page): Promise<void> {
  await expand(page);
  const before = await layout(page);
  await page.evaluate(() => {
    const scope = globalThis as unknown as PlacementScope;
    const root = scope.__panelRoot();
    const rail = root?.querySelector(".rail") as HTMLElement | null;
    const list = root?.querySelector(".gs-list") as HTMLElement | null;
    if (!rail || !list) throw new Error("Expanded list was not rendered");
    list.scrollTop = list.scrollHeight;
    if (list.scrollTop === 0) rail.scrollTop = rail.scrollHeight;
  });
  const after = await layout(page);
  assert.ok(before.list && after.list, "expanded list must exist");
  assert.ok(after.list.scrollHeight > after.list.clientHeight, "long suggestions must have an internal scroll range: " + JSON.stringify({ before, after }));
  assert.match(after.list.overflowY, /^(auto|scroll)$/u, "suggestions must own the vertical scroll");
  assert.ok(after.list.scrollTop > 0, "the list must scroll without moving the panel");
  assert.equal(after.rail.scrollTop, 0, "the panel header must not scroll with the list");
  assert.ok(Math.abs(after.header.top - before.header.top) < 1, "the panel header must stay fixed while the list scrolls");
  assert.ok(Math.abs(after.title.top - before.title.top) < 1, "the list title must stay fixed while the list scrolls");
  assert.ok(after.toggle && after.toggle.top >= after.rail.top && after.toggle.bottom <= after.rail.bottom, "Show less must remain reachable");
}

describe.runIf(existsSync(chromium.executablePath()))("extension suggestion panel placement", () => {
  beforeEach(async () => {
    profile = await mkdtemp(path.join(tmpdir(), "gloss-extension-panel-placement-"));
    context = await chromium.launchPersistentContext(profile, { headless: true });
  });

  afterEach(async () => {
    await context?.close();
    context = null;
    if (profile) await rm(profile, { recursive: true, force: true });
    profile = "";
  });

  it("keeps compact actions and the expanded list reachable at a small bottom edge", async () => {
    assert.ok(context);
    const page = context.pages()[0] ?? await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await installPanel(page, { width: 360, height: 420 }, { left: 16, top: 380, width: 328, height: 28 });
    const compact = await layout(page);
    assert.ok(compact.rail.left >= 0 && compact.rail.right <= compact.viewport.width, "compact window must stay inside the narrow viewport");
    assert.ok(compact.rail.top >= 0 && compact.rail.bottom <= compact.viewport.height, "compact window must stay above the bottom edge");
    assert.ok(compact.action && compact.action.top >= compact.rail.top && compact.action.bottom <= compact.rail.bottom, "compact suggestion actions must stay reachable");
    await exerciseInternalListScroll(page);
    await page.evaluate(() => {
      const button = (globalThis as unknown as PlacementScope).__panelRoot()?.querySelector<HTMLButtonElement>(".gs-more");
      button?.click();
    });
    const collapsed = await layout(page);
    assert.equal(collapsed.rail.top, compact.rail.top, "Show less must restore the original position");
    assert.equal(collapsed.list, null);
    assert.deepEqual(pageErrors, []);
  }, 60_000);

  it("keeps the list header reachable beside a tall field and its badge", async () => {
    assert.ok(context);
    const page = context.pages()[0] ?? await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await installPanel(page, { width: 600, height: 520 }, { left: 80, top: 140, width: 120, height: 700 });
    const compact = await layout(page);
    assert.ok(compact.rail.left >= 0 && compact.rail.right <= compact.viewport.width, "compact window beside a tall field must stay inside the viewport");
    assert.ok(compact.rail.top >= 0 && compact.rail.bottom <= compact.viewport.height, "compact window beside a tall field must stay inside the viewport height");
    await exerciseInternalListScroll(page);
    assert.deepEqual(pageErrors, []);
  }, 60_000);

  it("opens a rewrite hover card above a word by the corner in a narrow window", async () => {
    assert.ok(context);
    const page = context.pages()[0] ?? await context.newPage();
    await installPanel(page, { width: 300, height: 250 }, { left: 15, top: 210, width: 265, height: 28 });
    const box = await page.evaluate(() => {
      const scope = globalThis as unknown as PlacementScope;
      scope.__panelRoot()?.querySelector<HTMLElement>(".rail")?.remove();
      scope.glossUi.showCard(new DOMRect(240, 212, 34, 20), {
        source: "ai", category: "style", clarityRewrite: true,
        original: "Due to the fact that the parts were late, we did not start.",
        replacement: "The parts were late, so we did not start.",
        reason: "Use a shorter reason clause.",
      }, { apply() {}, dismiss() {}, seeMore() {} });
      const card = scope.__cardRoot()?.querySelector(".gs-card");
      const action = card?.querySelector(".gs-fix");
      if (!card || !action) throw new Error("Rewrite card and action must be rendered");
      const bounds = card.getBoundingClientRect();
      return { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom, action: action.getBoundingClientRect().bottom };
    });
    assert.ok(box.left >= 8 && box.right <= 292 && box.top >= 8);
    assert.ok(box.bottom <= 212 && box.action <= box.bottom);
  }, 60_000);
});
