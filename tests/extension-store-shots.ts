// Makes the store pictures from the real package; see extension/store/screenshots.md.
// Run: npx tsx tests/extension-store-shots.ts --out=extension/store/screenshots
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildExtensionPackage } from "../extension/packaging/build";
import { startHarness, type ApiRequest, type ApiResponse, type Harness } from "./extension-e2e/harness";
import { waitForWritingChecks } from "./extension-e2e/settling";

const argument = (name: string) => process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const output = argument("out");
if (!output) throw new Error("missing --out=<folder>");
const OUT = path.resolve(output);
const FIX_TEXT = "Hi all, I have went to the new office and it is more bigger than I expected. Can we meet next Monday to discuss about the move?";
const AI_TEXT = "Due to the fact that the boxes were late, we did not start packing yet.";
const EXPRESSIONS = [
  { id: "word-serendipity", text: "serendipity", meaning: "A lucky discovery you were not looking for." },
  { id: "word-meticulous", text: "meticulous", meaning: "Very careful about every detail." },
  { id: "phrase-keep-track", text: "keep track of", meaning: "Keep a record of what happens." },
];
type CdpNode = { backendNodeId?: number; attributes?: string[]; children?: CdpNode[]; shadowRoots?: CdpNode[] };

function mockApi(request: ApiRequest): ApiResponse | undefined {
  if (request.path === "/api/me") return { body: { learner: { id: "e3-fixture-learner" }, aiEnabled: true, accessMode: "byok", textEpoch: 0 } };
  if (request.path === "/api/expressions") return { body: { expressions: EXPRESSIONS.map((expression) => ({ expression })) } };
  if (request.path === "/api/ai-settings/dictionary") return { body: { id: "e3-fixture-learner", words: ["teammate", "checklist"] } };
  if (request.path === "/api/ai-settings/check-languages") return { body: { languages: ["en"], available: [{ code: "en", label: "English" }] } };
  if (request.path === "/api/ai-settings/appearance") return { body: { appearance: "light" } };
  if (request.path !== "/api/proofread") return undefined;
  const body = request.body as { text?: unknown; memoryOnly?: unknown; sentences?: unknown } | null;
  if (body?.memoryOnly === true) {
    const count = Array.isArray(body.sentences) ? body.sentences.length : 0;
    return { body: { textHash: "a".repeat(64), suggestions: [], unknown: Array.from({ length: count }, (_, index) => index) } };
  }
  const text = typeof body?.text === "string" ? body.text : "";
  const start = text.indexOf(AI_TEXT);
  return {
    body: {
      textHash: "a".repeat(64),
      suggestions: start < 0 ? [] : [{
        id: "store-style-suggestion", source: "ai", category: "style", start, end: start + AI_TEXT.length,
        original: AI_TEXT, replacement: "The boxes were late, so we did not start packing yet.",
        decisionKey: "b".repeat(64),
        reason: "Shorter and clearer.", meaningChange: false,
      }],
    },
  };
}

async function waitUntil(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function descendants(node: CdpNode): CdpNode[] {
  return [...(node.children ?? []), ...(node.shadowRoots ?? [])].flatMap((child) => [child, ...descendants(child)]);
}

async function hoverUnderline(page: Harness["page"]): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const location: { point?: { x: number; y: number } } = {};
  try {
    await cdp.send("DOM.enable");
    await waitUntil(async () => {
      const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
      const line = descendants(root as unknown as CdpNode).find((node) => {
        const at = node.attributes?.indexOf("class") ?? -1;
        const classes = at < 0 ? [] : node.attributes?.[at + 1].split(/\s+/u) ?? [];
        return classes.includes("gs-line") && !classes.includes("is-waiting") && node.backendNodeId !== undefined;
      });
      if (!line?.backendNodeId) return false;
      const { model } = await cdp.send("DOM.getBoxModel", { backendNodeId: line.backendNodeId });
      const border = [...model.border];
      const xs = border.filter((_, index) => index % 2 === 0);
      const ys = border.filter((_, index) => index % 2 === 1);
      location.point = { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
      return true;
    }, "a visible underline");
  } finally {
    await cdp.detach();
  }
  if (!location.point) throw new Error("No underline was available to hover");
  await page.mouse.move(location.point.x, location.point.y);
}

async function hoverText(page: Harness["page"], selector: string, needle: string): Promise<void> {
  const point = await page.locator(selector).evaluate((element, text) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const start = node.textContent?.indexOf(text) ?? -1;
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + text.length);
      const rect = range.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    return null;
  }, needle);
  if (!point) throw new Error(`Could not find text to hover: ${needle}`);
  await page.mouse.move(point.x, point.y);
}

async function demoPage(harness: Harness): Promise<Harness["page"]> {
  const page = await harness.context.newPage();
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(harness.fixtureOrigin, { waitUntil: "domcontentloaded" });
  await waitForWritingChecks(page);
  return page;
}

async function capture(page: Harness["page"], name: string): Promise<void> {
  const target = path.join(OUT, name);
  await page.screenshot({ path: target, animations: "disabled" });
  const png = await readFile(target);
  if (png.readUInt32BE(16) !== 1280 || png.readUInt32BE(20) !== 800) throw new Error(`${name} is not 1280 by 800`);
}

async function main(): Promise<void> {
  const temporary = await mkdtemp(path.join(tmpdir(), "gloss-store-shots-"));
  let harness: Harness | undefined;
  try {
    await mkdir(OUT, { recursive: true });
    const extensionPath = await buildExtensionPackage({ outputDirectory: path.join(temporary, "package") });
    const fixtureHtml = await readFile(path.resolve("extension/store/demo.html"), "utf8");
    harness = await startHarness({ extensionPath, fixtureHtml, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, checkerReady: true, onApiRequest: mockApi });
    await harness.worker.evaluate(async () => {
      const storage = (globalThis as typeof globalThis & { chrome: { storage: { local: { set(value: Record<string, unknown>): Promise<void> } } } }).chrome.storage.local;
      await storage.set({ checksOffSites: ["example.com"], dictionaryWords: ["teammate", "checklist"] });
    });
    const first = harness.page;
    await first.emulateMedia({ colorScheme: "light" });
    await waitForWritingChecks(first);
    await first.locator("#message").fill(FIX_TEXT);
    await first.locator("#message").focus();
    await hoverUnderline(first);
    await first.waitForTimeout(300);
    await capture(first, "1-spelling-and-grammar.png");
    await first.close();

    const second = await demoPage(harness);
    await second.locator("#notes").fill(AI_TEXT);
    await waitUntil(() => harness!.apiRequests.some((request) => request.path === "/api/proofread"
      && (request.body as { memoryOnly?: unknown; text?: unknown } | null)?.memoryOnly !== true
      && typeof (request.body as { text?: unknown } | null)?.text === "string"
      && (request.body as { text: string }).text.includes(AI_TEXT)), "the AI suggestion response");
    await hoverText(second, "#notes", AI_TEXT);
    await second.waitForTimeout(300);
    await capture(second, "2-ai-suggestion.png");
    await second.close();

    const third = await demoPage(harness);
    const turnOn = await harness.worker.evaluate(async () => {
      const api = (globalThis as typeof globalThis & { chrome: { tabs: {
        query(query: { active: boolean; currentWindow: boolean }): Promise<Array<{ id?: number }>>;
        sendMessage(tabId: number, message: Record<string, unknown>, options: { frameId: number }): Promise<unknown>;
      } } }).chrome;
      const [tab] = await api.tabs.query({ active: true, currentWindow: true });
      return tab?.id === undefined ? null : api.tabs.sendMessage(tab.id, { type: "highlight", on: true }, { frameId: 0 });
    });
    if (!JSON.stringify(turnOn).includes('"matches":3')) throw new Error("My words did not mark all three expressions");
    await hoverText(third, "article", "keep track of");
    await third.waitForTimeout(300);
    await capture(third, "3-my-words.png");
    await third.close();

    const settings = await harness.context.newPage();
    await settings.emulateMedia({ colorScheme: "light" });
    await settings.goto(`chrome-extension://${harness.extensionId}/options.html`, { waitUntil: "domcontentloaded" });
    await settings.locator("ul#off-sites li").waitFor({ state: "visible" });
    await settings.locator("ul#dictionary-words li").first().waitFor({ state: "visible" });
    await settings.getByText("Connected to gloss for Mac", { exact: true }).waitFor({ state: "visible" });
    await settings.getByText("example.com", { exact: true }).waitFor({ state: "visible" });
    await settings.getByText("teammate", { exact: true }).waitFor({ state: "visible" });
    await settings.getByText("checklist", { exact: true }).waitFor({ state: "visible" });
    await capture(settings, "4-settings.png");
    const external = harness.deniedRequests.filter(({ url }) => {
      const target = new URL(url);
      return target.hostname !== "127.0.0.1" || target.port !== "47931";
    });
    if (external.length) throw new Error("The browser attempted a request outside the local fixture and API servers");
    console.log("Captured four 1280x800 screenshots from the packaged extension.");
  } finally {
    await harness?.close();
    await rm(temporary, { recursive: true, force: true });
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Screenshot capture failed");
  process.exitCode = 1;
});
