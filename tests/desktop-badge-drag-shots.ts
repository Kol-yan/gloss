import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Frame, type Page } from "@playwright/test";
import { buildSync } from "esbuild";

// Screenshots of the Mac field badge: where it sits by default and how a
// drag looks. The real badge page, its real script and real styles run in
// an iframe; the native side is a stub that answers from recorded geometry.

function arg(name: string): string {
  const value = process.argv.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
  if (!value) throw new Error(`missing required ${name}=<dir>`);
  return value;
}

const OUT = arg("--out");
const FIXTURES = "desktop/src-tauri/tests/fixtures/badge-place";
const BADGE_W = 64;
const BADGE_H = 40;
const DOT = 28;
const INSET_X = 18;
const INSET_Y = 6;
const PAD = 24;
const SNAP_RADIUS = 44;

type Rect = { x: number; y: number; width: number; height: number };
type Fixture = {
  window: Rect;
  field: Rect;
  text: Rect;
  expected: { default_dot: Rect; drag_area: Rect; anchors: { spot: string; dot: Rect }[] };
};
type Mode = "static" | "drag" | "landed";
type Spec = {
  file: string;
  fixture: string;
  mode: Mode;
  dot?: "default" | "old-inside";
  /** Pointer travel (points) for drag shots: toward an anchor, or a plain offset. */
  toward?: string;
  offset?: { x: number; y: number };
  /** Where the badge centre ends relative to the target anchor centre. */
  approach?: { x: number; y: number };
  crop: "field" | "scene";
  views: ("desktop" | "phone")[];
  caption: (fx: Fixture) => string;
};

const STUB = `(function(){var n=0,p={};window.__listeners={};
window.addEventListener("message",function(e){var m=e.data;if(m&&m.type==="badge-reply"&&p[m.id]){p[m.id](m.value);delete p[m.id];}});
window.__TAURI__={core:{invoke:function(cmd,args){if(window.parent===window)return Promise.resolve(null);
return new Promise(function(res){var id=++n;p[id]=res;window.parent.postMessage({type:"badge-call",id:id,cmd:cmd,args:args},"*");});}},
event:{listen:function(e,h){(window.__listeners[e]=window.__listeners[e]||[]).push(h);return Promise.resolve(function(){});}}};
window.__emit=function(e,v){(window.__listeners[e]||[]).forEach(function(h){h({payload:v});});};})();`;

const SENTENCES = [
  "Thanks for sending that over, I will look at it this afternoon.",
  "Could we move the meeting to Thursday morning instead?",
  "The draft is almost ready, I just want to check the last section.",
  "Let me know if the new schedule works for everyone on the team.",
  "I added a few notes to the shared document for you to read.",
  "We can talk about the plan again after lunch if that helps.",
  "Please tell me when the files are uploaded and I will start.",
];

function readFixture(name: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as Fixture;
}

function bundle(entry: string): string {
  const result = buildSync({ entryPoints: [entry], bundle: true, format: "iife", write: false, logLevel: "silent" });
  return result.outputFiles[0].text;
}

const center = (rect: Rect) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
const badgeFrame = (dot: Rect): Rect => ({ x: dot.x - INSET_X, y: dot.y - INSET_Y, width: BADGE_W, height: BADGE_H });
const oldInsideDot = (field: Rect): Rect => ({ x: field.x + field.width - 46, y: field.y + field.height - 34, width: DOT, height: DOT });

const PARAGRAPH = SENTENCES.join(" ") + " " + SENTENCES.join(" ");

function textLines(fx: Fixture, chat: boolean): string {
  if (chat) return `<div class="para" data-source="${PARAGRAPH}"></div>`;
  const lineHeight = fx.text.height >= 100 ? 24 : 17;
  const count = Math.max(1, Math.floor(fx.text.height / lineHeight));
  const rows = Array.from({ length: count }, (_, index) => SENTENCES[index % SENTENCES.length]);
  return rows.map((row) => `<div class="line">${row}</div>`).join("");
}

function placeCaption(fx: Fixture, dot: Rect): string {
  const fieldRight = fx.field.x + fx.field.width;
  const fieldBottom = fx.field.y + fx.field.height;
  const side = dot.x + DOT === fieldRight ? "right edge flush with the field" : dot.x >= fieldRight ? `${dot.x - fieldRight} pt outside the right edge` : `${fieldRight - (dot.x + DOT)} pt inside the right edge`;
  const bottom = dot.y + DOT === fieldBottom
    ? "bottom edge flush with the field"
    : dot.y + DOT < fieldBottom
      ? `${fieldBottom - (dot.y + DOT)} pt above the field bottom`
      : (dot.y >= fieldBottom ? `${dot.y - fieldBottom} pt below the field` : `${dot.y + DOT - fieldBottom} pt below the field bottom`);
  return `Field ${fx.field.width} x ${fx.field.height} pt; badge ${DOT} pt, ${side}, ${bottom}; window ${fx.window.width} x ${fx.window.height} pt`;
}

const dragCaption = (fx: Fixture, note: string): string =>
  `Field ${fx.field.width} x ${fx.field.height} pt; window ${fx.window.width} x ${fx.window.height} pt. Anchor dots 8 pt (14 pt when near), snap radius ${SNAP_RADIUS} pt, ${fx.expected.anchors.length} anchors. ${note}`;

const SPECS: Spec[] = [
  { file: "M-default-place-chat-multiline", fixture: "chat-multiline", mode: "static", dot: "default", crop: "field", views: ["desktop", "phone"], caption: (fx) => placeCaption(fx, fx.expected.default_dot) },
  {
    file: "M-default-place-chat-before", fixture: "chat-multiline", mode: "static", dot: "old-inside", crop: "field", views: ["desktop", "phone"],
    caption: (fx) => `Before: ${placeCaption(fx, oldInsideDot(fx.field))}; the badge covers the end of the last lines`,
  },
  { file: "M-default-place-textedit-short", fixture: "textedit-short", mode: "static", dot: "default", crop: "scene", views: ["desktop"], caption: (fx) => placeCaption(fx, fx.expected.default_dot) },
  { file: "M-default-place-textedit-full", fixture: "textedit-full", mode: "static", dot: "default", crop: "scene", views: ["desktop"], caption: (fx) => `No place is free of text: the badge keeps the inside corner; dragging it is the way out. ${placeCaption(fx, fx.expected.default_dot)}` },
  {
    file: "M-default-place-chat-narrow", fixture: "chat-narrow-window", mode: "static", dot: "default", crop: "field", views: ["desktop", "phone"],
    caption: (fx) => `${placeCaption(fx, fx.expected.default_dot)}; no room beside the field inside the window, so the badge sits just under it`,
  },
  {
    file: "M-drag-anchors-chat", fixture: "chat-multiline", mode: "drag", toward: "window-bottom-right", crop: "scene", views: ["desktop", "phone"],
    caption: (fx) => dragCaption(fx, "Badge dragged to 20 pt from the bottom-right window dot, which is highlighted."),
  },
  {
    file: "M-drag-landed-chat", fixture: "chat-multiline", mode: "landed", toward: "window-bottom-right", crop: "scene", views: ["desktop", "phone"],
    caption: (fx) => dragCaption(fx, "Released: the badge landed on the bottom-right window dot and the window shrank back to 64 x 40 pt."),
  },
  {
    file: "M-drag-one-line", fixture: "one-line", mode: "drag", toward: "field-left", approach: { x: 12, y: 12 }, crop: "scene", views: ["desktop"],
    caption: (fx) => dragCaption(fx, "Badge dragged to about 17 pt from the field-left dot, which is highlighted. A one-line field has fewer dots."),
  },
];

function sceneHtml(spec: Spec, fx: Fixture, view: "desktop" | "phone", viewport: number): string {
  const stageW = fx.window.width + PAD * 2;
  const stageH = fx.window.height + PAD * 2;
  const rel = (rect: Rect): string => `left:${rect.x - fx.window.x + PAD}px;top:${rect.y - fx.window.y + PAD}px;width:${rect.width}px;height:${rect.height}px`;
  const dot = spec.dot === "old-inside" ? oldInsideDot(fx.field) : fx.expected.default_dot;
  const anchors = fx.expected.anchors.map((entry) => ({ spot: entry.spot, ...entry.dot }));
  let crop: Rect = { x: 0, y: 0, width: stageW, height: stageH };
  if (spec.crop === "field") {
    const left = Math.max(0, fx.field.x - fx.window.x + PAD - 40);
    const top = fx.field.y - fx.window.y + PAD - 40;
    crop = { x: left, y: top, width: Math.min(stageW, fx.field.x - fx.window.x + PAD + fx.field.width + 110) - left, height: fx.field.height + 90 };
  }
  const chat = spec.fixture.startsWith("chat");
  const scale = view === "phone" ? (viewport - 24) / crop.width : 1;
  const config = {
    area: fx.expected.drag_area,
    home: fx.expected.default_dot,
    anchors,
    snapRadius: SNAP_RADIUS,
    origin: { x: fx.window.x - PAD, y: fx.window.y - PAD },
    landing: anchors.find((anchor) => anchor.spot === "window-bottom-right"),
  };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}body{margin:0;background:#fff;color:#51656e;font:12px/1.5 system-ui,sans-serif}
    #shot{padding:12px;width:${view === "phone" ? viewport : "max-content"}}
    .view{position:relative;overflow:hidden;width:${Math.round(crop.width * scale)}px;height:${Math.round(crop.height * scale)}px;margin:0 auto}
    .stage{position:absolute;left:0;top:0;width:${stageW}px;height:${stageH}px;transform-origin:0 0;transform:scale(${scale}) translate(${-crop.x}px,${-crop.y}px);background:#dfe5e8}
    .win{position:absolute;${rel(fx.window)};background:#ececef;border:1px solid #c4c8cc;border-radius:10px}
    .field{position:absolute;${rel(fx.field)};background:#fff;border:1px solid #9aa4aa;border-radius:8px}
    .text{position:absolute;${rel(fx.text)};overflow:hidden;color:#203139;font:14px system-ui,sans-serif}
    .para{width:100%;height:100%;line-height:24px;text-align:justify;text-align-last:justify;overflow:hidden}
    .line{height:${fx.text.height >= 100 ? 24 : 17}px;line-height:${fx.text.height >= 100 ? 24 : 17}px;white-space:nowrap;overflow:hidden}
    iframe{position:absolute;border:0;background:transparent;color-scheme:light}
    .caption{width:${Math.round(crop.width * scale)}px;margin:10px auto 0;font-size:${view === "phone" ? 12 : 13}px}
  </style></head><body><div id="shot">
  <div class="view"><div class="stage"><div class="win"></div><div class="field"></div><div class="text">${textLines(fx, chat)}</div>
  <iframe id="badge-frame" src="/badge.html" title="badge" style="${rel(badgeFrame(dot))}"></iframe></div></div>
  <p class="caption">${spec.caption(fx)}</p></div>
  <script>
  (function(){var el=document.querySelector(".para");if(!el)return;var words=el.getAttribute("data-source").split(" ");
    var n=words.length;el.textContent=words.slice(0,n).join(" ");while(n>1&&el.scrollHeight>el.clientHeight){n--;el.textContent=words.slice(0,n).join(" ");}})();
  var cfg=${JSON.stringify(config)};var PAD=${PAD};
  var frameEl=document.getElementById("badge-frame");
  function setFrame(r){frameEl.style.left=(r.x-cfg.origin.x)+"px";frameEl.style.top=(r.y-cfg.origin.y)+"px";frameEl.style.width=r.width+"px";frameEl.style.height=r.height+"px";}
  var landed=null;
  window.addEventListener("message",function(e){var m=e.data;if(!m||m.type!=="badge-call")return;var value=null;
    if(m.cmd==="badge_drag_begin"){setFrame(cfg.area);value={area:cfg.area,home:cfg.home,anchors:cfg.anchors,snapRadius:cfg.snapRadius};}
    else if(m.cmd==="badge_drag_release"){landed=cfg.landing;value=landed;}
    else if(m.cmd==="badge_drag_finish"){if(landed)setFrame({x:landed.x-${INSET_X},y:landed.y-${INSET_Y},width:${BADGE_W},height:${BADGE_H}});}
    e.source.postMessage({type:"badge-reply",id:m.id,value:value},"*");});
  </script></body></html>`;
}

async function pointer(frame: Frame, type: string, x: number, y: number): Promise<void> {
  await frame.evaluate(
    ([kind, sx, sy]) => {
      const target = document.getElementById("badge");
      if (!target) throw new Error("badge element missing");
      target.dispatchEvent(new PointerEvent(kind as string, { bubbles: true, button: 0, pointerId: 1, screenX: sx as number, screenY: sy as number }));
    },
    [type, x, y] as const,
  );
}

async function drive(page: Page, frame: Frame, spec: Spec, fx: Fixture): Promise<void> {
  const home = center(fx.expected.default_dot);
  let target = { x: home.x + (spec.offset?.x ?? 0), y: home.y + (spec.offset?.y ?? 0) };
  if (spec.toward) {
    const anchor = fx.expected.anchors.find((entry) => entry.spot === spec.toward);
    if (!anchor) throw new Error(`unknown anchor ${spec.toward}`);
    const middle = center(anchor.dot);
    // Default: about 20 points from the anchor centre, from the upper left.
    const approach = spec.approach ?? { x: -14, y: -14 };
    target = { x: middle.x + approach.x, y: middle.y + approach.y };
  }
  await pointer(frame, "pointerdown", home.x, home.y);
  await pointer(frame, "pointermove", home.x + 10, home.y + 10);
  await frame.waitForFunction(() => document.body.classList.contains("dragging"));
  await pointer(frame, "pointermove", (home.x + target.x) / 2, (home.y + target.y) / 2);
  await pointer(frame, "pointermove", target.x, target.y);
  await page.waitForTimeout(250);
  if (spec.mode === "landed") {
    await pointer(frame, "pointerup", target.x, target.y);
    await page.waitForTimeout(450);
  }
}

async function main(): Promise<void> {
  const badgeHtml = readFileSync("desktop/badge.html", "utf8");
  const css: Record<string, string> = {
    "/src/suggestion-ui.css": readFileSync("desktop/src/suggestion-ui.css", "utf8"),
    "/src/mac-surfaces.css": readFileSync("desktop/src/mac-surfaces.css", "utf8"),
  };
  const badgeBundle = bundle("desktop/src/badge.ts");
  let current = "";
  const server: Server = createServer((request, response) => {
    const url = request.url ?? "/";
    if (url === "/badge.html") { response.writeHead(200, { "content-type": "text/html" }); response.end(badgeHtml); return; }
    if (url === "/src/badge.ts") { response.writeHead(200, { "content-type": "text/javascript" }); response.end(badgeBundle); return; }
    if (url in css) { response.writeHead(200, { "content-type": "text/css" }); response.end(css[url]); return; }
    if (url === "/scene") { response.writeHead(200, { "content-type": "text/html" }); response.end(current); return; }
    response.writeHead(404); response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  if (port <= 3600) throw new Error(`loopback port must stay above 3600, got ${port}`);

  const profile = mkdtempSync(join(tmpdir(), "gloss-badge-drag-"));
  const closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    for (const view of ["desktop", "phone"] as const) {
      const viewport = view === "desktop" ? { width: 1512, height: 945 } : { width: 390, height: 700 };
      const context = await chromium.launchPersistentContext(join(profile, view), { headless: true, viewport, deviceScaleFactor: view === "phone" ? 2 : 1 });
      try {
        await context.addInitScript(STUB);
        for (const spec of SPECS.filter((entry) => entry.views.includes(view))) {
          const fx = readFixture(spec.fixture);
          current = sceneHtml(spec, fx, view, viewport.width);
          const page = await context.newPage();
          try {
            await page.goto(`http://127.0.0.1:${port}/scene`);
            const frame = page.frames().find((entry) => /\/badge\.html$/.test(entry.url()));
            if (!frame) throw new Error("badge frame missing");
            await frame.waitForFunction(() => ((window as unknown as { __listeners?: Record<string, unknown[]> }).__listeners?.badge?.length ?? 0) > 0);
            await frame.evaluate(() => (window as unknown as { __emit: (event: string, payload: unknown) => void }).__emit("badge", { fixes: 3, hints: 0 }));
            if (spec.mode !== "static") await drive(page, frame, spec, fx);
            await page.locator("#shot").screenshot({ path: join(OUT, `${spec.file}-${view}.png`) });
          } finally {
            await page.close();
          }
        }
      } finally {
        await context.close();
      }
    }
  } finally {
    await closeServer();
    rmSync(profile, { recursive: true, force: true });
  }
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
