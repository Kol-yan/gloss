import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { build } from "esbuild";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// Shots of the Mac card, suggestion window and field badge: the real desktop
// view modules (card-view, compact-window, badge-view) and the linked
// stylesheets, on a plain page with fixed data in the exact shape Rust sends.
// No window opens, no server, no model call, no network. Each shot can be
// paired with the approved frame and the extension shot of the same state.
//
// Run from a clean copy of the repository:
//   GLOSS_MAC_SHOTS_DIR=<dir> [GLOSS_MAC_SHOTS_FRAMES_DIR=<approved frames>]
//   [GLOSS_MAC_SHOTS_EXTENSION_DIR=<extension shots>] [GLOSS_MAC_SHOTS_PREFIX=M-]
//   [GLOSS_MAC_SHOTS_DIFF_ONLY=1]
//   npx playwright test --config tests/extension-e2e/playwright.config.ts mac-ui-shots

const SHOT_DIR = process.env.GLOSS_MAC_SHOTS_DIR?.trim() ?? "";
const FRAMES_DIR = process.env.GLOSS_MAC_SHOTS_FRAMES_DIR?.trim() ?? "";
const EXT_DIR = process.env.GLOSS_MAC_SHOTS_EXTENSION_DIR?.trim() ?? "";
const PREFIX = process.env.GLOSS_MAC_SHOTS_PREFIX?.trim() || "M-";
const DIFF_ONLY = process.env.GLOSS_MAC_SHOTS_DIFF_ONLY === "1";
const ROOT = process.cwd();

type Sent = Array<[string, unknown]>;
type Entry = Record<string, unknown>;

declare global {
  interface Window {
    mac: {
      sent: Sent;
      card(view: unknown): void;
      window(model: unknown): void;
      update(model: unknown): void;
      result(result: unknown): void;
      badge(shown: unknown): void;
      clear(): void;
    };
  }
}

const ENTRY = String.raw`
import { renderMacCard } from "./desktop/src/card-view";
import { createCompactWindow } from "./desktop/src/compact-window";
import { renderMacBadge } from "./desktop/src/badge-view";
const sent = [];
const send = (command, args) => { sent.push([command, args]); };
let compact = null;
window.mac = {
  sent,
  card(view) { renderMacCard(document.getElementById("card"), view, send); },
  window(model) {
    const host = document.getElementById("win");
    compact = createCompactWindow({ host, send, fit: () => undefined, onClose: () => sent.push(["close"]), onSettings: () => sent.push(["settings"]) });
    compact.show(model);
  },
  badge(shown) { renderMacBadge(document.getElementById("badge"), shown); },
  update(model) { compact.show(model); },
  result(result) { compact.result(result); },
  clear() { sent.length = 0; },
};
`;

function sentence(id: string, token: number, original: string, replacement: string, parts: Array<[string, string]>, over: Entry = {}): Entry {
  return {
    id, token, original, replacement, reason: "", source: "local", category: "error", meaningChange: false,
    checking: false, includesModelRewrite: false, tab: "checks",
    sentenceGroup: { start: token * 50, end: token * 50 + original.length, fixes: [token] },
    sentenceOriginal: original, sentenceCorrected: replacement,
    sentenceParts: parts.map(([kind, text]) => ({ kind, text })),
    ...over,
  };
}

const S1 = sentence("sentence-0", 0, "She go to work yesterday and buyed a apple.", "She went to work yesterday and bought an apple.",
  [["same", "She "], ["removed", "go"], ["inserted", "went"], ["same", " to work yesterday and "], ["removed", "buyed a"], ["inserted", "bought an"], ["same", " apple."]]);
const S2 = sentence("sentence-1", 1, "I want to explain you the situation.", "I want to explain the situation to you.",
  [["same", "I want to explain "], ["removed", "you"], ["same", " the situation "], ["inserted", "to you"], ["same", "."]], { source: "ai", tab: "ai" });
const S3 = sentence("sentence-2", 2, "Their is many reasons why we should of left earlier.", "There are many reasons why we should have left earlier.",
  [["removed", "Their is"], ["inserted", "There are"], ["same", " many reasons why we should "], ["removed", "of"], ["inserted", "have"], ["same", " left earlier."]]);
const AI = sentence("sentence-3", 3, "The meeting was moved to a later time because of the fact that the manager was not able to come.",
  "The meeting was postponed because the manager couldn't come.",
  [["same", "The meeting was "], ["removed", "moved to a later time because of the fact that the manager was not able to come"], ["inserted", "postponed because the manager couldn't come"], ["same", "."]],
  { source: "ai", category: "style", tab: "ai", includesModelRewrite: true, reason: "Shorter and clearer." });

const DIFF_CARDS = [
  { name: "extra-space-inside", preview: "Hello  world.", removed: " ", inserted: null,
    suggestion: sentence("spacing", 0, "Hello  world.", "Hello world.",
      [["same", "Hello"], ["removed", "  "], ["inserted", " "], ["same", "world."]],
      { sentenceOriginal: undefined, original: "  ", replacement: " " }),
  },
  { name: "extra-space-at-end", preview: "We are done.  ", removed: " ", inserted: null,
    suggestion: sentence("spacing-end", 0, "We are done.  ", "We are done. ",
      [["same", "We are done."], ["removed", "  "], ["inserted", " "]],
      { sentenceOriginal: undefined, original: "  ", replacement: " " }),
  },
  { name: "space-after-comma", preview: "Hello, world.", removed: null, inserted: " ",
    suggestion: sentence("spacing-comma", 0, "Hello,world.", "Hello, world.",
      [["removed", "Hello,world."], ["inserted", "Hello, world."]],
      { sentenceOriginal: undefined }),
  },
  { name: "period-at-end", preview: "Very interesting.", removed: null, inserted: ".",
    suggestion: sentence("last-period", 0, "Very interesting", "Very interesting.",
      [["same", "Very "], ["removed", "interesting"], ["inserted", "interesting."]],
      { sentenceOriginal: undefined, original: "interesting", replacement: "interesting." }),
  },
  { name: "word-and-punctuation", preview: "Very interesting. compelling!", removed: "interesting.", inserted: "compelling!",
    suggestion: sentence("last-word", 0, "Very interesting.", "Very compelling!",
      [["same", "Very "], ["removed", "interesting."], ["inserted", "compelling!"]],
      { sentenceOriginal: undefined, original: "interesting.", replacement: "compelling!" }),
  },
  { name: "whole-sentence-rewrite", preview: "The sky is interesting. A story was fascinating!",
    removed: "The sky is interesting.", inserted: "A story was fascinating!",
    suggestion: sentence("rewrite", 0, "The sky is interesting.", "A story was fascinating!",
      [["removed", "The sky is interesting."], ["inserted", "A story was fascinating!"]],
      { source: "ai", sentenceOriginal: undefined }),
  },
];

const model = (items: Entry[], over: Entry = {}) => ({ token: 1, items, rows: items, index: 0, total: items.length, ...over });

type Step = (page: Page) => Promise<void>;
type Frame = { name: string; frame: string | null; ext: string | null; badge?: boolean; draw: Step };

const withCard = (entry: Entry): Step => async (page) => {
  await page.evaluate((view) => window.mac.card(view), { suggestion: entry, token: entry.token });
};
const withWindow = (items: Entry[], over: Entry = {}): Step => async (page) => {
  await page.evaluate((m) => window.mac.window(m), model(items, over));
};
const click = (selector: string, nth = 0): Step => async (page) => {
  await page.locator(selector).nth(nth).click();
};
// Rust answers a decision with the shorter list; the harness plays that part.
const decide = (selector: string, remaining: Entry[], kind: "accept" | "dismiss"): Step => async (page) => {
  await page.locator(selector).first().click();
  await page.evaluate((m) => window.mac.update(m), model(remaining));
  await page.evaluate((result) => window.mac.result(result), { kind, ok: true });
  await page.mouse.move(0, 0);
};
const after = (first: Step, ...rest: Step[]): Step => async (page) => {
  await first(page);
  for (const step of rest) await step(page);
};

const FRAMES: Frame[] = [
  { name: "01-card-three-suggestions", frame: "M-01-card-three-suggestions", ext: "S-01-card-three-suggestions", draw: withCard(S1) },
  { name: "02-window-three-suggestions", frame: "M-02-window-three-suggestions", ext: "S-02-window-three-suggestions", draw: withWindow([S1, S2, S3]) },
  { name: "04-checking", frame: "M-04-checking", ext: "S-04-checking", draw: withWindow([{ ...S1, checking: true }, S2, S3]) },
  { name: "05-all-good", frame: "M-05-all-good", ext: "S-05-all-good", draw: withWindow([]) },
  { name: "06-only-ai", frame: "M-06-only-ai", ext: "S-06-only-ai", draw: withWindow([AI]) },
  { name: "08-after-accept", frame: "M-08-after-accept", ext: "S-08-after-accept", draw: after(withWindow([S1, S2, S3]), decide(".gs-fix", [S2, S3], "accept")) },
  { name: "09-after-dismiss", frame: "M-09-after-dismiss", ext: "S-09-after-dismiss", draw: after(withWindow([S1, S2, S3]), decide(".gs-dismiss", [S2, S3], "dismiss")) },
  // The write was refused: no Fixed and no Undo, only the plain notice.
  { name: "10-refused-after-accept", frame: null, ext: null,
    draw: after(withWindow([S1, S2, S3]), async (page) => {
      await page.locator(".gs-fix").first().click();
      await page.evaluate((m) => window.mac.update(m), model([S1, S2, S3], { failed: "sentence-0" }));
      await page.evaluate((result) => window.mac.result(result), { kind: "accept", ok: false });
      await page.mouse.move(0, 0);
    }) },
  // Undo asked after the text changed: said briefly, nothing else offered.
  { name: "11-undo-refused", frame: null, ext: null,
    draw: after(withWindow([S1, S2, S3]), decide(".gs-fix", [S2, S3], "accept"), async (page) => {
      await page.getByRole("button", { name: "Undo the fix" }).click();
      await page.evaluate((result) => window.mac.result(result), { kind: "undo", ok: false });
      await page.mouse.move(0, 0);
    }) },
  { name: "A4-counters-ai-current", frame: "M-A4-stream-with-kind-counters", ext: "S-A4-counters-ai-current",
    draw: after(withWindow([S1, S2, S3, AI]), click(".gs-kind[data-kind='ai']")) },
  { name: "A4-only-corrections", frame: "M-A4-stream-with-kind-counters", ext: "S-A4-only-corrections", draw: withWindow([S1, S2, S3]) },
  { name: "B1-accept-click-sentence", frame: "M-B1-accept-click-sentence", ext: "S-B1-accept-click-sentence", draw: withCard(S1) },
  { name: "B1-checking-fix", frame: null, ext: "S-B1-checking-fix", draw: withCard({ ...S1, checking: true }) },
  { name: "C1-one-at-a-time", frame: "M-C1-one-at-a-time", ext: "S-C1-one-at-a-time", draw: withWindow([S1, S2, S3]) },
  { name: "C2-show-more-list", frame: "M-C2-list-first-open", ext: "S-C2-show-more-list",
    draw: after(withWindow([S1, S2, S3]), click(".gs-more")) },
];

const BADGES = [
  { label: "3 suggestions", shown: { fixes: 3 } },
  { label: "nothing to fix", shown: { fixes: 0 } },
  { label: "no text available", shown: { unavailable: true } },
  { label: "checking with 2", shown: { fixes: 2, checking: true } },
  { label: "checking nothing yet", shown: { fixes: 0, checking: true } },
];

async function bundle(): Promise<string> {
  const result = await build({
    absWorkingDir: ROOT,
    stdin: { contents: ENTRY, resolveDir: ROOT, sourcefile: "mac-harness.ts", loader: "ts" },
    bundle: true, write: false, format: "iife", platform: "browser", target: "chrome128", legalComments: "none",
  });
  return result.outputFiles[0].text;
}

async function pagePair(context: BrowserContext, files: Array<{ label: string; file: string }>, out: string): Promise<void> {
  const page = await context.newPage();
  try {
    const images = await Promise.all(files.map(async ({ label, file }) => ({
      label, src: `data:image/png;base64,${(await readFile(file)).toString("base64")}`,
    })));
    await page.setViewportSize({ width: 2400, height: 800 });
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
      body { margin: 0; padding: 16px; background: #f3f4f2; font: 600 13px/1.4 system-ui, sans-serif; color: #203139; }
      .row { display: inline-flex; gap: 24px; align-items: flex-start; }
      figure { margin: 0; } figcaption { margin: 0 0 6px; }
      img { display: block; background: #fff; border: 1px solid #e2e4e1; border-radius: 8px; }
    </style></head><body><div class="row">${images.map((image) => `<figure><figcaption>${image.label}</figcaption><img src="${image.src}"></figure>`).join("")}</div></body></html>`);
    await page.evaluate(() => Promise.all([...document.images].map((img) => img.decode().then(() => {
      img.style.width = `${img.naturalWidth / 2}px`;
    }))));
    await page.locator(".row").screenshot({ path: out });
  } finally {
    await page.close();
  }
}

test.describe("suggestion UI shots from the Mac view modules", () => {
  test.skip(!SHOT_DIR, "Set GLOSS_MAC_SHOTS_DIR to write the shots.");
  test.setTimeout(240_000);

  test("draws the Mac card, window and badge in every approved state", async () => {
    await mkdir(SHOT_DIR, { recursive: true });
    const script = await bundle();
    const css = (await readFile(path.join(ROOT, "desktop/src/suggestion-ui.css"), "utf8")) + (await readFile(path.join(ROOT, "desktop/src/mac-surfaces.css"), "utf8"));
    const profile = await mkdtemp(path.join(tmpdir(), "gloss-mac-shots-"));
    const pairs: Array<{ product: string; frame: string | null; ext: string | null }> = [];
    let context: BrowserContext | null = null;
    try {
      context = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 480, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
      const requests: string[] = [];
      await context.route(/^https?:/u, (route) => { requests.push(route.request().url()); return route.abort(); });
      const page = context.pages()[0] ?? await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
      const prepare = async (width: number) => {
        await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>${css}
          body { margin: 0; padding: 20px; background: #f6f6f4; }
          #stage > div { width: ${width}px; }
          #badge-box { width: 64px !important; }
          body.card .gs-card, body.compact-mode .gs-window { width: ${width}px; }
        </style></head><body class="card compact-mode"><div id="stage"><div id="card"></div><div id="win"></div><div id="badge-box" hidden style="width:64px;height:40px;position:relative"><button id="badge" type="button"></button></div></div></body></html>`);
        await page.addScriptTag({ content: script });
      };
      const shoot = async (name: string, selector: string) => {
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await page.waitForTimeout(100);
        const box = await page.locator(selector).first().boundingBox();
        if (!box) throw new Error(`Nothing to shoot for ${name}`);
        const file = path.join(SHOT_DIR, `${PREFIX}mac-${name}.png`);
        await page.screenshot({ path: file, clip: { x: Math.max(0, box.x - 20), y: Math.max(0, box.y - 20), width: box.width + 40, height: box.height + 40 } });
        return file;
      };
      for (const frame of DIFF_ONLY ? [] : FRAMES) {
        const isCard = frame.name.startsWith("01") || frame.name.startsWith("B1");
        await prepare(isCard ? 320 : 300);
        await frame.draw(page);
        const file = await shoot(frame.name, isCard ? ".gs-card" : ".gs-window");
        pairs.push({ product: file, frame: frame.frame, ext: frame.ext });
      }
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const state of DIFF_CARDS) {
          await prepare(320);
          await withCard(state.suggestion)(page);
          const fix = page.locator(".gs-card .gs-fix");
          expect(await fix.textContent()).toBe(state.preview);
          expect(await fix.locator("del").allTextContents()).toEqual(state.removed ? [state.removed] : []);
          expect(await fix.locator("ins").allTextContents()).toEqual(state.inserted ? [state.inserted] : []);
          if (state.removed === " " || state.inserted === " ") {
            const marker = await fix.locator("[data-diff-space]").boundingBox();
            expect(marker?.width).toBeGreaterThan(0);
          }
          if (state.inserted === ".") {
            expect(await fix.locator("ins[data-diff-punctuation]").textContent()).toBe(".");
          }
          const product = await shoot(`${state.name}-card${width === 390 ? "-phone" : ""}`, ".gs-card");
          pairs.push({ product, frame: null, ext: null });
          await fix.click();
          expect(await page.evaluate(() => window.mac.sent[0])).toEqual(["card_accept", { token: 0, replacement: null }]);
        }
      }
      if (DIFF_ONLY) {
        expect(errors, "page errors").toEqual([]);
        expect(requests, "network requests").toEqual([]);
        return;
      }
      await page.setViewportSize({ width: 480, height: 900 });
      const badgeFiles: Array<{ label: string; file: string }> = [];
      for (const badge of BADGES) {
        await prepare(300);
        await page.evaluate((shown) => { document.getElementById("badge-box")!.hidden = false; window.mac.badge(shown); }, badge.shown);
        badgeFiles.push({ label: badge.label, file: await shoot(`03-badge-${badge.label.replace(/\W+/gu, "-")}`, "#badge-box") });
      }
      const row = path.join(SHOT_DIR, `${PREFIX}mac-03-badge-states.png`);
      await pagePair(context, badgeFiles.slice(0, 3), row);
      await pagePair(context, badgeFiles.slice(3), path.join(SHOT_DIR, `${PREFIX}mac-03-badge-checking.png`));
      pairs.push({ product: row, frame: "M-03-badge-states", ext: "S-03-badge-states" });
      // The window headers with the round logo (no letter g in a square):
      // the real panel.html and settings.html with their linked stylesheets
      // and logo inlined, scripts dropped, drawn headless like the rest.
      const logo = `data:image/svg+xml;base64,${(await readFile(path.join(ROOT, "desktop/public/brand/logo.svg"))).toString("base64")}`;
      const styles = await readFile(path.join(ROOT, "desktop/src/styles.css"), "utf8");
      const surfaces = css;
      const headers: Array<{ name: string; file: string; width: number; selector: string; body?: string }> = [
        { name: "12-settings-header", file: "settings.html", width: 760, selector: ".brand" },
        { name: "13-panel-header", file: "panel.html", width: 440, selector: ".head" },
      ];
      for (const header of headers) {
        for (const phone of [false, true]) {
          const html = (await readFile(path.join(ROOT, "desktop", header.file), "utf8"))
            .replace(/<script[\s\S]*?<\/script>/gu, "")
            .replace(/<link rel="stylesheet"[^>]*>/gu, "")
            .replace("</head>", `<style>${styles}${surfaces}</style></head>`)
            .replaceAll("/brand/logo.svg", logo);
          await page.setViewportSize({ width: phone ? 390 : header.width, height: 700 });
          await page.setContent(html);
          const file = await shoot(`${header.name}${phone ? "-phone" : ""}`, header.selector);
          pairs.push({ product: file, frame: null, ext: null });
        }
      }
      await page.setViewportSize({ width: 480, height: 900 });
      expect(errors, "page errors").toEqual([]);
      expect(requests, "network requests").toEqual([]);
      if (FRAMES_DIR) {
        for (const pair of pairs) {
          const name = path.basename(pair.product, ".png").slice(`${PREFIX}mac-`.length);
          const files: Array<{ label: string; file: string }> = [];
          const frameFile = pair.frame ? path.join(FRAMES_DIR, `${pair.frame}.png`) : "";
          if (frameFile && existsSync(frameFile)) files.push({ label: "Approved frame", file: frameFile });
          const extFile = pair.ext && EXT_DIR ? path.join(EXT_DIR, `${pair.ext}.png`) : "";
          if (extFile && existsSync(extFile)) files.push({ label: "Extension", file: extFile });
          files.push({ label: "Mac app", file: pair.product });
          if (files.length > 1) await pagePair(context, files, path.join(SHOT_DIR, `${PREFIX}pair-${name}.png`));
        }
      }
      await writeFile(path.join(SHOT_DIR, `${PREFIX}index.txt`), `${pairs.map((pair) => `${path.basename(pair.product)}\t${pair.frame ?? "-"}\t${pair.ext ?? "-"}`).join("\n")}\n`);
    } finally {
      await context?.close().catch(() => undefined);
      await rm(profile, { recursive: true, force: true });
    }
  });
});
