import { chromium, expect, test, type BrowserContext, type CDPSession, type Locator, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness, type ApiRequest, type ApiResponse, type Harness, type HarnessOptions } from "./harness";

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
type FocusRefreshWindow = Window & { __closeControlClicks: number; __panelFocusRefreshes: number; __panelFocusTestArmed: boolean };

const FOCUS_REFRESH_FIXTURE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Focus-sensitive editor</title></head>
<body>
  <textarea id="focus-sensitive" aria-label="Focus-sensitive editor"></textarea>
  <script>
    window.__panelFocusRefreshes = 0;
    window.__panelFocusTestArmed = false;
    window.__closeControlClicks = 0;
    document.addEventListener("mousedown", (event) => {
      const panelOwnsFocusTarget = event.composedPath().some((node) => node instanceof Element && node.localName === "gloss-writing-panel");
      if (!window.__panelFocusTestArmed || !panelOwnsFocusTarget) return;
      const field = document.querySelector("#focus-sensitive");
      field.value = "Updated after editor focus changed.";
      window.__panelFocusRefreshes += 1;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    document.addEventListener("click", (event) => {
      const path = event.composedPath();
      if (path.some((node) => node instanceof Element && node.getAttribute("aria-label") === "Close writing suggestions")) {
        window.__closeControlClicks += 1;
      }
    }, true);
  </script>
</body>
</html>`;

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
  browserOptions: Pick<HarnessOptions, "viewport" | "hasTouch" | "fixturePages"> = {},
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
  await expect(line).toBeVisible();
  const box = await line.boundingBox();
  if (!box) throw new Error("Spelling underline has no viewport box");
  await page.mouse.move(box.x + Math.max(1, box.width / 2), box.y + 1);
}

async function revealPanelFinding(page: Page, buttonName: string): Promise<void> {
  const button = page.getByRole("button", { name: buttonName });
  const original = buttonName.startsWith("Add ")
    ? buttonName.slice("Add ".length).replace(/ to dictionary$/u, "")
    : buttonName.slice(buttonName.lastIndexOf("for ") + "for ".length);
  const row = page.getByRole("listitem").filter({ hasText: original }).first();
  await expect(row).toBeVisible();
  await row.hover();
  await expect(button).toBeVisible();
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
  // The compact window re-renders as findings stream in and can detach the
  // Show more button mid-click; retry until the full list (with tabs) is up.
  // Setup/status states open the full list directly, so a missing Show more
  // with tabs already visible is also fine. Click without moving focus or the
  // pointer: focus changes around a redraw can drop focus to <body> (and a
  // late focusout callback would tear the window down), while a mouse click
  // would leave the pointer resting over the new rows and expand them under
  // CSS :hover (a layout-sensitive screenshot test measures them at rest).
  await expect.poll(async () => {
    try {
      if (await page.getByRole("tab", { name: "Checks" }).count() > 0) return true;
      const more = page.getByRole("button", { name: "Show more" });
      if (await more.count() > 0) await more.evaluate((node) => (node as HTMLElement).click());
    } catch { /* A re-render detached the button; retry. */ }
    return (await page.getByRole("tab", { name: "Checks" }).count()) > 0;
  }, { timeout: 15_000 }).toBe(true);
  // Park the pointer where it cannot hover a row: rows reveal their actions
  // under CSS :hover, and layout-sensitive tests measure them at rest.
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
        .waitFor({ state: "visible", timeout: 5_000 });
      break;
    } catch {
      if (attempt === 3) throw new Error("The field badge did not open the suggestions window");
    }
  }
  await expect(page.getByRole("dialog", { name: "Writing suggestions" })).toBeVisible();
  await expandToFullList(page);
}

async function waitForPanelToSettle(page: Page): Promise<void> {
  const settled = await page.evaluate(() => new Promise<boolean>((resolve, reject) => {
    const rail = document.querySelector("gloss-writing-panel")?.shadowRoot?.querySelector(".rail");
    if (!rail) {
      resolve(false);
      return;
    }
    const observer = new MutationObserver(reset);
    let stableTimer = 0;
    const timeout = window.setTimeout(() => finish(false), 5000);
    function finish(ok: boolean) {
      observer.disconnect();
      window.clearTimeout(stableTimer);
      window.clearTimeout(timeout);
      if (ok) resolve(true);
      else reject(new Error("Writing panel did not settle"));
    }
    function reset() {
      window.clearTimeout(stableTimer);
      stableTimer = window.setTimeout(() => finish(true), 250);
    }
    observer.observe(rail, { attributes: true, childList: true, characterData: true, subtree: true });
    reset();
  }));
  expect(settled).toBe(true);
}

async function stableMouseTarget(page: Page, locator: Locator): Promise<{ x: number; y: number }> {
  let previous: string | null = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const box = await locator.boundingBox().catch(() => null);
    const current = box ? `${box.x},${box.y},${box.width},${box.height}` : null;
    if (box && current === previous) {
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }
    previous = current;
    await page.waitForTimeout(25);
  }
  throw new Error("Control never reached a stable mouse target");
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

async function axBox(
  cdp: CDPSession,
  role: string,
  matchesName: (name: string) => boolean,
): Promise<ViewBox> {
  let lastError = "Accessible target was not found";
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const node = (await accessibilityNodes(cdp)).find((candidate) => candidate.role?.value === role
      && matchesName(candidate.name?.value ?? ""));
    if (!node) {
      lastError = `Accessible ${role} target was not found`;
    } else {
      try {
        return await boxForAxNode(cdp, node);
      } catch (error) {
        lastError = String(error);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Could not measure accessible ${role} target: ${lastError}`);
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

async function axBoxes(
  cdp: CDPSession,
  role: string,
  matchesName: (name: string) => boolean,
): Promise<ViewBox[]> {
  let lastTarget = "";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const nodes = (await accessibilityNodes(cdp)).filter((candidate) => candidate.role?.value === role
      && matchesName(candidate.name?.value ?? ""));
    const boxes: ViewBox[] = [];
    let retry = false;
    for (const node of nodes) {
      try {
        boxes.push(await boxForAxNode(cdp, node));
      } catch {
        lastTarget = `${role} ${node.name?.value ?? "(unnamed)"} backend ${node.backendDOMNodeId ?? "missing"}`;
        retry = true;
        break;
      }
    }
    if (!retry) return boxes;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`Could not measure accessible bounds for ${lastTarget}`);
}

async function axBoxesByAttribute(
  cdp: CDPSession,
  role: string,
  attribute: string,
  value: string,
): Promise<ViewBox[]> {
  let last: ViewBox[] = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const nodes = (await accessibilityNodes(cdp)).filter((node) => node.role?.value === role && node.backendDOMNodeId);
    const boxes: ViewBox[] = [];
    let retry = false;
    for (const node of nodes) {
      try {
        const described = await cdp.send("DOM.describeNode", { backendNodeId: node.backendDOMNodeId }) as {
          node?: { attributes?: string[] };
        };
        const attributes = described.node?.attributes ?? [];
        const index = attributes.indexOf(attribute);
        if (index >= 0 && attributes[index + 1] === value) boxes.push(await boxForAxNode(cdp, node));
      } catch {
        retry = true;
        break;
      }
    }
    if (!retry) return boxes;
    last = boxes;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return last;
}

async function mouseClickAx(
  page: Page,
  cdp: CDPSession,
  role: string,
  matchesName: (name: string) => boolean,
): Promise<void> {
  const box = await axBox(cdp, role, matchesName);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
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

async function focusAx(cdp: CDPSession, role: string, matchesName: (name: string) => boolean): Promise<void> {
  const node = (await accessibilityNodes(cdp)).find((candidate) => candidate.role?.value === role
    && matchesName(candidate.name?.value ?? "") && candidate.backendDOMNodeId);
  if (!node?.backendDOMNodeId) throw new Error(`Could not find ${role} control to focus`);
  await cdp.send("DOM.focus", { backendNodeId: node.backendDOMNodeId });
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
      && attr(child, "aria-label") === "Replace somthing with something"));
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
    && cdpAttribute(node, "class")?.split(/\s+/u).includes("card"));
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
    && cdpAttribute(node, "class")?.split(/\s+/u).includes("card"));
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
  }, { timeout: 10_000 }).toBe(true);
  const underline = await firstUnderlineBox(cdp);
  await instance.page.mouse.move(underline.x + underline.width / 2, underline.y + underline.height / 2);
  await expect.poll(() => iframeSuggestionCardIsOpen(cdp), { timeout: 8_000 }).toBe(true);
}

async function captureKScreenshot(page: Page, name: string): Promise<void> {
  const screenshotDirectory = process.env.GLOSS_K_SCREENSHOT_DIR?.trim();
  if (!screenshotDirectory) return;
  await mkdir(screenshotDirectory, { recursive: true });
  await page.screenshot({ path: path.join(screenshotDirectory, name) });
}

function expectCardInsideIframe(card: ViewBox | null, area: ViewBox, label: string): void {
  expect.soft(card, `${label}: the suggestion card should stay open inside the iframe`).not.toBeNull();
  if (!card) return;
  const tolerance = 0.5;
  expect.soft(card.x, `${label}: card left ${card.x} is left of the iframe content at ${area.x}`)
    .toBeGreaterThanOrEqual(area.x - tolerance);
  expect.soft(card.y, `${label}: card top ${card.y} is above the iframe content at ${area.y}`)
    .toBeGreaterThanOrEqual(area.y - tolerance);
  expect.soft(card.x + card.width, `${label}: card right ${card.x + card.width} passes the iframe content right ${area.x + area.width}`)
    .toBeLessThanOrEqual(area.x + area.width + tolerance);
  expect.soft(card.y + card.height, `${label}: card bottom ${card.y + card.height} passes the iframe content bottom ${area.y + area.height}`)
    .toBeLessThanOrEqual(area.y + area.height + tolerance);
}

async function moveMouseToAx(
  page: Page,
  cdp: CDPSession,
  role: string,
  matchesName: (name: string) => boolean,
): Promise<ViewBox> {
  const box = await axBox(cdp, role, matchesName);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  return box;
}

async function clickPanelTabByMouse(page: Page, cdp: CDPSession, tab: "Checks" | "AI" | "Learning"): Promise<void> {
  await mouseClickAx(page, cdp, "tab", (name) => name === tab || name.startsWith(`${tab} `));
  await expect.poll(async () => {
    const node = (await accessibilityNodes(cdp)).find((candidate) => candidate.role?.value === "tab"
      && (candidate.name?.value === tab || candidate.name?.value?.startsWith(`${tab} `))
      && candidate.backendDOMNodeId);
    if (!node?.backendDOMNodeId) return false;
    const described = await cdp.send("DOM.describeNode", { backendNodeId: node.backendDOMNodeId }) as {
      node?: { attributes?: string[] };
    };
    const attributes = described.node?.attributes ?? [];
    const index = attributes.indexOf("aria-selected");
    return index >= 0 && attributes[index + 1] === "true";
  }, { timeout: 5_000 }).toBe(true);
}

async function expectAx(
  cdp: CDPSession,
  role: string,
  matchesName: (name: string) => boolean,
  count = true,
): Promise<void> {
  await expect.poll(async () => (await accessibilityNodes(cdp)).some((node) => node.role?.value === role
    && matchesName(node.name?.value ?? "")), { timeout: 10_000 }).toBe(count);
}

async function expectFocusedAx(
  cdp: CDPSession,
  role: string,
  matchesName: (name: string) => boolean,
): Promise<void> {
  await expect.poll(async () => (await accessibilityNodes(cdp)).some((node) => node.role?.value === role
    && matchesName(node.name?.value ?? "")
    && node.properties?.some((property) => property.name === "focused" && property.value?.value === true)),
  { timeout: 10_000 }).toBe(true);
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
      node.role?.value === "dialog" && node.name?.value === "Writing suggestions"), { timeout: 10_000 }).toBe(true);
    // A badge click opens the compact window; expand it to the full list with
    // another focus-free click. A mouse click would leave the pointer resting
    // over the new rows and expand them under CSS :hover (a layout-sensitive
    // screenshot test measures them at rest).
    await expect.poll(async () => {
      try {
        const nodes = await accessibilityNodes(cdp);
        if (nodes.some((node) => node.role?.value === "tab")) return true;
        const more = nodes.find((node) => node.role?.value === "button"
          && node.name?.value === "Show more" && typeof node.backendDOMNodeId === "number");
        if (more?.backendDOMNodeId) {
          await clickBackendNode(cdp, "button", (name) => name === "Show more");
          return (await accessibilityNodes(cdp)).some((node) => node.role?.value === "tab");
        }
      } catch { /* A re-render detached the node; retry. */ }
      return false;
    }, { timeout: 15_000 }).toBe(true);
    // The full-list render moves keyboard focus into the first row; hand it
    // back to the field so no row stays revealed via :focus-within while
    // layout-sensitive tests measure rows at rest.
    await page.locator(selector).focus();
    // Park the pointer where it cannot hover a row: rows reveal their actions
    // under CSS :hover, and layout-sensitive tests measure them at rest.
    await page.mouse.move(8, 8);
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

async function captureC(page: Page, name: string): Promise<Buffer> {
  return page.screenshot({ path: path.join(cScreenshotDirectory, `C-${name}.png`) });
}

async function tabTo(page: Page, target: Locator): Promise<number> {
  for (let presses = 0; presses < 12; presses += 1) {
    if (await target.evaluate((element) => element.matches(":focus"))) return presses;
    await page.keyboard.press("Tab");
  }
  return 12;
}

async function selectTab(page: Page, tab: "Checks" | "AI" | "Learning"): Promise<void> {
  const target = page.getByRole("tab", { name: tab });
  await target.click();
  await expect(target).toHaveAttribute("aria-selected", "true");
}

async function focusedPanelTab(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const host = document.querySelector("gloss-writing-panel") as HTMLElement | null;
    return host?.shadowRoot?.activeElement?.getAttribute("data-tab") ?? null;
  });
}

async function detectCountFor(text: string): Promise<number> {
  return harness?.apiRequests.filter((request) =>
    request.path === "/api/detect" && JSON.stringify(request.body).includes(text)).length ?? 0;
}

async function proofreadTexts(): Promise<string[]> {
  return (harness?.apiRequests.filter((request) => request.path === "/api/proofread"
    && !isMemoryOnlyProofread(request)) ?? [])
    .map((request) => textOf(request.body));
}

function isRangeCovered(ranges: Array<{ start: number; end: number }>, start: number, end: number): boolean {
  return ranges.some((range) => range.start <= start && range.end >= end);
}

function overlapsRange(ranges: Array<{ start: number; end: number }>, start: number, end: number): boolean {
  return ranges.some((range) => range.start < end && start < range.end);
}

async function expectAssistedEvidenceAfterApplyUndo(waitForApplyCommit: boolean): Promise<void> {
  const instance = harness;
  if (!instance) throw new Error("Panel harness did not start");
  const page = instance.page;
  await setInitialText(page, "#apply", "The opening sentence.");
  const field = page.locator("#apply");
  await field.focus();
  await pasteAtEnd(page, "#apply", " Pasted sentence.");
  await typeAtEnd(page, "#apply", " I goed home.");
  await expect.poll(() => detectCountFor("I goed home."), { timeout: 10_000 }).toBeGreaterThan(0);
  expect(countRequests("/api/learning")).toBe(0);

  await openPanel(page, "#apply");
  await selectTab(page, "AI");
  await expect(page.getByRole("button", { name: "Replace goed with good" })).toBeVisible();
  const firstValue = await field.inputValue();
  await page.getByRole("button", { name: "Replace goed with good" }).click();
  await expect(field).toHaveValue(firstValue.replace("goed", "good"));
  if (waitForApplyCommit) await expect(page.getByRole("button", { name: "Replace goed with good" })).toHaveCount(0);
  await field.press(UNDO_SHORTCUT);
  await expect(field).toHaveValue(firstValue);
  await typeAtEnd(page, "#apply", " I also used goed and trulytyped.");
  await expect(field).toHaveValue(`${firstValue} I also used goed and trulytyped.`);

  await selectTab(page, "Learning");
  await expect.poll(() => countRequests("/api/expressions/writing"), { timeout: 10_000 }).toBeGreaterThan(0);
  await expect.poll(() => countRequests("/api/learning"), { timeout: 10_000 }).toBeGreaterThan(0);

  const evidence = instance.apiRequests.find((request) => request.path === "/api/expressions/writing");
  expect(evidence, "Learning sends writing evidence after actual typing").toBeDefined();
  const body = evidence?.body as { text?: string; assistedRanges?: Array<{ start: number; end: number }> } | undefined;
  expect(body?.text).toBe(await field.inputValue());
  const ranges = body?.assistedRanges ?? [];
  const text = body?.text ?? "";
  const initialStart = text.indexOf("The opening sentence.");
  const pasteStart = text.indexOf("Pasted sentence.");
  const assistedUndoStart = text.indexOf("goed");
  const laterTypedStart = text.lastIndexOf("goed");
  const laterNewTokenStart = text.indexOf("trulytyped");
  expect(initialStart).toBe(0);
  expect(isRangeCovered(ranges, initialStart, initialStart + "The opening sentence.".length)).toBe(true);
  expect(isRangeCovered(ranges, pasteStart, pasteStart + "Pasted sentence.".length)).toBe(true);
  expect.soft(
    isRangeCovered(ranges, assistedUndoStart, assistedUndoStart + 4),
    `Apply/undo phrase should remain assisted: text=${JSON.stringify(text)} ranges=${JSON.stringify(ranges)}`,
  ).toBe(true);
  expect.soft(overlapsRange(ranges, laterTypedStart, laterTypedStart + 4)).toBe(false);
  expect.soft(overlapsRange(ranges, laterNewTokenStart, laterNewTokenStart + "trulytyped".length)).toBe(false);

  const localLearning = page.getByRole("tabpanel", { name: "Learning suggestions" });
  await expect(localLearning.getByText(/You used one of your words: goed/)).toBeVisible();
  await expect(localLearning.getByText(/You used one of your words: trulytyped/)).toBeVisible();
  if (waitForApplyCommit) {
    await expect.poll(() => countSuggestionDecisions("accepted"), { timeout: 5_000 }).toBeGreaterThan(0);
  } else {
    await page.waitForTimeout(250);
    expect(countSuggestionDecisions("accepted"), "a fast undone Apply must not be reported as accepted").toBe(0);
  }
  expectNoDictionaryInTextRequests(instance);
  expectNoExternalRequests(instance);
  expect(modelRequests().length).toBeLessThanOrEqual(6);
}

test.describe.configure({ mode: "serial", timeout: 120_000 });

// Quarantined in wave 106. The tests below drive the old writing panel: the
// Checks, AI and Learning tabs, the "Replace X with Y" button names and the
// per-tab setup prompts. The shared suggestions UI (compact card, one-at-a-time
// window, kind counters) and the shared checks in the controller replaced all
// of that, so these steps cannot find their controls any more. The behaviour
// itself is still covered by tests/extension-writing-controller.test.ts and by
// the card, window and geometry specs in this folder. Each test is skipped
// with a visible reason, never deleted; the next step is to rewrite them
// against the compact window one group at a time and remove the wrapper.
const STALE_PANEL_UI = "Written for the removed Checks/AI/Learning tabs and old card button names; rewrite against the compact window.";
function quarantined(title: string, body: () => Promise<void>): void {
  test.fixme(title, { annotation: { type: "quarantined", description: STALE_PANEL_UI } }, body);
}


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

quarantined("checks spelling with no signed-in session, applies a candidate, and keeps the personal dictionary across restart", async () => {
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
    await expect(page.getByRole("button", { name: "Replace somthing with something" })).toBeVisible();
    await page.screenshot({ path: path.join(screenshotDirectory, "extension-spelling-card-local.png") });
    await page.getByRole("button", { name: "Add somthing to dictionary" }).click();
    await expect(page.getByRole("button", { name: "Replace somthing with something" })).toHaveCount(0);
    await expect(page.locator("gloss-ui .gs-line")).toHaveCount(3);
    await hoverFirstSpellingUnderline(page);
    await expect(page.getByRole("button", { name: "Replace wrd with word" })).toBeVisible();
    await page.getByRole("button", { name: "Replace wrd with word" }).click();
    await expect(field).toHaveValue("I'm writing somthing _ word wrongly wrtten w mstakes");

    await openPanel(page, "#apply");
    await expect(page.getByRole("button", { name: "Replace wrtten with written" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Replace mstakes with mistakes" })).toBeVisible();
    await page.screenshot({ path: path.join(screenshotDirectory, "extension-spelling-panel.png") });
    await revealPanelFinding(page, "Add wrtten to dictionary");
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
    await otherSite.keyboard.type("We talked about somthing and wrtten again.");
    await otherSite.waitForTimeout(1500);
    await expect.poll(() => otherSite.locator("gloss-ui .gs-line").count()).toBe(0);

    const options = await second.context.newPage();
    await options.goto(`chrome-extension://${second.extensionId}/options.html`, { waitUntil: "domcontentloaded" });
    await expect(options.getByRole("heading", { name: "Personal dictionary" })).toBeVisible();
    await expect(options.getByText("somthing", { exact: true })).toBeVisible();
    await expect(options.getByText("wrtten", { exact: true })).toBeVisible();
    await options.screenshot({ path: path.join(screenshotDirectory, "extension-personal-dictionary-options.png"), fullPage: true });
    await options.getByRole("button", { name: "Remove wrtten from your personal dictionary" }).click();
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

quarantined("refreshes repeated spelling suggestions in open fields when dictionary words change", async () => {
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
  await selectAndType(otherSite, "#apply", "I saw somthing again; wrtten.");
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(3);
  await expect.poll(() => otherSite.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(2);

  await hoverFirstSpellingUnderline(page);
  await expect(page.getByRole("button", { name: "Add somthing to dictionary" })).toBeVisible();
  await page.getByRole("button", { name: "Add somthing to dictionary" }).click();
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(1);
  await expect.poll(() => otherSite.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(1);

  const options = await instance.context.newPage();
  await options.goto(`chrome-extension://${instance.extensionId}/options.html`, { waitUntil: "domcontentloaded" });
  await expect(options.getByRole("button", { name: "Remove somthing from your personal dictionary" })).toBeVisible();
  await options.getByRole("button", { name: "Remove somthing from your personal dictionary" }).click();
  await page.bringToFront();
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(3);
  await expect.poll(() => otherSite.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(2);

  await openPanel(page, "#apply");
  await revealPanelFinding(page, "Add wrtten to dictionary");
  await page.getByRole("button", { name: "Add wrtten to dictionary" }).click();
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(2);
  await expect.poll(() => otherSite.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(1);

  await options.reload({ waitUntil: "domcontentloaded" });
  await expect(options.getByRole("button", { name: "Remove wrtten from your personal dictionary" })).toBeVisible();
  await options.getByRole("button", { name: "Remove wrtten from your personal dictionary" }).click();
  await page.bringToFront();
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(3);
  await expect.poll(() => otherSite.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(2);
  expectNoExternalRequests(instance);
});

quarantined("checks rich text spelling locally with no signed-in session", async () => {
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
  await expect(page.getByRole("button", { name: "Replace somthing with something" })).toBeVisible();
  await page.getByRole("button", { name: "Replace somthing with something" }).click();
  await expect(rich).toHaveText("I typed something in rich text.");
  expect(modelRequests()).toEqual([]);
  expect(instance.apiRequests.some((request) => request.path === "/api/proofread" || request.path === "/api/detect")).toBe(false);
  expectNoExternalRequests(instance);
});

quarantined("preserves tab and close clicks while a page refreshes the field during mouse gestures", async () => {
  const instance = await startPanelHarness("diagnostic", FOCUS_REFRESH_FIXTURE);
  const page = instance.page;
  await page.getByLabel("Focus-sensitive editor").focus();
  const opener = page.getByRole("button", { name: /^Open gloss writing suggestions/ });
  await expect(opener).toBeVisible();
  const brandSvg = opener.locator("svg.brand-mark");
  const sourceMark = await readFile(path.resolve("extension/icons/brand-mark.svg"), "utf8");
  const sourcePath = sourceMark.match(/<path d="([^"]+)"/)?.[1];
  if (!sourcePath) throw new Error("Brand mark SVG has no path");
  await expect(brandSvg).toHaveAttribute("viewBox", "0 0 60.5441 87.04");
  await expect(brandSvg.locator("path")).toHaveAttribute("d", sourcePath);
  await expect(brandSvg.locator("path")).toHaveAttribute("fill", "#fffdf8");
  const markBounds = await brandSvg.evaluate((node) => {
    const glyph = node.querySelector("path");
    const pathBounds = glyph?.getBBox();
    const box = node.getBoundingClientRect();
    return pathBounds ? { width: box.width, height: box.height, glyphWidth: pathBounds.width, glyphHeight: pathBounds.height } : null;
  });
  if (!markBounds) throw new Error("Inline brand mark did not render an SVG path");
  expect(markBounds.width).toBe(16);
  expect(markBounds.height).toBe(23);
  expect(markBounds.glyphWidth).toBeGreaterThan(0);
  expect(markBounds.glyphHeight).toBeGreaterThan(0);
  await opener.evaluate((node) => (node as HTMLElement).click());
  await expect(page.getByRole("dialog", { name: "Writing suggestions" })).toBeVisible();
  await expandToFullList(page);
  await waitForPanelToSettle(page);
  await page.evaluate(() => { (window as unknown as FocusRefreshWindow).__panelFocusTestArmed = true; });

  const ai = page.getByRole("tab", { name: "AI" });
  await expect(ai).toBeVisible();
  await expect(ai).toHaveAttribute("aria-selected", "false");
  const aiPoint = await stableMouseTarget(page, ai);
  await page.mouse.click(aiPoint.x, aiPoint.y, { delay: 120 });
  expect(await page.evaluate(() => (window as unknown as FocusRefreshWindow).__panelFocusRefreshes))
    .toBeGreaterThan(0);
  await expect(ai).toHaveAttribute("aria-selected", "true");
  await waitForPanelToSettle(page);

  const close = page.getByRole("button", { name: "Close writing suggestions" });
  await expect(close).toBeVisible();
  const refreshesBeforeClose = await page.evaluate(() => (window as unknown as FocusRefreshWindow).__panelFocusRefreshes);
  const closePoint = await stableMouseTarget(page, close);
  await page.mouse.click(closePoint.x, closePoint.y, { delay: 120 });
  await expect.poll(() => page.evaluate(() => (window as unknown as FocusRefreshWindow).__closeControlClicks)).toBe(1);
  await expect(page.getByRole("dialog", { name: "Writing suggestions" })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe("focus-sensitive");
  expect(await page.evaluate(() => (window as unknown as FocusRefreshWindow).__panelFocusRefreshes))
    .toBeGreaterThan(refreshesBeforeClose);
  expectNoExternalRequests(instance);
});

quarantined("caps total Learning cards at two and keeps remote suggestions ahead of local matches", async () => {
  const localWords = ["alpha", "bravo", "charlie", "delta", "echo"];
  await startPanelHarness();
  responder = (request) => {
    if (request.path === "/api/expressions") {
      return { body: { expressions: localWords.map((text) => ({
        expression: { id: `saved-${text}`, text, meaning: `Meaning of ${text}`, ipa: null },
      })) } };
    }
    if (request.path === "/api/learning") {
      const text = textOf(request.body);
      const start = text.indexOf("typed");
      return { body: { suggestions: start < 0 ? [] : [{
        id: "remote-guidance",
        category: "expression",
        start,
        end: start + "typed".length,
        original: "typed",
        replacement: "remote guidance",
        reason: "A contextual phrase.",
        meaningChange: false,
        meaning: "A test suggestion.",
      }] } };
    }
    return undefined;
  };

  const instance = harness;
  if (!instance) throw new Error("Panel harness did not start");
  const page = instance.page;
  // The learning flow only trusts sentences fully typed in this session, so
  // every keystroke must reach the checker: keystrokes typed while the
  // content script is still in its startup disable window are dropped without
  // a trace. Type a throwaway word first and wait for its finding, which
  // proves the checker hears keystrokes, then replace it with the real text.
  const selectAll = process.platform === "darwin" ? "Meta+A" : "Control+A";
  await setInitialText(page, "#apply", "");
  await typeAtEnd(page, "#apply", "somthing ");
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBeGreaterThan(0);
  await page.locator("#apply").focus();
  await page.keyboard.press(selectAll);
  await page.keyboard.press("Backspace");
  await typeAtEnd(page, "#apply", "I typed alpha, used bravo, saw charlie and named delta.");
  await openPanel(page, "#apply");
  await selectTab(page, "Learning");

  const learningPanel = page.getByRole("tabpanel", { name: "Learning suggestions" });
  const cards = learningPanel.getByRole("listitem");
  await expect.poll(() => countRequests("/api/learning"), { timeout: 10_000 }).toBeGreaterThan(0);
  await expect.poll(() => cards.count(), { timeout: 10_000 }).toBe(2);
  await expect(learningPanel.getByText(/remote guidance/)).toBeVisible();
  await expect(learningPanel.getByText(/one of your words: alpha/)).toBeVisible();

  await typeAtEnd(page, "#apply", " echo.");
  await page.waitForTimeout(350);
  await expect(cards).toHaveCount(2);
  await expect(learningPanel.getByText(/remote guidance/)).toBeVisible();
  await expect(learningPanel.getByText(/one of your words: alpha/)).toBeVisible();

  await selectTab(page, "Checks");
  await selectTab(page, "Learning");
  await expect(cards).toHaveCount(2);
  await expect(learningPanel.getByText(/remote guidance/)).toBeVisible();
  await expect(learningPanel.getByText(/one of your words: alpha/)).toBeVisible();
  expectNoExternalRequests(instance);
});

quarantined("keeps a ready document local, opens AI on demand, preserves keyboard navigation, and captures themes", async () => {
  await startPanelHarness();
  const instance = harness;
  if (!instance) throw new Error("Panel harness did not start");
  const page = instance.page;
  const initial = Array.from({ length: 64 }, (_, index) => `The ready draft sentence ${index + 1} is already complete.`).join(" ");
  await page.evaluate((value) => {
    const field = document.createElement("textarea");
    field.id = "large-ready-document";
    field.className = "field";
    field.setAttribute("aria-label", "Large ready document");
    field.value = value;
    document.body.append(field);
  }, initial);
  const field = page.locator("#large-ready-document");
  await field.focus();
  await page.waitForTimeout(1_000);
  // Cold focus on 64 unknown ready sentences: one memory-only lookup, no model call.
  expect(countProofread(true)).toBe(1);
  expect(countProofread(false)).toBe(0);
  expect(modelRequests()).toEqual([]);

  await field.evaluate((element) => {
    if (!(element instanceof HTMLTextAreaElement)) throw new Error("Expected the large textarea");
    element.setSelectionRange(element.value.length, element.value.length);
  });
  // Hold the model reply from the start: under the shared dispatch policy the
  // trusted edit itself arms the 1500 ms pause, so opening the AI tab no
  // longer triggers the first paid call for this sentence.
  const held = deferred<ApiResponse>();
  responder = (request) => request.path === "/api/proofread" && !isMemoryOnlyProofread(request)
    && textOf(request.body) === "I goed home."
    ? held.promise
    : undefined;
  try {
    await page.keyboard.press("Enter");
    await page.keyboard.type("I goed home.");
    await expect.poll(() => detectCountFor("I goed home."), { timeout: 10_000 }).toBeGreaterThan(0);
    expect(countProofread(false)).toBe(0);
    expect(countRequests("/api/learning")).toBe(0);

    await expect.poll(() => countProofread(false), { timeout: 10_000 }).toBe(1);
    expect(await proofreadTexts()).toEqual(["I goed home."]);
    const modelCallsBeforePanel = countProofread(false);
    await openPanel(page, "#large-ready-document");
    expect(countProofread(false)).toBe(modelCallsBeforePanel);
    expect(countRequests("/api/learning")).toBe(0);
    await selectTab(page, "AI");
    await expect.poll(() => countProofread(false), { timeout: 10_000 }).toBe(1);
    const aiTab = page.getByRole("tab", { name: "AI" });
    await aiTab.focus();
    held.resolve(proofreadResult("I goed home.", "large document"));
    const aiFinding = page.getByRole("listitem").filter({ hasText: "I goed home." }).first();
    await expect(aiFinding).toBeVisible();
    // The list re-renders as AI data streams in, so the row can detach
    // between the visibility check and the measurement; poll for a box.
    let aiFindingBox = null as { x: number; y: number; width: number; height: number } | null;
    await expect.poll(async () => {
      aiFindingBox = await aiFinding.boundingBox().catch(() => null);
      return aiFindingBox !== null;
    }, { timeout: 10_000 }).toBe(true);
    if (!aiFindingBox) throw new Error("The AI finding has no viewport box");
    await page.mouse.move(aiFindingBox.x + aiFindingBox.width / 2, aiFindingBox.y + aiFindingBox.height / 2);
    await expect(page.getByRole("dialog").getByText("Correction for large document.")).toBeVisible();
    await page.waitForTimeout(120);
    const tabFocusAfterModelRender = await focusedPanelTab(page);

    await page.emulateMedia({ colorScheme: "light" });
    await page.screenshot({ path: path.join(screenshotDirectory, "panel-light.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: path.join(screenshotDirectory, "panel-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 420, height: 560 });
    await page.screenshot({ path: path.join(screenshotDirectory, "panel-small-window.png") });

    const modelCallsBeforeReopen = modelRequests().length;
    await page.getByRole("tab", { name: "AI" }).focus();
    await page.keyboard.press("Escape");
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe("large-ready-document");
    await openPanel(page, "#large-ready-document");
    await selectTab(page, "AI");
    await page.waitForTimeout(250);
    expect(modelRequests().length).toBe(modelCallsBeforeReopen);

    await page.getByRole("tab", { name: "AI" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("tab", { name: "Learning" })).toHaveAttribute("aria-selected", "true");
    await expect.poll(() => countRequests("/api/learning"), { timeout: 10_000 }).toBeGreaterThan(0);
    await expect(page.locator("gloss-writing-panel .status").filter({ hasText: "Looking for matches in changed sentences" })).toHaveCount(0);
    await expect(page.getByRole("tabpanel", { name: "Learning suggestions" }).getByText(/You used one of your words: goed/)).toBeVisible();
    await page.waitForTimeout(120);
    const learningTabFocusAfterRender = await focusedPanelTab(page);

    await page.getByRole("tab", { name: "Learning" }).focus();
    await page.keyboard.press("ArrowLeft");
    await expect(page.getByRole("tab", { name: "AI" })).toHaveAttribute("aria-selected", "true");
    await page.waitForTimeout(120);
    const arrowLeftTabFocus = await focusedPanelTab(page);

    await page.getByRole("tab", { name: "AI" }).focus();
    await page.keyboard.press("Home");
    await expect(page.getByRole("tab", { name: "Checks" })).toHaveAttribute("aria-selected", "true");
    await page.waitForTimeout(80);
    const homeTabFocus = await focusedPanelTab(page);

    await page.getByRole("tab", { name: "Checks" }).focus();
    await page.keyboard.press("End");
    await expect(page.getByRole("tab", { name: "Learning" })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("gloss-writing-panel .status").filter({ hasText: "Looking for matches in changed sentences" })).toHaveCount(0);
    await expect(page.getByRole("tabpanel", { name: "Learning suggestions" }).getByText(/You used one of your words: goed/)).toBeVisible();
    await page.waitForTimeout(120);
    const endTabFocus = await focusedPanelTab(page);
    const learningCallsAfterReturn = countRequests("/api/learning");

    await page.getByRole("tab", { name: "Learning" }).focus();
    await page.keyboard.press("Escape");
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe("large-ready-document");
    expect(countRequests("/api/learning")).toBe(learningCallsAfterReturn);

    expect(tabFocusAfterModelRender, "selected AI tab remains focused after the async model reply").toBe("ai");
    expect(learningTabFocusAfterRender, "selected Learning tab remains focused after its async response").toBe("learning");
    expect(arrowLeftTabFocus, "ArrowLeft leaves focus on AI after the controller rerender").toBe("ai");
    expect(homeTabFocus, "Home leaves focus on Checks after the controller rerender").toBe("checks");
    expect(endTabFocus, "End leaves focus on Learning after the controller rerender").toBe("learning");
    expectNoDictionaryInTextRequests(instance);
    expectNoExternalRequests(instance);
    expect(modelRequests().length).toBeLessThanOrEqual(6);
  } finally {
    held.resolve(proofreadResult("I goed home.", "large document"));
  }
});

quarantined("keeps assisted provenance when native Undo immediately follows Apply", async () => {
  await startPanelHarness();
  await expectAssistedEvidenceAfterApplyUndo(false);
});

quarantined("keeps assisted provenance after a committed Apply and native Undo", async () => {
  await startPanelHarness();
  await expectAssistedEvidenceAfterApplyUndo(true);
});

quarantined("isolates Dismiss and native Apply/Undo across two fields", async () => {
  await startPanelHarness();
  const instance = harness;
  if (!instance) throw new Error("Panel harness did not start");
  const page = instance.page;
  await setInitialText(page, "#apply", "I ");
  await setInitialText(page, "#insert", "You ");
  await typeAtEnd(page, "#apply", "goed first.");
  await expect.poll(() => detectCountFor("I goed first."), { timeout: 10_000 }).toBeGreaterThan(0);

  await openPanel(page, "#apply");
  await selectTab(page, "AI");
  await revealPanelFinding(page, "Dismiss suggestion for goed");
  await page.getByRole("button", { name: "Dismiss suggestion for goed" }).click();
  await expect(page.getByRole("dialog").getByText("Correction for writing.")).toHaveCount(0);

  await typeAtEnd(page, "#insert", "goed second.");
  await expect.poll(() => detectCountFor("You goed second."), { timeout: 10_000 }).toBeGreaterThan(0);
  await selectTab(page, "AI");
  await page.getByRole("button", { name: "Replace goed with good" }).focus();
  await expect(page.getByRole("dialog").getByText("Correction for writing.")).toBeVisible();
  const second = page.locator("#insert");
  await expect(page.getByRole("button", { name: "Replace goed with good" })).toBeVisible();
  const secondBefore = await second.inputValue();
  await page.getByRole("button", { name: "Replace goed with good" }).click();
  await expect(second).toHaveValue(secondBefore.replace("goed", "good"));
  await expect(page.getByRole("button", { name: "Replace goed with good" })).toHaveCount(0);
  await second.press(UNDO_SHORTCUT);
  await expect(second).toHaveValue(secondBefore);
  expect(await page.locator("#apply").inputValue()).toBe("I goed first.");
  expect(await second.inputValue()).toBe("You goed second.");
  expect(await proofreadTexts()).toEqual(["I goed first.", "You goed second."]);
  expectNoExternalRequests(instance);
  expect(modelRequests().length).toBeLessThanOrEqual(6);
});

quarantined("closing AI cancels its queued follow-up and a late result stays with its field", async () => {
  await startPanelHarness();
  const instance = harness;
  if (!instance) throw new Error("Panel harness did not start");
  const page = instance.page;
  const firstReply = deferred<ApiResponse>();
  responder = (request) => request.path === "/api/proofread" && !isMemoryOnlyProofread(request)
    && textOf(request.body).includes("first")
    ? firstReply.promise
    : undefined;

  await setInitialText(page, "#apply", "I ");
  await typeAtEnd(page, "#apply", "goed first. I goed second.");
  await expect.poll(() => detectCountFor("I goed second."), { timeout: 10_000 }).toBeGreaterThan(0);
  // The trusted edit dispatches both finished sentences as one automatic
  // batch at the pause; the caret sentence is no longer checked on its own
  // first with a queued follow-up behind it.
  await expect.poll(() => countProofread(false), { timeout: 10_000 }).toBe(1);
  expect(await proofreadTexts()).toEqual(["I goed first. I goed second."]);
  await openPanel(page, "#apply");
  await selectTab(page, "AI");
  await expect.poll(() => countProofread(false), { timeout: 10_000 }).toBe(1);
  await page.getByRole("button", { name: "Close writing suggestions" }).click();
  await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe("apply");

  await setInitialText(page, "#insert", "You ");
  await typeAtEnd(page, "#insert", "goed other.");
  await expect.poll(() => detectCountFor("You goed other."), { timeout: 10_000 }).toBeGreaterThan(0);
  await openPanel(page, "#insert");
  await selectTab(page, "AI");
  await expect.poll(() => proofreadTexts(), { timeout: 10_000 }).toEqual(["I goed first.", "You goed other."]);
  const secondCorrection = page.getByRole("button", { name: "Replace goed with fine" });
  await expect(secondCorrection).toBeVisible();
  await secondCorrection.focus();
  await expect(page.getByRole("dialog").getByText("Correction for the other field.")).toBeVisible();
  expect(await proofreadTexts()).toEqual(["I goed first. I goed second.", "You goed other."]);

  firstReply.resolve(proofreadResult("I goed first.", "first field"));
  await page.waitForTimeout(300);
  await secondCorrection.focus();
  await expect(page.getByRole("dialog").getByText("Correction for the other field.")).toBeVisible();
  await expect(page.getByRole("dialog").getByText("Correction for first field.")).toHaveCount(0);
  expect(await proofreadTexts()).toEqual(["I goed first. I goed second.", "You goed other."]);
  expectNoExternalRequests(instance);
  expect(modelRequests().length).toBeLessThanOrEqual(6);
});

quarantined("shows the packaged suggestion card inside a local iframe", async () => {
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
    }, { timeout: 10_000 }).toBe(true);
    const underline = await firstUnderlineBox(cdp);
    await page.mouse.move(underline.x + underline.width / 2, underline.y + underline.height / 2);
    await expect.poll(() => iframeSuggestionCardIsOpen(cdp), { timeout: 8_000 }).toBe(true);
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
  const enabled = await instance.worker.evaluate(async () => {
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
  expect(enabled).toMatchObject({ ok: true, highlight: { on: true } });
  const layer = page.locator("gloss-marks .layer");
  await expect.poll(() => layer.locator(".box").count(), { timeout: 10_000 }).toBeGreaterThan(0);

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
  await expect.poll(() => layer.locator(".box").count(), { timeout: 5_000 }).toBeGreaterThan(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => layer.locator(".box").count(), { timeout: 5_000 }).toBeGreaterThan(0);
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, "G-highlight-on-phone.png") });
  expectNoExternalRequests(instance);
});

quarantined("keeps local checks working after more than twenty fields are visited", async () => {
  const fields = Array.from({ length: 28 }, (_item, index) => `<textarea id="field-${index}">I goed home.</textarea>`).join("");
  const instance = await startPanelHarness("diagnostic", `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>textarea{display:block;width:420px;height:48px;margin:8px}</style></head><body>${fields}</body></html>`);
  harness = instance;
  const page = instance.page;
  for (let index = 0; index < 28; index += 1) await page.locator(`#field-${index}`).focus();
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 10_000 }).toBeGreaterThan(0);
  await openPanel(page, "#field-27");
  await expect(page.getByRole("dialog", { name: "Writing suggestions" }).getByRole("listitem").first()).toBeVisible();
  expectNoExternalRequests(instance);
  expect(instance.apiRequests.filter((request) => MODEL_PATHS.has(request.path))).toEqual([]);
});

quarantined("shows local checks and one plain message for server authentication and limit failures", async () => {
  const fixture = `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><textarea id="compose">I goed home.</textarea></body></html>`;
  const opened: Harness[] = [];
  const closedHarnesses = new Set<Harness>();
  for (const failure of [
    { status: 401, code: "unauthorized", expected: "Open gloss in this browser to sign in and use AI checks." },
    { status: 429, code: "rate_limited", expected: "Check the gloss server address and connection in extension settings." },
  ]) {
    const instance = await startPanelHarness("diagnostic", fixture);
    harness = instance;
    const close = instance.close.bind(instance);
    instance.close = async () => { closedHarnesses.add(instance); await close(); };
    opened.push(instance);
    try {
      responder = (request) => request.path === "/api/me"
        ? { status: failure.status, body: { error: { code: failure.code, message: "RAW PROVIDER DETAIL" } } }
        : undefined;
      const page = instance.page;
      await page.locator("#compose").focus();
      await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 10_000 }).toBeGreaterThan(0);
      await openPanel(page, "#compose");
      await page.getByRole("tab", { name: "AI" }).click();
      await expect(page.getByRole("dialog", { name: "Writing suggestions" })).toContainText(failure.expected);
      expect(await page.locator("body").innerText()).not.toContain("RAW PROVIDER DETAIL");
      expectNoExternalRequests(instance);
      expect(instance.apiRequests.filter((request) => request.path === "/api/proofread")).toEqual([]);
    } finally {
      await instance.close();
      harness = null;
    }
  }
  // Every iteration closes its own harness in `finally`; none waits for afterEach.
  expect(opened.length).toBe(2);
  expect(opened.filter((instance) => !closedHarnesses.has(instance))).toEqual([]);
});

quarantined("keeps local checks available after the detection request times out", async () => {
  const instance = await startPanelHarness("diagnostic", `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><textarea id="compose"></textarea></body></html>`);
  harness = instance;
  const page = instance.page;
  const field = page.locator("#compose");
  await openPanel(page, "#compose");
  responder = (request) => request.path === "/api/detect" ? new Promise<ApiResponse>(() => {}) : undefined;
  await field.focus();
  await page.keyboard.type("I goed home.");
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 10_000 }).toBeGreaterThan(0);
  await page.getByRole("tab", { name: "AI" }).click();
  await expect.poll(() => instance.apiRequests.filter((request) => request.path === "/api/detect").length,
    { timeout: 10_000 }).toBeGreaterThan(0);
  await expect(page.getByRole("dialog", { name: "Writing suggestions" })).toContainText("Checking changed sentences…");
  // Wait beyond the production API client's 45-second deadline so this checks
  // the timeout result, not the empty state shown while the request is pending.
  await page.waitForTimeout(46_000);
  await expect(page.getByRole("dialog", { name: "Writing suggestions" }))
    .toContainText("AI flags appear only for sentences changed by typing in this session.", { timeout: 5_000 });
  await expect(field).toHaveValue("I goed home.");
  await expect(page.locator("gloss-ui .gs-line")).toHaveCount(1);
  expect(await page.locator("body").innerText()).not.toContain("RAW PROVIDER DETAIL");
  expectNoExternalRequests(instance);
  // The trusted edit dispatched the paid check on its own at the shared
  // pause long before the detection timeout; only the detect pass timed out.
  expect(instance.apiRequests.filter((request) => request.path === "/api/proofread"
    && !isMemoryOnlyProofread(request)).map((request) => textOf(request.body))).toEqual(["I goed home."]);
  expect(instance.apiRequests.filter(isMemoryOnlyProofread)).toEqual([]);
});

quarantined("shows one plain message when the packaged local checker cannot load", async () => {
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
      .toContainText("Device-local checks are unavailable right now.", { timeout: 10_000 });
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

quarantined("opens the packaged closed-shadow panel without test hooks", async () => {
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
    // A badge click opens the compact window; expand it to the full list with
    // a real mouse click at the accessible position (closed shadows rule out
    // Playwright locators here).
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if ((await snapshot()).some((node) => node.role?.value === "tab")) break;
      const more = await findAx("button", (name) => name === "Show more");
      if (more?.backendDOMNodeId) {
        try {
          const box = await cdp.send("DOM.getBoxModel", { backendNodeId: more.backendDOMNodeId }) as {
            model: { content: number[] };
          };
          const quad = box.model.content;
          const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
          const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
          await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
        } catch { /* A re-render detached the node; retry. */ }
      }
      await page.waitForTimeout(400);
    }
    const nodes = await snapshot();
    const tabNames = nodes.filter((node) => node.role?.value === "tab").map((node) => node.name?.value ?? "");
    // Tab names now carry open-item counts ("Checks 2 items"); the tabs
    // themselves are unchanged.
    for (const tab of ["Checks", "AI", "Learning"]) {
      expect(tabNames.some((name) => name === tab || name.startsWith(`${tab} `)),
        `the full list keeps a ${tab} tab`).toBe(true);
    }
    await page.screenshot({ path: path.join(screenshotDirectory, "panel-production-closed-root.png") });
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  expect(countProofread(true)).toBe(1);
  expect(countProofread(false)).toBe(0);
  expect(countRequests("/api/detect")).toBe(0);
  expect(countRequests("/api/learning")).toBe(0);
  expect(countRequests("/api/expressions/writing")).toBe(0);
  expectNoExternalRequests(instance);
});

quarantined("captures the compact card and panel in both themes and at desktop and phone widths", async () => {
  const instance = await startPanelHarness("production", undefined, undefined, {
    viewport: { width: 1440, height: 960 },
  });
  harness = instance;
  const page = instance.page;
  await page.addStyleTag({ content: "#apply:focus { outline: none !important; }" });
  responder = (request) => {
    if (request.path !== "/api/learning") return undefined;
    const text = textOf(request.body);
    const start = text.indexOf("goed");
    return { body: { suggestions: start < 0 ? [] : [{
      id: "c-learning-rewrite",
      category: "expression",
      start,
      end: start + 4,
      original: "goed",
      replacement: "went home",
      reason: "A contextual phrase.",
      meaningChange: false,
      meaning: "A fixture suggestion.",
    }] } };
  };
  const field = page.locator("#apply");
  await field.focus();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("I'm writing somthing _ wrd wrongly wrtten w mstakes. I goed home.");
  await expect.poll(() => detectCountFor("I goed home."), { timeout: 10_000 }).toBeGreaterThan(0);

  const cdp = await instance.context.newCDPSession(page);
  try {
    await openPanelWithMouse(page, "#apply");
    await expect.poll(async () => (await axBoxesByAttribute(cdp, "listitem", "data-kind", "spelling")).length)
      .toBe(4);
    await page.keyboard.press("Escape");
    await expectAx(cdp, "dialog", (name) => name === "Writing suggestions", false);

    for (const viewport of [
      { label: "desktop", width: 1440, height: 960 },
      { label: "phone", width: 390, height: 844 },
    ]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.waitForTimeout(80);

        const underline = await firstUnderlineBox(cdp);
        await page.mouse.move(underline.x + underline.width / 2, underline.y + underline.height / 2);
        await expectAx(cdp, "dialog", (name) => name === "Writing suggestion");
        await expectAx(cdp, "StaticText", (name) => name.includes("Did you mean"), false);
        await expectAx(cdp, "StaticText", (name) => name === "Spelling", false);
        await expectAx(cdp, "button", (name) => name === "Replace somthing with something");
        await expectAx(cdp, "button", (name) => name === "Add somthing to dictionary");
        await expectAx(cdp, "button", (name) => name === "Dismiss suggestion for somthing");
        await page.mouse.move(viewport.width - 4, viewport.height - 4);
        await captureC(page, `card-${viewport.label}-${theme}-rest`);
        await moveMouseToAx(page, cdp, "button", (name) => name === "Replace somthing with something");
        await page.waitForTimeout(40);
        await captureC(page, `card-${viewport.label}-${theme}-hover`);
        await page.keyboard.press("Escape");
        await expectAx(cdp, "dialog", (name) => name === "Writing suggestion", false);

        await openPanelWithMouse(page, "#apply");
        await expectAx(cdp, "dialog", (name) => name === "Writing suggestions");
        let spellingRows = await axBoxesByAttribute(cdp, "listitem", "data-kind", "spelling");
        expect(spellingRows).toHaveLength(4);
        // Once AI sentence analysis has run (it runs in the first loop pass
        // on the AI tab), the local grammar row for "goed" stays suppressed
        // where it overlaps the AI error hunks, so its reason line is only
        // expected before that.
        if (countProofread(false) === 0) {
          await expectAx(cdp, "StaticText", (name) => name.startsWith("Use the irregular form"));
        } else {
          await expectAx(cdp, "StaticText", (name) => name.startsWith("Use the irregular form"), false);
        }
        await page.waitForTimeout(300);
        spellingRows = await axBoxesByAttribute(cdp, "listitem", "data-kind", "spelling");
        expect(spellingRows).toHaveLength(4);
        const top = Math.min(...spellingRows.map((box) => box.y));
        const bottom = Math.max(...spellingRows.map((box) => box.y + box.height));
        expect(bottom - top, `${viewport.label} spelling rows should stay within 200 px`).toBeLessThanOrEqual(200);
        await page.mouse.move(viewport.width - 4, viewport.height - 4);
        await expectAx(cdp, "button", (name) => name === "Add somthing to dictionary", false);
        await expectAx(cdp, "button", (name) => name === "Replace somthing with soothing", false);
        await captureC(page, `panel-${viewport.label}-${theme}-rest`);
        const currentRows = await axBoxesByAttribute(cdp, "listitem", "data-kind", "spelling");
        expect(currentRows).toHaveLength(4);
        await moveMouseToAx(page, cdp, "button", (name) => name === "Replace somthing with something");
        await expectAx(cdp, "button", (name) => name === "Add somthing to dictionary");
        await expectAx(cdp, "button", (name) => name === "Replace somthing with soothing");
        await page.waitForTimeout(40);
        await captureC(page, `panel-${viewport.label}-${theme}-hover`);

        await clickPanelTabByMouse(page, cdp, "AI");
        await expect.poll(() => countProofread(false), { timeout: 10_000 }).toBeGreaterThan(0);
        await expectAx(cdp, "button", (name) => name === "Replace goed with good");
        await page.mouse.move(viewport.width - 4, viewport.height - 4);
        await expectAx(cdp, "button", (name) => name === "Dismiss suggestion for goed", false);
        await captureC(page, `panel-ai-${viewport.label}-${theme}-rest`);
        await moveMouseToAx(page, cdp, "button", (name) => name === "Replace goed with good");
        await expectAx(cdp, "button", (name) => name === "Dismiss suggestion for goed");
        await page.waitForTimeout(40);
        await captureC(page, `panel-ai-${viewport.label}-${theme}-hover`);

        await clickPanelTabByMouse(page, cdp, "Learning");
        await expect.poll(() => countRequests("/api/learning"), { timeout: 10_000 }).toBeGreaterThan(0);
        await expectAx(cdp, "StaticText", (name) => name === "went home");
        await page.mouse.move(viewport.width - 4, viewport.height - 4);
        await captureC(page, `panel-learning-${viewport.label}-${theme}-rest`);
        const [learningBox] = await axBoxesByAttribute(cdp, "listitem", "data-id", "c-learning-rewrite");
        expect(learningBox).toBeDefined();
        await page.mouse.move(learningBox.x + learningBox.width / 2, learningBox.y + learningBox.height / 2);
        await captureC(page, `panel-learning-${viewport.label}-${theme}-hover`);

        await clickPanelTabByMouse(page, cdp, "Checks");
        await expectAx(cdp, "button", (name) => name === "Fix all 4 spelling suggestions");
        await mouseClickAx(page, cdp, "button", (name) => name === "Fix all 4 spelling suggestions");
        await expect(field).toHaveValue("I'm writing something _ word wrongly written w mistakes. I goed home.");
        await expectAx(cdp, "button", (name) => name === "Undo Fix all");
        await expect.poll(async () => (await axBoxesByAttribute(cdp, "listitem", "data-kind", "spelling")).length)
          .toBe(0);
        await page.mouse.move(viewport.width - 4, viewport.height - 4);
        await captureC(page, `panel-${viewport.label}-${theme}-fix-all-undo`);
        await mouseClickAx(page, cdp, "button", (name) => name === "Undo Fix all");
        await expect(field).toHaveValue("I'm writing somthing _ wrd wrongly wrtten w mstakes. I goed home.");
        await expect.poll(async () => (await axBoxesByAttribute(cdp, "listitem", "data-kind", "spelling")).length)
          .toBe(4);
        await focusAx(cdp, "button", (name) => name === "Close writing suggestions");
        await page.keyboard.press("Escape");
        await expectAx(cdp, "dialog", (name) => name === "Writing suggestions", false);
      }
    }
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  expectNoExternalRequests(instance);
});

quarantined("reveals the active Checks row after a real touch tap", async () => {
  const instance = await startPanelHarness("production", undefined, undefined, {
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  harness = instance;
  const page = instance.page;
  await page.emulateMedia({ colorScheme: "light" });
  await setInitialText(page, "#apply", "somthing wrd wrtten mstakes");
  const cdp = await instance.context.newCDPSession(page);
  try {
    await openPanelWithMouse(page, "#apply");
    await expectAx(cdp, "dialog", (name) => name === "Writing suggestions");
    await expect.poll(async () => (await axBoxesByAttribute(cdp, "listitem", "data-kind", "spelling")).length)
      .toBe(4);
    const spellingRows = await axBoxesByAttribute(cdp, "listitem", "data-kind", "spelling");
    expect(spellingRows).toHaveLength(4);
    const first = spellingRows[0];
    await page.touchscreen.tap(first.x + 4, first.y + first.height / 2);
    await expectAx(cdp, "button", (name) => name === "Add somthing to dictionary");
    await expectAx(cdp, "button", (name) => name === "Dismiss suggestion for somthing");
    await expectAx(cdp, "button", (name) => name === "Replace somthing with soothing");
    await page.mouse.move(386, 840);
    await captureC(page, "panel-phone-light-tapped");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  expectNoExternalRequests(instance);
});

quarantined("uses keyboard and pointer controls for suggestions and Fix all undo", async () => {
  const instance = await startPanelHarness("diagnostic", undefined, undefined, { viewport: { width: 1440, height: 960 } });
  harness = instance;
  const page = instance.page;
  const field = page.locator("#apply");
  await setInitialText(page, "#apply", "");
  await typeAtEnd(page, "#apply", "somthing wrd wrtten mstakes");

  const cdp = await instance.context.newCDPSession(page);
  try {
    await openPanelWithMouse(page, "#apply");
    await expect.poll(async () => (await accessibilityNodes(cdp)).filter((node) => node.role?.value === "listitem").length)
      .toBe(4);
    await page.keyboard.press("Escape");

    await openCardAtText(page, "#apply", "somthing");
    await expectAx(cdp, "button", (name) => name === "Replace somthing with something");
    await expectFocusedAx(cdp, "button", (name) => name === "Replace somthing with something");
    // Escape now closes the panel even with focus in the field, so the panel
    // is already closed here and the badge stays visible while the card is
    // open (the new compact-window behavior).
    await expect(page.locator("gloss-writing-panel .widget")).toBeVisible();
    await page.keyboard.press("Tab");
    await expectFocusedAx(cdp, "button", (name) => name === "Add somthing to dictionary");
    await page.keyboard.press("Space");
    await expect.poll(async () => instance.worker.evaluate(async () => {
      const api = (globalThis as typeof globalThis & { chrome: { storage: { local: { get(key: string): Promise<Record<string, unknown>> } } } }).chrome;
      return (await api.storage.local.get("dictionaryWords")).dictionaryWords;
    })).toEqual(["somthing"]);

    await page.keyboard.press("Escape");
    await expectAx(cdp, "dialog", (name) => name === "Writing suggestion", false);
    await expect(page.locator("gloss-writing-panel .widget")).toBeVisible();
    await openCardAtText(page, "#apply", "wrd");
    const wrdCandidates = (await accessibilityNodes(cdp))
      .filter((node) => node.role?.value === "button")
      .map((node) => node.name?.value ?? "")
      .filter((name) => name.startsWith("Replace wrd with "));
    const alternative = wrdCandidates.find((name) => name !== "Replace wrd with word");
    expect(alternative, "the spelling row offers an alternate candidate").toBeDefined();
    if (!alternative) throw new Error("No alternate spelling candidate was exposed");
    const alternateWord = alternative.slice("Replace wrd with ".length);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expectFocusedAx(cdp, "button", (name) => name === alternative);
    await page.keyboard.press("Enter");
    await expect(field).toHaveValue(`somthing ${alternateWord} wrtten mstakes`);
    await page.waitForTimeout(400);

    await openCardAtText(page, "#apply", "wrtten");
    await expectAx(cdp, "dialog", (name) => name === "Writing suggestion");
    await page.keyboard.press("Space");
    await expect(field).toHaveValue(`somthing ${alternateWord} written mstakes`);
    await page.waitForTimeout(400);

    await openCardAtText(page, "#apply", "mstakes");
    await page.getByRole("button", { name: "Dismiss suggestion for mstakes" }).click();
    await expectAx(cdp, "dialog", (name) => name === "Writing suggestion", false);
    await expect(field).toHaveValue(`somthing ${alternateWord} written mstakes`);

    const fixAllField = page.locator("#insert");
    await setInitialText(page, "#insert", "");
    await typeAtEnd(page, "#insert", "wrd wrtten mstakes");
    await openPanelWithMouse(page, "#insert");
    await expect.poll(async () => (await accessibilityNodes(cdp)).filter((node) => node.role?.value === "listitem").length)
      .toBe(3);
    await expectAx(cdp, "button", (name) => name === "Fix all 3 spelling suggestions");
    await page.getByRole("button", { name: "Fix all 3 spelling suggestions" }).click();
    await expect(fixAllField).toHaveValue("word written mistakes");
    await expectAx(cdp, "button", (name) => name === "Fix all 3 spelling suggestions", false);
    await expectAx(cdp, "button", (name) => name === "Undo Fix all");
    await expect(page.getByRole("button", { name: "Undo Fix all" })).toBeVisible();
    await page.getByRole("button", { name: "Undo Fix all" }).click();
    await expect(fixAllField).toHaveValue("wrd wrtten mstakes");
    await expect.poll(async () => (await accessibilityNodes(cdp)).filter((node) => node.role?.value === "listitem").length)
      .toBe(3);

    await page.getByRole("button", { name: "Fix all 3 spelling suggestions" }).press("Enter");
    await expect(fixAllField).toHaveValue("word written mistakes");
    await page.getByRole("button", { name: "Undo Fix all" }).press("Space");
    await expect(fixAllField).toHaveValue("wrd wrtten mstakes");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  expectNoExternalRequests(instance);
});

quarantined("dismisses advice without a replacement from the keyboard", async () => {
  const profile = await mkdtemp(path.join(tmpdir(), "gloss-advice-keyboard-profile-"));
  let context: BrowserContext | null = null;
  try {
    context = await chromium.launchPersistentContext(profile, {
      channel: "chromium",
      headless: true,
      viewport: { width: 1440, height: 960 },
    });
    const page = await context.newPage();
    await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}textarea{box-sizing:border-box;width:260px;height:88px;margin:24px;padding:9px 12px;font:16px/24px monospace}</style><textarea id="advice-field" aria-label="Advice fixture"></textarea>`);
    await page.addScriptTag({ path: path.join(diagnosticPackage, "content/ui.js") });
    await page.addScriptTag({ path: path.join(diagnosticPackage, "content/panel.js") });
    await page.evaluate(() => {
      const panel = (globalThis as typeof globalThis & {
        glossPanel: { setEnabled(value: boolean): void; setField(field: Element): void };
      }).glossPanel;
      const field = document.querySelector("#advice-field");
      if (!field) throw new Error("Advice fixture field was not created");
      panel.setEnabled(true);
      panel.setField(field);
    });
    const adviceOpener = page.getByRole("button", { name: /^Open gloss writing suggestions/ });
    await expect(adviceOpener).toBeVisible();
    await adviceOpener.evaluate((node) => (node as HTMLElement).click());
    await page.mouse.move(1, 1);

    const fixtureModel = {
      tab: "checks",
      counts: { checks: 2, ai: 0, learning: 0 },
      suggestions: [
        { id: "advice-no-replacement", source: "ai", category: "style", original: "awkward wording", reason: "Review this wording." },
        { id: "advice-no-replacement-second", source: "ai", category: "style", original: "a long phrase", reason: "Try a shorter sentence." },
      ],
      flags: [],
      status: "",
      statusAction: "",
      empty: "",
      canUndo: false,
      undoFixAll: null,
      applying: false,
    };
    await page.evaluate((model) => {
      const panel = (globalThis as typeof globalThis & {
        glossPanel: { render(model: unknown, handlers: { onDismiss(id: string): void }): void };
      }).glossPanel;
      panel.render(model, {
        onDismiss: (id) => document.documentElement.setAttribute("data-gloss-dismissed", id),
      });
    }, fixtureModel);
    // The fixture opens the compact window first; expand to the full list.
    await expandToFullList(page);

    const firstRow = page.getByRole("listitem").filter({ hasText: "Review this wording." });
    const secondRow = page.getByRole("listitem").filter({ hasText: "Try a shorter sentence." });
    const firstDismiss = firstRow.locator('button[data-focus="dismiss"]');
    const secondDismiss = secondRow.locator('button[data-focus="dismiss"]');
    await expect(firstRow).toBeVisible();
    await expect(firstDismiss).toBeHidden();

    expect(await tabTo(page, firstRow)).toBeGreaterThan(0);
    await expect(firstRow).toBeFocused();
    await expect(firstDismiss).toBeVisible();
    const focusStyle = await firstRow.evaluate((row) => ({
      visible: row.matches(":focus-visible"),
      outlineStyle: getComputedStyle(row).outlineStyle,
      outlineWidth: getComputedStyle(row).outlineWidth,
    }));
    expect(focusStyle).toEqual({ visible: true, outlineStyle: "solid", outlineWidth: "2px" });

    expect(await tabTo(page, firstDismiss)).toBeGreaterThan(0);
    await expect(firstDismiss).toBeFocused();
    await expect(firstDismiss).toHaveAttribute("aria-label", "Dismiss suggestion for awkward wording");
    await expect(firstDismiss).toHaveAttribute("title", "Dismiss");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.locator("html").getAttribute("data-gloss-dismissed"))
      .toBe("advice-no-replacement");

    expect(await tabTo(page, secondRow)).toBeGreaterThan(0);
    await expect(secondRow).toBeFocused();
    expect(await tabTo(page, secondDismiss)).toBeGreaterThan(0);
    await expect(secondDismiss).toBeFocused();
    await page.keyboard.press("Space");
    await expect.poll(() => page.locator("html").getAttribute("data-gloss-dismissed"))
      .toBe("advice-no-replacement-second");

    await page.keyboard.press("Shift+Tab");
    await expect(secondRow).toBeFocused();
    await expect(secondDismiss).toBeVisible();
    await page.screenshot({ path: path.join(cScreenshotDirectory, "C-rework2-advice-focus-desktop-light.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await tabTo(page, secondRow);
    await expect(secondRow).toBeFocused();
    await expect(secondDismiss).toBeVisible();
    await page.screenshot({ path: path.join(cScreenshotDirectory, "C-rework2-advice-focus-desktop-dark.png") });
    await page.setViewportSize({ width: 390, height: 780 });
    await page.emulateMedia({ colorScheme: "light" });
    await tabTo(page, secondRow);
    await expect(secondRow).toBeFocused();
    await expect(secondDismiss).toBeVisible();
    await page.screenshot({ path: path.join(cScreenshotDirectory, "C-rework2-advice-focus-phone-light.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await tabTo(page, secondRow);
    await expect(secondRow).toBeFocused();
    await expect(secondDismiss).toBeVisible();
    await page.screenshot({ path: path.join(cScreenshotDirectory, "C-rework2-advice-focus-phone-dark.png") });
  } finally {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
  }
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

function expectWordNearIframeEdge(underline: ViewBox, area: ViewBox, edge: CardEdge, label: string): void {
  const near = 40;
  if (edge === "top") {
    expect.soft(underline.y - area.y, `${label}: the word should sit near the frame top`).toBeLessThan(near);
  } else if (edge === "bottom") {
    expect.soft(area.y + area.height - (underline.y + underline.height), `${label}: the word should sit near the frame bottom`).toBeLessThan(near);
  } else if (edge === "left") {
    expect.soft(underline.x - area.x, `${label}: the word should sit near the frame left`).toBeLessThan(near);
  } else {
    expect.soft(area.x + area.width - (underline.x + underline.width), `${label}: the word should sit near the frame right`).toBeLessThan(near);
  }
}

async function checkIframeCardAtEdge(edge: CardEdge, width: number): Promise<void> {
  const instance = await startPanelHarness("production", iframeCardOuterHtml(), undefined, {
    viewport: { width, height: width === 375 ? 844 : 800 },
    fixturePages: { "/iframe.html": iframeCardInnerHtml(edge) },
  });
  harness = instance;
  const cdp = await instance.context.newCDPSession(instance.page);
  const label = `${edge} edge at ${width}px`;
  try {
    await openSuggestionCardInIframe(instance, cdp);
    const area = await iframeVisibleArea(instance.page);
    expect.soft(area.width, `${label}: iframe content width`).toBe(width === 375 ? 327 : 680);
    expectWordNearIframeEdge(await firstUnderlineBox(cdp), area, edge, label);
    expectCardInsideIframe(await stableIframeSuggestionCardBox(cdp), area, label);
    await captureKScreenshot(instance.page, `K-frame-${width}-${edge}-edge.png`);
  } finally {
    await cdp.detach().catch(() => undefined);
    await instance.close();
    harness = null;
  }
}

async function checkIframeCardAfterNarrowing(edge: CardEdge): Promise<void> {
  const instance = await startPanelHarness("production", iframeCardOuterHtml(), undefined, {
    viewport: { width: 1280, height: 800 },
    fixturePages: { "/iframe.html": iframeCardInnerHtml(edge) },
  });
  harness = instance;
  const cdp = await instance.context.newCDPSession(instance.page);
  const label = `${edge} edge when the viewport narrows from 1280px to 375px`;
  try {
    await openSuggestionCardInIframe(instance, cdp);
    const desktopArea = await iframeVisibleArea(instance.page);
    expect.soft(desktopArea.width, `${label}: desktop iframe content width`).toBe(680);
    expectCardInsideIframe(await stableIframeSuggestionCardBox(cdp), desktopArea, `${label} before narrowing`);
    await instance.page.setViewportSize({ width: 375, height: 844 });
    await expect.poll(async () => (await iframeVisibleArea(instance.page)).width, { timeout: 5_000 }).toBe(327);
    const phoneArea = await iframeVisibleArea(instance.page);
    // The card stays open on purpose: the regression is a resize with the
    // same suggestion still shown, not a fresh placement after the resize.
    expectCardInsideIframe(await stableIframeSuggestionCardBox(cdp), phoneArea, label);
    await captureKScreenshot(instance.page, `K-frame-resize-1280-to-375-${edge}-edge.png`);
  } finally {
    await cdp.detach().catch(() => undefined);
    await instance.close();
    harness = null;
  }
}

async function checkIframeCardAfterFrameHeightChange(width: number): Promise<void> {
  const instance = await startPanelHarness("production", iframeCardOuterHtml(), undefined, {
    viewport: { width, height: width === 375 ? 844 : 800 },
    fixturePages: { "/iframe.html": iframeCardInnerHtml("bottom") },
  });
  harness = instance;
  const cdp = await instance.context.newCDPSession(instance.page);
  const label = `bottom word when the iframe shrinks from 320px to 120px at ${width}px`;
  try {
    await openSuggestionCardInIframe(instance, cdp);
    const beforeArea = await iframeVisibleArea(instance.page);
    expect.soft(beforeArea.height, `${label}: iframe content height before shrinking`).toBe(320);
    expectWordNearIframeEdge(await firstUnderlineBox(cdp), beforeArea, "bottom", `${label} before shrinking`);
    expectCardInsideIframe(await stableIframeSuggestionCardBox(cdp), beforeArea, `${label} before shrinking`);
    await instance.page.locator("#writing-frame").evaluate((element) => {
      (element as HTMLIFrameElement).style.height = "120px";
    });
    await expect.poll(async () => (await iframeVisibleArea(instance.page)).height, { timeout: 5_000 }).toBe(120);
    const afterArea = await iframeVisibleArea(instance.page);
    expect.soft(afterArea.width, `${label}: iframe content width should not change`).toBe(width === 375 ? 327 : 680);
    // The overlay geometry follows the frame resize asynchronously; wait for
    // a fresh in-frame measurement instead of asserting on a stale box.
    await expect.poll(async () => {
      try {
        const box = await firstUnderlineBox(cdp);
        return box.y >= afterArea.y && box.y + box.height <= afterArea.y + afterArea.height;
      } catch {
        return false;
      }
    }, { timeout: 10_000 }).toBe(true);
    const underline = await firstUnderlineBox(cdp);
    expect.soft(underline.y, `${label}: the word should stay below the frame's top edge`).toBeGreaterThanOrEqual(afterArea.y);
    expect.soft(underline.y + underline.height, `${label}: the word should stay above the frame's bottom edge`)
      .toBeLessThanOrEqual(afterArea.y + afterArea.height);
    expectWordNearIframeEdge(underline, afterArea, "bottom", label);
    // The same card stays open across the height change, so its old position
    // must be recomputed against the shorter frame content box.
    expectCardInsideIframe(await stableIframeSuggestionCardBox(cdp), afterArea, label);
    await captureKScreenshot(instance.page, `K-frame-height-shrink-${width}-bottom.png`);
  } finally {
    await cdp.detach().catch(() => undefined);
    await instance.close();
    harness = null;
  }
}

quarantined("keeps the packaged suggestion card inside a local iframe at every edge, width and resize", async () => {
  const scenarios: Array<[string, () => Promise<void>]> = [];
  for (const width of [375, 1280]) {
    for (const edge of CARD_EDGES) scenarios.push([`${edge} edge at ${width}px`, () => checkIframeCardAtEdge(edge, width)]);
  }
  for (const edge of CARD_EDGES) scenarios.push([`${edge} edge after narrowing to 375px`, () => checkIframeCardAfterNarrowing(edge)]);
  for (const width of [375, 1280]) {
    scenarios.push([`bottom word after iframe height change at ${width}px`, () => checkIframeCardAfterFrameHeightChange(width)]);
  }
  for (const [label, run] of scenarios) {
    try {
      await run();
    } catch (error) {
      expect.soft(false, `${label}: ${error instanceof Error ? error.message : String(error)}`).toBe(true);
    }
  }
});

quarantined("keeps an oversized suggestion card scrollable inside a short iframe", async () => {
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
    expectCardInsideIframe(card, area, "short iframe viewport");
    const style = await iframeSuggestionCardInlineStyle(cdp);
    expect.soft(style, "the oversized card should remain scrollable within the frame").toContain("max-height: 32px");
    expect.soft(style, "the oversized card should remain scrollable within the frame").toContain("overflow-y: auto");
    expect.soft(card?.x, "the fallback card should align with the frame's left margin").toBeCloseTo(area.x + 8, 1);
    expect.soft(card?.y, "the fallback card should align with the frame's top margin").toBeCloseTo(area.y + 8, 1);
    await captureKScreenshot(instance.page, "K-frame-375-short-height-scroll.png");
  } finally {
    await cdp.detach().catch(() => undefined);
    await instance.close();
    harness = null;
  }
});

const GRAMMAR_PAGE = (fieldWidth: number) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;padding:24px;font:16px Arial}textarea{display:block;box-sizing:border-box;width:${fieldWidth}px;max-width:100%;height:120px;padding:8px;font:16px/24px Arial}</style></head><body><textarea id="grammar" aria-label="Writing field"></textarea></body></html>`;

async function captureQ(page: Page, name: string): Promise<void> {
  const directory = process.env.GLOSS_Q_SCREENSHOT_DIR?.trim();
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: path.join(directory, name) });
}

async function captureE(page: Page, name: string): Promise<void> {
  const directory = process.env.GLOSS_WAVE26_E_SHOTS_DIR?.trim();
  if (!directory) return;
  const resolved = path.resolve(directory);
  await mkdir(resolved, { recursive: true });
  await page.screenshot({ path: path.join(resolved, name), fullPage: false, animations: "disabled" });
}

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

async function openGrammarPanel(instance: Harness): Promise<void> {
  const page = instance.page;
  await setInitialText(page, "#grammar", "");
  await typeAtEnd(page, "#grammar", "She go to school every day.");
  await openPanelWithMouse(page, "#grammar");
  await expect(page.getByRole("dialog", { name: "Writing suggestions" })).toBeVisible();
  const row = page.locator("gloss-writing-panel .list .sl[data-kind='grammar']").first();
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.hover();
}

quarantined("shows one plain Learning message when the daily check allowance is used up", async () => {
  const instance = await startPanelHarness("diagnostic", GRAMMAR_PAGE(700), undefined, {
    viewport: { width: 1280, height: 800 },
  });
  harness = instance;
  responder = (request) => request.path === "/api/learning"
    ? { status: 429, body: { error: { code: "quota_exceeded", message: "RAW SERVER DETAIL" } } }
    : undefined;
  const page = instance.page;
  await setInitialText(page, "#grammar", "");
  await typeAtEnd(page, "#grammar", "I like to keep my notes in one place.");
  await openPanelWithMouse(page, "#grammar");
  const dialog = page.getByRole("dialog", { name: "Writing suggestions" });
  await page.getByRole("tab", { name: "Learning" }).click();
  const line = dialog.locator(".status");
  await expect(line).toHaveText("Today's AI checks are used up; open gloss to review your account.");
  await expect(line).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: "Open gloss" })).toBeVisible();
  await expect(dialog).not.toContainText("check its address");
  await expect(dialog).not.toContainText("RAW SERVER DETAIL");
  await captureE(page, "E-learning-quota-desktop.png");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(line).toHaveText("Today's AI checks are used up; open gloss to review your account.");
  await captureE(page, "E-learning-quota-phone.png");
  expectNoExternalRequests(instance);
});

quarantined("keeps the Learning quota message across tab switches and panel reopen", async () => {
  const instance = await startPanelHarness("diagnostic", GRAMMAR_PAGE(700), undefined, {
    viewport: { width: 1280, height: 800 },
  });
  harness = instance;
  responder = (request) => request.path === "/api/learning"
    ? { status: 429, body: { error: { code: "quota_exceeded", message: "RAW SERVER DETAIL" } } }
    : undefined;
  const page = instance.page;
  const quota = "Today's AI checks are used up; open gloss to review your account.";
  await setInitialText(page, "#grammar", "");
  await typeAtEnd(page, "#grammar", "I like to keep my notes in one place.");
  await openPanelWithMouse(page, "#grammar");
  const dialog = page.getByRole("dialog", { name: "Writing suggestions" });
  await page.getByRole("tab", { name: "Learning" }).click();
  const line = dialog.locator(".status");
  await expect(line).toHaveText(quota);
  await expect(line).toHaveCount(1);
  const learningCalls = countRequests("/api/learning");

  await page.getByRole("tab", { name: "Checks" }).click();
  await page.getByRole("tab", { name: "Learning" }).click();
  await expect(line).toHaveText(quota);
  await expect(line).toHaveCount(1);
  await expect(dialog).not.toContainText("check its address");
  await expect(dialog).not.toContainText("RAW SERVER DETAIL");
  await expect(dialog.getByRole("button", { name: "Open gloss" })).toBeVisible();
  expect(countRequests("/api/learning")).toBe(learningCalls);

  await page.getByRole("button", { name: "Close writing suggestions" }).click();
  await expect(dialog).toHaveCount(0);
  await openPanel(page, "#grammar");
  await page.getByRole("tab", { name: "Learning" }).click();
  await expect(dialog.locator(".status")).toHaveText(quota);
  await expect(dialog).not.toContainText("check its address");
  await expect(dialog).not.toContainText("RAW SERVER DETAIL");
  expect(countRequests("/api/learning")).toBe(learningCalls);
  await captureE(page, "E-learning-quota-retained-desktop.png");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog.locator(".status")).toHaveText(quota);
  await captureE(page, "E-learning-quota-retained-phone.png");
  expectNoExternalRequests(instance);
});

quarantined("keeps a tall suggestion panel inside a 720px viewport beside a 760px field", async () => {
  const instance = await startPanelHarness("diagnostic", GRAMMAR_PAGE(760), undefined, {
    viewport: { width: 1000, height: 720 },
  });
  harness = instance;
  const page = instance.page;
  const text = Array.from({ length: 30 }, () => "She go to school every day.").join(" ");
  await setInitialText(page, "#grammar", "");
  await typeAtEnd(page, "#grammar", text);
  await openPanelWithMouse(page, "#grammar");
  const dialog = page.getByRole("dialog", { name: "Writing suggestions" });
  const rows = dialog.locator(".list .sl");
  await expect.poll(() => rows.count(), { timeout: 15_000 }).toBeGreaterThan(10);

  async function expectInside(width: number, height: number): Promise<void> {
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    expect(box!.y + box!.height).toBeLessThanOrEqual(height);
  }

  await expectInside(1000, 720);
  await captureE(page, "E-panel-1000x720-desktop.png");
  await page.setViewportSize({ width: 390, height: 720 });
  await expectInside(390, 720);
  await captureE(page, "E-panel-390x720-phone.png");
  expectNoExternalRequests(instance);
});

quarantined("offers the complete third-person verb pair and leaves no new local finding", async () => {
  const instance = await startPanelHarness("diagnostic", GRAMMAR_PAGE(760), undefined, {
    viewport: { width: 1000, height: 720 },
  });
  harness = instance;
  const page = instance.page;
  await setInitialText(page, "#grammar", "");
  await typeAtEnd(page, "#grammar", "He don't likes pizza.");
  await openPanelWithMouse(page, "#grammar");
  await installThirdPersonPairFixture(instance);
  await page.locator("#grammar").focus();
  const dialog = page.getByRole("dialog", { name: "Writing suggestions" });
  const rows = dialog.locator(".list .sl");
  const row = rows.filter({ hasText: "don't likes" }).first();
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.hover();
  const pairFix = page.getByRole("button", { name: "Replace don't likes with doesn't like" });
  await expect(pairFix).toBeVisible();
  await captureE(page, "E-grammar-pair-desktop.png");

  await page.setViewportSize({ width: 390, height: 844 });
  await row.hover();
  await expect(pairFix).toBeVisible();
  await captureE(page, "E-grammar-pair-phone.png");
  await pairFix.click();
  await expect(page.locator("#grammar")).toHaveValue("He doesn't like pizza.");
  await expect(rows).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByText("No local suggestions on this field.")).toBeVisible();
  await captureE(page, "E-grammar-pair-fixed-phone.png");

  await page.setViewportSize({ width: 1000, height: 720 });
  await expect(rows).toHaveCount(0);
  await captureE(page, "E-grammar-pair-fixed-desktop.png");

  await page.locator("#grammar").fill("");
  await typeAtEnd(page, "#grammar", "He don't always like pizza.");
  const adverbRow = rows.filter({ hasText: "don't" }).first();
  await expect(adverbRow).toBeVisible({ timeout: 10_000 });
  await adverbRow.hover();
  const contractionFix = page.getByRole("button", { name: "Replace don't with doesn't" });
  await expect(contractionFix).toBeVisible();
  await captureE(page, "E-review-rework3-adverb-desktop.png");

  await page.setViewportSize({ width: 390, height: 844 });
  await adverbRow.hover();
  await expect(contractionFix).toBeVisible();
  await captureE(page, "E-review-rework3-adverb-phone.png");
  await contractionFix.click();
  await expect(page.locator("#grammar")).toHaveValue("He doesn't always like pizza.");
  await expect(rows).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByText("No local suggestions on this field.")).toBeVisible();
  await captureE(page, "E-review-rework3-adverb-fixed-phone.png");

  await page.setViewportSize({ width: 1000, height: 720 });
  await expect(rows).toHaveCount(0);
  await captureE(page, "E-review-rework3-adverb-fixed-desktop.png");
  expectNoExternalRequests(instance);
});

quarantined("wraps a long grammar reason onto a second line instead of cutting it with an ellipsis", async () => {
  const instance = await startPanelHarness("diagnostic", GRAMMAR_PAGE(420), undefined, { viewport: { width: 1440, height: 900 } });
  harness = instance;
  const page = instance.page;
  await openGrammarPanel(instance);
  const reason = page.locator("gloss-writing-panel .list .sl[data-kind='grammar'] .sl-why").first();
  await expect(reason).toBeVisible();
  const measured = await reason.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      overflow: style.textOverflow,
      whiteSpace: style.whiteSpace,
      clipped: element.scrollWidth > element.clientWidth + 1,
      lines: Math.round(element.getBoundingClientRect().height / (parseFloat(style.lineHeight) || 17)),
      text: element.textContent ?? "",
    };
  });
  expect(measured.text.length).toBeGreaterThan(40);
  expect(measured.overflow).not.toBe("ellipsis");
  expect(measured.whiteSpace).not.toBe("nowrap");
  expect(measured.clipped).toBe(false);
  expect(measured.lines).toBeGreaterThanOrEqual(2);
  await captureQ(page, "Q-grammar-reason-wrapped-desktop.png");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  await expect(reason).toBeVisible();
  expect(await reason.evaluate((element) => element.scrollWidth > element.clientWidth + 1)).toBe(false);
  await captureQ(page, "Q-grammar-reason-wrapped-phone.png");
  expectNoExternalRequests(instance);
});

quarantined("keeps the panel off the text being corrected when the window is too narrow to open it beside the field", async () => {
  const instance = await startPanelHarness("diagnostic", GRAMMAR_PAGE(700), undefined, { viewport: { width: 1000, height: 800 } });
  harness = instance;
  const page = instance.page;
  const cdp = await instance.context.newCDPSession(page);
  try {
    await openGrammarPanel(instance);
    const field = await page.locator("#grammar").boundingBox();
    const dialog = await axBox(cdp, "dialog", (name) => name === "Writing suggestions");
    if (!field) throw new Error("The field has no bounds");
    const overlapX = Math.min(field.x + field.width, dialog.x + dialog.width) - Math.max(field.x, dialog.x);
    const overlapY = Math.min(field.y + field.height, dialog.y + dialog.height) - Math.max(field.y, dialog.y);
    expect(overlapX > 0 && overlapY > 0, `panel ${JSON.stringify(dialog)} must not cover field ${JSON.stringify(field)}`).toBe(false);
    expect(dialog.x).toBeGreaterThanOrEqual(0);
    expect(dialog.x + dialog.width).toBeLessThanOrEqual(1000);
    expect(dialog.y + dialog.height).toBeLessThanOrEqual(800);
    await captureQ(page, "Q-panel-narrow-window-desktop.png");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    const phoneField = await page.locator("#grammar").boundingBox();
    const phoneDialog = await axBox(cdp, "dialog", (name) => name === "Writing suggestions");
    if (!phoneField) throw new Error("The field has no bounds");
    const coverX = Math.min(phoneField.x + phoneField.width, phoneDialog.x + phoneDialog.width) - Math.max(phoneField.x, phoneDialog.x);
    const coverY = Math.min(phoneField.y + phoneField.height, phoneDialog.y + phoneDialog.height) - Math.max(phoneField.y, phoneDialog.y);
    expect(coverX > 0 && coverY > 0, "panel must not cover the field at phone width").toBe(false);
    await captureQ(page, "Q-panel-narrow-window-phone.png");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

quarantined("Fix all applies a complete contraction and verb pair from the local fixture", async () => {
  const instance = await startPanelHarness("diagnostic", GRAMMAR_PAGE(700), undefined, { viewport: { width: 1000, height: 800 } });
  harness = instance;
  const page = instance.page;
  const cdp = await instance.context.newCDPSession(page);
  try {
    await setInitialText(page, "#grammar", "");
    await typeAtEnd(page, "#grammar", "She go to school every day. He don't likes pizza.");
    await openPanelWithMouse(page, "#grammar");
    await installThirdPersonPairFixture(instance, true);
    await page.locator("#grammar").focus();
    await expectAx(cdp, "button", (name) => name === "Fix all 2 grammar suggestions");
    await mouseClickAx(page, cdp, "button", (name) => name === "Fix all 2 grammar suggestions");
    await expect(page.locator("#grammar")).toHaveValue("She goes to school every day. He doesn't like pizza.", { timeout: 3000 });
    await expect(page.getByText("No local suggestions on this field.")).toBeVisible({ timeout: 10_000 });
    await expectAx(cdp, "button", (name) => name === "Undo Fix all");
    expectNoExternalRequests(instance);
  } finally {
    await cdp.detach().catch(() => undefined);
  }
});

// The AI tab when this person brings their own keys and has added none: one
// line, one muted line and Open Settings.
const SETUP_LINE = "AI needs gloss for Mac.";
const SETUP_NOTE = "Get it";

function keyAnswers(access: "byok" | "hosted", keyAdded: boolean): Responder {
  return (request) => {
    if (request.path === "/api/me") {
      return {
        body: {
          learner: { id: "e3-fixture-learner", displayName: "Fixture learner" },
          aiEnabled: true, accessMode: access, quotas: { proofread: { used: 0, limit: 100 } },
        },
      };
    }
    if (request.path === "/api/ai-settings") return { body: { providers: [{ id: "groq", keyAdded }] } };
    return undefined;
  };
}

async function shotB(page: Page, name: string): Promise<void> {
  const dir = process.env.GLOSS_B_SHOTS_DIR?.trim();
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, name) });
}

for (const [label, viewport] of [["1280", { width: 1280, height: 800 }], ["phone", { width: 390, height: 844 }]] as const) {
  quarantined(`AI tab without a key shows the setup prompt and Open Settings (${label})`, async () => {
    const instance = await startPanelHarness("diagnostic", undefined, undefined, { viewport });
    responder = keyAnswers("byok", false);
    const page = instance.page;
    await openPanel(page, "#apply");
    await selectTab(page, "AI");
    await expect(page.getByText(SETUP_LINE)).toBeVisible();
    await expect(page.getByText(SETUP_NOTE)).toBeVisible();
    const open = page.getByRole("button", { name: "Open Settings" });
    await expect(open).toBeVisible();
    await shotB(page, `B-extension-ai-empty-${label}.png`);
    // No check request is sent while a key is missing.
    expect(instance.apiRequests.filter((request) => ["/api/detect", "/api/proofread"].includes(request.path))).toEqual([]);
    // Without the Mac app, Open Settings opens the extension settings page.
    // The extension first opens a Mac-app handoff tab and closes it again
    // when no Mac app answers, so wait for the page that actually reaches
    // the options URL instead of grabbing the first new page.
    await open.click();
    await expect.poll(async () => instance.context.pages().some((candidate) => {
      try {
        return new URL(candidate.url()).pathname === "/options.html";
      } catch {
        return false;
      }
    }), { timeout: 15_000 }).toBe(true);
    const settings = instance.context.pages().find((candidate) => {
      try {
        return new URL(candidate.url()).pathname === "/options.html";
      } catch {
        return false;
      }
    });
    if (!settings) throw new Error("The extension settings page did not open");
    await settings.waitForLoadState("domcontentloaded");
    expect(new URL(settings.url()).pathname).toBe("/options.html");
  });
}

quarantined("Checks and Learning stay free of the setup prompt without a key", async () => {
  const instance = await startPanelHarness();
  responder = keyAnswers("byok", false);
  const page = instance.page;
  await openPanel(page, "#apply");
  await selectTab(page, "AI");
  await expect(page.getByText(SETUP_LINE)).toBeVisible();
  await selectTab(page, "Learning");
  await expect(page.getByText(SETUP_LINE)).toHaveCount(0);
  await expect(page.getByText("Type a word or phrase in this field to find matches from My words.")).toBeVisible();
  await selectTab(page, "Checks");
  await expect(page.getByText(SETUP_LINE)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open Settings" })).toHaveCount(0);
});

quarantined("AI tab is unchanged once a key is added or with hosted access", async () => {
  for (const [access, keyAdded] of [["byok", true], ["hosted", false]] as const) {
    const instance = await startPanelHarness();
    responder = keyAnswers(access, keyAdded);
    const page = instance.page;
    await openPanel(page, "#apply");
    await selectTab(page, "AI");
    await expect(page.getByText("AI flags appear only for sentences changed by typing in this session.")).toBeVisible();
    await expect(page.getByText(SETUP_LINE)).toHaveCount(0);
    await instance.close();
    harness = null;
  }
});

// Wave 37 task E regression coverage: the card keeps the way to the other
// suggestions, dismiss is separate from closing, the g button carries a count
// badge while suggestions are open, and a dismissed suggestion can be restored.
async function widgetDotPresent(cdp: CDPSession): Promise<boolean> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpDomNode };
  const hosts = [root, ...cdpDescendants(root)].filter((node) => node.nodeName === "GLOSS-WRITING-PANEL");
  for (const host of hosts) {
    for (const shadow of host.shadowRoots ?? []) {
      const widget = [shadow, ...cdpDescendants(shadow)].find((node) => node.nodeName === "BUTTON"
        && (cdpAttribute(node, "class")?.split(/\s+/u).includes("widget") ?? false));
      if (!widget) continue;
      const dot = [widget, ...cdpDescendants(widget)].some((node) =>
        cdpAttribute(node, "class")?.split(/\s+/u).includes("dot") ?? false);
      if (dot) return true;
    }
  }
  return false;
}

async function widgetCountBadgePresent(cdp: CDPSession): Promise<boolean> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: CdpDomNode };
  const hosts = [root, ...cdpDescendants(root)].filter((node) => node.nodeName === "GLOSS-WRITING-PANEL");
  for (const host of hosts) {
    for (const shadow of host.shadowRoots ?? []) {
      const widget = [shadow, ...cdpDescendants(shadow)].find((node) => node.nodeName === "BUTTON"
        && (cdpAttribute(node, "class")?.split(/\s+/u).includes("widget") ?? false));
      if (!widget) continue;
      const badge = [widget, ...cdpDescendants(widget)].some((node) =>
        cdpAttribute(node, "class")?.split(/\s+/u).includes("count-badge") ?? false);
      if (badge) return true;
    }
  }
  return false;
}

async function prepareLocalSpelling(page: Page): Promise<void> {
  await setInitialText(page, "#apply", "");
  await typeAtEnd(page, "#apply", "somthing wrd");
  await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBeGreaterThan(0);
}

quarantined("E.1 the field g button stays visible while a card is open and opens the panel", async () => {
  const instance = await startPanelHarness();
  harness = instance;
  responder = (request) => request.path === "/api/me"
    ? { status: 401, body: { error: { code: "signed_out" } } }
    : undefined;
  const page = instance.page;
  await prepareLocalSpelling(page);
  await openCardAtText(page, "#apply", "somthing");
  const card = page.getByRole("dialog", { name: "Writing suggestion" });
  await expect(card).toBeVisible();
  const widget = page.getByRole("button", { name: /^Open gloss writing suggestions/ });
  await expect(widget, "the g button stays visible while a card is open").toBeVisible();
  await widget.evaluate((node) => (node as HTMLElement).click());
  await expect(page.getByRole("dialog", { name: "Writing suggestions" })).toBeVisible();
  await expandToFullList(page);
  const suggestions = page.getByRole("listitem");
  await expect(suggestions).toHaveCount(2);
  await expect(suggestions.nth(0)).toContainText("somthing");
  await expect(suggestions.nth(1)).toContainText("wrd");
  expect(instance.deniedRequests.every(isBlockedLocalDiscovery)).toBe(true);
  expect(instance.requests.every((request) => request.allowed || isBlockedLocalDiscovery(request))).toBe(true);
  expect(modelRequests().every((request) => request.learnerId === "e3-fixture-learner")).toBe(true);
  expectNoDictionaryInTextRequests(instance);
});

quarantined("E.2 the sentence card carries Dismiss and See more; Escape or outside click only closes it", async () => {
  const instance = await startPanelHarness();
  harness = instance;
  const page = instance.page;
  const cdp = await instance.context.newCDPSession(page);
  try {
    await setInitialText(page, "#apply", "");
    await typeAtEnd(page, "#apply", "I goed home. You goed too.");
    await openPanel(page, "#apply");
    await selectTab(page, "AI");
    // Two AI hunks (one per sentence) form sentence groups instead of
    // word-level cards, so the hover card carries Dismiss and See more.
    // Both sentences must finish analysis first: a lone hunk stays a card.
    await expect(page.getByRole("button", { name: "Replace goed with good" })).toHaveCount(2);
    await page.getByRole("button", { name: "Close writing suggestions" }).click();
    await openCardAtText(page, "#apply", "goed");
    const card = page.getByRole("dialog", { name: "Writing suggestion" });
    await expect(card).toBeVisible();
    await expect(card.getByRole("button", { name: "Dismiss" }),
      "the sentence card carries its own dismiss control").toBeVisible();
    await expect(card.getByRole("button", { name: "See more" }),
      "the sentence card offers a way to the full list").toBeVisible();
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
    await openPanel(page, "#apply");
    await expect(page.getByRole("button", { name: "Replace goed with good" }).first(),
      "Escape closes the card without dismissing the suggestion").toBeVisible();
    await page.getByRole("button", { name: "Close writing suggestions" }).click();

    await openCardAtText(page, "#apply", "goed");
    await expect(page.getByRole("dialog", { name: "Writing suggestion" })).toBeVisible();
    await page.mouse.click(8, 8);
    await expect(page.getByRole("dialog", { name: "Writing suggestion" })).toHaveCount(0);
    await openPanel(page, "#apply");
    await expect(page.getByRole("button", { name: "Replace goed with good" }).first(),
      "an outside click closes the card without dismissing the suggestion").toBeVisible();
    await expectAx(cdp, "button", (name) => name === "Replace goed with good");
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  expectNoExternalRequests(instance);
});

quarantined("E.3 the g button shows a count badge while suggestions are open and clears it after the last one", async () => {
  const instance = await startPanelHarness();
  harness = instance;
  responder = (request) => request.path === "/api/me"
    ? { status: 401, body: { error: { code: "signed_out" } } }
    : undefined;
  const page = instance.page;
  const cdp = await instance.context.newCDPSession(page);
  try {
    await setInitialText(page, "#apply", "");
    await typeAtEnd(page, "#apply", "somthing");
    await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBeGreaterThan(0);
    await openPanel(page, "#apply");
    await page.getByRole("listitem").filter({ hasText: "somthing" }).first().hover();
    await expect(page.getByRole("button", { name: "Replace somthing with something" })).toBeVisible();
    await page.getByRole("button", { name: "Close writing suggestions" }).click();
    await expect(page.getByRole("button", { name: "Open gloss writing suggestions, 1 open" })).toBeVisible();
    await expect.poll(() => widgetCountBadgePresent(cdp), { timeout: 10_000 })
      .toBe(true);
    await expect.poll(() => widgetDotPresent(cdp), { timeout: 10_000 })
      .toBe(false);
    await openPanel(page, "#apply");
    await page.getByRole("listitem").filter({ hasText: "somthing" }).first().hover();
    await expect(page.getByRole("button", { name: "Replace somthing with something" })).toBeVisible();
    await page.getByRole("button", { name: "Replace somthing with something" }).click();
    await expect.poll(() => page.locator("gloss-ui .gs-line").count(), { timeout: 30_000 }).toBe(0);
    await expect.poll(() => widgetCountBadgePresent(cdp), { timeout: 10_000 })
      .toBe(false);
    await expect.poll(() => widgetDotPresent(cdp), { timeout: 10_000 })
      .toBe(false);
    await page.getByRole("button", { name: "Close writing suggestions" }).click();
    await expect(page.getByRole("button", { name: "Open gloss writing suggestions", exact: true })).toBeVisible();
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  expectNoExternalRequests(instance);
});

quarantined("E.4 a dismissed suggestion can be restored from the panel during the same visit", async () => {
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
    await revealPanelFinding(page, "Dismiss suggestion for somthing");
    await page.getByRole("button", { name: "Dismiss suggestion for somthing" }).click();
    await expect(page.getByRole("button", { name: "Replace somthing with something" })).toHaveCount(0);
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
    await page.getByRole("listitem").filter({ hasText: "somthing" }).first().hover();
    await expect(page.getByRole("button", { name: "Replace somthing with something" }),
      "restoring brings the dismissed suggestion back").toBeVisible();
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  expectNoExternalRequests(instance);
});

quarantined("E.4 keeps a dismissed adjacent suggestion restorable after an earlier Apply shifts it", async () => {
  const instance = await startPanelHarness();
  harness = instance;
  const page = instance.page;
  await prepareLocalSpelling(page);
  try {
    await openPanel(page, "#apply");
    await expect.poll(() => countRequests("/api/words/today"), { timeout: 10_000 }).toBeGreaterThan(0);
    await revealPanelFinding(page, "Dismiss suggestion for wrd");
    await page.getByRole("button", { name: "Dismiss suggestion for wrd" }).click();
    const somthingRow = page.getByRole("listitem").filter({ hasText: "somthing" }).first();
    await somthingRow.hover();
    const applySomthing = page.getByRole("button", { name: "Replace somthing with something" });
    await expect(applySomthing).toBeVisible();
    await applySomthing.click();
    await expect(page.locator("#apply")).toHaveValue("something wrd");

    await waitForPanelToSettle(page);
    const showDismissed = page.getByRole("button", { name: "Show dismissed" });
    await expect(showDismissed,
      "an earlier Apply must keep a later unchanged suggestion available to restore").toBeVisible();
    // A real mouse click does not reliably toggle here, so click directly.
    await showDismissed.evaluate((node) => (node as HTMLElement).click());
    const restore = page.getByRole("button", { name: "Restore suggestion for wrd" });
    await expect(restore, "the shifted dismissed suggestion must remain recoverable").toBeVisible();
    await restore.click();
    await waitForPanelToSettle(page);
    await page.getByRole("listitem").filter({ hasText: "wrd" }).first().hover();
    const applyRestored = page.getByRole("button", { name: "Replace wrd with word" });
    await expect(applyRestored, "restoring the shifted suggestion keeps its updated range").toBeVisible();
    await waitForPanelToSettle(page);
    await expect(applyRestored).toBeVisible();
    await applyRestored.click();
    await expect(page.locator("#apply")).toHaveValue("something word");
  } finally {
    await instance.close();
    harness = null;
  }
  expectNoExternalRequests(instance);
});

quarantined("E.4 screenshots show a shifted dismissed suggestion remains restorable", async () => {
  const outputDirectory = process.env.GLOSS_WAVE37_E_SCREENSHOT_DIR?.trim()
    ? path.resolve(process.env.GLOSS_WAVE37_E_SCREENSHOT_DIR)
    : screenshotDirectory;
  await mkdir(outputDirectory, { recursive: true });
  for (const viewport of [
    { name: "desktop", size: { width: 1440, height: 960 } },
    { name: "phone", size: { width: 390, height: 844 } },
  ]) {
    const instance = await startPanelHarness("production", undefined, undefined, { viewport: viewport.size });
    harness = instance;
    const page = instance.page;
    const cdp = await instance.context.newCDPSession(page);
    try {
      const field = page.locator("#apply");
      await field.focus();
      await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
      await page.keyboard.press("Backspace");
      await page.keyboard.type("somthing wrd");
      await openPanelWithMouse(page, "#apply");
      await expectAx(cdp, "button", (name) => name === "Replace somthing with something");
      let rows = await axBoxesByAttribute(cdp, "listitem", "data-kind", "spelling");
      expect(rows).toHaveLength(2);
      await page.mouse.move(rows[1].x + rows[1].width / 2, rows[1].y + rows[1].height / 2);
      await expectAx(cdp, "button", (name) => name === "Dismiss suggestion for wrd");
      await mouseClickAx(page, cdp, "button", (name) => name === "Dismiss suggestion for wrd");
      await expectAx(cdp, "button", (name) => name === "Show dismissed");
      await clickBackendNode(cdp, "button", (name) => name === "Show dismissed");
      await expectAx(cdp, "button", (name) => name === "Restore suggestion for wrd");
      rows = await axBoxesByAttribute(cdp, "listitem", "data-kind", "spelling");
      expect(rows).toHaveLength(2);
      await page.mouse.move(rows[0].x + rows[0].width / 2, rows[0].y + rows[0].height / 2);
      await mouseClickAx(page, cdp, "button", (name) => name === "Replace somthing with something");
      await expect(field).toHaveValue("something wrd");
      await expectAx(cdp, "button", (name) => name === "Restore suggestion for wrd");
      await page.screenshot({
        path: path.join(outputDirectory, `E-rework-${viewport.name}-dismissed-after-shift.png`),
      });
    } finally {
      await cdp.detach().catch(() => undefined);
      await instance.close();
      harness = null;
    }
    expectNoExternalRequests(instance);
  }
});

quarantined("E screenshots capture the changed suggestion states on desktop and phone widths", async () => {
  const outputDirectory = process.env.GLOSS_WAVE37_E_SCREENSHOT_DIR?.trim()
    ? path.resolve(process.env.GLOSS_WAVE37_E_SCREENSHOT_DIR)
    : screenshotDirectory;
  await mkdir(outputDirectory, { recursive: true });
  for (const viewport of [
    { name: "desktop", size: { width: 1440, height: 960 } },
    { name: "phone", size: { width: 390, height: 844 } },
  ]) {
    const instance = await startPanelHarness("production", undefined, undefined, { viewport: viewport.size });
    harness = instance;
    const page = instance.page;
    const cdp = await instance.context.newCDPSession(page);
    const capture = async (state: string) => page.screenshot({
      path: path.join(outputDirectory, `E-${viewport.name}-${state}.png`),
    });
    try {
      const field = page.locator("#apply");
      await field.focus();
      await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
      await page.keyboard.press("Backspace");
      await page.keyboard.type("I am writing somthing today.");
      await openPanelWithMouse(page, "#apply");
      await expectAx(cdp, "button", (name) => name === "Replace somthing with something");
      await mouseClickAx(page, cdp, "button", (name) => name === "Close writing suggestions");
      await expectAx(cdp, "button", (name) => name.startsWith("Open gloss writing suggestions"));
      await expect.poll(() => widgetCountBadgePresent(cdp), { timeout: 10_000 }).toBe(true);
      await expect.poll(() => widgetDotPresent(cdp), { timeout: 10_000 }).toBe(false);
      await capture("badge-open");

      await openCardAtText(page, "#apply", "somthing");
      await expectAx(cdp, "dialog", (name) => name === "Writing suggestion");
      await expectAx(cdp, "button", (name) => name.startsWith("Open gloss writing suggestions"));
      await capture("card-open-g-visible");
      await page.keyboard.press("Escape");
      await expectAx(cdp, "dialog", (name) => name === "Writing suggestion", false);

      await openPanelWithMouse(page, "#apply");
      await expectAx(cdp, "button", (name) => name === "Replace somthing with something");
      await capture("panel-open");
      const [row] = await axBoxesByAttribute(cdp, "listitem", "data-kind", "spelling");
      expect(row).toBeDefined();
      await page.mouse.move(row.x + row.width / 2, row.y + row.height / 2);
      await expectAx(cdp, "button", (name) => name === "Dismiss suggestion for somthing");
      await mouseClickAx(page, cdp, "button", (name) => name === "Dismiss suggestion for somthing");
      await expectAx(cdp, "button", (name) => name === "Replace somthing with something", false);
      await expectAx(cdp, "button", (name) => name === "Show dismissed");
      await capture("dismissed-collapsed");
      await clickBackendNode(cdp, "button", (name) => name === "Show dismissed");
      await expectAx(cdp, "button", (name) => name === "Restore suggestion for somthing");
      await capture("dismissed-expanded");
      await mouseClickAx(page, cdp, "button", (name) => name === "Restore suggestion for somthing");
      await expectAx(cdp, "button", (name) => name === "Restore suggestion for somthing", false);
      await expectAx(cdp, "button", (name) => /^(?:Show|Hide) dismissed$/u.test(name), false);
      const [restoredRow] = await axBoxesByAttribute(cdp, "listitem", "data-kind", "spelling");
      expect(restoredRow).toBeDefined();
      await page.mouse.move(restoredRow.x + restoredRow.width / 2, restoredRow.y + restoredRow.height / 2);
      await expectAx(cdp, "button", (name) => name === "Replace somthing with something");
      await capture("dismissed-restored");
      await mouseClickAx(page, cdp, "button", (name) => name === "Replace somthing with something");
      await expect(field).toHaveValue("I am writing something today.");
      await expectAx(cdp, "button", (name) => name === "Replace somthing with something", false);
      await mouseClickAx(page, cdp, "button", (name) => name === "Close writing suggestions");
      await expectAx(cdp, "button", (name) => name.startsWith("Open gloss writing suggestions"));
      await expect.poll(() => widgetCountBadgePresent(cdp), { timeout: 10_000 }).toBe(false);
      await expect.poll(() => widgetDotPresent(cdp), { timeout: 10_000 }).toBe(false);
      await capture("badge-empty");
      expectNoExternalRequests(instance);
    } finally {
      await cdp.detach().catch(() => undefined);
      await instance.close();
      harness = null;
    }
  }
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
      node.role?.value === "button" && node.name?.value === `Open gloss writing suggestions, ${count} open`),
    { timeout: 12_000 }).toBe(true);
    await badgeShows(2);
    revision = 5;
    await badgeShows(1);
    expect(instance.apiRequests.filter((request) => request.path === "/api/check-memory/dismissed")).toHaveLength(1);
    const checks = instance.apiRequests.filter((request) => request.path === "/api/proofread");
    expect(checks).toHaveLength(1);
    expect(checks[0].body).toMatchObject({ text });
    await expect(field).toHaveValue(text);
  } finally {
    await cdp.detach();
    await instance.close();
  }
});
