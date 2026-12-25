import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext, type Frame, type Page } from "@playwright/test";
import { buildSync } from "esbuild";

// Screenshots of the Mac badge flow: badge, compact window open, and the
// field after refocus. The real badge.html and panel.html pages, their
// bundles and styles run; the bridge is a mock. The field and its underlines
// are page drawing in this harness, and the Rust events (compact-view,
// compact-hide) are sent by the script. Nothing here proves native behaviour.
// Run from a clean copy; OUT is outside the repository.

// Harness assertions: the same values a person would see, checked in the DOM.
function expect(view: string, label: string, actual: unknown, wanted: unknown): void {
  if (actual !== wanted) throw new Error(`${view}: ${label}: expected ${JSON.stringify(wanted)}, got ${JSON.stringify(actual)}`);
}

function arg(name: string): string {
  const value = process.argv.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
  if (!value) throw new Error(`missing required ${name}=<dir>`);
  return value;
}

const OUT = arg("--out");
const desktop = (name: string) => join(process.cwd(), "desktop", name);

// Stub for every frame: records invoke calls, answers panel_state, keeps listeners.
const STUB = `(function(){
  var handlers = {};
  window.__handlers = handlers;
  window.__calls = [];
  window.__TAURI__ = {
    core: { invoke: function(cmd){ window.__calls.push(cmd);
      if (cmd === "panel_state") return Promise.resolve({ phase: "idle" });
      return Promise.resolve(null); } },
    event: { listen: function(name, handler){ (handlers[name] = handlers[name] || []).push(handler); return Promise.resolve(function(){}); } }
  };
  window.__emit = function(name, payload){ (handlers[name] || []).forEach(function(h){ h({ payload: payload }); }); };
})();`;

// Synthetic text with two sentence groups and a suggestion in each.
const PARAGRAPH = {
  s1: "The hikers bringed a spare lantern for the trip.",
  s2: "They planned to check the trail map before sunset.",
  s3: "Their are three bridges on the way back to the camp.",
};

const MODEL = {
  token: 7,
  index: 0,
  total: 2,
  counts: { checks: 2, ai: 0, learning: 0 },
  items: [
    {
      id: "g1",
      token: 1,
      original: "bringed",
      replacement: "brought",
      reason: "Past tense of bring.",
      source: "on-device",
      category: "grammar",
      origin: "on-device",
      meaningChange: false,
      includesModelRewrite: false,
      sentenceOriginal: PARAGRAPH.s1,
      sentenceCorrected: "The hikers brought a spare lantern for the trip.",
    },
    {
      id: "g2",
      token: 2,
      original: "Their",
      replacement: "There",
      reason: "Existence, not possession.",
      source: "on-device",
      category: "grammar",
      origin: "on-device",
      meaningChange: false,
      includesModelRewrite: false,
      sentenceOriginal: PARAGRAPH.s3,
      sentenceCorrected: "There are three bridges on the way back to the camp.",
    },
  ],
};

type Layout = {
  viewport: { width: number; height: number };
  scale: number;
  field: { left: number; top: number; width: number; height: number; font: string };
  badge: { left: number; top: number };
  compact: { left: number; top: number; height: number };
};

// Desktop 1280 wide; phone 390 wide at 2x. Compact window is the production 300 px width.
// The badge sits at the bottom right of the mock field's empty space, and the
// compact window opens below the badge, clamped inside the viewport.
const LAYOUTS: Record<"desktop" | "phone", Layout> = {
  desktop: {
    viewport: { width: 1280, height: 620 },
    scale: 1,
    field: { left: 80, top: 60, width: 760, height: 220, font: "18px/30px system-ui, sans-serif" },
    badge: { left: 760, top: 228 },
    compact: { left: 524, top: 276, height: 300 },
  },
  phone: {
    viewport: { width: 390, height: 640 },
    scale: 2,
    field: { left: 16, top: 40, width: 358, height: 300, font: "17px/27px system-ui, sans-serif" },
    badge: { left: 302, top: 292 },
    compact: { left: 66, top: 338, height: 248 },
  },
};

function scene(layout: Layout): string {
  const f = layout.field;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>mock field</title>
<style>
  html,body{margin:0;background:#f8f5f0;color:#203139;font-family:system-ui,sans-serif;height:100%;overflow:hidden}
  #field{position:absolute;left:${f.left}px;top:${f.top}px;width:${f.width}px;height:${f.height}px;box-sizing:border-box;
    padding:20px 24px;background:#fffdf9;border:1px solid #d6cec1;border-radius:16px;font:${f.font};overflow:hidden}
  .u{text-decoration:underline wavy #a64832;text-decoration-thickness:1.5px;text-underline-offset:4px}
  iframe{position:absolute;border:0;background:transparent;color-scheme:light}
  #badge-frame{left:${layout.badge.left}px;top:${layout.badge.top}px;width:64px;height:40px}
  #compact-frame{display:none;left:${layout.compact.left}px;top:${layout.compact.top}px;width:300px;height:${layout.compact.height}px}
  .caption{position:absolute;left:16px;right:16px;bottom:8px;font-size:12px;color:#5f7179;margin:0}
</style></head><body>
<div id="field"><span class="u" data-group="1">${PARAGRAPH.s1}</span> ${PARAGRAPH.s2} <span class="u" data-group="2">${PARAGRAPH.s3}</span></div>
<iframe id="badge-frame" src="/badge.html" title="badge"></iframe>
<iframe id="compact-frame" src="/panel.html" title="compact"></iframe>
<p class="caption">Mock field and mock Rust events. Underlines are page drawing only.</p>
</body></html>`;
}

const bundle = (entry: string): string =>
  buildSync({ entryPoints: [entry], bundle: true, format: "iife", write: false, logLevel: "silent" }).outputFiles[0].text;

function staticFiles(): Record<string, [string, string | Buffer]> {
  const read = (name: string) => readFileSync(desktop(name), "utf8");
  const files: Record<string, [string, string | Buffer]> = {
    "/badge.html": ["text/html", read("badge.html")],
    "/panel.html": ["text/html", read("panel.html")],
    "/src/badge.ts": ["text/javascript", bundle(desktop("src/badge.ts"))],
    "/src/panel.ts": ["text/javascript", bundle(desktop("src/panel.ts"))],
    "/src/suggestion-ui.css": ["text/css", read("src/suggestion-ui.css")],
    "/src/mac-surfaces.css": ["text/css", read("src/mac-surfaces.css")],
    "/src/styles.css": ["text/css", read("src/styles.css")],
  };
  const logo = desktop("public/brand/logo.svg");
  if (existsSync(logo)) files["/brand/logo.svg"] = ["image/svg+xml", readFileSync(logo)];
  return files;
}

async function main(): Promise<void> {
  const files = staticFiles();
  let sceneHtml = "";
  let activeLayout: Layout = LAYOUTS.desktop;
  const server: Server = createServer((request, response) => {
    const url = request.url ?? "/";
    if (url === "/scene") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(sceneHtml);
      return;
    }
    const file = files[url];
    if (!file) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": file[0] }).end(file[1]);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  if (port <= 3600 || port === 4173) throw new Error(`unexpected loopback port ${port}`);
  const origin = `http://127.0.0.1:${port}`;

  const profile = mkdtempSync(join(tmpdir(), "gloss-badge-click-shots-"));
  const results: Array<{ view: string; step: string; file?: string; badgeClicks?: number }> = [];
  try {
    for (const view of ["desktop", "phone"] as const) {
      activeLayout = LAYOUTS[view];
      sceneHtml = scene(activeLayout);
      const context: BrowserContext = await chromium.launchPersistentContext(join(profile, view), {
        headless: true,
        viewport: activeLayout.viewport,
        deviceScaleFactor: activeLayout.scale,
      });
      try {
        await context.addInitScript(STUB);
        const page: Page = await context.newPage();
        await page.goto(`${origin}/scene`);
        const badgeFrame = await frameOf(page, "/badge.html");
        const compactFrame = await frameOf(page, "/panel.html");
        await badgeFrame.waitForFunction(() => Boolean((window as unknown as { __handlers: Record<string, unknown> }).__handlers.badge));
        await compactFrame.waitForFunction(() => Boolean((window as unknown as { __handlers: Record<string, unknown> }).__handlers["compact-view"]));
        await emit(badgeFrame, "badge", { fixes: 2, hints: 0 });

        // 1. Initial: the badge shows 2 over the field; the compact window is closed.
        const badgeCount = await badgeFrame.evaluate(() => document.querySelector(".gs-badge-num")?.textContent ?? null);
        expect(view, "1-initial badge count", badgeCount, "2");
        await shoot(page, view, "1-initial", results);

        // 2. A real click on the badge; the mock Rust opens the compact window.
        await clickBadge(page);
        await emit(compactFrame, "compact-view", MODEL);
        await page.evaluate(() => {
          (document.getElementById("compact-frame") as HTMLElement).style.display = "block";
        });
        await page.waitForTimeout(250);
        const compactText = await compactFrame.evaluate(() => document.body.textContent ?? "");
        expect(view, "2-compact shows the first suggestion", compactText.includes("brought"), true);
        await shoot(page, view, "2-compact-open", results);

        // 3. Refocus: the mock Rust hides the compact window; the underlines stay.
        await emit(compactFrame, "compact-hide", null);
        await page.evaluate(() => {
          (document.getElementById("compact-frame") as HTMLElement).style.display = "none";
        });
        await page.waitForTimeout(250);
        const underlines = await page.locator("#field .u").count();
        expect(view, "3-refocused underlines", underlines, 2);
        await shoot(page, view, "3-refocused", results);

        // Repeated click after refocus: the badge still sends badge_click (its own call log).
        await clickBadge(page);
        const clicks = await badgeFrame.evaluate(
          () => ((window as unknown as { __calls: string[] }).__calls ?? []).filter((command) => command === "badge_click").length,
        );
        expect(view, "both badge clicks were dispatched", clicks, 2);
        results.push({ view, step: "repeated-click", badgeClicks: clicks });
        await page.close();
      } finally {
        await context.close();
      }
    }
  } finally {
    try {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  }
  console.log(JSON.stringify(results, null, 2));
}

async function frameOf(page: Page, path: string): Promise<Frame> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const frame = page.frames().find((entry) => new URL(entry.url()).pathname === path);
    if (frame) return frame;
    if (Date.now() > deadline) throw new Error(`frame ${path} did not load`);
    await page.waitForTimeout(50);
  }
}

async function emit(frame: Frame, name: string, payload: unknown): Promise<void> {
  await frame.evaluate(
    ({ event, value }) => (window as unknown as { __emit: (name: string, payload: unknown) => void }).__emit(event, value),
    { event: name, value: payload },
  );
}

/** A real press and release on the badge's centre (the 64 x 40 frame, button at right 18, top 6). */
async function clickBadge(page: Page): Promise<void> {
  const box = await page.locator("#badge-frame").boundingBox();
  if (!box) throw new Error("badge frame has no box");
  const at = { x: box.x + 32, y: box.y + 20 };
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.up();
  await page.waitForTimeout(120);
}

async function shoot(page: Page, view: string, step: string, results: Array<{ view: string; step: string; file?: string }>): Promise<void> {
  const file = join(OUT, `F-click-${view}-${step}.png`);
  await page.screenshot({ path: file });
  results.push({ view, step, file });
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
