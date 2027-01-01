import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Frame } from "@playwright/test";
import { buildSync } from "esbuild";

function arg(name: string, required = true): string {
  const value = process.argv.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
  if (!value && required) throw new Error(`missing required ${name}=<dir>`);
  return value ?? "";
}

const OUT = arg("--out");
const PREFIX = arg("--prefix", false) || "K-";
// AI wording and the words of a problem on the card and the badge, only.
const WORDING_ONLY = process.argv.includes("--wording-only");
const PAUSE_ONLY = process.argv.includes("--pause-only");

const STUB = `window.__invokes=[];window.__listeners={};window.__TAURI__={core:{invoke:(c,a)=>{window.__invokes.push({command:c,args:a||null});if((c==="compact_fit"||c==="panel_fit"||c==="card_fit")&&a&&typeof a.height==="number"){try{parent.postMessage({type:"fit",frame:location.pathname,height:Math.ceil(a.height)}, "*");}catch(e){}}if(c==="badge_click"){try{parent.postMessage({type:"badge-clicked"}, "*");}catch(e){}}return Promise.resolve(0);}},event:{listen:(e,h)=>{(window.__listeners[e]=window.__listeners[e]||[]).push(h);return Promise.resolve(()=>{});}}};window.__emit=(e,p)=>{(window.__listeners[e]||[]).forEach((h)=>h({payload:p}));};`;

const BADGE_W = 64;
const BADGE_H = 40;
const PANEL_W = 300;
const CARD_W = 320;

function bundle(entry: string): string {
  const result = buildSync({ entryPoints: [entry], bundle: true, format: "iife", write: false, logLevel: "silent" });
  return result.outputFiles[0].text;
}

function entry(id: string, token: number, over: Record<string, unknown> = {}) {
  const ending = token === 0 ? "home." : "there.";
  return {
    id, token, original: "go", replacement: "goes", reason: "", source: "local",
    category: "error", meaningChange: false, checking: false, includesModelRewrite: false,
    sentenceGroup: { start: 4, end: 14, fixes: [token] },
    sentenceParts: [
      { kind: "same", text: "She " },
      { kind: "removed", text: "go" },
      { kind: "inserted", text: "goes" },
      { kind: "same", text: ` ${ending}` },
    ],
    sentenceCorrected: `She goes ${ending}`, sentenceOriginal: `She go ${ending}`, tab: "checks", ...over,
  };
}

function model(items: unknown[], index = 0, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ token: 7, items, rows: items, index, total: items.length, counts: { checks: 1, ai: 0, learning: 0 }, ...extra });
}

function relativeLuminance(color: string): number {
  const channels = color.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [];
  const weights = [0.2126, 0.7152, 0.0722];
  return channels.reduce((total, channel, index) => {
    const value = channel / 255;
    const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    return total + linear * weights[index];
  }, 0);
}

function contrastRatio(foreground: string, background: string): number {
  const light = Math.max(relativeLuminance(foreground), relativeLuminance(background));
  const dark = Math.min(relativeLuminance(foreground), relativeLuminance(background));
  return (light + 0.05) / (dark + 0.05);
}

function fieldScene(single: boolean): string {
  const text = single
    ? `She <u data-syn="u" style="text-decoration-color:#b8402a;text-decoration-thickness:2px;text-underline-offset:4px;">go</u> home.`
    : `She <u data-syn="u" style="text-decoration-color:#b8402a;text-decoration-thickness:2px;text-underline-offset:4px;">go</u> home. She <u data-syn="u" style="text-decoration-color:#b8402a;text-decoration-thickness:2px;text-underline-offset:4px;">go</u> there.`;
  return `<div id="fieldwrap" style="position:relative;border:1px solid #999;background:#fff;padding:10px 70px 10px 10px;min-height:${single ? "40px" : "110px"};">` +
    `<div id="mockfield" contenteditable="false" style="outline:none;">${text}</div>` +
    `<iframe id="badge" src="/badge.html" title="badge" style="position:absolute;right:8px;bottom:8px;width:${BADGE_W}px;height:${BADGE_H}px;border:0;"></iframe>` +
    `</div>`;
}

async function main(): Promise<void> {
  const badgeHtml = readFileSync("desktop/badge.html", "utf8");
  const panelHtml = readFileSync("desktop/panel.html", "utf8");
  const cardHtml = readFileSync("desktop/card.html", "utf8");
  const css: Record<string, string> = {
    "/src/suggestion-ui.css": readFileSync("desktop/src/suggestion-ui.css", "utf8"),
    "/src/mac-surfaces.css": readFileSync("desktop/src/mac-surfaces.css", "utf8"),
    "/src/styles.css": readFileSync("desktop/src/styles.css", "utf8"),
  };
  const bundles: Record<string, string> = {
    "/src/badge.ts": bundle("desktop/src/badge.ts"),
    "/src/panel.ts": bundle("desktop/src/panel.ts"),
    "/src/card.ts": bundle("desktop/src/card.ts"),
  };
  let brand = "";
  try { brand = readFileSync("desktop/brand/logo.svg", "utf8"); } catch { brand = ""; }

  const server: Server = createServer((request, response) => {
    const url = request.url ?? "/";
    if (url === "/badge.html" || url === "/panel.html" || url === "/card.html") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(url === "/badge.html" ? badgeHtml : url === "/panel.html" ? panelHtml : cardHtml);
      return;
    }
    if (url in css) { response.writeHead(200, { "content-type": "text/css" }); response.end(css[url]); return; }
    if (url in bundles) { response.writeHead(200, { "content-type": "text/javascript" }); response.end(bundles[url]); return; }
    if (url === "/brand/logo.svg") { response.writeHead(200, { "content-type": "image/svg+xml" }); response.end(brand); return; }
    if (url === "/outer.html") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        `<!doctype html><html><head><meta charset="utf-8" /></head>` +
        `<body style="margin:0;background:#e8e4dc;min-height:100vh;padding:24px;font:14px/1.5 system-ui;box-sizing:border-box;">` +
        `<h3>single-line</h3><div id="scene-single">${fieldScene(true)}</div>` +
        `<h3>multi-line</h3><div id="scene-multi">${fieldScene(false)}</div>` +
        `<div style="position:relative;margin-top:16px;">` +
        `<iframe id="panel" src="/panel.html" style="width:${PANEL_W}px;height:320px;border:0;display:none;"></iframe>` +
        `<iframe id="card" src="/card.html" style="width:${CARD_W}px;height:220px;border:0;display:none;"></iframe>` +
        `</div><script>window.__pendingCompact=null;window.addEventListener("message",(e)=>{var d=e.data||{};if(d.type==="fit"){var f=Array.from(document.querySelectorAll("iframe")).find(f=>f.contentWindow===e.source);if(f)f.style.height=Math.max(40,Math.min(600,d.height))+"px";}if(d.type==="store-compact"){window.__pendingCompact=d.payload;}if(d.type==="badge-clicked"){var p=document.getElementById("panel");p.style.display="";p.contentWindow.postMessage({type:"deliver-compact",payload:window.__pendingCompact},"*");}});</script>` +
        `</body></html>`,
      );
      return;
    }
    response.writeHead(404); response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  if (port <= 3600) throw new Error(`loopback port must stay above 3600, got ${port}`);

  const profile = mkdtempSync(join(tmpdir(), "gloss-suggest-shots-"));
  const closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | null = null;
  let shots = 0;
  let assertions = 0;
  const check = (ok: boolean, message: string) => { assertions++; if (!ok) throw new Error(message); };
  try {
    context = await chromium.launchPersistentContext(profile, { headless: true });
    await context.addInitScript(STUB);
    await context.addInitScript(() => {
      window.addEventListener("message", (event) => {
        const data = (event.data ?? {}) as { type?: string; payload?: unknown };
        if (data.type === "deliver-compact" && data.payload !== undefined) {
          const emit = (window as unknown as { __emit?: (e: string, p: unknown) => void }).__emit;
          if (emit) emit("compact-view", data.payload);
          else (window as unknown as { __queued?: unknown }).__queued = data.payload;
        }
      });
    });
    const one = model([entry("sentence-0", 0)], 0);
    for (const [suffix, viewport] of [["desktop", { width: 1280, height: 800 }], ["phone", { width: 390, height: 700 }]] as const) {
      const page = await context.newPage();
      try {
        await page.setViewportSize(viewport);
        await page.goto(`http://127.0.0.1:${port}/outer.html`);
        await page.evaluate((p: string) => { window.postMessage({ type: "store-compact", payload: p }, "*"); }, one);
        const badges = page.frames().filter((frame) => /\/badge\.html$/.test(frame.url()));
        const badge = badges[1];
        const panel = page.frame({ url: /\/panel\.html$/ });
        if (!badge || !panel) throw new Error("badge/panel iframe missing");
        for (const target of badges) {
          await target.waitForFunction(() => ((window as unknown as { __listeners?: Record<string, unknown[]> }).__listeners?.["badge"]?.length ?? 0) > 0);
          await target.evaluate(() => (window as unknown as { __emit: (e: string, p: unknown) => void }).__emit("badge", { fixes: 1, hints: 0 }));
        }
        await panel.waitForFunction(() => ((window as unknown as { __listeners?: Record<string, unknown[]> }).__listeners?.["compact-view"]?.length ?? 0) > 0);
        const exercisePauseHover = async () => {
          const paused = model([entry("sentence-0", 0)], 0, {
            providerPauseUntil: Date.now() + 5 * 60 * 1000,
            providerPauseFallbackConfigured: false,
            providerPauseTask: "writing",
          });
          await page.evaluate(() => {
            (document.getElementById("panel") as HTMLIFrameElement).style.display = "";
            (document.getElementById("card") as HTMLIFrameElement).style.display = "none";
          });
          await panel.evaluate((payload) => (window as unknown as { __emit: (e: string, p: unknown) => void }).__emit("compact-view", payload), JSON.parse(paused));
          const fallbackLink = panel.locator(".st-action");
          check(await fallbackLink.isVisible(), "the paused compact window shows Set a fallback when none is configured");
          await fallbackLink.hover();
          const visual = await panel.evaluate(() => {
            const link = document.querySelector<HTMLElement>(".st-action");
            const notice = document.querySelector<HTMLElement>(".st-line");
            if (!link || !notice) throw new Error("compact provider pause notice is missing");
            return {
              text: link.textContent?.trim() ?? "",
              color: getComputedStyle(link).color,
              linkBackground: getComputedStyle(link).backgroundColor,
              noticeBackground: getComputedStyle(notice).backgroundColor,
            };
          });
          const clear = "rgba(0, 0, 0, 0)";
          // The status line has no fill of its own: it sits on the white window.
          const visualBackground = visual.linkBackground !== clear ? visual.linkBackground
            : visual.noticeBackground !== clear ? visual.noticeBackground : "rgb(255, 255, 255)";
          const visualContrast = contrastRatio(visual.color, visualBackground);
          console.log(`${suffix} hovered fallback link: ${visual.color} on ${visualBackground}, ${visualContrast.toFixed(2)}:1`);
          check(visual.text === "Set a fallback", `hovered link label is visible (${visual.text})`);
          check(visualContrast >= 4.5, `hovered link contrast is ${visualContrast.toFixed(2)}:1 (${visual.color} on ${visualBackground})`);
          await page.screenshot({ path: join(OUT, `${PREFIX}compact-pause-hover-${suffix}.png`) });
          shots++;
          await page.locator("#panel").screenshot({ path: join(OUT, `${PREFIX}compact-pause-hover-window-${suffix}.png`) });
          shots++;
          // The same window with the other two lasting problems.
          for (const [name, problem] of [["key", { kind: "key_rejected", provider: "Groq" }], ["offline", { kind: "offline" }]] as const) {
            const view = model([entry("sentence-0", 0)], 0, { problem });
            await panel.evaluate((payload) => (window as unknown as { __emit: (e: string, p: unknown) => void }).__emit("compact-view", payload), JSON.parse(view));
            check(await panel.locator(".st-line").isVisible(), `the ${name} problem shows one status line`);
            const words = ((await panel.locator(".st-line .st-text").textContent()) ?? "").trim().split(/\s+/u).length;
            check(words <= 5, `the ${name} line has at most five words`);
            await page.locator("#panel").screenshot({ path: join(OUT, `${PREFIX}compact-${name}-window-${suffix}.png`) });
            shots++;
          }
          await panel.evaluate((payload) => (window as unknown as { __emit: (e: string, p: unknown) => void }).__emit("compact-view", payload), JSON.parse(paused));
          await fallbackLink.click();
          await panel.waitForFunction(() => {
            const invokes = (window as unknown as { __invokes: Array<{ command: string; args?: { page?: string } }> }).__invokes;
            for (let index = 0; index < invokes.length; index++) {
              const call = invokes[index];
              if (call.command === "open_settings_page" && call.args?.page === "models-writing-fallback") return true;
            }
            return false;
          });
          check(true, "the compact fallback link opens the Writing fallback setting");
        };
        if (WORDING_ONLY) {
          const send = (frame: Frame, name: string, payload: unknown) => frame.evaluate(([event, value]) =>
            (window as unknown as { __emit: (e: string, p: unknown) => void }).__emit(event as string, value), [name, payload] as const);
          const original = "Due to the fact that the parts were late, the installation has not been started yet.";
          const replacement = "Because the parts were late, the installation has not started yet.";
          const wording = entry("wording", 0, {
            source: "ai", category: "style", tab: "ai", original, replacement,
            reason: "\"Due to the fact that\" is a long way to say \"because\".",
            // A row of its own, as the check page publishes it: no sentence group.
            sentenceGroup: undefined, sentenceParts: undefined, sentenceCorrected: undefined, sentenceOriginal: undefined,
          });
          const show = (id: string) => page.evaluate((shown) => {
            for (const other of ["panel", "card"]) (document.getElementById(other) as HTMLIFrameElement).style.display = other === shown ? "" : "none";
          }, id);
          const shoot = async (id: string, name: string) => {
            await page.waitForTimeout(300);
            await page.locator(`#${id}`).screenshot({ path: join(OUT, `${PREFIX}${name}-${suffix}.png`) });
            shots++;
          };
          const card = page.frame({ url: /\/card\.html$/ })!;
          const paused = { providerPauseUntil: Date.now() + 4 * 3_600_000, providerPauseFallbackConfigured: false };
          await show("panel");
          await send(panel, "compact-view", JSON.parse(model([wording], 0, { counts: { checks: 0, ai: 1, learning: 0 } })));
          await shoot("panel", "rewrite-window");
          await show("card");
          await card.waitForFunction(() => ((window as unknown as { __listeners?: Record<string, unknown[]> }).__listeners?.["card-view"]?.length ?? 0) > 0);
          await send(card, "card-view", JSON.stringify({ token: 0, suggestion: wording }));
          check(((await card.locator("#card").textContent()) ?? "").includes("Improve the wording"), "the card names AI wording");
          await shoot("card", "rewrite-card");
          const word = entry("word", 0, {
            source: "ai", origin: "learning", category: "expression", tab: "learning", original: "move the meeting to a later date",
            replacement: "postpone the meeting", reason: "It says this in one word.", meaning: "move something to a later date",
            ipa: "/po\u028astˈpo\u028an/", word: { text: "postpone", rank: 0 },
            sentenceGroup: undefined, sentenceParts: undefined, sentenceCorrected: undefined, sentenceOriginal: undefined,
          });
          await send(card, "card-view", JSON.stringify({ token: 0, suggestion: word }));
          check(((await card.locator("#card").textContent()) ?? "").includes("postpone the meeting"), "the card offers the word in place");
          await shoot("card", "word-card");
          await show("panel");
          await send(panel, "compact-view", JSON.parse(model([word], 0, { counts: { checks: 0, ai: 0, learning: 1 } })));
          await shoot("panel", "word-window");
          await show("card");
          await send(card, "card-view", JSON.stringify({ token: 0, suggestion: entry("sentence-0", 0), ...paused }));
          check(((await card.locator(".st-line").textContent()) ?? "").includes("AI asked to wait"), "the card of a device fix says that AI is paused");
          await shoot("card", "ai-paused-card");
          await send(badge, "badge-problem", paused);
          // The native window grows for the label (windows.rs BADGE_TIP_SIZE).
          await page.locator("#scene-multi #badge").evaluate((frame) => { frame.style.width = "140px"; frame.style.height = "60px"; });
          await badge.locator("#badge").hover();
          check(((await badge.locator(".badge-tip").textContent()) ?? "").includes("AI asked to wait"), "the badge says it on hover");
          await shoot("scene-multi", "ai-paused-badge");
          await send(badge, "badge-problem", { problem: { kind: "key_rejected", provider: "OpenRouter" } });
          await badge.locator("#badge").hover();
          await shoot("scene-multi", "key-badge");
          continue;
        }
        if (PAUSE_ONLY) {
          await exercisePauseHover();
          continue;
        }
        for (const scene of ["single", "multi"]) {
          await page.locator(`#scene-${scene} #mockfield u[data-syn="u"]`).first().waitFor();
          await page.locator(`#scene-${scene}`).screenshot({ path: join(OUT, `${PREFIX}badge-${scene}-${suffix}.png`) });
          shots++;
        }
        check(await page.locator(`#scene-multi #mockfield u[data-syn="u"]`).first().isVisible(), "mock underline span must stay visible");
        await badge.click("#badge");
        await badge.waitForFunction(() => ((window as unknown as { __invokes: Array<{ command: string }> }).__invokes.some((c) => c.command === "badge_click")));
        check(true, "badge_click invoked");
        await panel.waitForFunction(() => {
          const content = document.getElementById("content");
          return !!content && content.childElementCount > 0;
        });
        check(await page.locator(`#scene-multi #mockfield u[data-syn="u"]`).first().isVisible(), "underline span remains while compact opens");
        check(await page.locator('#scene-multi iframe#badge, #scene-multi #badge').first().isVisible(), "badge frame remains");
        await page.screenshot({ path: join(OUT, `${PREFIX}compact-one-${suffix}.png`) });
        shots++;
        await page.locator("#panel").screenshot({ path: join(OUT, `${PREFIX}window-closeup-${suffix}.png`) });
        shots++;
        const two = model([entry("sentence-0", 0), entry("sentence-1", 1)], 0, { counts: { checks: 2, ai: 0, learning: 0 } });
        for (const target of badges) await target.evaluate(() => (window as unknown as { __emit: (e: string, p: unknown) => void }).__emit("badge", { fixes: 2, hints: 0 }));
        await panel.evaluate((p) => (window as unknown as { __emit: (e: string, p: unknown) => void }).__emit("compact-view", p), two);
        const nextBtn = panel.locator('[aria-label="Next suggestion"]');
        check(await nextBtn.count() > 0, "two suggestions expose navigation");
        {
          await nextBtn.first().click();
          await panel.waitForTimeout(250);
          await page.screenshot({ path: join(OUT, `${PREFIX}compact-next-${suffix}.png`) });
          shots++;
        }
        const moreBtn = panel.locator('button:has-text("Show more")');
        check(await moreBtn.count() > 0, "two suggestions expose Show more");
        {
          await moreBtn.first().click();
          await panel.waitForTimeout(250);
          await page.screenshot({ path: join(OUT, `${PREFIX}compact-list-${suffix}.png`) });
          shots++;
        }
        const card = page.frame({ url: /\/card\.html$/ });
        if (card) {
          await page.evaluate(() => {
            const panel = document.getElementById("panel") as HTMLIFrameElement;
            panel.style.display = "none";
            const el = document.getElementById("card") as HTMLIFrameElement;
            el.style.display = "";
          });
          await card.waitForFunction(() => ((window as unknown as { __listeners?: Record<string, unknown[]> }).__listeners?.["card-view"]?.length ?? 0) > 0);
          await card.evaluate((payload) => (window as unknown as { __emit: (e: string, p: unknown) => void }).__emit("card-view", payload), JSON.stringify({ token: 0, suggestion: entry("sentence-0", 0) }));
          await card.waitForTimeout(300);
          check(await card.locator('[data-focus="dismiss"]').isVisible(), "card actions are reachable");
          check(((await card.evaluate(() => document.getElementById("card")?.childElementCount ?? 0)) > 0), "card content visible");
          await page.screenshot({ path: join(OUT, `${PREFIX}card-${suffix}.png`) });
          shots++;
        }

        await exercisePauseHover();
      } finally {
        await page.close();
      }
    }
    console.log(`shots=${shots} assertions=${assertions} (mocked IPC presentation only, not native placement)`);
  } finally {
    if (context) await context.close().catch(() => undefined);
    await closeServer().catch(() => undefined);
    rmSync(profile, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => { console.error(error); process.exit(1); });
