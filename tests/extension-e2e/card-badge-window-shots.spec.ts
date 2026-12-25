import { chromium, expect, test, type CDPSession, type Page } from "@playwright/test";
import { mkdir, readFile, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { startHarness, type ApiRequest, type ApiResponse, type Harness } from "./harness";

const EXTENSION_PATH = process.env.GLOSS_SHOTS_EXTENSION_PATH?.trim() ?? "";
const SHOT_DIR = process.env.GLOSS_SHOTS_SHOT_DIR?.trim() ?? "";

// Same mock shape as sentence-suggestion-shots.spec.ts: three sentences with
// five word hunks; the mock answers per-sentence /api/proofread requests and
// flags every sentence in /api/detect, so the compact window reads 3.
const SAMPLE_TEXT =
  "She go to work yesterday and buyed a apple. " +
  "I want to explain you the situation. " +
  "Their is many reasons why we should of left earlier.";

const HUNKS = [
  { original: "go", replacement: "went" },
  { original: "buyed a", replacement: "bought an" },
  { original: "you the situation", replacement: "the situation to you" },
  { original: "Their is", replacement: "There are" },
  { original: "of", replacement: "have" },
];

// Markup mirrors refs/test-page.html (textarea #ta, contenteditable #ce,
// 28px-high #small input subject to the 38px field gate).
const FIXTURE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Writing test page</title>
<style>
body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 16px;color:#222;background:#fff}
label{display:block;font-weight:600;margin:28px 0 6px}
textarea{width:100%;height:160px;font:inherit;padding:10px;box-sizing:border-box}
[contenteditable]{border:1px solid #999;min-height:120px;padding:10px}
input.small{width:240px;height:28px;font:inherit;box-sizing:border-box}
</style></head><body>
<h1>Writing test page</h1>
<p>Type or paste: <code>${SAMPLE_TEXT}</code></p>
<label for="ta">Message (textarea)</label>
<textarea id="ta"></textarea>
<label>Notes (contenteditable)</label>
<div id="ce" contenteditable="true"></div>
<label for="small">Small field (28 px high)</label>
<input id="small" class="small" type="text">
</body></html>`;

type AxNode = {
  role?: { value?: string };
  name?: { value?: string };
  backendDOMNodeId?: number;
  ignored?: boolean;
};

type CdpNode = {
  nodeName?: string;
  backendNodeId?: number;
  attributes?: string[];
  children?: CdpNode[];
  shadowRoots?: CdpNode[];
  contentDocument?: CdpNode;
};

type ViewBox = { x: number; y: number; width: number; height: number };

async function axNodes(cdp: CDPSession): Promise<AxNode[]> {
  await cdp.send("Accessibility.enable");
  const result = (await cdp.send("Accessibility.getFullAXTree")) as { nodes: AxNode[] };
  return result.nodes.filter((node) => node.ignored !== true);
}

function axNames(nodes: AxNode[]): string[] {
  return nodes.map((node) => node.name?.value ?? "");
}

async function waitAx(
  cdp: CDPSession,
  role: string,
  matches: (name: string) => boolean,
  timeout = 20_000,
): Promise<AxNode> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const found = (await axNodes(cdp)).find(
      (node) => node.role?.value === role && matches(node.name?.value ?? "")
        && typeof node.backendDOMNodeId === "number",
    );
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`Accessible ${role} was not found in time`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function pressAx(cdp: CDPSession, page: Page, role: string, matches: (name: string) => boolean): Promise<void> {
  const node = await waitAx(cdp, role, matches);
  await cdp.send("DOM.focus", { backendNodeId: node.backendDOMNodeId });
  await page.waitForTimeout(300);
  await page.keyboard.press("Enter");
}

async function clickAxMouse(cdp: CDPSession, role: string, matches: (name: string) => boolean): Promise<void> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const node = await waitAx(cdp, role, matches, 10_000);
      const box = (await cdp.send("DOM.getBoxModel", { backendNodeId: node.backendDOMNodeId })) as {
        model: { content: number[] };
      };
      const quad = box.model.content;
      const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
      const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Accessible click failed");
}

function attr(node: CdpNode, name: string): string | undefined {
  const index = node.attributes?.indexOf(name) ?? -1;
  return index >= 0 ? node.attributes?.[index + 1] : undefined;
}

function descendants(node: CdpNode): CdpNode[] {
  return [
    ...(node.children ?? []),
    ...(node.shadowRoots ?? []),
    ...(node.contentDocument ? [node.contentDocument] : []),
  ].flatMap((child) => [child, ...descendants(child)]);
}

async function boxOf(cdp: CDPSession, backendNodeId: number): Promise<ViewBox> {
  const box = (await cdp.send("DOM.getBoxModel", { backendNodeId })) as {
    model: { border: number[] };
  };
  const xs = box.model.border.filter((_, i) => i % 2 === 0);
  const ys = box.model.border.filter((_, i) => i % 2 === 1);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return { x: left, y: top, width: Math.max(...xs) - left, height: Math.max(...ys) - top };
}

async function cardBox(cdp: CDPSession): Promise<ViewBox | null> {
  const { root } = (await cdp.send("DOM.getDocument", { depth: -1, pierce: true })) as { root: CdpNode };
  const card = descendants(root).find((node) => node.nodeName === "DIV"
    && attr(node, "role") === "dialog"
    && attr(node, "aria-label") === "Writing suggestion");
  if (!card?.backendNodeId) return null;
  return boxOf(cdp, card.backendNodeId);
}

async function firstUnderlineBox(cdp: CDPSession): Promise<ViewBox | null> {
  const { root } = (await cdp.send("DOM.getDocument", { depth: -1, pierce: true })) as { root: CdpNode };
  const host = descendants(root).find((node) => node.nodeName === "GLOSS-UI");
  if (!host) return null;
  const lines = descendants(host).filter((node) => attr(node, "class")?.split(/\s+/u).includes("line")
    && node.backendNodeId);
  if (!lines.length) return null;
  const boxes: ViewBox[] = [];
  for (const line of lines) {
    try {
      boxes.push(await boxOf(cdp, line.backendNodeId as number));
    } catch { /* A line can be replaced while the checker updates it. */ }
  }
  return boxes.sort((a, b) => a.y - b.y || a.x - b.x)[0] ?? null;
}

function sampleApi(request: ApiRequest): ApiResponse | undefined {
  if (request.path === "/api/proofread") {
    const text = (request.body as { text?: unknown } | null)?.text;
    if (typeof text !== "string") return { status: 400, body: { error: { code: "invalid_request" } } };
    const suggestions = HUNKS.filter((hunk) => text.includes(hunk.original)).map((hunk) => {
      const start = text.indexOf(hunk.original);
      return {
        id: `sample-${start}-${start + hunk.original.length}`,
        category: "error",
        start,
        end: start + hunk.original.length,
        original: hunk.original,
        replacement: hunk.replacement,
        reason: "Fixture correction.",
        meaningChange: false,
      };
    });
    return { body: { textHash: "c".repeat(64), suggestions } };
  }
  if (request.path === "/api/detect") {
    const sentences = (request.body as { sentences?: Array<{ hash?: string }> } | null)?.sentences ?? [];
    return {
      body: {
        sentences: sentences.map((sentence) => ({
          hash: sentence.hash,
          needs_correction: 1,
          needs_clarity: 0,
          needs_word_choice: 0,
        })),
      },
    };
  }
  if (request.path === "/api/learning") return { body: { suggestions: [] } };
  if (request.path === "/api/expressions") return { body: { expressions: [] } };
  if (request.path === "/api/expressions/writing") return { body: { expressionIds: [] } };
  return undefined;
}

async function driveToBadge3(page: Page, cdp: CDPSession): Promise<void> {
  const field = page.locator("#ta");
  await field.focus();
  await field.pressSequentially(SAMPLE_TEXT, { delay: 12 });
  await expect(field).toHaveValue(SAMPLE_TEXT);
  // AI analysis runs while the panel is open: open it, expand with
  // "Show more", switch to the AI tab, wait for all sentence groups, close.
  await pressAx(cdp, page, "button", (name) => name.startsWith("Open gloss writing suggestions"));
  await waitAx(cdp, "dialog", (name) => name === "Writing suggestions");
  await clickAxMouse(cdp, "button", (name) => name === "Show more");
  await clickAxMouse(cdp, "tab", (name) => name === "AI" || name.startsWith("AI "));
  await waitAx(cdp, "button", (name) => name === "Replace of with have", 60_000);
  await pressAx(cdp, page, "button", (name) => name === "Close writing suggestions");
  await expect
    .poll(async () => (await axNodes(cdp)).every(
      (node) => !(node.role?.value === "dialog" && node.name?.value === "Writing suggestions"),
    ), { timeout: 10_000 })
    .toBe(true);
}

async function openCardOnFirstWord(page: Page, cdp: CDPSession): Promise<ViewBox> {
  const underline = await firstUnderlineBox(cdp);
  if (!underline) throw new Error("No underline to hover");
  await page.mouse.move(underline.x + Math.max(1, underline.width / 2), underline.y + 1);
  await waitAx(cdp, "dialog", (name) => name === "Writing suggestion", 15_000);
  return underline;
}

async function runViewport(label: "desktop" | "phone", width: number, height: number): Promise<void> {
  await mkdir(SHOT_DIR, { recursive: true });
  const harness: Harness = await startHarness({
    extensionPath: EXTENSION_PATH,
    fixtureHtml: FIXTURE,
    viewport: { width, height },
    onApiRequest: async (request) => sampleApi(request),
  });
  try {
    const { page } = harness;
    const cdp = await harness.context.newCDPSession(page);
    await cdp.send("DOM.enable");
    try {
      await driveToBadge3(page, cdp);

      // R-badge-3: badge with count 3 over the test page.
      const badge = await waitAx(cdp, "button", (name) => name.includes(", 3 corrections"));
      expect(badge.backendDOMNodeId).toBeDefined();
      expect(badge.name?.value ?? "", "badge accessible name carries the open count")
        .toContain(", 3 corrections");
      const underline = await firstUnderlineBox(cdp);
      expect(underline, "at least one field underline should be rendered").not.toBeNull();
      await page.screenshot({ path: path.join(SHOT_DIR, `R-badge-3-${label}.png`) });

      // R-card-under-word: hover card anchored under the hovered word.
      const line = await openCardOnFirstWord(page, cdp);
      const card = await cardBox(cdp);
      expect(card, "the suggestion card should be open under the word").not.toBeNull();
      if (card && line) {
        // The underline may wrap over lines while the card anchors to the
        // hovered line box, so require a horizontal overlap rather than an
        // exact left edge, plus the card sitting below the line.
        expect(card.x < line.x + line.width && card.x + card.width > line.x,
          `card [${card.x}, ${card.x + card.width}] should overlap underline [${line.x}, ${line.x + line.width}] horizontally`)
          .toBe(true);
        expect(card.y, `card top ${card.y} should sit below underline bottom ${line.y + line.height}`)
          .toBeGreaterThan(line.y + line.height - 1);
        // The regression: the card used to jump to the badge at the field's
        // right edge. It must not cover the badge now.
        if (typeof badge.backendDOMNodeId === "number") {
          const badgeBox = await boxOf(cdp, badge.backendDOMNodeId);
          const covers = card.x < badgeBox.x + badgeBox.width && card.x + card.width > badgeBox.x
            && card.y < badgeBox.y + badgeBox.height && card.y + card.height > badgeBox.y;
          expect(covers, "card must not cover the badge").toBe(false);
        }
      }
      await page.screenshot({ path: path.join(SHOT_DIR, `R-card-under-word-${label}.png`) });
      await page.keyboard.press("Escape");
      await expect
        .poll(async () => (await cardBox(cdp)) === null, { timeout: 10_000 })
        .toBe(true);

      // R-compact: compact window on the first suggestion.
      await pressAx(cdp, page, "button", (name) => name.startsWith("Open gloss writing suggestions"));
      await waitAx(cdp, "dialog", (name) => name === "Writing suggestions");
      const names = axNames(await axNodes(cdp));
      expect(names, "compact title node").toContain("Review suggestions");
      expect(names, "compact counter node").toContain("3");
      expect(names, "compact title row keeps the Show more link").toContain("Show more");
      const accepts = (await axNodes(cdp)).filter((node) => node.role?.value === "button"
        && node.name?.value === "Accept");
      const dismisses = (await axNodes(cdp)).filter((node) => node.role?.value === "button"
        && node.name?.value === "Dismiss");
      expect(accepts, "compact window shows exactly one Accept").toHaveLength(1);
      expect(dismisses, "compact window shows exactly one Dismiss").toHaveLength(1);
      await page.screenshot({ path: path.join(SHOT_DIR, `R-compact-${label}.png`) });

      // R-after-accept-2: accept the first suggestion, counter drops to 2.
      const fixed = "She went to work yesterday and bought an apple.";
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await clickAxMouse(cdp, "button", (name) => name === "Accept");
        await page.waitForTimeout(1500);
        if ((await page.locator("#ta").inputValue()).includes(fixed)) break;
      }
      await expect(page.locator("#ta")).toHaveValue(new RegExp(fixed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      await expect
        .poll(async () => axNames(await axNodes(cdp)).includes("2"), { timeout: 20_000 })
        .toBe(true);
      const acceptsAfter = (await axNodes(cdp)).filter((node) => node.role?.value === "button"
        && node.name?.value === "Accept");
      expect(acceptsAfter, "compact window still shows exactly one suggestion").toHaveLength(1);
      await page.screenshot({ path: path.join(SHOT_DIR, `R-after-accept-2-${label}.png`) });

      // R-toolbar-window on/off: the packed popup page cannot run its
      // site-state in a tab (tabs.sendMessage reaches no content script, so
      // the tab shows the "cannot run on this page" fallback with no Turn
      // off buttons). Capture it mock-only instead: serve the packed
      // directory read-only and stub the chrome APIs the popup uses, with a
      // stateful page-state so clicking Turn off flips to the off state.
      await runMockPopup(label, width, height);

      // Options page: the sites section ("Sites where checks are off").
      await page.goto(`chrome-extension://${harness.extensionId}/options.html`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1000);
      await page.screenshot({ path: path.join(SHOT_DIR, `R-options-blocked-sites-${label}.png`), fullPage: true });

      // R-small-field: the 28px input focused shows no badge/widget (38px gate).
      await page.goto(harness.fixtureOrigin, { waitUntil: "domcontentloaded" });
      const small = page.locator("#small");
      await small.focus();
      await small.pressSequentially("I goed home.", { delay: 12 });
      await page.waitForTimeout(2500);
      const widgetButtons = (await axNodes(cdp)).filter((node) => node.role?.value === "button"
        && (node.name?.value ?? "").startsWith("Open gloss writing suggestions"));
      expect(widgetButtons, "no badge/widget on the 28px field").toHaveLength(0);
      await page.screenshot({ path: path.join(SHOT_DIR, `R-small-field-${label}.png`) });
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  } finally {
    await harness.close();
  }
}

test.describe.configure({ mode: "serial", timeout: 180_000 });

// Mock-only toolbar popup: serves the packed extension directory read-only
// over loopback and stubs the chrome APIs the popup uses (tabs + runtime
// messages). The stubbed page-state starts on (two "Turn off" buttons) and
// flips off after the settings.write the Turn off button sends.
async function runMockPopup(label: "desktop" | "phone", width: number, height: number): Promise<void> {
  const MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".wasm": "application/wasm",
  };
  const server: Server = createServer(async (req, res) => {
    try {
      const urlPath = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
      const file = path.normalize(path.join(EXTENSION_PATH, urlPath === "/" ? "/popup.html" : urlPath));
      if (!file.startsWith(EXTENSION_PATH)) {
        res.writeHead(403);
        res.end("forbidden");
        return;
      }
      const info = await stat(file);
      if (!info.isFile()) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream" });
      res.end(await readFile(file));
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });
  let port = 0;
  for (let candidate = 3821; candidate < 3900; candidate += 1) {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(candidate, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      port = candidate;
      break;
    } catch { /* Port taken; try the next one above 3600. */ }
  }
  if (!port) {
    server.close();
    throw new Error("No free loopback port above 3600 for the mock popup server");
  }
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width, height } });
    await context.addInitScript(() => {
      let off = false;
      const chromeStub = {
        tabs: {
          query: async () => [{ id: 7 }],
          sendMessage: async (_tabId: number, message: { type?: string; on?: boolean }) => {
            if (message?.type === "page-state") {
              return off
                ? { ok: true, host: "example.com", checks: { on: false, offHere: true }, highlight: { on: false }, editor: null }
                : { ok: true, host: "example.com", checks: { on: true }, highlight: { on: false }, editor: null };
            }
            if (message?.type === "highlight") return { ok: true, highlight: { on: message.on } };
            return null;
          },
        },
        runtime: {
          sendMessage: async (message: { type?: string; patch?: { checksOffSite?: { off?: boolean } } }) => {
            if (message?.type === "status") {
              return { ok: true, byok: false, origin: "https://gloss.li", checks: { limit: 100, used: 3 }, aiEnabled: true };
            }
            if (message?.type === "settings.write") {
              if (message.patch?.checksOffSite?.off === true) off = true;
              return { ok: true };
            }
            return { ok: false, error: "unavailable" };
          },
          openOptionsPage: async () => {},
        },
      };
      Object.defineProperty(globalThis, "GlossExtensionApi", {
        value: Object.freeze({ get api() { return chromeStub; } }),
      });
      Object.defineProperty(globalThis, "chrome", { value: chromeStub });
    });
    const mockPage = await context.newPage();
    await mockPage.goto(`http://127.0.0.1:${port}/popup.html`, { waitUntil: "domcontentloaded" });
    const turnOff = mockPage.getByRole("button", { name: /Turn off/ });
    await expect(turnOff).toHaveCount(2, { timeout: 15_000 });
    await mockPage.screenshot({ path: path.join(SHOT_DIR, `R-toolbar-window-${label}.png`) });
    await turnOff.first().click();
    await expect(mockPage.getByRole("button", { name: /Turn on/ })).toBeVisible({ timeout: 15_000 });
    await expect(mockPage.getByRole("button", { name: /Turn off/ })).toHaveCount(0);
    await mockPage.screenshot({ path: path.join(SHOT_DIR, `R-toolbar-window-off-${label}.png`) });
    await context.close();
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
}

test("card badge window reference shots", async () => {
  test.skip(!EXTENSION_PATH || !SHOT_DIR,
    "Set GLOSS_SHOTS_EXTENSION_PATH and GLOSS_SHOTS_SHOT_DIR to capture reference shots");
  const only = process.env.GLOSS_SHOTS_ONLY;
  if (!only || only === "desktop") await runViewport("desktop", 1280, 800);
  if (!only || only === "phone") await runViewport("phone", 390, 844);
});
