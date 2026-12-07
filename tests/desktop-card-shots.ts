// Headless shot harness for the Mac hover card.
// Serves the real desktop/card.html with its real links: /src/*.css and a
// compiled /src/card.ts route (esbuild bundle of the actual file). The Tauri
// bridge is a stub installed via addInitScript; Rust-generated `card-view`
// payloads are delivered through the real `listen` path. The card always
// renders at the native 320px window width inside an iframe; the outer page
// is the desktop/phone backdrop. card_fit is clamped 96..320 like
// windows.rs `card_height`, and the iframe is resized to the fit height.
// Run: npx tsx tests/desktop-card-shots.ts --fixtures <dir> --out <dir> [--prefix R-]
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { buildSync } from "esbuild";

function arg(name: string, required = true): string {
  const value = process.argv.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
  if (!value && required) throw new Error(`missing required ${name}=<dir>`);
  return value ?? "";
}

const FIXTURES = arg("--fixtures");
const OUT = arg("--out");
const PREFIX = arg("--prefix", false);

const STUB = `window.__invokes=[];window.__listeners={};window.__TAURI__={core:{invoke:(c,a)=>{window.__invokes.push({command:c,args:a||null});return Promise.resolve(0);}},event:{listen:(e,h)=>{(window.__listeners[e]=window.__listeners[e]||[]).push(h);return Promise.resolve(()=>{});}}};`;

const CARD_WIDTH = 320;
const CARD_MIN_HEIGHT = 96;
const CARD_MAX_HEIGHT = 320;

function clampFit(height: number): number {
  if (!Number.isFinite(height)) return CARD_MIN_HEIGHT;
  return Math.min(CARD_MAX_HEIGHT, Math.max(CARD_MIN_HEIGHT, Math.ceil(height)));
}

function bundleCard(): string {
  const result = buildSync({
    entryPoints: ["desktop/src/card.ts"],
    bundle: true,
    format: "iife",
    write: false,
    logLevel: "silent",
  });
  return result.outputFiles[0].text;
}

async function main(): Promise<void> {
  const fixtures = readdirSync(FIXTURES)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => ({ name: file.replace(/\.json$/, ""), json: readFileSync(join(FIXTURES, file), "utf8") }));
  if (!fixtures.length) throw new Error(`no fixture JSON in ${FIXTURES}`);

  const cardHtml = readFileSync("desktop/card.html", "utf8");
  const cssFiles: Record<string, string> = {
    "/src/suggestion-ui.css": readFileSync("desktop/src/suggestion-ui.css", "utf8"),
    "/src/mac-surfaces.css": readFileSync("desktop/src/mac-surfaces.css", "utf8"),
  };
  const bundle = bundleCard();

  const server: Server = createServer((request, response) => {
    const url = request.url ?? "/";
    if (url === "/card.html") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(cardHtml);
      return;
    }
    if (url in cssFiles) {
      response.writeHead(200, { "content-type": "text/css" });
      response.end(cssFiles[url]);
      return;
    }
    if (url === "/src/card.ts") {
      response.writeHead(200, { "content-type": "text/javascript" });
      response.end(bundle);
      return;
    }
    if (url === "/outer.html") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        `<!doctype html><html><head><meta charset="utf-8" /></head>` +
          `<body style="margin:0;background:#e8e4dc;min-height:100vh;display:flex;justify-content:center;padding:24px;box-sizing:border-box;">` +
          `<iframe src="/card.html" style="width:${CARD_WIDTH}px;height:${CARD_MIN_HEIGHT}px;border:0;overflow:hidden;"></iframe>` +
          `</body></html>`,
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  if (port <= 3600) throw new Error(`loopback port must stay above 3600, got ${port}`);

  const profile = mkdtempSync(join(tmpdir(), "gloss-card-shots-"));
  const closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | null = null;
  try {
    context = await chromium.launchPersistentContext(profile, { headless: true });
    await context.addInitScript(STUB);
    for (const fixture of fixtures) {
      for (const [suffix, viewport] of [
        ["desktop", { width: 1280, height: 800 }],
        ["phone", { width: 390, height: 700 }],
      ] as const) {
          const page = await context.newPage();
          try {
            await page.setViewportSize(viewport);
            await page.goto(`http://127.0.0.1:${port}/outer.html`);
          const frame = page.frame({ url: /\/card\.html$/ });
          if (!frame) throw new Error(`${fixture.name}: card iframe missing`);
          await frame.waitForFunction(
            () => ((window as unknown as { __listeners?: Record<string, unknown[]> }).__listeners?.["card-view"]?.length ?? 0) > 0,
          );
          await frame.evaluate((payload: string) => {
            const listeners = (window as unknown as { __listeners: Record<string, Array<(event: unknown) => void>> }).__listeners["card-view"] ?? [];
            for (const handler of listeners) handler({ payload });
          }, fixture.json);
          await frame.waitForTimeout(300);
          const measured = await frame.evaluate(() => {
            const host = document.getElementById("card") as HTMLElement;
            const hasCard = host.matches(".gs-card") && document.querySelector(".gs-card") !== null;
            const rect = host.getBoundingClientRect();
            const invokes = (window as unknown as { __invokes: Array<{ command: string; args: { height?: number } | null }> }).__invokes;
            const fit = invokes.filter((call) => call.command === "card_fit").at(-1)?.args?.height ?? null;
            const card = host as HTMLElement;
            return {
              empty: host.childElementCount === 0,
              hasCard,
              height: rect.height,
              fit,
              overflowX: host.scrollWidth - host.clientWidth,
              scrollable: card.scrollHeight > card.clientHeight + 1,
            };
          });
          if (measured.empty || !measured.hasCard) throw new Error(`${fixture.name}: .gs-card missing after card-view`);
          if (!(measured.fit !== null && measured.fit > 0)) throw new Error(`${fixture.name}: card_fit missing or zero`);
          if (measured.fit !== Math.ceil(measured.height)) {
            throw new Error(`${fixture.name}: raw card_fit ${measured.fit} != ceil(host ${measured.height})`);
          }
          const clamped = clampFit(measured.fit);
          if (measured.overflowX > 1) throw new Error(`${fixture.name}: horizontal clipping of ${measured.overflowX}px`);
          await page.locator("iframe").evaluate(
            (el, height) => {
              (el as unknown as HTMLElement).style.height = `${height}px`;
            },
            clamped,
          );
          await page.waitForFunction(
            (expected) => {
              const frame = document.querySelector("iframe");
              return frame ? Math.abs(frame.getBoundingClientRect().height - expected) < 2 : false;
            },
            clamped,
          );
          await frame.waitForTimeout(150);
          const frameShot = page.locator("iframe");
          const shot = (name: string) => page.screenshot({ path: join(OUT, `${PREFIX}${fixture.name}-${suffix}-${name}.png`) });
          const closeup = (name: string) => frameShot.screenshot({ path: join(OUT, `${PREFIX}${fixture.name}-${suffix}-${name}-closeup.png`) });
          console.log(`${fixture.name} ${suffix}: host=${measured.height}px fit=${measured.fit}px clamped=${clamped}px`);
          await shot("top");
          await closeup("top");
          if (measured.scrollable) {
            await frame.evaluate(() => {
              const card = document.getElementById("card") as HTMLElement;
              card.scrollTop = card.scrollHeight;
            });
            await frame.waitForTimeout(100);
            const scrolled = await frame.evaluate(() => {
              const card = document.getElementById("card") as HTMLElement;
              const box = card.querySelector('[data-focus="dismiss"]')?.getBoundingClientRect();
              const view = card.getBoundingClientRect();
              return { actionsVisible: box ? box.bottom <= view.bottom + 1 && box.top >= view.top - 1 : false };
            });
            if (!scrolled.actionsVisible) throw new Error(`${fixture.name}: Dismiss not reachable after scroll`);
            await shot("bottom");
            await closeup("bottom");
          }
        } finally {
          await page.close();
        }
      }
    }
  } finally {
    if (context) await context.close().catch(() => undefined);
    await closeServer().catch(() => undefined);
    rmSync(profile, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
