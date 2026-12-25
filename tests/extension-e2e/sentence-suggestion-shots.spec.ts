import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { startHarness, type ApiRequest, type ApiResponse, type Harness } from "./harness";

const EXTENSION_PATH = process.env.GLOSS_SHOTS_EXTENSION_PATH?.trim() ?? "";
const SHOT_DIR = process.env.GLOSS_SHOTS_SHOT_DIR?.trim() ?? "";

const SAMPLE_TEXT =
  "She go to work yesterday and buyed a apple. " +
  "I want to explain you the situation. " +
  "Their is many reasons why we should of left earlier.";

// Word hunks computed with the repo's own code (scratch tsx script importing
// src/server/proofread/diff.ts diffHunks + src/lib/text splitSentences):
// s1 "She go to work yesterday and buyed a apple." ->
//     "She went to work yesterday and bought an apple."
//   go (4,6) -> went ; buyed a (29,36) -> bought an
// s2 "I want to explain you the situation." (offset 44) ->
//     "I want to explain the situation to you."
//   you the situation (18,35) -> the situation to you
// s3 "Their is many reasons why we should of left earlier." (offset 81) ->
//     "There are many reasons why we should have left earlier."
//   Their is (0,8) -> There are ; of (36,38) -> have
// The mock answers per-sentence /api/proofread requests (the extension
// analyzes one flagged sentence at a time), so offsets below are relative to
// the request text; ids are unique per hunk.
const HUNKS = [
  { original: "go", replacement: "went" },
  { original: "buyed a", replacement: "bought an" },
  { original: "you the situation", replacement: "the situation to you" },
  { original: "Their is", replacement: "There are" },
  { original: "of", replacement: "have" },
];

const FIXTURE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Sentence suggestion shots</title>
  <style>
    body { margin: 0; padding: 48px; font: 16px/24px Arial, sans-serif; background: #fff; }
    label { display: block; margin-bottom: 8px; font-weight: 600; }
    #sample { display: block; box-sizing: border-box; width: 560px; max-width: calc(100vw - 96px);
      height: 120px; padding: 10px 12px; border: 2px solid #667;
      font: 16px/24px "Courier New", monospace; background: #fff; }
  </style>
</head>
<body>
  <label for="sample">Writing sample</label>
  <textarea id="sample"></textarea>
</body>
</html>`;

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

// The field widget hides on mouse press, so it is opened with the keyboard:
// focus the accessible node, then Enter.
async function pressAx(cdp: CDPSession, page: Page, role: string, matches: (name: string) => boolean): Promise<void> {
  const node = await waitAx(cdp, role, matches);
  await cdp.send("DOM.focus", { backendNodeId: node.backendDOMNodeId });
  await page.waitForTimeout(300);
  await page.keyboard.press("Enter");
}

// Panel tabs do not activate with keyboard Enter in this build; use a real
// mouse click through CDP (the technique from local-server-ai.spec.ts).
async function clickAxMouse(cdp: CDPSession, role: string, matches: (name: string) => boolean): Promise<void> {
  // A panel re-render can detach the accessible node between lookup and
  // measurement; retry the whole find-measure-click sequence.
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

// The suggestion card lives in a closed shadow root; find it through the
// pierced DOM tree instead of Playwright locators.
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
  const field = page.locator("#sample");
  await field.focus();
  await field.pressSequentially(SAMPLE_TEXT, { delay: 12 });
  await expect(field).toHaveValue(SAMPLE_TEXT);
  // AI analysis runs only while the AI tab is open; open the panel, expand to
  // the full window, switch to AI, then close once all five word hunks of the
  // three sentences are analyzed. The widget badge snapshot then reads 3
  // (one compact row per AI sentence group).
  await pressAx(cdp, page, "button", (name) => name.startsWith("Open gloss writing suggestions"));
  await waitAx(cdp, "dialog", (name) => name === "Writing suggestions");
  await pressAx(cdp, page, "button", (name) => name === "Show more");
  await clickAxMouse(cdp, "tab", (name) => name === "AI" || name.startsWith("AI "));
  await waitAx(cdp, "button", (name) => name === "Replace of with have", 60_000);
  await pressAx(cdp, page, "button", (name) => name === "Close writing suggestions");
  await expect
    .poll(async () => (await axNodes(cdp)).every(
      (node) => !(node.role?.value === "dialog" && node.name?.value === "Writing suggestions"),
    ), { timeout: 10_000 })
    .toBe(true);
}

// The hover opens the card for the finding under the word without moving
// focus, so no new local check is scheduled in between. The card anchors to
// the underline rect, right under the word.
async function openCardOnGo(page: Page, cdp: CDPSession): Promise<void> {
  const underline = await firstUnderlineBox(cdp);
  if (!underline) throw new Error("No underline to hover");
  await page.mouse.move(underline.x + Math.max(1, underline.width / 2), underline.y + 1);
  await waitAx(cdp, "dialog", (name) => name === "Writing suggestion", 15_000);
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

      // a. underlines + badge 3, nothing open. The badge value is the snapshot
      // rendered while the panel was open (it reads 3: one row per AI
      // sentence group); the local checker re-runs in the background, so the
      // underlines cover both local and AI findings.
      const badge = await waitAx(cdp, "button", (name) => name === "Open gloss writing suggestions, 3 corrections");
      expect(badge.backendDOMNodeId).toBeDefined();
      const underline = await firstUnderlineBox(cdp);
      expect(underline, "at least one field underline should be rendered").not.toBeNull();
      await page.screenshot({ path: path.join(SHOT_DIR, `B-badge-3-${label}.png`) });

      // b. card on "go": the sentence group wins over any local word guess;
      // the card is the sentence card ("Correct the sentence"/"Fix the mistake",
      // never "goes") anchored under the word rect.
      await openCardOnGo(page, cdp);
      await expect
        .poll(async () => axNames(await axNodes(cdp)).some((name) => name.includes("Correct the sentence") || name.includes("Fix the mistake")),
          { timeout: 15_000 })
        .toBe(true);
      expect(axNames(await axNodes(cdp)).some((name) => name === "goes" || name.includes("goes"))).toBe(false);
      const card = await cardBox(cdp);
      expect(card, "the suggestion card should be open under the word").not.toBeNull();
      const fieldBox = await page.locator("#sample").boundingBox();
      expect(fieldBox).not.toBeNull();
      if (card && fieldBox) {
        expect(card.y, `card top ${card.y} should sit below the field top ${fieldBox.y}`).toBeGreaterThanOrEqual(fieldBox.y);
        expect(card.x + card.width, "card should not overflow the viewport").toBeLessThanOrEqual(width + 1);
      }
      await page.screenshot({ path: path.join(SHOT_DIR, `B-card-go-${label}.png`) });
      await page.keyboard.press("Escape");
      await expect
        .poll(async () => (await cardBox(cdp)) === null, { timeout: 10_000 })
        .toBe(true);

      // c. compact window via badge click. The persistent supersede rule drops
      // local guesses overlapped by AI hunks on every receive path, so the
      // window reads 3 (one row per AI sentence group) and stays there across
      // a later local re-run cycle (~1.5 s pause proves persistence).
      await pressAx(cdp, page, "button", (name) => name.startsWith("Open gloss writing suggestions"));
      await waitAx(cdp, "dialog", (name) => name === "Writing suggestions");
      await expect
        .poll(async () => axNames(await axNodes(cdp)).some((name) => name.includes("Review suggestions 3")),
          { timeout: 10_000 })
        .toBe(true);
      await page.waitForTimeout(1500);
      await expect
        .poll(async () => axNames(await axNodes(cdp)).some((name) => name.includes("Review suggestions 3")),
          { timeout: 10_000 })
        .toBe(true);
      expect(axNames(await axNodes(cdp)).some((name) => name.includes("goes"))).toBe(false);
      const accepts = (await axNodes(cdp)).filter((node) => node.role?.value === "button"
        && node.name?.value === "Accept");
      expect(accepts, "compact window shows exactly one suggestion at a time").toHaveLength(1);
      await page.screenshot({ path: path.join(SHOT_DIR, `B-compact-${label}.png`) });

      // d. the first row is already the first AI sentence group; accept it.
      // The sentence fix applies and the compact advances to the next
      // suggestion ("Review suggestions 2", badge "2 corrections").
      await expect
        .poll(async () => axNames(await axNodes(cdp)).some((name) => name.includes("Fix the mistake")),
          { timeout: 10_000 })
        .toBe(true);
      const fixed = "She went to work yesterday and bought an apple.";
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await clickAxMouse(cdp, "button", (name) => name === "Accept");
        await page.waitForTimeout(1500);
        if ((await page.locator("#sample").inputValue()).includes(fixed)) break;
      }
      await expect(page.locator("#sample")).toHaveValue(new RegExp(fixed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      await expect
        .poll(async () => axNames(await axNodes(cdp)).some((name) => name.includes("Review suggestions 2")),
          { timeout: 20_000 })
        .toBe(true);
      const acceptsAfter = (await axNodes(cdp)).filter((node) => node.role?.value === "button"
        && node.name?.value === "Accept");
      expect(acceptsAfter, "compact window still shows exactly one suggestion").toHaveLength(1);
      await page.screenshot({ path: path.join(SHOT_DIR, `B-after-accept-${label}.png`) });
      // The widget badge is hidden while the compact window is open. A click
      // outside closes it without dismissing anything (B.4); Escape with
      // focus back in the field does the same (also closing any card the
      // field click may have opened). The badge then reads 2.
      await page.locator("#sample").click();
      await page.keyboard.press("Escape");
      await expect
        .poll(async () => (await axNodes(cdp)).every(
          (node) => !(node.role?.value === "dialog" && node.name?.value === "Writing suggestions"),
        ), { timeout: 10_000 })
        .toBe(true);
      await expect
        .poll(async () => axNames(await axNodes(cdp)).some((name) => name === "Open gloss writing suggestions, 2 corrections"),
          { timeout: 20_000 })
        .toBe(true);
      await pressAx(cdp, page, "button", (name) => name.startsWith("Open gloss writing suggestions"));
      await waitAx(cdp, "dialog", (name) => name === "Writing suggestions");

      // e. Show more -> full window with Checks/AI/Learning tabs.
      await clickAxMouse(cdp, "button", (name) => name === "Show more");
      for (const tab of ["Checks", "AI", "Learning"]) {
        await waitAx(cdp, "tab", (name) => name === tab || name.startsWith(`${tab} `));
      }
      await page.screenshot({ path: path.join(SHOT_DIR, `B-show-more-${label}.png`) });
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  } finally {
    await harness.close();
  }
}

test.describe.configure({ mode: "serial", timeout: 180_000 });

test("sentence suggestion reference shots", async () => {
  test.skip(!EXTENSION_PATH || !SHOT_DIR,
    "Set GLOSS_SHOTS_EXTENSION_PATH and GLOSS_SHOTS_SHOT_DIR to capture reference shots");
  const only = process.env.GLOSS_SHOTS_ONLY;
  if (!only || only === "desktop") await runViewport("desktop", 1280, 800);
  if (!only || only === "phone") await runViewport("phone", 390, 844);
});
