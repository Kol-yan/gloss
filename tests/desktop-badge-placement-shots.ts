import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { buildSync } from "esbuild";

function arg(name: string): string {
  const value = process.argv.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
  if (!value) throw new Error(`missing required ${name}=<dir>`);
  return value;
}

const OUT = arg("--out");
const BADGE_W = 64;
const BADGE_H = 40;
const DOT = 28;
const GAP = 6;
const TWO_LINES = 48;

const STUB = `window.__listeners={};window.__TAURI__={core:{invoke:()=>Promise.resolve(0)},event:{listen:(e,h)=>{(window.__listeners[e]=window.__listeners[e]||[]).push(h);return Promise.resolve(()=>{});}}};window.__emit=(e,p)=>(window.__listeners[e]||[]).forEach((h)=>h({payload:p}));`;

function bundle(entry: string): string {
  const result = buildSync({ entryPoints: [entry], bundle: true, format: "iife", write: false, logLevel: "silent" });
  return result.outputFiles[0].text;
}

function scene(oneLine: boolean): string {
  const height = oneLine ? 42 : 120;
  const badgeTop = oneLine ? (height - DOT) / 2 - (BADGE_H - DOT) / 2 : height - BADGE_H - GAP;
  const text = oneLine
    ? "She wrote the note."
    : "This note contains a suggestion near its start.<br>It continues on another line so the multiline placement is visible.";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}body{margin:0;min-height:100vh;padding:26px 18px;background:#f8f5f0;color:#203139;font:15px/1.5 system-ui,sans-serif}
    main{max-width:720px;margin:0 auto}.label{margin:0 0 8px;color:#51656e;font-size:13px}.field{position:relative;height:${height}px;border:1px solid #89949a;border-radius:4px;background:#fff;padding:8px 60px 8px 12px;display:flex;align-items:${oneLine ? "center" : "flex-start"};overflow:hidden}
    .copy{line-height:24px}.badge{position:absolute;right:0;top:${badgeTop}px;width:${BADGE_W}px;height:${BADGE_H}px;border:0;background:transparent}
    </style></head><body><main><p class="label">${oneLine ? "One-line text field" : "Multi-line text field"}</p><div class="field"><div class="copy">${text}</div><iframe class="badge" src="/badge.html" title="badge"></iframe></div></main></body></html>`;
}

async function main(): Promise<void> {
  const badgeHtml = readFileSync("desktop/badge.html", "utf8");
  const css: Record<string, string> = {
    "/src/suggestion-ui.css": readFileSync("desktop/src/suggestion-ui.css", "utf8"),
    "/src/mac-surfaces.css": readFileSync("desktop/src/mac-surfaces.css", "utf8"),
  };
  const badgeBundle = bundle("desktop/src/badge.ts");
  const server: Server = createServer((request, response) => {
    const url = request.url ?? "/";
    if (url === "/badge.html") {
      response.writeHead(200, { "content-type": "text/html" }); response.end(badgeHtml); return;
    }
    if (url === "/src/badge.ts") {
      response.writeHead(200, { "content-type": "text/javascript" }); response.end(badgeBundle); return;
    }
    if (url in css) {
      response.writeHead(200, { "content-type": "text/css" }); response.end(css[url]); return;
    }
    if (url === "/") {
      response.writeHead(200, { "content-type": "text/html" }); response.end(scene(true)); return;
    }
    if (url === "/multi") {
      response.writeHead(200, { "content-type": "text/html" }); response.end(scene(false)); return;
    }
    response.writeHead(404); response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  if (port <= 3600) throw new Error(`loopback port must stay above 3600, got ${port}`);

  const profile = mkdtempSync(join(tmpdir(), "gloss-badge-placement-"));
  const closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | null = null;
  try {
    context = await chromium.launchPersistentContext(profile, { headless: true });
    await context.addInitScript(STUB);
    for (const [size, viewport] of [["desktop", { width: 1280, height: 800 }], ["phone", { width: 390, height: 700 }]] as const) {
      for (const [kind, path] of [["one-line", "/"], ["multi-line", "/multi"]] as const) {
        const page = await context.newPage();
        try {
          await page.setViewportSize(viewport);
          await page.goto(`http://127.0.0.1:${port}${path}`);
          const badge = page.frames().find((frame) => /\/badge\.html$/.test(frame.url()));
          if (!badge) throw new Error("badge frame missing");
          await badge.waitForFunction(() => ((window as unknown as { __listeners?: Record<string, unknown[]> }).__listeners?.badge?.length ?? 0) > 0);
          await badge.evaluate(() => (window as unknown as { __emit: (event: string, payload: unknown) => void }).__emit("badge", { fixes: 3, hints: 0 }));
          await page.locator(".field").screenshot({ path: join(OUT, `P-badge-${kind}-${size}.png`) });
        } finally {
          await page.close();
        }
      }
    }
  } finally {
    if (context) await context.close();
    await closeServer();
    rmSync(profile, { recursive: true, force: true });
  }
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
