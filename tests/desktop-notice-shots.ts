// Shots and checks in Chromium for the problem lines outside the settings
// window, and for the round mark: no light corner around it on any surface.
// Run: npx tsx tests/desktop-notice-shots.ts --out=<dir> [--prefix=N-]
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "@playwright/test";
import { buildSync } from "esbuild";
import sharp from "sharp";

const arg = (name: string) => process.argv.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
const out = arg("--out");
if (!out) throw new Error("missing --out=<dir>");
const prefix = arg("--prefix") ?? "N-";
mkdirSync(out, { recursive: true });
const read = (path: string) => readFileSync(path, "utf8");
const svg = (path: string) => `data:image/svg+xml;base64,${readFileSync(path).toString("base64")}`;
const png = (path: string) => `data:image/png;base64,${readFileSync(path).toString("base64")}`;

let failed = 0;
function check(ok: boolean, label: string) {
  if (!ok) failed += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
}

const script = buildSync({
  stdin: {
    contents: `import { createCompactWindow } from "./desktop/src/compact-window";
      window.show = (model, result) => {
        const host = document.getElementById("host");
        const view = createCompactWindow({ host, send: () => undefined, fit: () => undefined, onClose: () => undefined, onSettings: () => undefined });
        view.show(model);
        if (result) { [...host.querySelectorAll("button")].find((b) => b.textContent === "Dismiss").click(); view.result({ kind: "dismiss", ok: true }); }
        if (result === "empty") view.show({ ...model, items: [], total: 0 });
      };`,
    resolveDir: process.cwd(), loader: "ts",
  },
  bundle: true, format: "iife", write: false, logLevel: "silent",
}).outputFiles[0].text;

const item = {
  id: "sentence-0", token: 0, original: "go", replacement: "goes", reason: "", source: "local", category: "error",
  meaningChange: false, checking: false, includesModelRewrite: false, sentenceGroup: { start: 4, end: 14, fixes: [0] },
  sentenceParts: [{ kind: "same", text: "She " }, { kind: "removed", text: "go" }, { kind: "inserted", text: "goes" }, { kind: "same", text: " home." }],
  sentenceCorrected: "She goes home.", sentenceOriginal: "She go home.", tab: "checks",
};
const paused = { providerPauseUntil: Date.now() + 3_600_000, providerPauseFallbackConfigured: false };
const model = (extra: object, items: object[] = [item]) => ({ token: 7, items, rows: items, index: 0, total: items.length, ...extra });

const windows: Array<{ name: string; model: object; result?: string; lines: string[]; empty: boolean }> = [
  { name: "window-text-not-changed", model: model({ ...paused, failed: "sentence-0" }), lines: ["Text not changed"], empty: false },
  { name: "window-ai-paused", model: model(paused), lines: ["AI asked to wait"], empty: false },
  { name: "window-after-dismiss", model: model(paused), result: "dismiss", lines: [], empty: false },
  { name: "window-empty-paused", model: model(paused, []), lines: ["AI asked to wait"], empty: false },
  { name: "window-all-good", model: model({}, []), lines: [], empty: true },
  { name: "window-empty-after-dismiss", model: model(paused), result: "empty", lines: [], empty: false },
];

async function windowShots(page: Page) {
  for (const state of windows) {
    await page.setViewportSize({ width: 300, height: 420 });
    await page.setContent(`<style>${read("desktop/src/suggestion-ui.css")}\n${read("desktop/src/mac-surfaces.css")}</style><body class="compact-mode"><div id="host"></div><script>${script}</script>`);
    await page.evaluate(([m, r]) => (window as unknown as { show(m: unknown, r: unknown): void }).show(m, r), [state.model, state.result] as const);
    const visible = (selector: string) => page.locator(selector).filter({ visible: true });
    const seen = {
      lines: await visible(".st-line .st-text").allTextContents(), empty: await visible(".gs-empty").count() > 0, done: await visible(".gs-status").count(),
    };
    const doneWanted = state.result ? 1 : 0;
    check(JSON.stringify(seen.lines) === JSON.stringify(state.lines) && seen.empty === state.empty && seen.done === doneWanted,
      `${state.name}: one message at a time ${JSON.stringify(seen)}`);
    await page.locator("#host").screenshot({ path: join(out!, `${prefix}${state.name}.png`) });
  }
}

// Where the round mark stands, with that place's own size and class.
const marks = [
  { name: "settings sidebar", css: ["desktop/src/styles.css", "desktop/src/general.css"], html: `<body class="settings"><div class="side-foot"><img class="brand-tile" src="${svg("desktop/public/brand/logo.svg")}"></div>` },
  { name: "a mark with the class logo", css: ["desktop/src/styles.css"], html: `<body class="settings"><img class="logo" width="44" height="44" src="${svg("desktop/public/brand/logo.svg")}">` },
  { name: "panel header", css: ["desktop/src/styles.css"], html: `<body class="panel"><header class="head"><img class="head-logo" width="22" height="22" src="${svg("desktop/public/brand/logo.svg")}"></header>` },
  { name: "dictation pill", css: ["desktop/src/styles.css"], html: `<body class="dictation-island"><div class="island-bottom"><img class="island-mark" src="${svg("desktop/public/brand/logo.svg")}"></div>` },
  { name: "website header", css: [], html: `<style>.brand-tile { display: block; width: 34px; height: 34px; }</style><img class="brand-tile" src="${svg("public/brand-round.svg")}">` },
  { name: "extension popup", css: ["extension/popup.css"], html: `<img class="brand-tile" src="${png("extension/icons/icon-48.png")}">` },
];

// A page background that neither the plate nor the disc uses.
const BACKDROPS = { light: [255, 0, 255], dark: [40, 0, 60] } as const;

async function markChecks(scheme: "light" | "dark", scale: number, page: Page) {
  const tiles: Buffer[] = [];
  for (const mark of marks) {
    const backdrop = BACKDROPS[scheme];
    await page.setViewportSize({ width: 900, height: 120 });
    await page.setContent(`<style>${mark.css.map(read).join("\n")}</style>${mark.html}<style>*:not(img) { background-color: rgb(${backdrop.join()}) !important; background-image: none !important; border: 0 !important; box-shadow: none !important; } img { position: fixed !important; left: 20px; top: 20px; }</style>`);
    const image = page.locator("img");
    const own = await image.evaluate((node) => { const style = getComputedStyle(node); return `${style.outlineStyle} ${style.padding} ${style.borderStyle} ${style.boxShadow}`; });
    const box = (await image.boundingBox())!;
    const shot = await page.screenshot({ clip: { x: box.x - 4, y: box.y - 4, width: box.width + 8, height: box.height + 8 } });
    tiles.push(await sharp(shot).resize(160, 160, { kernel: "nearest" }).png().toBuffer());
    const { data, info } = await sharp(shot).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const centre = info.width / 2;
    const radius = (box.width / 2) * scale;
    // Outside the disc, one pixel of smoothing aside, only the page shows.
    let foreign = 0;
    for (let y = 0; y < info.height; y += 1) for (let x = 0; x < info.width; x += 1) {
      if (Math.hypot(x + 0.5 - centre, y + 0.5 - info.height / 2) < radius + 1) continue;
      const at = (y * info.width + x) * 3;
      if (backdrop.some((value, channel) => Math.abs(data[at + channel] - value) > 3)) foreign += 1;
    }
    check(foreign === 0 && own === "none 0px none none", `${mark.name}, ${scheme}, ${scale}x: nothing around the disc (${foreign} px)`);
  }
  await sharp({ create: { width: 170 * tiles.length, height: 160, channels: 3, background: "#ffffff" } })
    .composite(tiles.map((input, index) => ({ input, left: index * 170, top: 0 }))).png().toFile(join(out!, `${prefix}marks-${scheme}-${scale}x.png`));
}

async function main() {
  const profile = mkdtempSync(join(tmpdir(), "gloss-notice-shots-"));
  try {
    for (const scheme of ["light", "dark"] as const) for (const scale of [1, 2]) {
      const context = await chromium.launchPersistentContext(profile, { headless: true, colorScheme: scheme, deviceScaleFactor: scale });
      try {
        const page = await context.newPage();
        if (scheme === "light" && scale === 2) await windowShots(page);
        await markChecks(scheme, scale, page);
      } finally { await context.close(); }
    }
  } finally { rmSync(profile, { recursive: true, force: true }); }
  console.log(failed ? "result: FAIL" : "result: PASS");
  if (failed) process.exitCode = 1;
}

void main();
