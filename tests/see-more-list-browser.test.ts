import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// See more on a card opens the whole list on the same suggestion, and a changed
// sentence reads the same everywhere: on the shipped Mac pages and styles, the
// shipped scripts of the extension and the real component of the web editor.
// A headless browser with a fresh profile; nothing is sent anywhere.

const root = resolve(__dirname, "..");
const read = (name: string) => readFileSync(join(root, name), "utf8");
// Set to keep pictures of what the checks look at.
const SHOTS = process.env.GLOSS_SEE_MORE_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const bundle = (contents: string) => buildSync({
  stdin: { contents, resolveDir: root, loader: "tsx" }, bundle: true, format: "iife", write: false, logLevel: "silent",
  jsx: "automatic", loader: { ".css": "empty" }, alias: { "@": join(root, "src") }, define: { "process.env.NODE_ENV": '"production"' },
}).outputFiles[0].text;

const BRIDGE = `window.__handlers = {}; window.__calls = [];
window.__TAURI__ = { core: { invoke(cmd, args) { window.__calls.push([cmd, args]); return Promise.resolve(cmd === "panel_state" ? { phase: "idle" } : null); } },
  event: { listen(name, handler) { (window.__handlers[name] ||= []).push(handler); return Promise.resolve(() => {}); } } };
window.__emit = (name, payload) => (window.__handlers[name] || []).forEach((handler) => handler({ payload }));
const attach = Element.prototype.attachShadow;
Element.prototype.attachShadow = function (options) { const made = attach.call(this, options); if (this.localName === "gloss-writing-panel") window.__root = made; return made; };`;

type Box = { left: number; top: number; right: number; bottom: number };
type Scope = {
  __emit: (name: string, payload: unknown) => void;
  __calls: Array<[string, Record<string, unknown> | undefined]>;
  __root?: ShadowRoot;
  __draw: (items: unknown[]) => void;
  glossPanel: Record<string, (...values: unknown[]) => unknown>;
};

const style = (id: string, original: string, replacement: string, reason: string) =>
  ({ id, original, replacement, reason, category: "style", source: "ai", clarityRewrite: true });
const fix = (id: string, original: string, replacement: string) =>
  ({ id, original, replacement, reason: "Spelling.", category: "error", source: "local" });
const SHORT = style("style-short", "Our company possesses a big quantity of experience in the sphere of web design.",
  "Our company has a lot of experience in web design.", "The phrase is wordy and unnatural.");
const LONG = style("style-long",
  "At the present moment we are carrying out the analysis of the results of the survey that was sent to all of our customers in the month of November.",
  "We are currently analyzing the results of the survey sent to all our customers in November.", "Nouns made from verbs make the sentence heavy.");
const WHOLE = style("style-whole", "In the case that you will have questions, do not hesitate to make a contact with me at any time.",
  "If you have any questions, please write to me.", "The shorter version sounds more natural.");
const HUGE = style("style-huge", `${LONG.original.slice(0, -1)}, ${LONG.original.toLowerCase()}`.repeat(3),
  `${LONG.replacement.slice(0, -1)}, ${LONG.replacement.toLowerCase()}`.repeat(3), "The sentence is long.");
const WORD = { id: "word", original: "carry on", replacement: "carry on", reason: "", meaning: "to continue doing something",
  category: "expression", source: "ai", origin: "learning" };
const LETTER = [fix("wrote", "have wrote", "wrote"), SHORT, fix("work", "works", "work"), LONG, WORD, fix("month", "january", "January"), WHOLE];

async function start(): Promise<BrowserContext | null> {
  const profile = mkdtempSync(join(tmpdir(), "gloss-see-more-"));
  try {
    const context = await chromium.launchPersistentContext(profile, { headless: true, deviceScaleFactor: 2, viewport: { width: 700, height: 460 } });
    context.on("close", () => rmSync(profile, { recursive: true, force: true }));
    return context;
  } catch {
    rmSync(profile, { recursive: true, force: true });
    return null;
  }
}

const context = await start();

describe.runIf(context !== null)("a changed sentence and See more", { timeout: 60_000 }, () => {
  let server: Server;
  let origin = "";

  beforeAll(async () => {
    const files: Record<string, [string, string]> = {
      "/mac": ["text/html", read("desktop/panel.html")],
      "/src/panel.ts": ["text/javascript", bundle('import "./desktop/src/panel";')],
      ...Object.fromEntries(["styles", "suggestion-ui", "mac-surfaces"].map((name) =>
        [`/src/${name}.css`, ["text/css", read(`desktop/src/${name}.css`)]])),
      "/extension": ["text/html", '<textarea id="field" style="position:fixed;left:20px;top:20px;width:660px;height:400px"></textarea><script src="/shared.js"></script><script src="/ui.js"></script><script src="/panel.js"></script>'],
      "/shared.js": ["text/javascript", bundle(`
        import * as W from "./extension/packaging/writing-api"; globalThis.GlossWriting ??= W;`)],
      "/ui.js": ["text/javascript", read("extension/content/ui.js")],
      "/panel.js": ["text/javascript", read("extension/content/panel.js")],
      "/card": ["text/html", '<link rel="stylesheet" href="/src/suggestion-ui.css"><body style="margin:20px"><div id="card" style="width:320px"></div><script src="/card.js"></script>'],
      "/card.js": ["text/javascript", bundle(`
        import { renderSuggestionCard } from "./src/shared/suggestions/ui/suggestion-card";
        window.__draw = ([view]) => renderSuggestionCard(document.getElementById("card"), view, { accept() {}, dismiss() {}, seeMore() {} });`)],
      "/editor": ["text/html", '<div id="app" style="width:340px"></div><style>.select-none{user-select:none}.sr-only{position:absolute;width:1px;height:1px;overflow:hidden}</style><script src="/editor.js"></script>'],
      "/editor.js": ["text/javascript", bundle(`
        import { createRoot } from "react-dom/client";
        import { flushSync } from "react-dom";
        import { SuggestionRail } from "./src/features/editor/suggestion-rail";
        const app = createRoot(document.getElementById("app"));
        const nothing = () => {};
        window.__draw = (items) => flushSync(() => app.render(<SuggestionRail suggestions={items} text={items[0].original} activeId={items[0].id}
          canUndo={false} notice={null} textIsEmpty={false} checkedClean={false} learningExpressions={[]} practiceHref="/practice"
          onActivate={nothing} onDeactivate={nothing} onFocusCard={nothing} onApply={nothing} onDismiss={nothing} onUndo={nothing} />));`)],
    };
    server = createServer((request, response) => {
      const file = files[request.url ?? ""];
      if (!file) return void response.writeHead(404).end();
      response.writeHead(200, { "content-type": `${file[0]}; charset=utf-8` }).end(file[1]);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await context!.addInitScript(BRIDGE);
  }, 60_000);

  afterAll(async () => {
    await context?.close();
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  });

  const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) }); };

  async function mac(items: Array<{ id: string }>, open: string | null, size = { width: 300, height: 420 }) {
    const page = await context!.newPage();
    await page.setViewportSize(size);
    await page.goto(`${origin}/mac`);
    const draw = (extra: object) => page.evaluate(([list, more]) =>
      (window as unknown as Scope).__emit("compact-view", JSON.stringify({ token: 7, items: list, ...(more as object) })),
    [items.map((item, token) => ({ ...item, token })), extra] as const);
    await draw(open ? { open } : {});
    return { page, draw };
  }

  async function extension(items: Array<{ id: string }>, open: string, size: { width: number; height: number }, words: Box | null = null, extra: object = {}) {
    const page = await context!.newPage();
    await page.setViewportSize(size);
    await page.goto(`${origin}/extension`);
    await page.evaluate(([list, id, rect, more]) => {
      const { glossPanel } = window as unknown as Scope;
      const field = document.querySelector<HTMLElement>("#field")!;
      field.style.height = `${window.innerHeight - 60}px`;
      field.style.width = `${window.innerWidth - 40}px`;
      glossPanel.setEnabled(true);
      glossPanel.setField(field);
      glossPanel.render({ compactItems: (list as Array<{ id: string }>).map((item) => ({ id: item.id, suggestion: item })), ...(more as object) },
        { wordsRect: () => rect });
      glossPanel.showInList(id);
    }, [items, open, words, extra] as const);
    return page;
  }

  // The window settles on its size within a frame or two.
  /** Where the open suggestion and its buttons are within the list. */
  const opened = (page: Page) => page.evaluate(() => {
    const scope = (window as unknown as Scope).__root ?? document;
    const list = scope.querySelector(".gs-list")!;
    const edge = list.getBoundingClientRect();
    const rows = [...scope.querySelectorAll(".gs-item")];
    const item = rows[0].getBoundingClientRect();
    const buttons = rows[0].querySelector(".gs-actions")!.getBoundingClientRect();
    const box = scope.querySelector(".gs-window")!.getBoundingClientRect();
    const on = (rect: DOMRect) => rect.top >= edge.top - 1 && rect.bottom <= edge.bottom + 1 && rect.top >= 0 && rect.bottom <= window.innerHeight;
    return {
      open: rows.length, closed: scope.querySelectorAll(".gs-row").length, id: rows[0].closest("[data-id]")?.getAttribute("data-id") ?? null,
      whole: on(item), buttons: on(buttons), start: Math.round(item.top - edge.top),
      window: { left: box.left, top: box.top, right: box.right, bottom: box.bottom },
    };
  });

  const KINDS = [["an error", "month"], ["Style", "style-long"], ["a word to learn", "word"]] as const;

  it.each(KINDS)("the Mac window opens as the list on %s, whole and with its buttons", async (_name, id) => {
    const { page, draw } = await mac(LETTER, id);
    await expect.poll(async () => (await opened(page)).whole).toBe(true);
    const at = LETTER.findIndex((item) => item.id === id);
    expect(await opened(page)).toMatchObject({ open: 1, closed: LETTER.length - 1, id, whole: true, buttons: true });
    expect(await page.evaluate(() => (window as unknown as Scope).__calls.filter(([name]) => name === "compact_preview").pop()?.[1]),
      "its sentence is asked to be tinted").toEqual({ token: at });
    await shot(page, `mac-list-${id}`);
    // The window gets its real size a moment later, here a low one.
    await page.setViewportSize({ width: 300, height: 300 });
    await expect.poll(async () => (await opened(page)).buttons).toBe(true);
    // A later answer of the check leaves the reader alone.
    await page.locator(".gs-list").hover();
    await page.mouse.wheel(0, -2000);
    await expect.poll(() => page.evaluate(() => document.querySelector(".gs-list")!.scrollTop)).toBe(0);
    await draw({ checking: true });
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => document.querySelector(".gs-list")!.scrollTop)).toBe(0);
    await page.close();
  });

  it("the badge still opens one suggestion at a time", async () => {
    const { page } = await mac(LETTER, null);
    expect(await page.locator(".gs-row").count()).toBe(0);
    expect(await page.locator(".gs-window.is-list").count()).toBe(0);
    expect(await page.locator(".gs-count").textContent(), "all suggestions").toBe(String(LETTER.length));
    await page.close();
  });

  it.each(KINDS)("the extension opens the list on %s and keeps off its words", async (_name, id) => {
    const words = { left: 30, top: 330, right: 640, bottom: 372 };
    const page = await extension(LETTER, id, { width: 700, height: 460 }, words);
    await expect.poll(async () => (await opened(page)).buttons).toBe(true);
    const now = await opened(page);
    expect(now).toMatchObject({ open: 1, closed: LETTER.length - 1, id, buttons: true });
    expect(now.window.bottom <= words.top || now.window.top >= words.bottom, JSON.stringify(now.window)).toBe(true);
    await shot(page, `extension-list-${id}`);
    await page.close();
  });

  it("a low screen keeps the buttons in sight, also under everything the list can carry", async () => {
    const extras = { heldBack: true, notChecked: "A part of the text is not checked.", fixAllIds: ["wrote", "work", "month"] };
    for (const size of [{ width: 700, height: 320 }, { width: 390, height: 420 }]) {
      for (const item of [LONG, HUGE]) {
        const page = await extension([...LETTER.filter(({ id }) => id !== item.id), item], item.id, size, null, extras);
        await expect.poll(async () => (await opened(page)).buttons, { message: `${item.id} ${size.width}x${size.height}` }).toBe(true);
        await shot(page, `extension-low-${item.id}-${size.width}`);
        await page.close();
      }
    }
  });

  it("a closed row shows its first change within three lines", async () => {
    const open = fix("first", "teh", "the");
    const { page } = await mac([open, ...LETTER, HUGE], "first", { width: 300, height: 900 });
    const rows = await page.evaluate(() => [...document.querySelectorAll(".gs-row")].map((row) => {
      const text = row.querySelector<HTMLElement>(".gs-row-text")!;
      const box = text.getBoundingClientRect();
      const seen = (node: Element | null) => {
        const first = node?.getClientRects()[0];
        return first ? first.top >= box.top - 1 && first.bottom <= box.bottom + 3 : null;
      };
      const change = [...text.querySelectorAll("del, ins")];
      return {
        id: row.closest("[data-id]")?.getAttribute("data-id"), lines: Math.round(box.height / parseFloat(getComputedStyle(text).lineHeight)),
        old: seen(text.querySelector("del")), fresh: seen(text.querySelector("ins")), kinds: change.length, says: text.textContent,
      };
    }));
    expect(rows).toHaveLength(LETTER.length + 1);
    for (const row of rows.filter(({ id }) => id !== "word")) {
      expect(row.lines, row.says ?? "").toBeLessThanOrEqual(3);
      expect([row.old, row.fresh], row.says ?? "").toEqual([true, true]);
    }
    await expect(page.locator(".gs-row", { hasText: "January" }).textContent()).resolves.toMatch(/january\s*January/u);
    expect(await page.locator(".gs-row").allTextContents().then((all) => all.join(" ")), "the reason waits for the click").not.toContain("wordy");
    await shot(page, "mac-rows");
    await page.close();
  });

  const copy = (page: Page, selector: string) => page.evaluate((from) => {
    const node = ((window as unknown as Scope).__root ?? document).querySelector(from)!;
    getSelection()!.selectAllChildren(node);
    return getSelection()!.toString().replace(/\s+/gu, " ").trim();
  }, selector);

  it.each([["one word", style("one", "Our manager found a good decision for the problem.", "Our manager found a good solution for the problem.", "")],
    ["several places", SHORT], ["a long sentence", LONG], ["a sentence written anew", WHOLE]] as const)("%s: a copy holds only the new sentence", async (name, item) => {
    for (const dark of [false, true]) {
      const card = await context!.newPage();
      await card.emulateMedia({ colorScheme: dark ? "dark" : "light" });
      await card.goto(`${origin}/card`);
      await card.evaluate((view) => (window as unknown as Scope).__draw([view]), item);
      expect(await copy(card, ".gs-fix")).toBe(item.replacement);
      const look = await card.evaluate(() => {
        const css = (selector: string) => getComputedStyle(document.querySelector(`.gs-fix ${selector}`)!);
        return { old: css("del").textDecorationLine, fresh: Number(css("ins").fontWeight), plain: getComputedStyle(document.querySelector(".gs-fix")!).fontWeight,
          colors: new Set([css("del").color, css("ins").color, getComputedStyle(document.querySelector(".gs-fix")!).color]).size };
      });
      expect(look).toEqual({ old: "line-through", fresh: 700, plain: "400", colors: 3 });
      expect(await card.locator(".gs-fix").getAttribute("aria-label").then((label) => label ?? "")).toContain(item.replacement);
      await shot(card, `card-${name.replaceAll(" ", "-")}${dark ? "-dark" : ""}`);
      await card.close();
    }
    const editor = await context!.newPage();
    await editor.goto(`${origin}/editor`);
    await editor.evaluate((view) => (window as unknown as Scope).__draw([{ ...view, start: 0, end: view.original.length, meaningChange: false }]), item);
    const drawn = editor.locator('[aria-hidden="true"]', { has: editor.locator("del") }).first();
    await expect(drawn.locator("ins").first().textContent()).resolves.toBeTruthy();
    expect(await drawn.evaluate((node) => {
      getSelection()!.selectAllChildren(node);
      return getSelection()!.toString().replace(/\s+/gu, " ").trim();
    })).toBe(item.replacement);
    await editor.close();
  });
});
