import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness, type ApiRequest, type ApiResponse, type Harness, type HarnessOptions } from "./harness";
import { waitForWritingChecks } from "./settling";

type Responder = (request: ApiRequest) => ApiResponse | undefined | Promise<ApiResponse | undefined>;
type SuggestionResponse = { textHash: string; suggestions: Array<Record<string, unknown>> };
type CdpDomNode = {
  nodeName?: string;
  backendNodeId?: number;
  attributes?: string[];
  children?: CdpDomNode[];
  shadowRoots?: CdpDomNode[];
  contentDocument?: CdpDomNode;
};

const runFile = promisify(execFile);
const UNDO_SHORTCUT = process.platform === "darwin" ? "Meta+z" : "Control+z";
const MODEL_PATHS = new Set([
  "/api/detect",
  "/api/proofread",
  "/api/learning",
  "/api/expressions/writing",
]);
const DICTIONARY_SECRET = "tealglasskey";

let packageParent = "";
let productionPackage = "";
let diagnosticPackage = "";
let screenshotDirectory = "";
let cScreenshotDirectory = "";
let harness: Harness | null = null;
let responder: Responder = () => undefined;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function textOf(body: unknown): string {
  return typeof body === "object" && body !== null && "text" in body && typeof body.text === "string"
    ? body.text
    : "";
}

function memoryOnlyResult(sentences: string[]): ApiResponse {
  const joined = sentences.join(" ");
  const answered = proofreadResult(joined).body as SuggestionResponse;
  return {
    body: {
      ...answered,
      unknown: sentences.flatMap((sentence, index) => (sentence.includes("goed") ? [] : [index])),
    } as SuggestionResponse & { unknown: number[] },
  };
}

function proofreadResult(text: string, fieldLabel = "writing"): ApiResponse {
  const start = text.indexOf("goed");
  const replacement = text.includes("other") ? "fine" : "good";
  const reason = text.includes("other") ? "Correction for the other field." : `Correction for ${fieldLabel}.`;
  const suggestions = start < 0 ? [] : [{
    id: `panel-${start}-${text.length}`,
    category: "error",
    start,
    end: start + 4,
    original: "goed",
    replacement,
    reason,
    meaningChange: false,
  }];
  const body: SuggestionResponse = { textHash: "b".repeat(64), suggestions };
  return { body };
}

function defaultPanelApi(request: ApiRequest): ApiResponse {
  if (request.path === "/probe") return { body: { ok: true } };
  if (request.path === "/api/me") {
    return { body: {
      learner: { id: "e3-fixture-learner", displayName: "Fixture learner" },
      aiEnabled: true,
      accessMode: "hosted",
      quotas: { proofread: { used: 0, limit: 100 } },
    } };
  }
  if (request.path === "/api/expressions") {
    return { body: { expressions: [
      { expression: { text: DICTIONARY_SECRET, meaning: "Private fixture entry" } },
      { expression: { text: "goed", meaning: "The saved expression used in this test" } },
      { expression: { text: "trulytyped", meaning: "A fully typed fixture token" } },
    ] } };
  }
  if (request.path === "/api/detect") {
    const sentences = (request.body as { sentences?: Array<{ hash?: string; text?: string }> } | null)?.sentences ?? [];
    return { body: { sentences: sentences.map((sentence) => ({
      hash: sentence.hash,
      needs_correction: sentence.text?.includes("goed") ? 1 : 0,
      needs_clarity: 0,
      needs_word_choice: 0,
    })) } };
  }
  if (request.path === "/api/proofread") {
    const body = request.body as { sentences?: unknown; memoryOnly?: unknown } | null;
    if (body?.memoryOnly === true && Array.isArray(body.sentences)
      && body.sentences.every((sentence) => typeof sentence === "string")) {
      return memoryOnlyResult(body.sentences);
    }
    return proofreadResult(textOf(request.body));
  }
  if (request.path === "/api/learning") return { body: { suggestions: [] } };
  if (request.path === "/api/expressions/writing") return { body: { expressionIds: [] } };
  if (/^\/api\/suggestions\/[^/]+$/.test(request.path)) return { body: {} };
  return { status: 404, body: { error: { code: "not_found" } } };
}

async function runExtensionPackage(): Promise<{ parent: string; production: string; diagnostic: string }> {
  const parent = await mkdtemp(path.join(tmpdir(), "gloss-e5-panel-package-"));
  const production = path.join(parent, "production");
  const diagnostic = path.join(parent, "diagnostic-open-roots");
  try {
    await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? "",
        NODE_ENV: "test",
        GLOSS_EXTENSION_PACKAGE_OUT: production,
      },
    });
    await cp(production, diagnostic, { recursive: true });
    for (const relative of ["content/panel.js", "content/ui.js", "content/highlight.js"]) {
      const file = path.join(diagnostic, relative);
      const source = await readFile(file, "utf8");
      if (!source.includes('mode: "closed"')) throw new Error(`Closed shadow root not found in ${relative}`);
      let diagnosticSource = source.replaceAll('mode: "closed"', 'mode: "open"');
      if (relative === "content/panel.js") {
        if (!diagnosticSource.includes("shadow?.contains(node)")) {
          diagnosticSource = diagnosticSource.replace(
            "return Boolean(host && node === host);",
            "return Boolean(host && (node === host || shadow?.contains(node)));",
          );
        }
        if (!diagnosticSource.includes("shadow?.contains(node)")) throw new Error("Panel test copy could not preserve host event ownership");
      } else if (relative === "content/ui.js") {
        if (!diagnosticSource.includes("isOwnNode: (node) => node === host || shadow?.contains(node),")) {
          diagnosticSource = diagnosticSource.replace(
            "isOwnNode: (node) => node === host,",
            "isOwnNode: (node) => node === host || shadow?.contains(node),",
          );
        }
        if (!diagnosticSource.includes("isOwnNode: (node) => node === host || shadow?.contains(node),")) {
          throw new Error("UI test copy could not preserve host event ownership");
        }
      } else if (source === diagnosticSource) {
        throw new Error("Highlight test copy could not open its diagnostic-only shadow root");
      }
      await writeFile(file, diagnosticSource);
    }
    const diagnosticManifestPath = path.join(diagnostic, "manifest.json");
    const diagnosticManifest = JSON.parse(await readFile(diagnosticManifestPath, "utf8")) as {
      content_scripts?: Array<{ js?: string[] }>;
    };
    const contentScript = diagnosticManifest.content_scripts?.[0];
    if (!contentScript?.js) throw new Error("The diagnostic extension has no content script declaration");
    contentScript.js.push("content/e4-visibility-bridge.js");
    await writeFile(diagnosticManifestPath, `${JSON.stringify(diagnosticManifest, null, 2)}\n`);
    await writeFile(path.join(diagnostic, "content/e4-visibility-bridge.js"), `(() => {
  window.addEventListener("message", (event) => {
    if (event.source !== window || event.data?.source !== "gloss-g-visibility-test") return;
    Object.defineProperty(document, "hidden", { configurable: true, value: event.data.hidden === true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
})();\n`);
  } catch (error) {
    await rm(parent, { recursive: true, force: true });
    throw error;
  }
  return { parent, production, diagnostic };
}

function countRequests(pathname: string): number {
  return harness?.apiRequests.filter((request) => request.path === pathname).length ?? 0;
}

function countSuggestionDecisions(decision: "accepted" | "rejected"): number {
  return harness?.apiRequests.filter((request) => request.path.startsWith("/api/suggestions/")
    && (request.body as { decision?: unknown } | null)?.decision === decision).length ?? 0;
}

function isMemoryOnlyProofread(request: ApiRequest): boolean {
  return request.path === "/api/proofread"
    && (request.body as { memoryOnly?: unknown } | null)?.memoryOnly === true;
}

// Paid model calls only: a memory-only lookup is a proofread HTTP request,
// but it never reaches the model, so scenario counts keep them apart.
function modelRequests(): ApiRequest[] {
  return harness?.apiRequests.filter((request) =>
    MODEL_PATHS.has(request.path) && !isMemoryOnlyProofread(request)) ?? [];
}

function countProofread(memoryOnly: boolean): number {
  return harness?.apiRequests.filter((request) => request.path === "/api/proofread"
    && isMemoryOnlyProofread(request) === memoryOnly).length ?? 0;
}

async function startPanelHarness(
  rootMode: "diagnostic" | "production" = "diagnostic",
  fixtureHtml?: string,
  userDataDir?: string,
  browserOptions: Pick<HarnessOptions, "viewport" | "hasTouch" | "fixturePages" | "checkerReady"> = {},
): Promise<Harness> {
  responder = () => undefined;
  harness = await startHarness({
    extensionPath: rootMode === "diagnostic" ? diagnosticPackage : productionPackage,
    fixtureHtml,
    userDataDir,
    ...browserOptions,
    onApiRequest: async (request) => (await responder(request)) ?? defaultPanelApi(request),
  });
  return harness;
}

async function hoverFirstSpellingUnderline(page: Page): Promise<void> {
  const line = page.locator("gloss-ui .gs-line").first();
  let box: { x: number; y: number; width: number } | null = null;
  // Focus and a new answer draw the lines anew, so one look can fall in between.
  await expect.poll(async () => (box = await line.boundingBox({ timeout: 1_000 }).catch(() => null)) !== null).toBe(true);
  const { x, y, width } = box!;
  await page.mouse.move(x + Math.max(1, width / 2), y + 1);
}




function isBlockedLocalDiscovery(request: { url: string; method: string; serviceWorker: boolean }): boolean {
  const url = new URL(request.url);
  return request.serviceWorker && (request.method === "GET" || request.method === "POST")
    && url.hostname === "127.0.0.1" && (url.pathname === "/connection" || url.pathname === "/");
}

function expectNoExternalRequests(instance: Harness): void {
  expect(instance.deniedRequests.every(isBlockedLocalDiscovery)).toBe(true);
  expect(instance.requests.every((request) => request.allowed || isBlockedLocalDiscovery(request))).toBe(true);
  expect(modelRequests().every((request) => request.learnerId === "e3-fixture-learner")).toBe(true);
  expectNoDictionaryInTextRequests(instance);
}

function expectNoDictionaryInTextRequests(instance: Harness): void {
  for (const request of instance.apiRequests.filter((entry) =>
    entry.path === "/api/detect" || entry.path === "/api/proofread")) {
    expect(JSON.stringify(request.body).toLowerCase()).not.toContain(DICTIONARY_SECRET);
  }
}

async function setInitialText(page: Page, selector: string, text: string): Promise<void> {
  await page.locator(selector).evaluate((element, value) => {
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) throw new Error("Expected a text field");
    element.value = value;
  }, text);
}

async function typeAtEnd(page: Page, selector: string, text: string): Promise<void> {
  const field = page.locator(selector);
  await field.focus();
  // Text from before the extension runs in the page counts as the page's own.
  await expect(page.locator("gloss-writing-panel")).toBeAttached({ timeout: 20_000 });
  await field.evaluate((element) => {
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) throw new Error("Expected a text field");
    element.setSelectionRange(element.value.length, element.value.length);
  });
  await field.pressSequentially(text);
}

async function pasteAtEnd(page: Page, selector: string, text: string): Promise<void> {
  await page.locator(selector).evaluate((element, value) => {
    if (!(element instanceof HTMLTextAreaElement)) throw new Error("Expected a textarea");
    element.focus();
    const at = element.value.length;
    element.setSelectionRange(at, at);
    element.dispatchEvent(new InputEvent("beforeinput", {
      bubbles: true,
      cancelable: true,
      inputType: "insertFromPaste",
      data: value,
    }));
    element.setRangeText(value, at, at, "end");
    element.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      inputType: "insertFromPaste",
      data: value,
    }));
  }, text);
}

async function expandToFullList(page: Page): Promise<void> {
  await expect.poll(async () => {
    try {
      const more = page.getByRole("button", { name: "Show more" });
      if (await more.count() > 0) { await more.evaluate((node) => (node as HTMLElement).click()); return true; }
      return (await page.getByRole("dialog", { name: "Writing suggestions" }).count()) > 0;
    } catch { return false; }
  }, { timeout: 15_000 }).toBe(true);
  await page.mouse.move(8, 8);
}

async function pressBadge(page: Page): Promise<void> {
  // The field widget hides on mouse press, so the badge is opened without a
  // real press: focusing it first would hand focus to the badge, and hiding
  // the badge then drops focus to <body>, where a late focusout callback
  // tears the freshly opened window down again. Dispatching click() keeps
  // focus in the field, so no focusout is ever scheduled.
  const button = page.getByRole("button", { name: /^Open gloss writing suggestions/ });
  await expect(button).toBeVisible();
  await button.evaluate((node) => (node as HTMLElement).click());
}

async function openPanel(page: Page, selector: string): Promise<void> {
  // The compact window can take a beat while findings stream in, and a slow
  // background can briefly suspend the page, so refocus and retry: focusing
  // reactivates the field (recreating a suspended widget) before each try.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await page.locator(selector).focus();
      await pressBadge(page);
      await page.getByRole("dialog", { name: "Writing suggestions" })
        .waitFor({ state: "visible", timeout: 15_000 });
      break;
    } catch {
      if (attempt === 3) throw new Error("The field badge did not open the suggestions window");
    }
  }
  await expect(page.getByRole("dialog", { name: "Writing suggestions" })).toBeVisible();
  await expandToFullList(page);
}



type AxNode = {
  role?: { value?: string };
  name?: { value?: string };
  backendDOMNodeId?: number;
  ignored?: boolean;
  properties?: Array<{ name?: string; value?: { value?: unknown } }>;
};
type ViewBox = { x: number; y: number; width: number; height: number };

async function accessibilityNodes(cdp: CDPSession): Promise<AxNode[]> {
  await cdp.send("Accessibility.enable");
  const result = await cdp.send("Accessibility.getFullAXTree") as { nodes: AxNode[] };
  return result.nodes.filter((node) => node.ignored !== true);
}


async function boxForBackendNode(cdp: CDPSession, backendNodeId: number): Promise<ViewBox> {
  const result = await cdp.send("DOM.getBoxModel", { backendNodeId }) as { model: { border: number[] } };
  const xs = result.model.border.filter((_, index) => index % 2 === 0);
  const ys = result.model.border.filter((_, index) => index % 2 === 1);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return { x: left, y: top, width: Math.max(...xs) - left, height: Math.max(...ys) - top };
}

async function boxForAxNode(cdp: CDPSession, node: AxNode): Promise<ViewBox> {
  if (!node.backendDOMNodeId) throw new Error(`Accessible ${node.role?.value ?? "node"} has no backend DOM id`);
  return boxForBackendNode(cdp, node.backendDOMNodeId);
}




// Dispatches a click without moving the mouse or focus: the dismissed-list
// toggle does not reliably toggle from a real mouse click, while an evaluated
// click works. Resolving the node first works through closed shadows too.
async function clickBackendNode(
  cdp: CDPSession,
  role: string,
  matchesName: (name: string) => boolean,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const target = (await accessibilityNodes(cdp)).find((node) => node.role?.value === role
        && matchesName(node.name?.value ?? "") && typeof node.backendDOMNodeId === "number");
      if (target?.backendDOMNodeId) {
        const resolved = await cdp.send("DOM.resolveNode", { backendNodeId: target.backendDOMNodeId }) as {
          object?: { objectId?: string };
        };
        const objectId = resolved.object?.objectId;
        if (!objectId) throw new Error("Accessible node could not be resolved for clicking");
        await cdp.send("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: "function() { this.click(); }",
          returnByValue: true,
        });
        return;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw lastError instanceof Error ? lastError : new Error(`Accessible ${role} could not be clicked`);
}


async function firstUnderlineBox(cdp: CDPSession): Promise<ViewBox> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpDomNode };
  const nodes = [root];
  let host: CdpDomNode | undefined;
  while (nodes.length) {
    const node = nodes.pop();
    if (!node) continue;
    if (node.nodeName === "GLOSS-UI") { host = node; break; }
    nodes.push(...(node.children ?? []), ...(node.shadowRoots ?? []), ...(node.contentDocument ? [node.contentDocument] : []));
  }
  if (!host) throw new Error("The extension underline host was not found in Chromium's DOM tree");
  nodes.splice(0, nodes.length, ...(host.shadowRoots ?? []));
  const boxes: ViewBox[] = [];
  while (nodes.length) {
    const node = nodes.pop();
    if (!node) continue;
    const attributes = node.attributes ?? [];
    const index = attributes.indexOf("class");
    if (node.backendNodeId && index >= 0 && attributes[index + 1]?.split(/\s+/u).includes("gs-line")) {
      try { boxes.push(await boxForAxNode(cdp, { backendDOMNodeId: node.backendNodeId })); }
      catch { /* A line can be replaced while the checker updates it. */ }
    }
    nodes.push(...(node.children ?? []), ...(node.shadowRoots ?? []), ...(node.contentDocument ? [node.contentDocument] : []));
  }
  const first = boxes.sort((a, b) => a.y - b.y || a.x - b.x)[0];
  if (!first) throw new Error("No extension underline was found in the closed UI shadow root");
  return first;
}

async function iframeSuggestionCardIsOpen(cdp: CDPSession): Promise<boolean> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpDomNode };
  const attr = (node: CdpDomNode, name: string): string | undefined => {
    const index = node.attributes?.indexOf(name) ?? -1;
    return index >= 0 ? node.attributes?.[index + 1] : undefined;
  };
  const descendants = (node: CdpDomNode): CdpDomNode[] => [
    ...(node.children ?? []),
    ...(node.shadowRoots ?? []),
    ...(node.contentDocument ? [node.contentDocument] : []),
  ].flatMap((child) => [child, ...descendants(child)]);
  return descendants(root).some((node) => node.nodeName === "DIV"
    && attr(node, "role") === "dialog"
    && attr(node, "aria-label") === "Writing suggestion"
    && descendants(node).some((child) => child.nodeName === "BUTTON"
      && attr(child, "aria-label") === "Accept: somthing to something"));
}



// The card lives in the iframe's closed shadow root, so Playwright locators
// cannot measure it. CDP box models for nodes from a child frame are reported
// in the main frame's viewport coordinates, the same space as
// Locator.boundingBox, which lets the test compare the card with the frame.


// The part of the main frame viewport that belongs to the child document:
// the iframe border box moved past clientLeft/clientTop, with the client width
// and height that exclude the frame border and any scrollbar.










async function openPanelWithMouse(page: Page, selector: string): Promise<void> {
  // The field widget hides on mouse press, so the badge itself is opened with
  // a focus-free click even in "with mouse" flows; everything here goes
  // through the accessibility tree so it works with closed shadows
  // (production package) as well as open ones. Later mouse gestures in the
  // test keep working once the window is open.
  await page.locator(selector).focus();
  const cdp = await page.context().newCDPSession(page);
  try {
    await clickBackendNode(cdp, "button", (name) => name.startsWith("Open gloss writing suggestions"));
    await expect.poll(async () => (await accessibilityNodes(cdp)).some((node) =>
      node.role?.value === "dialog" && node.name?.value === "Writing suggestions"), { timeout: 15_000 }).toBe(true);
    await page.locator(selector).focus();
    // Park the pointer where it cannot hover a row: rows reveal their actions
    // under CSS :hover, and layout-sensitive tests measure them at rest.
    await page.mouse.move(8, 8);
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}





async function detectCountFor(text: string): Promise<number> {
  return harness?.apiRequests.filter((request) =>
    (request.path === "/api/detect" || request.path === "/api/proofread") && JSON.stringify(request.body).includes(text)).length ?? 0;
}

async function proofreadTexts(): Promise<string[]> {
  return (harness?.apiRequests.filter((request) => request.path === "/api/proofread"
    && !isMemoryOnlyProofread(request)) ?? [])
    .map((request) => textOf(request.body));
}


async function expectAssistedEvidenceAfterApplyUndo(waitForApplyCommit: boolean): Promise<void> {
  const instance = harness;
  if (!instance) throw new Error("Panel harness did not start");
  responder = (request) => {
    if (request.path !== "/api/words/today") return undefined;
    const ids = request.method === "POST" ? (request.body as { wordIds: string[] }).wordIds : [];
    return { body: { day: "2026-12-23", words: [], recorded: ids, ownWords: [{ id: "own-trulytyped", text: "trulytyped" }] } };
  };
  const page = instance.page;
  // Warm up the checker first: keystrokes during its startup window are dropped.
  await page.locator("#apply").focus();
  await page.keyboard.type("somthing warmup. ");
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBeGreaterThan(0);
  await setInitialText(page, "#apply", "The opening sentence.");
  const field = page.locator("#apply");
  await field.focus();
  await pasteAtEnd(page, "#apply", " Pasted sentence.");
  await typeAtEnd(page, "#apply", " I goed home.");
  await expect.poll(() => detectCountFor("I goed home."), { timeout: 30_000 }).toBeGreaterThan(0);
  expect(countRequests("/api/learning")).toBe(0);

  await openPanel(page, "#apply");
  await expect(page.getByRole("button", { name: "Accept: goed to good" })).toBeVisible();
  const firstValue = await field.inputValue();
  const fixedValue = firstValue.replace("goed", "good");
  if (waitForApplyCommit) {
    await page.getByRole("button", { name: "Accept: goed to good" }).click();
    await expect(field).toHaveValue(fixedValue);
    await expect(page.getByRole("button", { name: "Accept: goed to good" })).toHaveCount(0);
    await field.press(UNDO_SHORTCUT);
  } else {
    // The extension looks at the field again 20 ms after its change. A key
    // sent from here can come later than that, so the page itself takes the
    // change back as soon as the change has arrived.
    await field.evaluate((element, fixed) => {
      const area = element as HTMLTextAreaElement;
      area.addEventListener("input", () => {
        if (area.value === fixed) queueMicrotask(() => { area.dataset.undone = String(document.execCommand("undo")); });
      });
    }, fixedValue);
    await page.getByRole("button", { name: "Accept: goed to good" }).click();
    await expect(field).toHaveAttribute("data-undone", "true");
  }
  await expect(field).toHaveValue(firstValue);
  await typeAtEnd(page, "#apply", " I also used goed and trulytyped.");
  await expect(field).toHaveValue(`${firstValue} I also used goed and trulytyped.`);

  // The person's own words are reported by their ids; no text goes with them.
  const reported = () => instance.apiRequests
    .filter((request) => request.path === "/api/words/today" && request.method === "POST")
    .map((request) => request.body as { wordIds: string[] });
  await expect.poll(() => reported().flatMap((body) => body.wordIds), { timeout: 15_000 }).toContain("own-trulytyped");
  expect(JSON.stringify(reported())).not.toContain("trulytyped.");
  expect(countRequests("/api/expressions/writing")).toBe(0);
  // Words to learn come with the check; they have no request of their own.
  expect(countRequests("/api/learning")).toBe(0);

  if (waitForApplyCommit) {
    await expect.poll(() => countSuggestionDecisions("accepted"), { timeout: 15_000 }).toBeGreaterThan(0);
  } else {
    await page.clock.install();
    await page.clock.fastForward(250);
    expect(countSuggestionDecisions("accepted"), "a fast undone Apply must not be reported as accepted").toBe(0);
  }
  expectNoDictionaryInTextRequests(instance);
  expectNoExternalRequests(instance);
  expect(modelRequests().length).toBeLessThanOrEqual(6);
}

function cdpAttribute(node: CdpDomNode, name: string): string | undefined {
  const index = node.attributes?.indexOf(name) ?? -1;
  return index >= 0 ? node.attributes?.[index + 1] : undefined;
}

function cdpDescendants(node: CdpDomNode): CdpDomNode[] {
  return [
    ...(node.children ?? []),
    ...(node.shadowRoots ?? []),
    ...(node.contentDocument ? [node.contentDocument] : []),
  ].flatMap((child) => [child, ...cdpDescendants(child)]);
}

// The card lives in the iframe's closed shadow root, so Playwright locators
// cannot measure it. CDP box models for nodes from a child frame are reported
// in the main frame's viewport coordinates, the same space as
// Locator.boundingBox, which lets the test compare the card with the frame.
async function iframeSuggestionCardBox(cdp: CDPSession): Promise<ViewBox | null> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpDomNode };
  const frame = [root, ...cdpDescendants(root)].find((node) => node.nodeName === "IFRAME"
    && cdpAttribute(node, "id") === "writing-frame");
  if (!frame) return null;
  const contentDocument = frame.contentDocument;
  if (!contentDocument) return null;
  const card = [contentDocument, ...cdpDescendants(contentDocument)].find((node) => node.nodeName === "DIV"
    && cdpAttribute(node, "role") === "dialog"
    && cdpAttribute(node, "aria-label") === "Writing suggestion"
    && cdpAttribute(node, "class")?.split(/\s+/u).includes("gs-card"));
  return card?.backendNodeId ? boxForBackendNode(cdp, card.backendNodeId) : null;
}

async function iframeSuggestionCardInlineStyle(cdp: CDPSession): Promise<string | null> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpDomNode };
  const frame = [root, ...cdpDescendants(root)].find((node) => node.nodeName === "IFRAME"
    && cdpAttribute(node, "id") === "writing-frame");
  const contentDocument = frame?.contentDocument;
  if (!contentDocument) return null;
  const card = [contentDocument, ...cdpDescendants(contentDocument)].find((node) => node.nodeName === "DIV"
    && cdpAttribute(node, "role") === "dialog"
    && cdpAttribute(node, "aria-label") === "Writing suggestion"
    && cdpAttribute(node, "class")?.split(/\s+/u).includes("gs-card"));
  return card ? cdpAttribute(card, "style") ?? "" : null;
}

// The part of the main frame viewport that belongs to the child document:
// the iframe border box moved past clientLeft/clientTop, with the client width
// and height that exclude the frame border and any scrollbar.
async function iframeVisibleArea(page: Page): Promise<ViewBox> {
  const frame = page.locator("#writing-frame");
  const rect = await frame.boundingBox();
  if (!rect) throw new Error("The writing iframe has no viewport box");
  const client = await frame.evaluate((element) => {
    const iframe = element as HTMLIFrameElement;
    return {
      clientLeft: iframe.clientLeft,
      clientTop: iframe.clientTop,
      clientWidth: iframe.clientWidth,
      clientHeight: iframe.clientHeight,
    };
  });
  return {
    x: rect.x + client.clientLeft,
    y: rect.y + client.clientTop,
    width: client.clientWidth,
    height: client.clientHeight,
  };
}

async function stableIframeSuggestionCardBox(cdp: CDPSession): Promise<ViewBox | null> {
  let previous: string | null = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const box = await iframeSuggestionCardBox(cdp);
    const current = box ? `${box.x},${box.y},${box.width},${box.height}` : null;
    if (box && current === previous) return box;
    previous = current;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return iframeSuggestionCardBox(cdp);
}

async function openSuggestionCardInIframe(instance: Harness, cdp: CDPSession): Promise<void> {
  const field = instance.page.frameLocator("#writing-frame").getByRole("textbox", { name: "Writing field" });
  await field.focus();
  await expect.poll(async () => {
    try {
      await firstUnderlineBox(cdp);
      return true;
    } catch {
      return false;
    }
  }, { timeout: 30_000 }).toBe(true);
  const underline = await firstUnderlineBox(cdp);
  await instance.page.mouse.move(underline.x + underline.width / 2, underline.y + underline.height / 2);
  await expect.poll(() => iframeSuggestionCardIsOpen(cdp), { timeout: 15_000 }).toBe(true);
}

async function openCardAtText(page: Page, selector: string, text: string): Promise<void> {
  const field = page.locator(selector);
  await field.focus();
  await field.evaluate((element, target) => {
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) throw new Error("Expected a text field");
    const at = element.value.indexOf(target);
    if (at < 0) throw new Error(`Text not found in field: ${target}`);
    element.setSelectionRange(at + 1, at + 1);
  }, text);
  await page.keyboard.press("Alt+Enter");
}


test.describe.configure({ timeout: 120_000 });

test.beforeAll(async () => {
  const built = await runExtensionPackage();
  packageParent = built.parent;
  productionPackage = built.production;
  diagnosticPackage = built.diagnostic;
  screenshotDirectory = process.env.GLOSS_E5_SCREENSHOT_DIR?.trim()
    ? path.resolve(process.env.GLOSS_E5_SCREENSHOT_DIR)
    : await mkdtemp(path.join(tmpdir(), "gloss-e5-panel-screenshots-"));
  await mkdir(screenshotDirectory, { recursive: true });
  cScreenshotDirectory = process.env.GLOSS_WAVE11_C_SCREENSHOTS_DIR?.trim()
    ? path.resolve(process.env.GLOSS_WAVE11_C_SCREENSHOTS_DIR)
    : screenshotDirectory;
  await mkdir(cScreenshotDirectory, { recursive: true });
});

test.afterAll(async () => {
  if (packageParent) await rm(packageParent, { recursive: true, force: true });
});

test.afterEach(async () => {
  await harness?.close();
  harness = null;
});

test("checks spelling with no signed-in session, applies a candidate, and keeps the personal dictionary across restart", async () => {
  const userDataDir = await mkdtemp(path.join(tmpdir(), "gloss-spelling-profile-"));
  let first: Harness | null = null;
  let second: Harness | null = null;
  try {
    first = await startPanelHarness("diagnostic", undefined, userDataDir);
    harness = first;
    responder = (request) => request.path === "/api/me"
      ? { status: 401, body: { error: { code: "signed_out" } } }
      : undefined;
    const page = first.page;
    const field = page.locator("#apply");
    await field.focus();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
    await page.keyboard.press("Backspace");
    await page.keyboard.type("I'm writing somthing _ wrd wrongly wrtten w mstakes");

    await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(4);
    await hoverFirstSpellingUnderline(page);
    await expect(page.getByRole("button", { name: "Accept: somthing to something" })).toBeVisible();
    await page.screenshot({ path: path.join(screenshotDirectory, "extension-spelling-card-local.png") });
    await page.getByRole("button", { name: "Add somthing to dictionary" }).click();
    await expect(page.getByRole("button", { name: "Accept: somthing to something" })).toHaveCount(0);
    await expect(page.locator("gloss-ui .gs-line")).toHaveCount(3);
    await hoverFirstSpellingUnderline(page);
    await expect(page.getByRole("button", { name: "Accept: wrd to word" })).toBeVisible();
    await page.getByRole("button", { name: "Accept: wrd to word" }).click();
    await expect(field).toHaveValue("I'm writing somthing _ word wrongly wrtten w mstakes");

    await openPanel(page, "#apply");
    await expect(page.getByRole("button", { name: "Accept: wrtten to written" })).toBeVisible();
    await page.keyboard.press("Escape");
    await field.focus();
    await expect.poll(() => page.locator("gloss-ui .gs-line").count()).toBe(2);
    await hoverFirstSpellingUnderline(page);
    await expect(page.getByRole("button", { name: "Add wrtten to dictionary" })).toBeVisible();
    await page.getByRole("button", { name: "Add wrtten to dictionary" }).click();
    await expect(page.locator("gloss-ui .toast")).toContainText("Added wrtten to your personal dictionary.");
    await expect.poll(async () => first?.worker.evaluate(async () => {
      const api = (globalThis as typeof globalThis & { chrome: { storage: { local: { get(key: string): Promise<Record<string, unknown>> } } } }).chrome;
      return (await api.storage.local.get("dictionaryWords")).dictionaryWords;
    })).toEqual(["somthing", "wrtten"]);

    expect(modelRequests()).toEqual([]);
    expect(first.apiRequests.some((request) => request.path === "/api/proofread" || request.path === "/api/detect")).toBe(false);
    await first.close();
    harness = null;

    second = await startPanelHarness("diagnostic", undefined, userDataDir);
    harness = second;
    responder = (request) => request.path === "/api/me"
      ? { status: 401, body: { error: { code: "signed_out" } } }
      : undefined;
    const otherSite = second.page;
    await otherSite.goto(second.fixtureOrigin.replace("127.0.0.1", "localhost"), { waitUntil: "domcontentloaded" });
    const restartedField = otherSite.locator("#apply");
    await restartedField.focus();
    await otherSite.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
    await otherSite.keyboard.press("Backspace");
    // The third misspelling is in no dictionary: its line shows that the checker
    // has started in this browser and read the text.
    await otherSite.keyboard.type("We talked about somthing and wrtten agian.");
    await expect.poll(() => otherSite.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(1);

    const options = await second.context.newPage();
    await options.goto(`chrome-extension://${second.extensionId}/options.html`, { waitUntil: "domcontentloaded" });
    await expect(options.getByRole("heading", { name: "Dictionary" })).toBeVisible();
    await expect(options.getByText("somthing", { exact: true })).toBeVisible();
    await expect(options.getByText("wrtten", { exact: true })).toBeVisible();
    await options.screenshot({ path: path.join(screenshotDirectory, "extension-personal-dictionary-options.png"), fullPage: true });
    await options.getByRole("button", { name: "Remove wrtten" }).click();
    await expect(options.getByText("wrtten", { exact: true })).toHaveCount(0);

    await restartedField.focus();
    await otherSite.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
    await otherSite.keyboard.press("Backspace");
    await otherSite.keyboard.type("We talked about wrtten again.");
    await expect.poll(() => otherSite.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBeGreaterThan(0);
    expectNoExternalRequests(second);
  } finally {
    await second?.close();
    if (harness === second) harness = null;
    await first?.close();
    if (harness === first) harness = null;
    await rm(userDataDir, { recursive: true, force: true });
  }
});

test("refreshes repeated spelling suggestions in open fields when dictionary words change", async () => {
  test.setTimeout(240_000);
  const instance = await startPanelHarness();
  harness = instance;
  responder = (request) => request.path === "/api/me"
    ? { status: 401, body: { error: { code: "signed_out" } } }
    : undefined;
  const page = instance.page;
  const otherSite = await instance.context.newPage();
  await otherSite.goto(instance.fixtureOrigin.replace("127.0.0.1", "localhost"), { waitUntil: "domcontentloaded" });
  const selectAndType = async (target: Page, selector: string, text: string) => {
    await target.locator(selector).focus();
    await target.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
    await target.keyboard.press("Backspace");
    await target.keyboard.type(text);
  };

  await selectAndType(page, "#apply", "I wrote somthing and somthing; wrtten.");
  await page.bringToFront();
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(3);
  // A field in a background tab is suspended and drops its keystrokes, so type
  // the second site only after bringing it to the front, and retype if the
  // findings never arrived.
  await otherSite.bringToFront();
  await selectAndType(otherSite, "#apply", "I saw somthing again; wrtten.");
  await expect.poll(() => otherSite.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(2);
  await page.bringToFront();
  await page.locator("#apply").focus();

  await hoverFirstSpellingUnderline(page);
  await expect(page.getByRole("button", { name: "Add somthing to dictionary" })).toBeVisible();
  await page.getByRole("button", { name: "Add somthing to dictionary" }).click();
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(1);
  await expect.poll(() => otherSite.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(1);

  const options = await instance.context.newPage();
  await options.goto(`chrome-extension://${instance.extensionId}/options.html`, { waitUntil: "domcontentloaded" });
  await expect(options.getByRole("button", { name: "Remove somthing" })).toBeVisible();
  await options.getByRole("button", { name: "Remove somthing" }).click();
  await page.bringToFront();
  await page.bringToFront();
  await page.locator("#apply").focus();
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(3);
  await otherSite.bringToFront();
  await otherSite.locator("#apply").focus();
  await expect.poll(() => otherSite.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(2);

  await page.locator("#apply").focus();
  await expect.poll(async () => {
    const third = page.locator("gloss-ui .gs-line").nth(2);
    const box = await third.boundingBox().catch(() => null);
    if (box) await page.mouse.move(box.x + Math.max(1, box.width / 2), box.y + 1);
    return (await page.getByRole("button", { name: "Add wrtten to dictionary" }).count()) > 0;
  }, { timeout: 30_000 }).toBe(true);
  await page.getByRole("button", { name: "Add wrtten to dictionary" }).click();
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(2);
  await expect.poll(() => otherSite.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(1);

  await options.reload({ waitUntil: "domcontentloaded" });
  await expect(options.getByRole("button", { name: "Remove wrtten" })).toBeVisible();
  await options.getByRole("button", { name: "Remove wrtten" }).click();
  await page.bringToFront();
  await page.bringToFront();
  await page.locator("#apply").focus();
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(3);
  await otherSite.bringToFront();
  await otherSite.locator("#apply").focus();
  await expect.poll(() => otherSite.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(2);
  expectNoExternalRequests(instance);
});

test("checks rich text spelling locally with no signed-in session", async () => {
  const instance = await startPanelHarness();
  harness = instance;
  responder = (request) => request.path === "/api/me"
    ? { status: 401, body: { error: { code: "signed_out" } } }
    : undefined;
  const page = instance.page;
  const rich = page.locator("#rich");
  await rich.fill("");
  await rich.pressSequentially("I typed somthing in rich text.");

  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBeGreaterThan(0);
  await hoverFirstSpellingUnderline(page);
  await expect(page.getByRole("button", { name: "Accept: somthing to something" })).toBeVisible();
  await page.getByRole("button", { name: "Accept: somthing to something" }).click();
  await expect(rich).toHaveText("I typed something in rich text.");
  expect(modelRequests()).toEqual([]);
  expect(instance.apiRequests.some((request) => request.path === "/api/proofread" || request.path === "/api/detect")).toBe(false);
  expectNoExternalRequests(instance);
});




test("a redraw cannot take a button away in the middle of a quick second press", async () => {
  const instance = await startPanelHarness();
  const page = instance.page;
  await page.locator("#apply").focus();
  await page.keyboard.type("somthing warmup. ");
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBeGreaterThan(0);
  await openPanel(page, "#apply");
  const kept = await page.locator("gloss-writing-panel").evaluate(async (host) => {
    const rail = host.shadowRoot!.querySelector(".rail")!;
    const send = (target: Element, type: string) => target.dispatchEvent(new PointerEvent(type, {
      bubbles: true, composed: true, pointerId: 1, isPrimary: true, button: 0,
    }));
    const frame = () => new Promise(requestAnimationFrame);
    // Starts at a frame, so the timer below comes before the next two.
    await frame();
    const first = rail.querySelector("header, .gs-head") ?? rail;
    send(first, "pointerdown");
    send(first, "pointerup");
    first.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = rail.querySelector("button")!;
    send(second, "pointerdown");
    // A page that only moves does not redraw the window; a changed text does.
    const field = document.querySelector<HTMLTextAreaElement>("#apply")!;
    field.value += " More.";
    field.dispatchEvent(new InputEvent("input", { bubbles: true }));
    for (let count = 0; count < 5; count += 1) await frame();
    const during = second.isConnected;
    send(second, "pointerup");
    for (let count = 0; count < 5; count += 1) await frame();
    return { during, after: second.isConnected };
  });
  // The redraw waits for the end of the press and then happens.
  expect(kept).toEqual({ during: true, after: false });
});

test("keeps assisted provenance when native Undo immediately follows Apply", async () => {
  await startPanelHarness();
  await expectAssistedEvidenceAfterApplyUndo(false);
});

test("keeps assisted provenance after a committed Apply and native Undo", async () => {
  await startPanelHarness();
  await expectAssistedEvidenceAfterApplyUndo(true);
});



test("shows the packaged suggestion card inside a local iframe", async () => {
  const instance = await startPanelHarness("production", `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;padding:24px;font:16px Arial}iframe{display:block;width:min(680px,calc(100vw - 48px));height:150px;border:1px solid #667}</style></head><body><iframe id="writing-frame" title="Writing field" src="/iframe.html"></iframe></body></html>`, undefined, {
    viewport: { width: 1280, height: 800 },
    fixturePages: { "/iframe.html": `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>body{margin:0;padding:12px}textarea{box-sizing:border-box;width:100%;height:64px;padding:8px;font:16px/24px "Courier New",monospace}</style></head><body><textarea aria-label="Writing field">I somthing home.</textarea></body></html>` },
  });
  harness = instance;
  const page = instance.page;
  const cdp = await instance.context.newCDPSession(page);
  const field = page.frameLocator("#writing-frame").getByRole("textbox", { name: "Writing field" });
  const moveToWord = async () => {
    await field.focus();
    await expect.poll(async () => {
      try { await firstUnderlineBox(cdp); return true; }
      catch { return false; }
    }, { timeout: 30_000 }).toBe(true);
    const underline = await firstUnderlineBox(cdp);
    await page.mouse.move(underline.x + underline.width / 2, underline.y + underline.height / 2);
    await expect.poll(() => iframeSuggestionCardIsOpen(cdp), { timeout: 15_000 }).toBe(true);
  };

  try {
    await expect(field).toHaveValue("I somthing home.");
    await moveToWord();
    const screenshotDir = process.env.GLOSS_G_SCREENSHOT_DIR?.trim();
    if (screenshotDir) {
      await mkdir(screenshotDir, { recursive: true });
      await page.screenshot({ path: path.join(screenshotDir, "G-iframe-card-desktop.png") });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await moveToWord();
    if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "G-iframe-card-phone.png") });
    expectNoExternalRequests(instance);
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

test("leaves canvas editors unmarked and shows one unsupported-editor sentence", async () => {
  const instance = await startPanelHarness("diagnostic", `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><canvas id="canvas-editor" aria-label="Canvas writing editor" tabindex="0" width="640" height="180"></canvas></body></html>`);
  harness = instance;
  const page = instance.page;
  await page.locator("#canvas-editor").focus();
  const notice = page.locator("gloss-ui .notice");
  await expect(notice).toHaveText("This kind of editor is not supported yet");
  await expect(page.locator("gloss-ui .gs-line")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Open gloss writing suggestions/ })).toHaveCount(0);

  const screenshotDir = process.env.GLOSS_G_SCREENSHOT_DIR?.trim();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
    await page.screenshot({ path: path.join(screenshotDir, "G-canvas-unsupported-desktop.png") });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(notice).toHaveText("This kind of editor is not supported yet");
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "G-canvas-unsupported-phone.png") });

  expect(instance.apiRequests.filter((request) => MODEL_PATHS.has(request.path))).toEqual([]);
  expectNoExternalRequests(instance);
});

test("keeps My words highlights quiet on a static page and suspends while hidden", async () => {
  const instance = await startPanelHarness("diagnostic", "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"></head><body><p>trulytyped appears on this static page.</p></body></html>");
  harness = instance;
  const page = instance.page;
  const turnOn = () => instance.worker.evaluate(async () => {
    const chromeApi = (globalThis as typeof globalThis & {
      chrome: {
        tabs: {
          query(query: { active: boolean; currentWindow: boolean }): Promise<Array<{ id?: number }>>;
          sendMessage(tabId: number, message: Record<string, unknown>, options: { frameId: number }): Promise<unknown>;
        };
      };
    }).chrome;
    const [tab] = await chromeApi.tabs.query({ active: true, currentWindow: true });
    return tab?.id === undefined ? null : chromeApi.tabs.sendMessage(tab.id, { type: "highlight", on: true }, { frameId: 0 });
  });
  // The content script starts after the page has loaded; nobody listens before.
  await waitForWritingChecks(page);
  await expect(async () => {
    expect(await turnOn()).toMatchObject({ ok: true, highlight: { on: true } });
  }).toPass({ timeout: 20_000 });
  const layer = page.locator("gloss-marks .layer");
  await expect.poll(() => layer.locator(".box").count(), { timeout: 20_000 }).toBeGreaterThan(0);

  const screenshotDir = process.env.GLOSS_G_SCREENSHOT_DIR?.trim();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
    await page.screenshot({ path: path.join(screenshotDir, "G-highlight-on-desktop.png") });
  }
  const quietMutations = await layer.evaluate((element) => new Promise<number>((resolve) => {
    let count = 0;
    const observer = new MutationObserver((records) => { count += records.length; });
    observer.observe(element, { attributes: true, childList: true, characterData: true, subtree: true });
    setTimeout(() => { observer.disconnect(); resolve(count); }, 800);
  }));
  expect(quietMutations).toBe(0);

  const setHiddenForExtension = (hidden: boolean) => page.evaluate((isHidden) => {
    window.postMessage({ source: "gloss-g-visibility-test", hidden: isHidden }, "*");
  }, hidden);
  await setHiddenForExtension(true);
  await expect(layer.locator(".box")).toHaveCount(0);
  await setHiddenForExtension(false);
  await expect.poll(() => layer.locator(".box").count(), { timeout: 15_000 }).toBeGreaterThan(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => layer.locator(".box").count(), { timeout: 15_000 }).toBeGreaterThan(0);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "G-highlight-on-phone.png") });
  expectNoExternalRequests(instance);
});

test("keeps local checks working after more than twenty fields are visited", async () => {
  const fields = Array.from({ length: 28 }, (_item, index) => `<textarea id="field-${index}">I goed home.</textarea>`).join("");
  const instance = await startPanelHarness("diagnostic", `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>textarea{display:block;width:420px;height:48px;margin:8px}</style></head><body>${fields}</body></html>`, undefined, { checkerReady: true });
  harness = instance;
  const page = instance.page;
  await waitForWritingChecks(page);
  for (let index = 0; index < 28; index += 1) await page.locator(`#field-${index}`).focus();
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBeGreaterThan(0);
  await openPanel(page, "#field-27");
  await expect(page.getByRole("dialog", { name: "Writing suggestions" })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Writing suggestions" })).toContainText("goed");
  expectNoExternalRequests(instance);
  expect(instance.apiRequests.filter((request) => MODEL_PATHS.has(request.path))).toEqual([]);
});

test("shows local checks and one plain message for server authentication and limit failures", async () => {
  const opened: Harness[] = [];
  const closedHarnesses = new Set<Harness>();
  for (const failure of [
    { status: 401, code: "unauthorized", expected: "Open gloss in this browser to sign in and use AI checks." },
    { status: 429, code: "rate_limited", expected: "Offline" },
  ]) {
    const instance = await startPanelHarness("diagnostic");
    harness = instance;
    const close = instance.close.bind(instance);
    instance.close = async () => { closedHarnesses.add(instance); await close(); };
    opened.push(instance);
    try {
      responder = (request) => request.path === "/api/me"
        ? { status: failure.status, body: { error: { code: failure.code, message: "RAW PROVIDER DETAIL" } } }
        : undefined;
      const page = instance.page;
      const field = page.locator("#apply");
      await field.focus();
      await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
      await page.keyboard.press("Backspace");
      await field.pressSequentially("somthing warmup. ");
      await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBeGreaterThan(0);
      await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
      await page.keyboard.press("Backspace");
      await field.pressSequentially("This is somthing good.");
      await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBeGreaterThan(0);
      await openPanel(page, "#apply");
      await expect(page.getByRole("button", { name: "Accept: somthing to something" })).toBeVisible();
      await page.getByRole("button", { name: "Accept: somthing to something" }).click();
      await expect(field).toHaveValue("This is something good.");
      await expect(page.getByRole("dialog", { name: "Writing suggestions" })).toContainText(failure.expected, { timeout: 15_000 });
      expect(await page.locator("body").innerText()).not.toContain("RAW PROVIDER DETAIL");
      expectNoExternalRequests(instance);
      expect(instance.apiRequests.filter((request) => JSON.stringify(request.body ?? "").includes("somthing"))).toEqual([]);
    } finally {
      await instance.close();
      harness = null;
    }
  }
  expect(opened.length).toBe(2);
  expect(opened.filter((instance) => !closedHarnesses.has(instance))).toEqual([]);
});
test("shows one plain message when the packaged local checker cannot load", async () => {
  const missingEngineParent = await mkdtemp(path.join(tmpdir(), "gloss-g-missing-checker-"));
  const extensionPath = path.join(missingEngineParent, "extension");
  await cp(diagnosticPackage, extensionPath, { recursive: true });
  await rm(path.join(extensionPath, "harper_wasm_bg.wasm"));
  let instance: Harness | null = null;
  try {
    instance = await startHarness({ extensionPath });
    harness = instance;
    const page = instance.page;
    await page.locator("#apply").focus();
    await openPanel(page, "#apply");
    await expect(page.getByRole("dialog", { name: "Writing suggestions" }))
      .toContainText("Checks on this device are not available right now.", { timeout: 20_000 });
    expect(await page.locator("body").innerText()).not.toContain("WebAssembly");
    expect(await page.locator("body").innerText()).not.toContain("RAW");
    expectNoExternalRequests(instance);
    expect(instance.apiRequests.filter((request) => MODEL_PATHS.has(request.path))).toEqual([]);
  } finally {
    await instance?.close();
    harness = null;
    await rm(missingEngineParent, { recursive: true, force: true });
  }
});

test("opens the packaged closed-shadow panel without test hooks", async () => {
  const instance = await startPanelHarness("production");
  harness = instance;
  const page = instance.page;
  await page.locator("#apply").focus();
  await expect(page.locator("gloss-writing-panel")).toBeAttached();
  expect(await page.locator("gloss-writing-panel").evaluate((host) => (host as HTMLElement).shadowRoot)).toBeNull();

  const cdp = await instance.context.newCDPSession(page);
  try {
    await cdp.send("Accessibility.enable");
    type AxNode = { role?: { value?: string }; name?: { value?: string }; backendDOMNodeId?: number; ignored?: boolean };
    const snapshot = async () => {
      const result = await cdp.send("Accessibility.getFullAXTree") as { nodes: AxNode[] };
      return result.nodes.filter((node) => node.ignored !== true);
    };
    const findAx = async (role: string, matches: (name: string) => boolean): Promise<AxNode | null> => {
      const nodes = await snapshot();
      return nodes.find((node) => node.role?.value === role
        && matches(node.name?.value ?? "") && typeof node.backendDOMNodeId === "number") ?? null;
    };
    // The field badge hides on mouse press, so it is opened without moving
    // focus or the pointer (see clickBackendNode): focusing it first would
    // drop focus to <body> once the panel hides it, and a late focusout
    // callback would tear the freshly opened window down again.
    await expect.poll(async () => Boolean(await findAx("button", (name) =>
      name.startsWith("Open gloss writing suggestions"))), { timeout: 15_000 }).toBe(true);
    await clickBackendNode(cdp, "button", (name) => name.startsWith("Open gloss writing suggestions"));
    await expect.poll(async () => (await snapshot()).some((node) =>
      node.role?.value === "dialog" && node.name?.value === "Writing suggestions")).toBe(true);
    const afterOpen = await snapshot();
    expect(afterOpen.some((node) => node.role?.value === "tab"), "the compact window has no tabs").toBe(false);
    expect(afterOpen.some((node) => node.role?.value === "dialog" && node.name?.value === "Writing suggestions")).toBe(true);
    await page.screenshot({ path: path.join(screenshotDirectory, "panel-production-closed-root.png") });
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  expect(countProofread(true)).toBeLessThanOrEqual(1);
  expect(countProofread(false)).toBe(0);
  expect(countRequests("/api/detect")).toBe(0);
  expect(countRequests("/api/learning")).toBe(0);
  expect(countRequests("/api/expressions/writing")).toBe(0);
  expectNoExternalRequests(instance);
});





const GRAMMAR_PAGE = (fieldWidth: number) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;padding:24px;font:16px Arial}textarea{display:block;box-sizing:border-box;width:${fieldWidth}px;max-width:100%;height:120px;padding:8px;font:16px/24px Arial}</style></head><body><textarea id="grammar" aria-label="Writing field"></textarea></body></html>`;



async function installThirdPersonPairFixture(instance: Harness, includeSimpleSubjectVerb = false): Promise<void> {
  const cdp = await instance.context.newCDPSession(instance.page);
  let extensionContextId: number | null = null;
  cdp.on("Runtime.executionContextCreated", ({ context }) => {
    if (context.name === "gloss" && context.auxData?.type === "isolated") extensionContextId = context.id;
  });
  try {
    await cdp.send("Runtime.enable");
    if (extensionContextId === null) throw new Error("The extension content-script context is unavailable");
    const waitResult = await cdp.send("Runtime.evaluate", {
      contextId: extensionContextId,
      expression: "typeof globalThis.glossWritingChecks",
      returnByValue: true,
    });
    if (waitResult.exceptionDetails || waitResult.result?.value !== "object") {
      throw new Error("Writing controller did not load in the fixture page");
    }
    const fixtureResult = await cdp.send("Runtime.evaluate", {
      contextId: extensionContextId,
      expression: `(() => {
        const checks = globalThis.glossWritingChecks;
        const nativeSend = (message) => chrome.runtime.sendMessage(message);
        checks.setEnabled(true, async (message) => {
          if (message?.type !== "local-check") return nativeSend(message);
          const start = message.text.indexOf("don't");
        const suggestions = [];
        const go = message.text.indexOf("go to school every day");
        if (${includeSimpleSubjectVerb ? "true" : "false"} && go >= 0) suggestions.push({
                id: "fixture-simple-subject-verb",
                category: "error",
                start: go,
                end: go + 2,
                original: "go",
                replacement: "goes",
                reason: "Use the verb form that agrees with the subject.",
                meaningChange: false,
              });
        if (start >= 0) suggestions.push({
                id: "fixture-third-person-pair",
                category: "error",
                start,
                end: start + 5,
                original: "don't",
                replacement: "doesn't",
                reason: "The form of the verb must agree with the pronoun.",
                meaningChange: false,
              });
          return { ok: true, fieldId: message.fieldId, text: message.text, suggestions };
        }, {});
        checks.refreshLocalChecks();
        return true;
      })()`,
      returnByValue: true,
    });
    if (fixtureResult.exceptionDetails) throw new Error("The local grammar fixture could not be installed");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}


test("shows one plain message on Learning when the daily check allowance is used up", async () => {
  const instance = await startPanelHarness("diagnostic", GRAMMAR_PAGE(700), undefined, {
    viewport: { width: 1280, height: 800 },
  });
  harness = instance;
  responder = (request) => {
    if (request.path === "/api/words/today") return { body: { day: "2026-12-23", words: [{ id: "saved-notes", text: "notes", reason: "A word for today.", usedToday: false }], ownWords: [{ id: "saved-notes", text: "notes" }] } };
    return request.path === "/api/proofread" && !isMemoryOnlyProofread(request)
      ? { status: 429, body: { error: { code: "quota_exceeded", message: "RAW SERVER DETAIL" } } }
      : undefined;
  };
  const page = instance.page;
  await page.clock.install();
  await setInitialText(page, "#grammar", "");
  // The person is known before the typing starts; a new account drops it.
  await page.locator("#grammar").focus();
  await expect.poll(() => countRequests("/api/words/today"), { timeout: 20_000 }).toBeGreaterThan(0);
  await typeAtEnd(page, "#grammar", "I like to keep my notes in one place.");
  await openPanel(page, "#grammar");
  const dialog = page.getByRole("dialog", { name: "Writing suggestions" });
  await expect.poll(() => countProofread(false), { timeout: 30_000 }).toBeGreaterThan(0);
  await expect(dialog).toContainText("Checks used up", { timeout: 15_000 });
  await expect(page.getByRole("button", { name: /^Why: Today's free checks are used up/ })).toHaveCount(1);
  await expect(dialog).not.toContainText("RAW SERVER DETAIL");
  const calls = countProofread(false);
  await page.getByRole("button", { name: "Close writing suggestions" }).click();
  await openPanel(page, "#grammar");
  await expandToFullList(page);
  await page.clock.fastForward(1500);
  expect(countProofread(false)).toBe(calls);
  expect(countRequests("/api/learning")).toBe(0);
  await expect(dialog).toContainText("Checks used up");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog).toContainText("Checks used up");
  expectNoExternalRequests(instance);
});

// Wave 37 task E regression coverage: the card keeps the way to the other
// suggestions, dismiss is separate from closing, the g button carries a count
// badge while suggestions are open, and a dismissed suggestion can be restored.


async function prepareLocalSpelling(page: Page): Promise<void> {
  await setInitialText(page, "#apply", "");
  await typeAtEnd(page, "#apply", "somthing wrd");
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBeGreaterThan(0);
}



test("Fix all applies a complete contraction and verb pair from the local fixture", async () => {
  const instance = await startPanelHarness("diagnostic", GRAMMAR_PAGE(700), undefined, { viewport: { width: 1000, height: 800 } });
  harness = instance;
  const page = instance.page;
  try {
    await setInitialText(page, "#grammar", "");
    await typeAtEnd(page, "#grammar", "She go to school every day. He don't likes pizza.");
    await openPanelWithMouse(page, "#grammar");
    await expandToFullList(page);
    await installThirdPersonPairFixture(instance, true);
    await page.locator("#grammar").focus();
    await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
    await expandToFullList(page);
    await expect(page.getByRole("button", { name: /^Fix all 2/ })).toBeVisible({ timeout: 15_000 });
    await page.getByRole("button", { name: /^Fix all 2/ }).click();
    await expect(page.locator("#grammar")).toHaveValue("She goes to school every day. He doesn't like pizza.", { timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Undo the fix" })).toBeVisible({ timeout: 20_000 });
    expectNoExternalRequests(instance);
  } finally {
    await instance.close();
    harness = null;
  }
});

test("E.3 the g button shows a count badge while suggestions are open and clears it after the last one", async () => {
  const instance = await startPanelHarness();
  harness = instance;
  responder = (request) => request.path === "/api/me"
    ? { status: 401, body: { error: { code: "signed_out" } } }
    : undefined;
  const page = instance.page;
  const cdp = await instance.context.newCDPSession(page);
  try {
    await setInitialText(page, "#apply", "");
    await typeAtEnd(page, "#apply", "somthing.");
    await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBeGreaterThan(0);
    await openPanel(page, "#apply");
    await expandToFullList(page);
    await expect(page.getByRole("button", { name: "Accept: somthing to something" })).toBeVisible();
    await page.getByRole("button", { name: "Close writing suggestions" }).click();
    await expect(page.getByRole("button", { name: "Open gloss writing suggestions, 1 correction" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Open gloss writing suggestions, 1 correction" })).toBeVisible();
    await openPanel(page, "#apply");
    await expect(page.getByRole("button", { name: "Accept: somthing to something" })).toBeVisible();
    await page.getByRole("button", { name: "Accept: somthing to something" }).click();
    await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(0);
    await expect.poll(async () => (await page.getByRole("button", { name: /^Open gloss writing suggestions/ }).count()) > 0, { timeout: 20_000 }).toBe(true);
    await page.getByRole("button", { name: "Close writing suggestions" }).click();
    await expect(page.getByRole("button", { name: "Open gloss writing suggestions", exact: true })).toBeVisible();
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  expectNoExternalRequests(instance);
});

test("E.4 a dismissed suggestion can be restored from the panel during the same visit", async () => {
  const instance = await startPanelHarness();
  harness = instance;
  responder = (request) => request.path === "/api/me"
    ? { status: 401, body: { error: { code: "signed_out" } } }
    : undefined;
  const page = instance.page;
  await prepareLocalSpelling(page);
  const cdp = await instance.context.newCDPSession(page);
  try {
    await openPanel(page, "#apply");
    await page.getByRole("button", { name: /^Dismiss suggestion/ }).first().click();
    await expandToFullList(page);
    await expect(page.getByRole("button", { name: "Accept: somthing to something" })).toHaveCount(0);
    const restore = page.getByRole("button", { name: /Show dismissed/u });
    await expect(restore, "dismissed suggestions can be listed again from the panel").toBeVisible();
    // A real mouse click does not reliably toggle here, so click directly.
    await restore.evaluate((node) => (node as HTMLElement).click());
    const restoreSuggestion = page.getByRole("button", { name: "Restore suggestion for somthing" });
    await expect(restoreSuggestion, "each dismissed suggestion has an explicit restore action").toBeVisible();
    await restoreSuggestion.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: /Show dismissed|Hide dismissed/u }),
      "restoring removes the suggestion from the dismissed list").toHaveCount(0);
    await expect(page.getByRole("dialog", { name: "Writing suggestions" })).toContainText("somthing");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  expectNoExternalRequests(instance);
});





test("isolates Dismiss and native Apply/Undo across two fields", async () => {
  await startPanelHarness();
  const instance = harness;
  if (!instance) throw new Error("Panel harness did not start");
  const page = instance.page;
  await setInitialText(page, "#apply", "I ");
  await setInitialText(page, "#insert", "You ");
  await typeAtEnd(page, "#apply", "goed first.");
  await expect.poll(() => detectCountFor("I goed first."), { timeout: 30_000 }).toBeGreaterThan(0);
  await openPanel(page, "#apply");
  await page.getByRole("button", { name: /^Dismiss suggestion/ }).first().click();
  await expect(page.getByRole("button", { name: "Accept: goed to good" })).toHaveCount(0);
  await typeAtEnd(page, "#insert", "goed second.");
  await expect.poll(() => detectCountFor("You goed second."), { timeout: 30_000 }).toBeGreaterThan(0);
  await openPanel(page, "#insert");
  await expect(page.getByRole("button", { name: "Accept: goed to good" })).toBeVisible();
  const second = page.locator("#insert");
  const secondBefore = await second.inputValue();
  await page.getByRole("button", { name: "Accept: goed to good" }).click();
  await expect(second).toHaveValue(secondBefore.replace("goed", "good"));
  await second.press(UNDO_SHORTCUT);
  await expect(second).toHaveValue(secondBefore);
  expect(await page.locator("#apply").inputValue()).toBe("I goed first.");
  expect(await proofreadTexts()).toEqual(["I goed first.", "You goed second."]);
  expectNoExternalRequests(instance);
  expect(modelRequests().length).toBeLessThanOrEqual(6);
});

test("a late AI answer stays with its own field", async () => {
  await startPanelHarness();
  const instance = harness;
  if (!instance) throw new Error("Panel harness did not start");
  const page = instance.page;
  await page.clock.install();
  const held = deferred<ApiResponse>();
  responder = (request) => request.path === "/api/proofread" && !isMemoryOnlyProofread(request)
    && textOf(request.body).includes("first")
    ? held.promise
    : undefined;
  await setInitialText(page, "#apply", "I ");
  await typeAtEnd(page, "#apply", "goed first.");
  await expect.poll(() => countProofread(false), { timeout: 30_000 }).toBe(1);
  // One model check runs at a time by design, so while field A's answer is
  // held, typing in field B sends no check at all.
  await setInitialText(page, "#insert", "You ");
  await typeAtEnd(page, "#insert", "goed other.");
  await page.clock.fastForward(2500);
  expect(await proofreadTexts()).toEqual(["I goed first."]);
  await openPanel(page, "#insert");
  await expect(page.getByRole("button", { name: "Accept: goed to fine" })).toHaveCount(0);
  expect(await page.locator("#insert").inputValue()).toBe("You goed other.");
  expect(await page.locator("#apply").inputValue()).toBe("I goed first.");
  // Releasing A delivers its finding to A only, and B's own check then goes out
  // with only B's sentence.
  held.resolve(proofreadResult("I goed first."));
  await expect.poll(() => proofreadTexts(), { timeout: 30_000 }).toEqual(["I goed first.", "You goed other."]);
  await openPanel(page, "#apply");
  await expect(page.getByRole("button", { name: "Accept: goed to good" })).toBeVisible();
  await openPanel(page, "#insert");
  await expect(page.getByRole("button", { name: "Accept: goed to fine" })).toBeVisible();
  expect(await page.locator("#insert").inputValue()).toBe("You goed other.");
  expect(await page.locator("#apply").inputValue()).toBe("I goed first.");
  expectNoExternalRequests(instance);
  expect(modelRequests().length).toBeLessThanOrEqual(6);
});

test("Fix all applies every local suggestion and Undo the fix restores them", async () => {
  const instance = await startPanelHarness("diagnostic", undefined, undefined, { viewport: { width: 1440, height: 960 } });
  harness = instance;
  const page = instance.page;
  const field = page.locator("#insert");
  await setInitialText(page, "#insert", "");
  await typeAtEnd(page, "#insert", "wrd wrtten mstakes");
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(3);
  await openPanel(page, "#insert");
  await expandToFullList(page);
  await expect(page.getByRole("button", { name: /^Fix all 3/ })).toBeVisible();
  await page.getByRole("button", { name: /^Fix all 3/ }).click();
  await expect(field).toHaveValue("word written mistakes");
  await expect(page.getByRole("button", { name: "Undo the fix" })).toBeVisible();
  await page.getByRole("button", { name: "Undo the fix" }).click();
  await expect(field).toHaveValue("wrd wrtten mstakes");
  expectNoExternalRequests(instance);
});

const CARD_EDGES = ["top", "right", "bottom", "left"] as const;
type CardEdge = (typeof CARD_EDGES)[number];

function iframeCardOuterHtml(frameHeight = 320): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;padding:24px;font:16px Arial}iframe{display:block;width:min(680px,calc(100vw - 48px));height:${frameHeight}px;border:6px solid #667}</style></head><body><p>Text above the frame</p><iframe id="writing-frame" title="Writing field" src="/iframe.html"></iframe></body></html>`;
}

function iframeCardInnerHtml(edge: CardEdge): string {
  const field = edge === "top" || edge === "bottom"
    ? `<textarea aria-label="Writing field" style="position:absolute;${edge === "top" ? "top:4px" : "bottom:4px"};left:4px;right:4px;height:60px;box-sizing:border-box;padding:8px;font:16px/24px 'Courier New',monospace">I somthing home.</textarea>`
    : `<div role="textbox" aria-label="Writing field" contenteditable="true" style="box-sizing:border-box;width:100%;height:100%;padding:8px;font:16px/24px 'Courier New',monospace;outline:0;text-align:${edge}">${edge === "right" ? "I somthing" : "I somthing home."}</div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;position:relative}body{padding:8px}</style></head><body>${field}</body></html>`;
}


test("keeps the suggestion card inside a local iframe at each edge and after resize", async () => {
  for (const edge of CARD_EDGES) {
    const instance = await startPanelHarness("production", iframeCardOuterHtml(320), undefined, {
      viewport: { width: 1280, height: 800 },
      fixturePages: { "/iframe.html": iframeCardInnerHtml(edge) },
    });
    harness = instance;
    const cdp = await instance.context.newCDPSession(instance.page);
    try {
      await openSuggestionCardInIframe(instance, cdp);
      let area = await iframeVisibleArea(instance.page);
      let card = await stableIframeSuggestionCardBox(cdp);
      expect.soft(card, `${edge}: card stays open`).not.toBeNull();
      if (!card) continue;
      expect.soft(card.x).toBeGreaterThanOrEqual(area.x - 0.5);
      expect.soft(card!.y).toBeGreaterThanOrEqual(area.y - 0.5);
      expect.soft(card!.x + card!.width).toBeLessThanOrEqual(area.x + area.width + 0.5);
      expect.soft(card!.y + card!.height).toBeLessThanOrEqual(area.y + area.height + 0.5);
      await instance.page.setViewportSize({ width: 375, height: 844 });
      await expect.poll(async () => (await iframeVisibleArea(instance.page)).width, { timeout: 20_000 }).toBe(327);
      area = await iframeVisibleArea(instance.page);
      card = await stableIframeSuggestionCardBox(cdp);
      expect.soft(card, `${edge} after resize: card stays open`).not.toBeNull();
      if (!card) continue;
      expect.soft(card.x + card!.width).toBeLessThanOrEqual(area.x + area.width + 0.5);
      expect.soft(card!.y + card!.height).toBeLessThanOrEqual(area.y + area.height + 0.5);
    } finally {
      await cdp.detach().catch(() => undefined);
      await instance.close();
      harness = null;
    }
    expectNoExternalRequests(instance);
  }
});

test("keeps an oversized suggestion card scrollable inside a short iframe", async () => {
  const instance = await startPanelHarness("production", iframeCardOuterHtml(48), undefined, {
    viewport: { width: 375, height: 844 },
    fixturePages: { "/iframe.html": iframeCardInnerHtml("top") },
  });
  harness = instance;
  const cdp = await instance.context.newCDPSession(instance.page);
  try {
    await openSuggestionCardInIframe(instance, cdp);
    const area = await iframeVisibleArea(instance.page);
    const card = await stableIframeSuggestionCardBox(cdp);
    expect(card).not.toBeNull();
    expect(card!.x + card!.width).toBeLessThanOrEqual(area.x + area.width + 0.5);
    expect(card!.y + card!.height).toBeLessThanOrEqual(area.y + area.height + 0.5);
    const style = await iframeSuggestionCardInlineStyle(cdp);
    expect(style).toContain("max-height:");
    expect(style).toContain("overflow-y: auto");
  } finally {
    await cdp.detach().catch(() => undefined);
    await instance.close();
    harness = null;
  }
  expectNoExternalRequests(instance);
});

test("Escape and an outside click close the card without dismissing", async () => {
  const instance = await startPanelHarness();
  harness = instance;
  const page = instance.page;
  await setInitialText(page, "#apply", "");
  await typeAtEnd(page, "#apply", "somthing wrd");
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(2);
  await openCardAtText(page, "#apply", "somthing");
  await expect(page.getByRole("dialog", { name: "Writing suggestion" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Writing suggestion" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open gloss writing suggestions, 2 corrections" })).toBeVisible();
  await openCardAtText(page, "#apply", "somthing");
  await expect(page.getByRole("dialog", { name: "Writing suggestion" })).toBeVisible();
  await page.mouse.click(8, 8);
  await expect(page.getByRole("dialog", { name: "Writing suggestion" })).toHaveCount(0);
  // The click took the focus, and the badge, from the field.
  await page.locator("#apply").focus();
  await expect(page.getByRole("button", { name: "Open gloss writing suggestions, 2 corrections" })).toBeVisible();
  expectNoExternalRequests(instance);
});

test("a dismissed suggestion after an applied one is still restorable at its shifted place", async () => {
  const instance = await startPanelHarness();
  harness = instance;
  const page = instance.page;
  await setInitialText(page, "#apply", "");
  await typeAtEnd(page, "#apply", "somthing wrd");
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(2);
  await openCardAtText(page, "#apply", "wrd");
  await page.getByRole("button", { name: "Dismiss" }).click();
  await expect(page.getByRole("dialog", { name: "Writing suggestion" })).toHaveCount(0);
  await openPanel(page, "#apply");
  await expect(page.getByRole("button", { name: "Accept: somthing to something" })).toBeVisible();
  await page.getByRole("button", { name: "Accept: somthing to something" }).click();
  await expect(page.locator("#apply")).toHaveValue("something wrd");
  await expandToFullList(page);
  const showDismissed = page.getByRole("button", { name: /Show dismissed/ });
  await expect(showDismissed).toBeVisible();
  await showDismissed.evaluate((node) => (node as HTMLElement).click());
  const restore = page.getByRole("button", { name: "Restore suggestion for wrd" });
  await expect(restore).toBeVisible();
  await restore.click();
  await expect(page.getByRole("button", { name: "Accept: wrd to word" })).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Accept: wrd to word" }).click();
  await expect(page.locator("#apply")).toHaveValue("something word");
  expectNoExternalRequests(instance);
});

test("local checks still work and nothing goes to another route when the proofread request fails", async () => {
  const instance = await startPanelHarness();
  harness = instance;
  responder = (request) => request.path === "/api/proofread" && !isMemoryOnlyProofread(request)
    ? { status: 503, body: { error: { code: "model_unavailable", message: "RAW PROVIDER DETAIL" } } }
    : undefined;
  const page = instance.page;
  await setInitialText(page, "#apply", "I ");
  await typeAtEnd(page, "#apply", "goed home. This is somthing good.");
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBeGreaterThan(0);
  await expect.poll(() => countProofread(false), { timeout: 30_000 }).toBeGreaterThan(0);
  await expect.poll(async () => {
    const line = page.locator("gloss-ui .gs-line").nth(1);
    const box = await line.boundingBox().catch(() => null);
    if (box) await page.mouse.move(box.x + Math.max(1, box.width / 2), box.y + 1);
    return (await page.getByRole("button", { name: "Accept: somthing to something" }).count()) > 0;
  }, { timeout: 30_000 }).toBe(true);
  await expect(page.getByRole("button", { name: "Accept: somthing to something" })).toBeVisible();
  await page.getByRole("button", { name: "Accept: somthing to something" }).click();
  await expect(page.locator("#apply")).toHaveValue("I goed home. This is something good.");
  expect(countRequests("/api/learning")).toBe(0);
  expect(await page.locator("body").innerText()).not.toContain("RAW PROVIDER DETAIL");
  expectNoExternalRequests(instance);
});

test("a touch tap on the badge at phone width opens the window and Accept works by tap", async () => {
  const instance = await startPanelHarness("diagnostic", undefined, undefined, {
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  harness = instance;
  const page = instance.page;
  await setInitialText(page, "#apply", "");
  const field = page.locator("#apply");
  await field.focus();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
  await page.keyboard.press("Backspace");
  await field.pressSequentially("somthing here.", { delay: 30 });
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  const badge = page.getByRole("button", { name: /^Open gloss writing suggestions/ });
  await expect(badge).toBeVisible();
  const box = await badge.boundingBox();
  if (!box) throw new Error("Badge has no box");
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.getByRole("dialog", { name: "Writing suggestions" })).toBeVisible({ timeout: 15_000 });
  // The window can redraw its buttons at any time: find the one on the page
  // now and read its place in one step.
  const hit: { point: { x: number; y: number } | null } = { point: null };
  await expect.poll(async () => {
    hit.point = await page.locator("gloss-writing-panel").evaluate((host) => {
      const button = host.shadowRoot?.querySelector('button[aria-label="Accept: somthing to something"]');
      const rect = button?.getBoundingClientRect();
      return rect?.width ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : null;
    });
    return hit.point !== null;
  }).toBe(true);
  if (!hit.point) throw new Error("Accept has no box");
  await page.touchscreen.tap(hit.point.x, hit.point.y);
  await expect(page.locator("#apply")).toHaveValue("something here.");
  expectNoExternalRequests(instance);
});

test("hides an engine-dismissed fix in an open field through the packaged worker", async () => {
  const firstKey = "1".repeat(64);
  const text = "We will send the draft tomorrow. They can review it later.";
  let revision = 4;
  const instance = await startHarness({
    extensionPath: productionPackage,
    fixtureHtml: `<!doctype html><textarea aria-label="Draft" style="width: 560px; height: 96px"></textarea>`,
    onApiRequest(request) {
      if (request.path === "/api/me") {
        const response = defaultPanelApi(request);
        return { body: { ...(response.body as object), textEpoch: 0, decisionsRevision: revision, settingsRevision: "writing" } };
      }
      if (request.path === "/api/check-memory/state") {
        return { body: { textEpoch: 0, decisionsRevision: revision, settingsRevision: "writing" } };
      }
      if (request.path === "/api/check-memory/dismissed") {
        return { body: { textEpoch: 0, decisionsRevision: revision, keys: revision > 4 ? [firstKey] : [] } };
      }
      if (request.path === "/api/proofread") {
        const body = request.body as { text?: string; sentences?: string[]; memoryOnly?: boolean };
        const reply = { textHash: "a".repeat(64), decisionsRevision: revision, settingsRevision: "writing" };
        const batch = body.text ?? body.sentences?.join(" ") ?? "";
        const fixes = [
          { id: "first", original: "tomorrow", replacement: "on Friday", decisionKey: firstKey },
          { id: "second", original: "later", replacement: "soon", decisionKey: "2".repeat(64) },
        ];
        return { body: { ...reply, ...(body.memoryOnly ? { unknown: [] } : {}), suggestions: fixes.flatMap((fix) => {
          const start = batch.indexOf(fix.original);
          return start < 0 ? [] : [{ ...fix, start, end: start + fix.original.length, category: "error" }];
        }) } };
      }
      return undefined;
    },
  });
  const cdp = await instance.context.newCDPSession(instance.page);
  try {
    const field = instance.page.getByRole("textbox", { name: "Draft" });
    await field.focus();
    await expect.poll(() => instance.apiRequests.some((request) => request.path === "/api/words/today"), { timeout: 12_000 })
      .toBe(true);
    await field.pressSequentially(text);
    const badgeShows = (count: number) => expect.poll(async () => (await accessibilityNodes(cdp)).some((node) =>
      node.role?.value === "button" && node.name?.value === `Open gloss writing suggestions, ${count} ${count === 1 ? "correction" : "corrections"}`),
    { timeout: 12_000 }).toBe(true);
    await badgeShows(2);
    revision = 5;
    await badgeShows(1);
    expect(instance.apiRequests.filter((request) => request.path === "/api/check-memory/dismissed")).toHaveLength(1);
    const checks = instance.apiRequests.filter((request) => request.path === "/api/proofread");
    // A slow machine may pause between the sentences and send them one by one;
    // either way each sentence goes out once, and the dismissal sends nothing.
    expect(checks.map((request) => (request.body as { text: string }).text).join(" ")).toBe(text);
    await expect(field).toHaveValue(text);
  } finally {
    await cdp.detach();
    await instance.close();
  }
});
