import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Real headless Chromium with real pointer input (page.mouse) against the
// production Mac badge page: desktop/badge.html with its CSS, and
// desktop/src/badge.ts bundled as it ships. Only the Tauri bridge is a stub:
// it records the commands the badge sends and answers a drag with a fixed
// layout. The browser runs from a fresh profile under the system temp
// directory, removed afterwards. Skipped where Chromium cannot launch.

const desktop = (name: string) => fileURLToPath(new URL(`../desktop/${name}`, import.meta.url));

const LAYOUT = {
  area: { x: 0, y: 0, width: 400, height: 300 },
  home: { x: 354, y: 6, width: 28, height: 28 },
  anchors: [{ spot: "bottom-right", x: 300, y: 230, width: 28, height: 28 }],
  snapRadius: 44,
};
const LAND_ON_ANCHOR = { x: 300, y: 230, width: 28, height: 28 };

// Records every command. A drag is answered from window.__layout and
// window.__landing (null: Rust sends the badge back home).
// While window.__held is a list, the page's timers wait in it: the glide after
// a drag then lasts until the test ends it, however slow the machine is.
const BRIDGE = `
window.__calls = [];
window.__handlers = {};
window.__layout = ${JSON.stringify(LAYOUT)};
window.__landing = null;
window.__held = null;
const realTimeout = window.setTimeout.bind(window);
window.setTimeout = (run, ms, ...rest) => {
  if (!window.__held || !(ms > 0)) return realTimeout(run, ms, ...rest);
  window.__held.push(() => run(...rest));
  return 0;
};
window.__TAURI__ = {
  core: { invoke(cmd, args) {
    window.__calls.push([cmd, args === undefined ? null : args]);
    if (cmd === "badge_drag_begin") return Promise.resolve(window.__layout);
    if (cmd === "badge_drag_release") return Promise.resolve(window.__landing);
    return Promise.resolve(null);
  } },
  event: { listen(name, handler) { (window.__handlers[name] = window.__handlers[name] || []).push(handler); return Promise.resolve(() => {}); } },
};
window.__emit = (name, payload) => (window.__handlers[name] || []).forEach((handler) => handler({ payload }));
`;

type Point = { x: number; y: number };
type Window = { __calls: Array<[string, unknown]>; __emit: (name: string, payload: unknown) => void; __landing: unknown; __held: Array<() => void> | null };

async function canLaunchChromium(): Promise<boolean> {
  const profile = mkdtempSync(join(tmpdir(), "gloss-badge-click-probe-"));
  let context: BrowserContext | undefined;
  try {
    context = await chromium.launchPersistentContext(profile, { headless: true });
    return true;
  } catch {
    return false;
  } finally {
    try {
      await context?.close();
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  }
}

const browserAvailable = await canLaunchChromium();

// Real browser work: the limit only stops a hang, no case waits for time to pass.
describe.runIf(browserAvailable)("Mac badge clicks in headless Chromium", { timeout: 60_000 }, () => {
  let server: Server;
  let origin = "";
  let profile = "";
  let context: BrowserContext;

  beforeAll(async () => {
    const bundle = buildSync({ entryPoints: [desktop("src/badge.ts")], bundle: true, format: "iife", write: false, logLevel: "silent" })
      .outputFiles[0].text;
    const files: Record<string, [string, string]> = {
      "/": ["text/html", readFileSync(desktop("badge.html"), "utf8")],
      "/src/badge.ts": ["text/javascript", bundle],
      "/src/suggestion-ui.css": ["text/css", readFileSync(desktop("src/suggestion-ui.css"), "utf8")],
      "/src/mac-surfaces.css": ["text/css", readFileSync(desktop("src/mac-surfaces.css"), "utf8")],
    };
    server = createServer((request, response) => {
      const file = files[request.url ?? ""];
      if (!file) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "content-type": file[0] }).end(file[1]);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    // Loopback only, on a high ephemeral port; never the owner's local server port.
    if (port <= 3600 || port === 4173) throw new Error(`unexpected loopback port ${port}`);
    origin = `http://127.0.0.1:${port}`;
    profile = mkdtempSync(join(tmpdir(), "gloss-badge-click-"));
    context = await chromium.launchPersistentContext(profile, { headless: true });
    await context.addInitScript(BRIDGE);
  }, 60_000);

  afterAll(async () => {
    try {
      await context?.close();
    } finally {
      try {
        await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
      } finally {
        if (profile) rmSync(profile, { recursive: true, force: true });
      }
    }
  }, 60_000);

  /** A fresh page with the badge loaded. `wide` is the window a drag needs;
   * `noCapture` makes setPointerCapture throw, as a host without it would. */
  async function open(size: "window" | "wide", options: { noCapture?: boolean } = {}) {
    const page = await context.newPage();
    await page.setViewportSize(size === "window" ? { width: 64, height: 40 } : { width: 400, height: 300 });
    if (options.noCapture) {
      await page.addInitScript(
        "Element.prototype.setPointerCapture = function () { throw new DOMException('no capture', 'NotFoundError'); };",
      );
    }
    await page.goto(`${origin}/`);
    await page.waitForFunction(() => ((window as unknown as { __handlers: Record<string, unknown[]> }).__handlers.badge?.length ?? 0) > 0);
    return page;
  }

  /** Lets the page finish what it has started: two frames and the tasks behind
   * them. A click opens within its own event, so nothing is left after that. */
  async function settled(page: Page) {
    await page.evaluate(() => new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(null);
      }))));
  }

  /** The badge is back in its small window: no drag and no glide is running. */
  async function landed(page: Page) {
    await page.waitForFunction(() => !document.body.classList.contains("dragging"));
  }

  async function endGlide(page: Page) {
    await page.evaluate(() => {
      const held = (window as unknown as Window).__held ?? [];
      (window as unknown as Window).__held = null;
      for (const run of held) run();
    });
    await landed(page);
  }

  async function commands(page: Page): Promise<string[]> {
    await settled(page);
    return page.evaluate(() => (window as unknown as Window).__calls.map(([command]) => command));
  }

  const draw = (page: Page, name: string, payload: unknown) =>
    page.evaluate(
      ({ event, value }) => (window as unknown as Window).__emit(event, value),
      { event: name, value: payload },
    );

  async function setLanding(page: Page, frame: unknown) {
    await page.evaluate((value) => ((window as unknown as Window).__landing = value), frame);
  }

  /** The middle of the drawn glyph (count number or logo): a point where the
   * page hit-tests the glyph itself, not the empty button around it. */
  async function glyphPoint(page: Page): Promise<Point> {
    return page.evaluate(() => {
      const glyph = Array.from(document.querySelectorAll<HTMLElement>("#badge > *")).find(
        (node) => !node.classList.contains("gs-badge-arc") && node.getBoundingClientRect().width > 0,
      );
      if (!glyph) throw new Error("no glyph drawn");
      const box = glyph.getBoundingClientRect();
      const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      for (let dy = 0; dy <= 6; dy += 2) {
        for (const sign of [1, -1]) {
          for (let dx = 0; dx <= 6; dx += 2) {
            for (const [x, y] of [[centre.x + sign * dx, centre.y + dy], [centre.x + sign * dx, centre.y - dy]]) {
              const hit = document.elementFromPoint(x, y);
              if (hit && (hit === glyph || glyph.contains(hit))) return { x, y };
            }
          }
        }
      }
      return centre;
    });
  }

  async function buttonEdge(page: Page): Promise<Point> {
    return page.evaluate(() => {
      const box = document.getElementById("badge")!.getBoundingClientRect();
      return { x: box.x + 3, y: box.y + box.height / 2 };
    });
  }

  /** One press of the primary button with real mouse events. `between` runs
   * between press and release (a redraw, a Rust event); `wobble` moves the
   * pointer that many points while the button is held. */
  async function press(page: Page, at: Point, options: { between?: () => Promise<unknown>; wobble?: number } = {}) {
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    if (options.wobble) await page.mouse.move(at.x + options.wobble, at.y);
    if (options.between) await options.between();
    await page.mouse.up();
    await settled(page);
  }

  /** A drag from the glyph to the anchor and release. `end` runs before the
   * release (Escape or a Rust reset). With `glide: "held"` the badge is still
   * gliding when this returns, until endGlide. */
  async function dragToAnchor(page: Page, options: { end?: () => Promise<unknown>; glide?: "held" } = {}) {
    if (options.glide) await page.evaluate(() => { (window as unknown as Window).__held = []; });
    const at = await glyphPoint(page);
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(at.x - 48, at.y + 220, { steps: 6 });
    if (options.end) await options.end();
    await page.mouse.up();
    if (options.glide) await page.waitForFunction(() => (window as unknown as Window).__held?.length === 1);
    else await landed(page);
  }

  const count = (names: string[], name: string) => names.filter((command) => command === name).length;

  it("a plain click on the count opens once", async () => {
    const page = await open("window");
    await draw(page, "badge", { fixes: 2, hints: 0 });
    await press(page, await glyphPoint(page));
    expect(count(await commands(page), "badge_click")).toBe(1);
    await page.close();
  });

  it("a count change between press and release still opens once", async () => {
    const page = await open("window");
    await draw(page, "badge", { fixes: 2, hints: 0 });
    await press(page, await glyphPoint(page), { between: () => draw(page, "badge", { fixes: 3, hints: 0 }) });
    expect(count(await commands(page), "badge_click")).toBe(1);
    await page.close();
  });

  it("a redraw with the same count between press and release still opens once", async () => {
    const page = await open("window");
    await draw(page, "badge", { fixes: 2, hints: 0 });
    await press(page, await glyphPoint(page), { between: () => draw(page, "badge", { fixes: 2, hints: 0 }) });
    expect(count(await commands(page), "badge_click")).toBe(1);
    await page.close();
  });

  it("the checking ring appearing between press and release still opens once", async () => {
    const page = await open("window");
    await draw(page, "badge", { fixes: 0, hints: 0 });
    await press(page, await glyphPoint(page), { between: () => draw(page, "badge-checking", true) });
    expect(count(await commands(page), "badge_click")).toBe(1);
    await page.close();
  });

  it("the checking ring ending between press and release still opens once", async () => {
    const page = await open("window");
    await draw(page, "badge", { fixes: 2, hints: 0 });
    await draw(page, "badge-checking", true);
    await press(page, await glyphPoint(page), { between: () => draw(page, "badge-checking", false) });
    expect(count(await commands(page), "badge_click")).toBe(1);
    await page.close();
  });

  it("five presses in a row, each with a count change during it, open five times", async () => {
    const page = await open("window");
    await draw(page, "badge", { fixes: 0, hints: 0 });
    for (let n = 1; n <= 5; n += 1) {
      await press(page, await glyphPoint(page), { between: () => draw(page, "badge", { fixes: n, hints: 0 }) });
    }
    expect(count(await commands(page), "badge_click")).toBe(5);
    await page.close();
  });

  it("without pointer capture, a count change between press and release still opens once", async () => {
    const page = await open("window", { noCapture: true });
    await draw(page, "badge", { fixes: 2, hints: 0 });
    await press(page, await glyphPoint(page), { between: () => draw(page, "badge", { fixes: 3, hints: 0 }) });
    expect(count(await commands(page), "badge_click")).toBe(1);
    await page.close();
  });

  it("the keyboard (Enter on the focused badge) opens once", async () => {
    const page = await open("window");
    await draw(page, "badge", { fixes: 2, hints: 0 });
    await page.focus("#badge");
    await page.keyboard.press("Enter");
    expect(count(await commands(page), "badge_click")).toBe(1);
    await page.close();
  });

  it("a press on the button's own edge opens once, with a count change during it", async () => {
    const page = await open("window");
    await draw(page, "badge", { fixes: 2, hints: 0 });
    await press(page, await buttonEdge(page), { between: () => draw(page, "badge", { fixes: 3, hints: 0 }) });
    expect(count(await commands(page), "badge_click")).toBe(1);
    await page.close();
  });

  it("a 3 point wobble during a press is still a click", async () => {
    const page = await open("window");
    await draw(page, "badge", { fixes: 2, hints: 0 });
    await press(page, await glyphPoint(page), { wobble: 3 });
    const names = await commands(page);
    expect(count(names, "badge_drag_begin")).toBe(0);
    expect(count(names, "badge_click")).toBe(1);
    await page.close();
  });

  it("a 5 point wobble during a press is still a click, not a drag", async () => {
    const page = await open("window");
    await draw(page, "badge", { fixes: 2, hints: 0 });
    await press(page, await glyphPoint(page), { wobble: 5 });
    const names = await commands(page);
    expect(count(names, "badge_click")).toBe(1);
    expect(count(names, "badge_drag_begin")).toBe(0);
    await page.close();
  });

  it("a deliberate 9 point move is still a drag and opens nothing", async () => {
    const page = await open("wide");
    await draw(page, "badge", { fixes: 2, hints: 0 });
    await press(page, await glyphPoint(page), { wobble: 9 });
    const names = await commands(page);
    expect(count(names, "badge_drag_begin")).toBe(1);
    expect(count(names, "badge_click")).toBe(0);
    await page.close();
  });

  it("a drag to the anchor opens nothing; a plain click after it lands opens once", async () => {
    const page = await open("wide");
    await draw(page, "badge", { fixes: 2, hints: 0 });
    await setLanding(page, LAYOUT.anchors[0]);
    await dragToAnchor(page);
    expect(count(await commands(page), "badge_click")).toBe(0);
    await press(page, await glyphPoint(page));
    const names = await commands(page);
    expect(count(names, "badge_drag_begin")).toBe(1);
    expect(count(names, "badge_click")).toBe(1);
    await page.close();
  });

  it("a plain click while the badge glides back after a drag opens once it has landed", async () => {
    const page = await open("wide");
    await draw(page, "badge", { fixes: 2, hints: 0 });
    await setLanding(page, LAYOUT.anchors[0]);
    await dragToAnchor(page, { glide: "held" });
    await press(page, { x: LAND_ON_ANCHOR.x + 14, y: LAND_ON_ANCHOR.y + 14 });
    expect(count(await commands(page), "badge_click")).toBe(0);
    await endGlide(page);
    const names = await commands(page);
    expect(count(names, "badge_drag_begin")).toBe(1);
    expect(count(names, "badge_click")).toBe(1);
    await page.close();
  });

  it("a keyboard Enter during the glide opens once after landing", async () => {
    const page = await open("wide");
    await draw(page, "badge", { fixes: 2, hints: 0 });
    await setLanding(page, LAYOUT.anchors[0]);
    await dragToAnchor(page, { glide: "held" });
    await page.focus("#badge");
    await page.keyboard.press("Enter");
    expect(count(await commands(page), "badge_click")).toBe(0);
    await endGlide(page);
    expect(count(await commands(page), "badge_click")).toBe(1);
    await page.close();
  });

  it("a click queued during the glide is dropped by Escape, a reset, or the badge becoming unreadable, even if readable again", async () => {
    const cases: Array<[string, (page: Page) => Promise<unknown>]> = [
      ["Escape", (page) => draw(page, "badge-drag-cancel", null)],
      ["reset", (page) => draw(page, "badge-drag-reset", null)],
      ["unavailable", (page) => draw(page, "badge-unavailable", null)],
      ["unavailable, then readable again", async (page) => {
        await draw(page, "badge-unavailable", null);
        await draw(page, "badge", { fixes: 2, hints: 0 });
      }],
    ];
    for (const [label, end] of cases) {
      const page = await open("wide");
      await draw(page, "badge", { fixes: 2, hints: 0 });
      await setLanding(page, LAYOUT.anchors[0]);
      await dragToAnchor(page, { glide: "held" });
      await press(page, { x: LAND_ON_ANCHOR.x + 14, y: LAND_ON_ANCHOR.y + 14 });
      await end(page);
      await endGlide(page);
      expect(count(await commands(page), "badge_click"), label).toBe(0);
      await page.close();
    }
  });

  it("after a drag, an Escape cancel or a reset, each next plain click opens once", async () => {
    const page = await open("wide");
    await draw(page, "badge", { fixes: 2, hints: 0 });
    await setLanding(page, LAYOUT.anchors[0]);
    await dragToAnchor(page, { end: () => draw(page, "badge-drag-cancel", null) });
    await press(page, await glyphPoint(page));
    await dragToAnchor(page, { end: () => draw(page, "badge-drag-reset", null) });
    await press(page, await glyphPoint(page));
    expect(count(await commands(page), "badge_click")).toBe(2);
    await page.close();
  });
});
