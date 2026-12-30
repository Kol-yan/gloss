import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The list of all suggestions stays where the person reads, in the three
// places that have one: the Mac window (its shipped page and styles), the
// window of the extension (its shipped script) and the panel of the editor
// (its real React component). A headless browser with a fresh profile; nothing
// is sent anywhere. Skipped where Chromium cannot launch.

const root = resolve(__dirname, "..");
const read = (name: string) => readFileSync(join(root, name), "utf8");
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

type Scope = {
  __emit: (name: string, payload: unknown) => void;
  __calls: Array<[string, unknown]>;
  __root?: ShadowRoot;
  __draw: (items: unknown[], extra?: object) => void;
  __changes: number;
};
type Item = { id: string; text: string };

const texts = Array.from({ length: 14 }, (_, at) => ({ id: `s-${at * 40}`, text: `sentence number ${at}` }));
/** What the lists get after a fix above: the row is gone, and with the text
 * below it every id moved. */
const without = (items: Item[], gone: number): Item[] => items.filter((_, at) => at !== gone)
  .map((item, at) => (at < gone ? item : { ...item, id: `${item.id}x` }));

async function start(): Promise<BrowserContext | null> {
  const profile = mkdtempSync(join(tmpdir(), "gloss-list-place-"));
  try {
    const context = await chromium.launchPersistentContext(profile, { headless: true });
    context.on("close", () => rmSync(profile, { recursive: true, force: true }));
    return context;
  } catch {
    rmSync(profile, { recursive: true, force: true });
    return null;
  }
}

const context = await start();

describe.runIf(context !== null)("the list of suggestions keeps its place", { timeout: 60_000 }, () => {
  let server: Server;
  let origin = "";

  beforeAll(async () => {
    const files: Record<string, [string, string]> = {
      "/mac": ["text/html", read("desktop/panel.html")],
      "/src/panel.ts": ["text/javascript", bundle('import "./desktop/src/panel";')],
      ...Object.fromEntries(["styles", "suggestion-ui", "mac-surfaces"].map((name) =>
        [`/src/${name}.css`, ["text/css", read(`desktop/src/${name}.css`)]])),
      "/extension": ["text/html", '<textarea id="field" style="position:fixed;left:20px;top:20px;width:500px;height:60px"></textarea><script src="/shared.js"></script><script src="/ui.js"></script><script src="/panel.js"></script>'],
      "/shared.js": ["text/javascript", bundle(`
        import * as W from "./extension/packaging/writing-api"; globalThis.GlossWriting ??= W;`)],
      "/ui.js": ["text/javascript", read("extension/content/ui.js")],
      "/panel.js": ["text/javascript", read("extension/content/panel.js")],
      "/editor": ["text/html", '<div id="app" style="display:flex;flex-direction:column;height:420px;width:340px"></div><style>[role=tabpanel]{flex:1;min-height:0;overflow-y:auto}[data-suggestion-panel]{display:flex;flex-direction:column;min-height:0;flex:1}</style><script src="/editor.js"></script>'],
      "/editor.js": ["text/javascript", bundle(`
        import { createRoot } from "react-dom/client";
        import { flushSync } from "react-dom";
        import { SuggestionRail } from "./src/features/editor/suggestion-rail";
        const app = createRoot(document.getElementById("app"));
        const nothing = () => {};
        window.__draw = (items, extra) => flushSync(() => app.render(<SuggestionRail suggestions={items} text="Text." activeId={null}
          canUndo={false} notice={null} textIsEmpty={false} checkedClean={false} learningExpressions={[]} practiceHref="/practice"
          onActivate={nothing} onDeactivate={nothing} onFocusCard={nothing} onApply={nothing} onDismiss={nothing} onUndo={nothing} {...extra} />));`)],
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

  const suggestion = ({ id, text }: Item) => ({
    id, original: text, replacement: `better ${text}`, reason: "", category: "error", source: "local",
    start: 0, end: 1, meaningChange: false, sentenceOriginal: text,
  });

  type Surface = { page: Page; draw: (items: Item[], extra?: object) => Promise<void>; list: string; row: string };

  async function mac(): Promise<Surface> {
    const page = await context!.newPage();
    await page.setViewportSize({ width: 300, height: 420 });
    await page.goto(`${origin}/mac`);
    const draw = (items: Item[], extra: object = {}) => page.evaluate(([list, more]) =>
      (window as unknown as Scope).__emit("compact-view", JSON.stringify({ token: 7, items: list, ...(more as object) })),
    [items.map((item, at) => ({ ...suggestion(item), token: at })), extra] as const);
    await draw(texts);
    await page.locator('[data-focus="more"]').click();
    return { page, draw, list: ".gs-list", row: "[data-id]" };
  }

  async function extension(): Promise<Surface> {
    const page = await context!.newPage();
    await page.setViewportSize({ width: 700, height: 460 });
    await page.goto(`${origin}/extension`);
    const draw = (items: Item[], extra: object = {}) => page.evaluate(([list, more]) => {
      const { glossPanel } = globalThis as unknown as { glossPanel: { render: (model: unknown) => void } };
      glossPanel.render({ compactItems: (list as Array<{ id: string }>).map((item) => ({ id: item.id, suggestion: item })), ...(more as object) });
    }, [items.map(suggestion), extra] as const);
    await page.evaluate(() => {
      const { glossPanel } = globalThis as unknown as { glossPanel: Record<string, (value: unknown) => void> };
      glossPanel.setEnabled(true);
      glossPanel.setField(document.querySelector("#field"));
    });
    await draw(texts);
    await page.evaluate((id) => (globalThis as unknown as { glossPanel: { showCompact: (id: string) => void } }).glossPanel.showCompact(id), texts[0].id);
    await page.evaluate(() => (window as unknown as Scope).__root!.querySelector<HTMLElement>('[data-focus="more"]')!.click());
    return { page, draw, list: ".gs-list", row: "[data-id]" };
  }

  async function editor(): Promise<Surface> {
    const page = await context!.newPage();
    await page.goto(`${origin}/editor`);
    const draw = (items: Item[], extra: object = {}) => page.evaluate(([list, more]) =>
      (window as unknown as Scope).__draw(list as unknown[], more as object), [items.map(suggestion), extra] as const);
    await draw(texts);
    return { page, draw, list: "[role=tabpanel]", row: "[data-suggestion-id]" };
  }

  const surfaces = [["the Mac window", mac], ["the extension", extension], ["the editor", editor]] as const;

  const scroll = ({ page, list }: Surface, top: number) => page.evaluate(([selector, to]) => {
    const scope = (window as unknown as Scope).__root ?? document;
    scope.querySelector(selector as string)!.scrollTop = to as number;
  }, [list, top] as const);

  /** The first row that is whole on screen: what it says and where it is. */
  const reading = ({ page, list, row }: Surface) => page.evaluate(([listSelector, rowSelector]) => {
    const scope = (window as unknown as Scope).__root ?? document;
    const box = scope.querySelector(listSelector)!;
    const edge = box.getBoundingClientRect().top;
    const found = [...box.querySelectorAll(rowSelector)].find((node) => node.getBoundingClientRect().top >= edge)!;
    return {
      says: /number \d+/u.exec(found.textContent ?? "")?.[0],
      top: Math.round(found.getBoundingClientRect().top - edge), scrollTop: Math.round(box.scrollTop),
    };
  }, [list, row] as const);

  for (const [name, open] of surfaces) {
    it(`${name}: an update leaves the row under the eyes where it is`, async () => {
      const surface = await open();
      await scroll(surface, 260);
      const before = await reading(surface);
      expect(before.scrollTop, "the list is long enough to scroll").toBe(260);
      for (const extra of [{ checking: true, scanning: true }, {}, { heldBack: true }, {}]) {
        await surface.draw(texts, extra);
        expect(await reading(surface), JSON.stringify(extra)).toEqual(before);
      }
      await surface.page.close();
    });

    it(`${name}: a suggestion above goes or comes, the row stays`, async () => {
      const surface = await open();
      await scroll(surface, 300);
      const before = await reading(surface);
      await surface.draw(without(texts, 1));
      const after = await reading(surface);
      // Rows have heights with fractions of a pixel; scrolling has none.
      expect(after.says).toBe(before.says);
      expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(1);
      expect(after.scrollTop).toBeLessThan(before.scrollTop);
      await surface.draw(texts);
      const again = await reading(surface);
      expect(again.says).toBe(before.says);
      expect(Math.abs(again.top - before.top)).toBeLessThanOrEqual(1);
      await surface.page.close();
    });

    it(`${name}: the end of the list stays the end`, async () => {
      const surface = await open();
      await scroll(surface, 100_000);
      const before = await reading(surface);
      await surface.draw(texts, { checking: true, scanning: true });
      await surface.draw(texts);
      expect(await reading(surface)).toEqual(before);
      await surface.page.close();
    });
  }

  for (const [name, open] of surfaces.slice(0, 2)) {
    it(`${name}: the same content again does not touch the page`, async () => {
      const surface = await open();
      await surface.page.evaluate((selector) => {
        const scope = window as unknown as Scope;
        scope.__changes = 0;
        const watch = new MutationObserver((records) => { scope.__changes += records.length; });
        watch.observe((scope.__root ?? document).querySelector(selector)!.parentElement!, { childList: true, subtree: true, characterData: true });
      }, surface.list);
      await surface.draw(texts);
      expect(await surface.page.evaluate(() => (window as unknown as Scope).__changes)).toBe(0);
      await surface.page.close();
    });

    it(`${name}: a click opens the row in its place, buttons in sight`, async () => {
      const surface = await open();
      await scroll(surface, 260);
      const opened = await surface.page.evaluate(() => {
        const scope = (window as unknown as Scope).__root ?? document;
        const list = scope.querySelector(".gs-list")!;
        const edge = list.getBoundingClientRect();
        const row = [...list.querySelectorAll<HTMLElement>(".gs-row")].find((node) => node.getBoundingClientRect().top >= edge.top)!;
        const was = row.getBoundingClientRect().top;
        row.click();
        const item = list.querySelector(".gs-item")!.getBoundingClientRect();
        return { moved: Math.round(item.top - was), hidden: item.bottom - edge.bottom, scrollTop: list.scrollTop };
      });
      expect(Math.abs(opened.moved)).toBeLessThanOrEqual(12);
      expect(opened.hidden).toBeLessThanOrEqual(1);
      expect(opened.scrollTop).toBeGreaterThan(0);
      await surface.page.close();
    });

    it(`${name}: the keyboard stays on its row, also when the ids moved`, async () => {
      const surface = await open();
      const focus = () => surface.page.evaluate(() => {
        const active = ((window as unknown as Scope).__root ?? document).activeElement;
        return /number \d+/u.exec(active?.textContent ?? "")?.[0] ?? active?.tagName ?? null;
      });
      await surface.page.evaluate(() => {
        const scope = (window as unknown as Scope).__root ?? document;
        scope.querySelectorAll<HTMLElement>(".gs-row")[6].focus();
      });
      expect(await focus()).toBe("number 7");
      await scroll(surface, 200);
      const before = await reading(surface);
      await surface.draw(texts, { checking: true, scanning: true });
      expect(await focus()).toBe("number 7");
      expect(await reading(surface)).toEqual(before);
      await surface.draw(without(texts, 1));
      expect(await focus()).toBe("number 7");
      await surface.draw(without(without(texts, 1), 6));
      expect(await focus(), "the row that took its place").toBe("number 8");
      await surface.page.close();
    });
  }
});
