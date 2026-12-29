import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type CDPSession,
  type Page,
  type Request,
  type Worker,
} from "@playwright/test";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { NO_MAC_APP } from "./harness";

const runFile = promisify(execFile);

type AppRequest = {
  path: string;
  method: string;
  body: unknown;
  serviceWorker: boolean;
};

type AxNode = {
  role?: { value?: string };
  name?: { value?: string };
  backendDOMNodeId?: number;
  ignored?: boolean;
  properties?: Array<{ name?: string; value?: { value?: unknown } }>;
};

type FixtureKind = "textarea" | "input" | "contenteditable";
type MockResponse = { status: number; body: Record<string, unknown> };

function fixtureHtml(title: string, field: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title}</title>
  <style>
    body { margin: 0; padding: 40px; font: 16px/24px Arial, sans-serif; }
    .field {
      display: block;
      box-sizing: border-box;
      width: 360px;
      min-height: 48px;
      margin: 0 0 36px;
      padding: 11px 14px;
      border: 2px solid #667;
      font: 16px/24px "Courier New", monospace;
      background: #fff;
    }
    #field { white-space: pre-wrap; }
  </style>
</head>
<body>
  ${field}
</body>
</html>`;
}

const FIXTURE_HTML: Record<FixtureKind, string> = {
  textarea: fixtureHtml("Textarea fixture", '<label for="field">Textarea</label><textarea class="field" id="field"></textarea>'),
  input: fixtureHtml("Single-line fixture", '<label for="field">Single-line input</label><input class="field" id="field">'),
  contenteditable: fixtureHtml("Contenteditable fixture", '<label for="field">Contenteditable</label><div class="field" id="field" contenteditable="true"></div>'),
};

let packageParent = "";
let extensionPath = "";
let appServer: ChildProcess | null = null;
let appOutput = "";
let appOrigin = "";
let fixtureServer: Server | null = null;
let fixtureOrigin = "";
let workspace = "";
let databasePath = "";

async function freeLoopbackPort(): Promise<number> {
  for (;;) {
    const probe = createNetServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const address = probe.address();
    const port = address && typeof address === "object" ? address.port : 0;
    await new Promise<void>((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
    if (port > 3600 && port !== 4173) return port;
  }
}

async function listen(server: Server, port: number): Promise<void> {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
}

async function closeServer(server: Server | null): Promise<void> {
  if (!server?.listening) return;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  server.closeAllConnections?.();
}

async function stopProcess(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 3_000));
  if (await Promise.race([exited.then(() => "exit" as const), timeout]) === "timeout"
    && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
}

async function waitForHealth(origin: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Local app server exited early.\n${appOutput.slice(-8_000)}`);
    }
    try {
      const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1_500) });
      if (response.ok) {
        const body = await response.json() as { ok?: unknown };
        if (body.ok === true) return;
      }
    } catch {
      // The standalone server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Local app server did not become ready.\n${appOutput.slice(-8_000)}`);
}

async function startAppServer(): Promise<string> {
  const port = await freeLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const standalone = path.resolve(process.cwd(), ".next/standalone");
  const child = spawn(process.execPath, [path.join(standalone, "server.js")], {
    cwd: standalone,
    env: {
      PATH: process.env.PATH ?? "",
      NODE_ENV: "production",
      NEXT_TELEMETRY_DISABLED: "1",
      HOSTNAME: "127.0.0.1",
      PORT: String(port),
      GLOSSY_PUBLIC_URL: origin,
      GLOSSY_DATABASE_PATH: databasePath,
      GLOSSY_MODEL_MOCK: "true",
      GLOSS_LOCAL_GUEST_ACCESS: "true",
      // Mock mode still resolves the hosted fast route; these are inert test
      // placeholders and are never used by the simulated provider.
      OPENROUTER_API_KEY: `${"sk-or-v1-"}${"x".repeat(16)}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  appServer = child;
  child.stdout?.on("data", (chunk: Buffer) => { appOutput = (appOutput + chunk.toString()).slice(-16_000); });
  child.stderr?.on("data", (chunk: Buffer) => { appOutput = (appOutput + chunk.toString()).slice(-16_000); });
  await waitForHealth(origin, child);
  return origin;
}

async function startFixtureServer(): Promise<string> {
  const server = createHttpServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/favicon.ico") {
      response.writeHead(204);
      response.end();
      return;
    }
    const kind = pathname.slice(1) as FixtureKind;
    if (!Object.hasOwn(FIXTURE_HTML, kind)) {
      response.writeHead(404);
      response.end("not found");
      return;
    }
    response.writeHead(200, {
      "Cache-Control": "no-store",
      "Content-Type": "text/html; charset=utf-8",
    });
    response.end(FIXTURE_HTML[kind]);
  });
  fixtureServer = server;
  await listen(server, await freeLoopbackPort());
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture server did not bind to a TCP port");
  return `http://127.0.0.1:${address.port}`;
}

async function buildExtension(out: string): Promise<void> {
  await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "",
      NODE_ENV: "test",
      GLOSS_EXTENSION_PACKAGE_OUT: out,
    },
    maxBuffer: 4 * 1024 * 1024,
  });
}

async function waitForWorker(context: BrowserContext): Promise<Worker> {
  const existing = context.serviceWorkers()[0];
  if (existing) return existing;
  return context.waitForEvent("serviceworker", { timeout: 20_000 });
}

function extensionIdOf(worker: Worker): string {
  return new URL(worker.url()).host;
}

async function launchBrowser(profilePath: string): Promise<BrowserContext> {
  return chromium.launchPersistentContext(profilePath, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1200, height: 900 },
    args: [
      NO_MAC_APP,
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });
}

function isAllowedUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.origin === appOrigin || url.origin === fixtureOrigin) return true;
    if (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return true;
    return ["chrome-extension:", "data:", "blob:", "file:", "about:"].includes(url.protocol);
  } catch {
    return false;
  }
}

async function guardBrowserNetwork(
  context: BrowserContext,
  appRequests: AppRequest[],
  blockedRequests: string[],
  mockedResponses: Map<string, MockResponse> = new Map(),
): Promise<void> {
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = request.url();
    if (isAllowedUrl(url)) {
      const parsed = new URL(url);
      appRequests.push({
        path: parsed.pathname,
        method: request.method(),
        body: requestBody(request),
        serviceWorker: Boolean(request.serviceWorker()),
      });
      const mock = mockedResponses.get(parsed.pathname);
      if (mock) {
        await route.fulfill({
          status: mock.status,
          contentType: "application/json",
          body: JSON.stringify(mock.body),
        });
      } else {
        await route.continue();
      }
    } else {
      blockedRequests.push(url);
      await route.abort("blockedbyclient");
    }
  });
}

function requestBody(request: Request): unknown {
  try {
    return request.postDataJSON() as unknown;
  } catch {
    return request.postData() ?? null;
  }
}

function bodyText(body: unknown): string {
  return typeof body === "object" && body !== null && "text" in body && typeof body.text === "string"
    ? body.text
    : "";
}

function isMemoryOnly(body: unknown): boolean {
  return typeof body === "object" && body !== null && "memoryOnly" in body && body.memoryOnly === true;
}

function bodySentences(body: unknown): string[] {
  if (typeof body !== "object" || body === null || !("sentences" in body) || !Array.isArray(body.sentences)) return [];
  return body.sentences.filter((sentence): sentence is string => typeof sentence === "string");
}

async function axNodes(cdp: CDPSession): Promise<AxNode[]> {
  const result = await cdp.send("Accessibility.getFullAXTree") as { nodes?: AxNode[] };
  return result.nodes ?? [];
}

async function findAxNode(
  cdp: CDPSession,
  role: string,
  nameMatches: (name: string) => boolean,
): Promise<AxNode | null> {
  for (const node of await axNodes(cdp)) {
    const name = node.name?.value ?? "";
    if (!node.ignored && node.role?.value === role && nameMatches(name)
      && typeof node.backendDOMNodeId === "number") return node;
  }
  return null;
}

async function clickAxNode(
  cdp: CDPSession,
  role: string,
  nameMatches: (name: string) => boolean,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const node = await findAxNode(cdp, role, nameMatches);
    const backendNodeId = node?.backendDOMNodeId;
    if (typeof backendNodeId === "number") {
      try {
        const box = await cdp.send("DOM.getBoxModel", { backendNodeId }) as {
          model?: { content?: number[] };
        };
        const quad = box.model?.content;
        if (quad?.length === 8) {
          const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
          const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
          await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
          return;
        }
      } catch {
        // A panel update can detach an accessibility node before its box is read.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Accessible ${role} could not be clicked`);
}

async function clickBackendNode(
  cdp: CDPSession,
  role: string,
  nameMatches: (name: string) => boolean,
): Promise<void> {
  // Dispatches a click without moving focus or the pointer: focusing the
  // badge would drop focus to <body> once the panel hides it, and a late
  // focusout callback would tear the freshly opened window down again.
  // Resolving the node first works through closed shadows too.
  const deadline = Date.now() + 15_000;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const node = await findAxNode(cdp, role, nameMatches);
      const backendNodeId = node?.backendDOMNodeId;
      if (typeof backendNodeId === "number") {
        const resolved = await cdp.send("DOM.resolveNode", { backendNodeId }) as {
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

async function openPanel(cdp: CDPSession): Promise<void> {
  await clickBackendNode(cdp, "button", (name) => name.startsWith("Open gloss writing suggestions"));
  await expect.poll(async () => Boolean(await findAxNode(cdp, "dialog", (name) => name === "Writing suggestions")))
    .toBe(true);
}


async function openOptions(context: BrowserContext, extensionId: string): Promise<Page> {
  const page = await context.newPage();
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await page.goto(`chrome-extension://${extensionId}/options.html`, { waitUntil: "domcontentloaded" });
      if (!(await page.locator("#app-origin").isVisible())) {
        await page.locator("details.advanced > summary").click();
      }
      await expect(page.locator("#app-origin")).toBeVisible();
      return page;
    } catch (error) {
      lastError = error;
      await page.waitForTimeout(250);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Extension options page did not open");
}

async function saveServerAddress(context: BrowserContext, extensionId: string, address: string): Promise<void> {
  const page = await openOptions(context, extensionId);
  await page.locator("#app-origin").fill(address);
  await page.getByRole("button", { name: "Save address" }).click();
  await expect(page.locator("#status")).toHaveText("Server address saved.");
  await page.close();
}

async function typeFixtureText(page: Page, selector: string, text: string): Promise<void> {
  const field = page.locator(selector);
  await field.fill("");
  await field.pressSequentially(text, { delay: 20 });
  if (await field.getAttribute("contenteditable") === "true") await expect(field).toHaveText(text);
  else await expect(field).toHaveValue(text);
}

async function expectStatusAndAction(cdp: CDPSession, sentence: string, action: string | null): Promise<void> {
  await expect.poll(async () => {
    return (await axNodes(cdp)).some((node) => node.name?.value === sentence);
  }, { timeout: 30_000 }).toBe(true);
  if (action !== null) {
    await expect.poll(async () => Boolean(await findAxNode(cdp, "button", (name) => name === action)))
      .toBe(true);
  }
  const names = (await axNodes(cdp)).map((node) => node.name?.value ?? "").join(" ");
  expect(names).not.toMatch(/model_unavailable|ai_disabled|\b503\b|traceback/i);
  expect(names).not.toContain("AI flags appear only for sentences changed by typing in this session.");
}

async function captureState(page: Page, name: string): Promise<void> {
  const directory = process.env.GLOSS_EXTENSION_SCREENSHOTS?.trim();
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  for (const size of [
    { label: "desktop", width: 1280, height: 900 },
    { label: "phone", width: 390, height: 844 },
  ]) {
    await page.setViewportSize({ width: size.width, height: size.height });
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await page.screenshot({ path: path.join(directory, `E-${name}-${size.label}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

test.describe.configure({ mode: "serial", timeout: 240_000 });

test.beforeAll(async () => {
  test.setTimeout(240_000);
  workspace = await mkdtemp(path.join(tmpdir(), "gloss-local-server-ai-"));
  databasePath = path.join(workspace, "gloss.sqlite");
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-local-server-ai-package-"));
  extensionPath = path.join(packageParent, "extension");

  await buildExtension(extensionPath);
  appOrigin = await startAppServer();
  fixtureOrigin = await startFixtureServer();
});

test.afterAll(async () => {
  await stopProcess(appServer);
  await closeServer(fixtureServer);
  if (workspace) await rm(workspace, { recursive: true, force: true });
  if (packageParent) await rm(packageParent, { recursive: true, force: true });
});

test("persists the local server address and applies a server AI suggestion with real mouse input", async () => {
  const profilePath = path.join(workspace, "profile");
  const appRequests: AppRequest[] = [];
  const blockedRequests: string[] = [];
  let context: BrowserContext | null = null;
  let cdp: CDPSession | null = null;

  try {
    context = await launchBrowser(profilePath);
    await guardBrowserNetwork(context, appRequests, blockedRequests);

    let worker = await waitForWorker(context);
    let extensionId = extensionIdOf(worker);

    const options = await openOptions(context, extensionId);
    await expect(options.locator("#app-origin")).toHaveValue("https://gloss.li");
    await options.locator("#app-origin").fill(appOrigin);
    await options.getByRole("button", { name: "Save address" }).click();
    await expect(options.locator("#status")).toHaveText("Server address saved.");
    await expect(options.locator("#app-origin")).toHaveValue(appOrigin);
    // Until then the extension could only ask the default server who this is.
    expect(blockedRequests.filter((url) => !/^https:\/\/gloss\.li\/api\/(?:me|meta)$/u.test(url))).toEqual([]);
    blockedRequests.length = 0;
    await options.reload({ waitUntil: "domcontentloaded" });
    await expect(options.locator("#app-origin")).toHaveValue(appOrigin);
    await options.close();

    const signedOut = await worker.evaluate(async (origin) => {
      const response = await fetch(`${origin}/api/me`, { credentials: "include", cache: "no-store" });
      const body = await response.json() as { error?: { code?: string } };
      return { status: response.status, code: body.error?.code ?? null };
    }, appOrigin);
    expect(signedOut).toEqual({ status: 401, code: "unauthorized" });

    const extensionSignInRefusal = await worker.evaluate(async (origin) => {
      try {
        const response = await fetch(`${origin}/api/access/local`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        const body = await response.json() as { error?: { code?: string } };
        return { status: response.status, code: body.error?.code ?? null };
      } catch {
        return { status: null, code: null };
      }
    }, appOrigin);
    expect(extensionSignInRefusal).toEqual({ status: 403, code: "invalid_request" });

    // The fields below hold a mistake that only the server corrects: the shared
    // reducer prefers a local copy, which would leave nothing of the AI to apply.
    await worker.evaluate(async ({ origin }) => {
      const chromeApi = (globalThis as typeof globalThis & {
        chrome: { storage: { local: { set(value: Record<string, unknown>): Promise<void> } } };
      }).chrome;
      await chromeApi.storage.local.set({
        appOrigin: origin,
        checksEnabled: true,
        checksOffSites: [],
      });
    }, { origin: appOrigin });

    const appPage = await context.newPage();
    await appPage.goto(`${appOrigin}/privacy`, { waitUntil: "domcontentloaded" });
    const guest = await appPage.evaluate(async () => {
      const response = await fetch("/api/access/local", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      return { status: response.status, body: await response.text() };
    });
    expect(guest.status).toBe(200);
    const guestBody = JSON.parse(guest.body) as { learner?: { id?: unknown } };
    const learnerId = guestBody.learner?.id;
    expect(typeof learnerId).toBe("string");
    const me = await appPage.evaluate(async () => {
      const response = await fetch("/api/me", { credentials: "same-origin" });
      return { status: response.status, body: await response.text() };
    });
    expect(me.status).toBe(200);
    const extensionMe = await worker.evaluate(async (origin) => {
      const response = await fetch(`${origin}/api/me`, { credentials: "include", cache: "no-store" });
      const body = await response.json() as { learner?: { id?: string } };
      return { status: response.status, learnerId: body.learner?.id ?? null };
    }, appOrigin);
    expect(extensionMe).toEqual({ status: 200, learnerId });
    await appPage.close();

    // Request an extension reload, then start a fresh Chromium process with the
    // same profile so the unpacked extension is registered again.
    try {
      await worker.evaluate(() => {
        (globalThis as typeof globalThis & { chrome: { runtime: { reload(): void } } }).chrome.runtime.reload();
      });
    } catch {
      // The reload may tear down its service worker before it can answer.
    }
    await context.close();
    context = await launchBrowser(profilePath);
    await guardBrowserNetwork(context, appRequests, blockedRequests);
    worker = await waitForWorker(context);
    extensionId = extensionIdOf(worker);
    const reloadedOptions = await openOptions(context, extensionId);
    await expect(reloadedOptions.locator("#app-origin")).toHaveValue(appOrigin);
    await reloadedOptions.close();

    await context.close();
    context = null;

    // Browser restart with the same profile: the extension setting and the guest
    // session must both persist in the fresh browser profile.
    context = await launchBrowser(profilePath);
    await guardBrowserNetwork(context, appRequests, blockedRequests);
    worker = await waitForWorker(context);
    extensionId = extensionIdOf(worker);

    const restartedOptions = await openOptions(context, extensionId);
    await expect(restartedOptions.locator("#app-origin")).toHaveValue(appOrigin);
    await restartedOptions.close();

    const restartedApp = await context.newPage();
    await restartedApp.goto(`${appOrigin}/privacy`, { waitUntil: "domcontentloaded" });
    const restored = await restartedApp.evaluate(async () => {
      const response = await fetch("/api/me", { credentials: "same-origin" });
      return { status: response.status, body: await response.text() };
    });
    expect(restored.status).toBe(200);
    expect((JSON.parse(restored.body) as { learner?: { id?: unknown } }).learner?.id).toBe(learnerId);
    await restartedApp.close();

    const page = await context.newPage();
    cdp = await context.newCDPSession(page);
    await cdp.send("Accessibility.enable");
    await cdp.send("DOM.enable");

    const fields: Array<{
      page: FixtureKind;
      selector: string;
      kind: FixtureKind;
      text: string;
      corrected: string;
    }> = [
      { page: "textarea", selector: "#field", kind: "textarea", text: "I will explain you the situation today.", corrected: "I will explain the situation to you today." },
      { page: "input", selector: "#field", kind: "input", text: "Please explain you the situation now.", corrected: "Please explain the situation to you now." },
      { page: "contenteditable", selector: "#field", kind: "contenteditable", text: "We can explain you the situation later.", corrected: "We can explain the situation to you later." },
    ];

    for (const field of fields) {
      await page.goto(`${fixtureOrigin}/${field.page}`, { waitUntil: "domcontentloaded" });
      // Focus mounts the content script's widget before trusted keystrokes
      // record the typed ranges used by cloud analysis.
      await page.locator(field.selector).focus();
      await expect(page.locator("gloss-writing-panel")).toBeAttached({ timeout: 15_000 });
      await typeFixtureText(page, field.selector, field.text);
      // Wave 2: focus alone may send a memory-only lookup (sentences, no
      // text, no model). The paid check this test applies a suggestion from
      // is the non-memory request carrying the typed field text.
      const fieldPageProofreads = () => appRequests.filter((request) =>
        request.path === "/api/proofread" && !isMemoryOnly(request.body)
        && (bodyText(request.body) === field.text || bodySentences(request.body).includes(field.text)));
      // Checks start by themselves once the typing pauses; nothing has to be
      // opened for the server to be asked.
      await expect.poll(() => fieldPageProofreads().length, { timeout: 30_000 }).toBeGreaterThan(0);
      const analyzed = fieldPageProofreads()[0];
      expect(analyzed.serviceWorker, "AI analysis must come from the extension service worker").toBe(true);

      await openPanel(cdp);
      await clickAxNode(cdp, "button", (name) => name.startsWith("Accept suggestion 1"));
      if (field.kind === "contenteditable") {
        await expect(page.locator(field.selector)).toHaveText(field.corrected);
      } else {
        await expect(page.locator(field.selector)).toHaveValue(field.corrected);
      }
    }

    expect(blockedRequests, "the test must not reach a remote origin or provider").toEqual([]);
    expect(appRequests.filter((request) => request.path === "/api/proofread" && !isMemoryOnly(request.body)).length).toBeGreaterThanOrEqual(fields.length);
  } finally {
    await cdp?.detach().catch(() => undefined);
    await context?.close().catch(() => undefined);
  }
});

test("shows one next step in AI and Learning when the session or server is unavailable", async () => {
  const profilePath = path.join(workspace, "unavailable-profile");
  const appRequests: AppRequest[] = [];
  const blockedRequests: string[] = [];
  let context: BrowserContext | null = null;
  let cdp: CDPSession | null = null;

  try {
    context = await launchBrowser(profilePath);
    await guardBrowserNetwork(context, appRequests, blockedRequests);
    const worker = await waitForWorker(context);
    const extensionId = extensionIdOf(worker);
    await saveServerAddress(context, extensionId, appOrigin);
    // Before the address is saved the extension asks the default server who this is.
    expect(blockedRequests.filter((url) => !/^https:\/\/gloss\.li\/api\/(?:me|meta)$/u.test(url))).toEqual([]);
    blockedRequests.length = 0;

    const signedOutPage = await context.newPage();
    await signedOutPage.goto(`${fixtureOrigin}/textarea`, { waitUntil: "domcontentloaded" });
    await signedOutPage.locator("#field").focus();
    await expect(signedOutPage.locator("gloss-writing-panel")).toBeAttached({ timeout: 15_000 });
    await typeFixtureText(signedOutPage, "#field", "I typed a short sentence.");
    cdp = await context.newCDPSession(signedOutPage);
    await cdp.send("Accessibility.enable");
    await cdp.send("DOM.enable");
    await openPanel(cdp);
    await expectStatusAndAction(cdp, "Open gloss in this browser to sign in and use AI checks.", null);
    await captureState(signedOutPage, "ai-signed-out");
    await cdp.detach();
    cdp = null;
    await signedOutPage.close();

    const wrongPort = await freeLoopbackPort();
    await saveServerAddress(context, extensionId, `http://127.0.0.1:${wrongPort}`);
    // Before the address is saved the extension asks the default server who this is.
    expect(blockedRequests.filter((url) => !/^https:\/\/gloss\.li\/api\/(?:me|meta)$/u.test(url))).toEqual([]);
    blockedRequests.length = 0;
    const unreachablePage = await context.newPage();
    await unreachablePage.goto(`${fixtureOrigin}/input`, { waitUntil: "domcontentloaded" });
    await unreachablePage.locator("#field").focus();
    await expect(unreachablePage.locator("gloss-writing-panel")).toBeAttached({ timeout: 15_000 });
    await typeFixtureText(unreachablePage, "#field", "I typed another sentence.");
    cdp = await context.newCDPSession(unreachablePage);
    await cdp.send("Accessibility.enable");
    await cdp.send("DOM.enable");
    await openPanel(cdp);
    await expectStatusAndAction(cdp, "Offline", "Try again");
    await expect.poll(async () => (await axNodes(cdp as CDPSession)).some((node) =>
      node.name?.value === "Why: gloss could not reach its server. Check its address in extension settings.")).toBe(true);
    await captureState(unreachablePage, "ai-server-address-unavailable");
    await cdp.detach();
    cdp = null;
    await unreachablePage.close();

    await saveServerAddress(context, extensionId, appOrigin);
    // Before the address is saved the extension asks the default server who this is.
    expect(blockedRequests.filter((url) => !/^https:\/\/gloss\.li\/api\/(?:me|meta)$/u.test(url))).toEqual([]);
    blockedRequests.length = 0;
    const appPage = await context.newPage();
    await appPage.goto(`${appOrigin}/privacy`, { waitUntil: "domcontentloaded" });
    const guest = await appPage.evaluate(async () => {
      const response = await fetch("/api/access/local", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      return { status: response.status };
    });
    expect(guest.status).toBe(200);
    // A saved word goes with the check; its meaning must not leak on failure.
    const savedExpression = await appPage.evaluate(async () => {
      const response = await fetch("/api/expressions/capture", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "useful phrase", meaning: "mock-provider-http-error" }),
      });
      return { status: response.status };
    });
    expect(savedExpression.status).toBe(200);
    await appPage.close();

    const refusedPage = await context.newPage();
    await refusedPage.goto(`${fixtureOrigin}/contenteditable`, { waitUntil: "domcontentloaded" });
    await refusedPage.locator("#field").focus();
    await expect(refusedPage.locator("gloss-writing-panel")).toBeAttached({ timeout: 15_000 });
    await typeFixtureText(refusedPage, "#field", "I saw mock-provider-http-error today.");
    cdp = await context.newCDPSession(refusedPage);
    await cdp.send("Accessibility.enable");
    await cdp.send("DOM.enable");
    await openPanel(cdp);
    await expectStatusAndAction(cdp, "Check didn't finish", "Try again");
    await captureState(refusedPage, "ai-server-refused");

    expect(blockedRequests, "the test must not reach a remote origin or provider").toEqual([]);
    expect(appRequests.some((request) => request.path === "/api/me" && request.method === "GET")).toBe(true);
    expect(appRequests.some((request) => request.path === "/api/proofread" && request.method === "POST")).toBe(true);
  } finally {
    await cdp?.detach().catch(() => undefined);
    await context?.close().catch(() => undefined);
  }
});

test("shows one recovery step for a failed AI request and exhausted quota", async () => {
  const profilePath = path.join(workspace, "recovery-profile");
  const appRequests: AppRequest[] = [];
  const blockedRequests: string[] = [];
  const mockedResponses = new Map<string, MockResponse>();
  let context: BrowserContext | null = null;
  let cdp: CDPSession | null = null;

  try {
    context = await launchBrowser(profilePath);
    await guardBrowserNetwork(context, appRequests, blockedRequests, mockedResponses);
    const worker = await waitForWorker(context);
    const extensionId = extensionIdOf(worker);
    await saveServerAddress(context, extensionId, appOrigin);
    // Before the address is saved the extension asks the default server who this is.
    expect(blockedRequests.filter((url) => !/^https:\/\/gloss\.li\/api\/(?:me|meta)$/u.test(url))).toEqual([]);
    blockedRequests.length = 0;

    const appPage = await context.newPage();
    await appPage.goto(`${appOrigin}/privacy`, { waitUntil: "domcontentloaded" });
    const guest = await appPage.evaluate(async () => {
      const response = await fetch("/api/access/local", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      return { status: response.status };
    });
    expect(guest.status).toBe(200);
    await appPage.close();
    await worker.evaluate(async () => {
      const chromeApi = (globalThis as typeof globalThis & {
        chrome: { storage: { local: { set(value: Record<string, unknown>): Promise<void> } } };
      }).chrome;
      await chromeApi.storage.local.set({ dictionaryWords: ["recieve"] });
    });

    mockedResponses.set("/api/proofread", {
      status: 503,
      body: { error: { code: "model_unavailable" } },
    });
    const failedPage = await context.newPage();
    await failedPage.goto(`${fixtureOrigin}/textarea`, { waitUntil: "domcontentloaded" });
    await failedPage.locator("#field").focus();
    await expect(failedPage.locator("gloss-writing-panel")).toBeAttached({ timeout: 15_000 });
    await typeFixtureText(failedPage, "#field", "We will recieve the package.");
    cdp = await context.newCDPSession(failedPage);
    await cdp.send("Accessibility.enable");
    await cdp.send("DOM.enable");
    await openPanel(cdp);
    await expect.poll(() => appRequests.filter((request) => request.path === "/api/proofread").length, { timeout: 20_000 })
      .toBeGreaterThan(0);
    await expectStatusAndAction(cdp, "Check didn't finish", "Try again");
    await captureState(failedPage, "ai-analysis-failed");
    const requestsBeforeRetry = appRequests.filter((request) => request.path === "/api/proofread").length;
    await clickAxNode(cdp, "button", (name) => name === "Try again");
    await expect.poll(() => appRequests.filter((request) => request.path === "/api/proofread").length, { timeout: 20_000 })
      .toBeGreaterThan(requestsBeforeRetry);
    await cdp.detach();
    cdp = null;
    await failedPage.close();

    mockedResponses.delete("/api/proofread");
    mockedResponses.set("/api/proofread", {
      status: 429,
      body: { error: { code: "quota_exceeded" } },
    });
    const quotaPage = await context.newPage();
    await quotaPage.goto(`${fixtureOrigin}/input`, { waitUntil: "domcontentloaded" });
    await quotaPage.locator("#field").focus();
    await expect(quotaPage.locator("gloss-writing-panel")).toBeAttached({ timeout: 15_000 });
    await typeFixtureText(quotaPage, "#field", "This is a quota check.");
    cdp = await context.newCDPSession(quotaPage);
    await cdp.send("Accessibility.enable");
    await cdp.send("DOM.enable");
    await openPanel(cdp);
    await expect.poll(() => appRequests.some((request) => request.path === "/api/proofread")).toBe(true);
    await expectStatusAndAction(cdp, "Checks used up", null);
    await captureState(quotaPage, "ai-quota-used");

    expect(blockedRequests, "the test must not reach a remote origin or provider").toEqual([]);
  } finally {
    await cdp?.detach().catch(() => undefined);
    await context?.close().catch(() => undefined);
  }
});

test("offers a clearer version of a heavy sentence by itself, and says why when AI cannot", async () => {
  const appRequests: AppRequest[] = [];
  const blockedRequests: string[] = [];
  const mockedResponses = new Map<string, MockResponse>();
  let context: BrowserContext | null = null;
  let cdp: CDPSession | null = null;
  // The simulated provider knows this sentence (MOCK_REWRITES).
  const heavy = "Due to the fact that the supplier did not make the delivery of the parts on time, the installation has not been started yet.";
  const clear = "Because the supplier did not deliver the parts on time, the installation has not started yet.";
  const badgeSays = (text: string) => expect.poll(async () =>
    Boolean(await findAxNode(cdp!, "button", (name) => name.startsWith("Open gloss writing suggestions") && name.includes(text))), { timeout: 30_000 }).toBe(true);
  const card = () => expect.poll(async () => Boolean(await findAxNode(cdp!, "dialog", (name) => name === "Writing suggestion")), { timeout: 10_000 }).toBe(true);
  const open = async () => {
    const page = await context!.newPage();
    await page.goto(`${fixtureOrigin}/textarea`, { waitUntil: "domcontentloaded" });
    await page.locator("#field").evaluate((field: HTMLElement) => { field.style.height = "180px"; field.style.maxWidth = "100%"; });
    await page.locator("#field").focus();
    await expect(page.locator("gloss-writing-panel")).toBeAttached({ timeout: 15_000 });
    cdp = await context!.newCDPSession(page);
    await cdp.send("Accessibility.enable");
    await cdp.send("DOM.enable");
    return page;
  };
  // Rests the pointer on the first word, as a reader would.
  const hoverFirstWord = async (page: Page) => {
    const box = await page.locator("#field").boundingBox();
    if (!box) throw new Error("The field is not visible");
    await page.mouse.move(box.x + 40, box.y + 26, { steps: 5 });
    await card();
  };

  try {
    context = await launchBrowser(path.join(workspace, "rewrite-profile"));
    await guardBrowserNetwork(context, appRequests, blockedRequests, mockedResponses);
    const worker = await waitForWorker(context);
    await saveServerAddress(context, extensionIdOf(worker), appOrigin);
    blockedRequests.length = 0;
    const appPage = await context.newPage();
    await appPage.goto(`${appOrigin}/privacy`, { waitUntil: "domcontentloaded" });
    expect(await appPage.evaluate(async () => (await fetch("/api/access/local", {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: "{}",
    })).status)).toBe(200);
    await appPage.close();

    const page = await open();
    await typeFixtureText(page, "#field", heavy);
    await badgeSays("1 suggestion");
    await captureState(page, "rewrite-underline");
    await hoverFirstWord(page);
    await captureState(page, "rewrite-card");
    await page.mouse.move(5, 5);
    await page.keyboard.press("Escape");
    await openPanel(cdp!);
    await captureState(page, "rewrite-window");
    const paid = appRequests.filter((request) => request.path === "/api/proofread" && !isMemoryOnly(request.body)
      && (bodyText(request.body) === heavy || bodySentences(request.body).includes(heavy)));
    expect(paid, "one request for the finished sentence").toHaveLength(1);
    await clickAxNode(cdp!, "button", (name) => name.startsWith("Accept suggestion 1"));
    await expect(page.locator("#field")).toHaveValue(clear);
    await cdp!.detach();
    await page.close();

    mockedResponses.set("/api/proofread", { status: 429, body: { error: {
      code: "rate_limited", message: "Please wait.", retryAt: Date.now() + 4 * 3_600_000,
      scope: "provider", provider: "groq", task: "writing", fallbackConfigured: false,
    } } });
    const paused = await open();
    await typeFixtureText(paused, "#field", "Recieve it today, please.");
    await badgeSays("AI paused");
    await hoverFirstWord(paused);
    await captureState(paused, "ai-paused-card");
    await paused.mouse.move(5, 5);
    await paused.keyboard.press("Escape");
    await openPanel(cdp!);
    await captureState(paused, "ai-paused-window");
    expect(blockedRequests, "the test must not reach a remote origin or provider").toEqual([]);
  } finally {
    await (cdp as CDPSession | null)?.detach().catch(() => undefined);
    await context?.close().catch(() => undefined);
  }
});

// Words the learner practises, straight from the starter set: `expressions`
// stays empty, as for a learner who never saved a word from a page.
function practiseWords(learnerId: string, words: readonly string[]): void {
  const db = new DatabaseSync(databasePath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const at = new Date().toISOString();
    words.forEach((text, index) => {
      const id = `${learnerId}-${text}`;
      db.prepare(`INSERT INTO word_progress (expression_id, learner_id, text, normalized, source, status, band, rung, level,
        real_use_count, correct_answers, answers, next_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'starter', 'learning', 'common', 1, 'B2', 0, 0, 0, NULL, ?, ?)`).run(id, learnerId, text, text, at, at);
      db.prepare("INSERT OR IGNORE INTO daily_words (learner_id, day, word_id, position) VALUES (?, ?, ?, ?)")
        .run(learnerId, at.slice(0, 10), id, index);
    });
    const saved = db.prepare("SELECT COUNT(*) AS n FROM expressions WHERE learner_id = ?").get(learnerId) as { n: number };
    expect(saved.n, "no saved words").toBe(0);
  } finally {
    db.close();
  }
}

test("offers a practice word by itself where it fits, and stays calm in a whole letter", async () => {
  const appRequests: AppRequest[] = [];
  const blockedRequests: string[] = [];
  let context: BrowserContext | null = null;
  let cdp: CDPSession | null = null;
  const sentence = "We have to move the meeting to a later date.";
  // Eight sentences: two mistakes, one heavy sentence, two places for a word.
  const letter = [
    "Hi Anna, thank you for your notes.", sentence, "I will recieve the new budget on Monday.",
    "Due to the fact that the supplier did not make the delivery of the parts on time, the installation has not been started yet.",
    "Tom is not willing to travel this month.", "We can fix this problem together.",
    "Please make the deadline easier to understand.", "I definately want to help you.",
  ].join(" ");
  const badge = (text: string) => expect.poll(async () =>
    Boolean(await findAxNode(cdp!, "button", (name) => name.startsWith("Open gloss writing suggestions") && name.includes(text))), { timeout: 30_000 }).toBe(true);
  const open = async (height: string) => {
    const page = await context!.newPage();
    await page.goto(`${fixtureOrigin}/textarea`, { waitUntil: "domcontentloaded" });
    await page.locator("#field").evaluate((field: HTMLElement, value) => { field.style.height = value; field.style.maxWidth = "100%"; }, height);
    await page.locator("#field").focus();
    await expect(page.locator("gloss-writing-panel")).toBeAttached({ timeout: 15_000 });
    cdp = await context!.newCDPSession(page);
    await cdp.send("Accessibility.enable");
    await cdp.send("DOM.enable");
    return page;
  };
  try {
    context = await launchBrowser(path.join(workspace, "words-profile"));
    await guardBrowserNetwork(context, appRequests, blockedRequests);
    const worker = await waitForWorker(context);
    await saveServerAddress(context, extensionIdOf(worker), appOrigin);
    blockedRequests.length = 0;
    const appPage = await context.newPage();
    await appPage.goto(`${appOrigin}/privacy`, { waitUntil: "domcontentloaded" });
    const learnerId = await appPage.evaluate(async () => {
      await fetch("/api/access/local", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: "{}" });
      return ((await (await fetch("/api/me")).json()) as { learner: { id: string } }).learner.id;
    });
    practiseWords(learnerId, ["postpone", "reluctant", "clarify"]);
    await appPage.close();

    const page = await open("180px");
    await typeFixtureText(page, "#field", sentence);
    await badge("1 suggestion");
    await captureState(page, "word-underline");
    const box = (await page.locator("#field").boundingBox())!;
    await page.mouse.move(box.x + 160, box.y + 26, { steps: 5 });
    await expect.poll(async () => Boolean(await findAxNode(cdp!, "dialog", (name) => name === "Writing suggestion")), { timeout: 10_000 }).toBe(true);
    await captureState(page, "word-card");
    await page.mouse.move(5, 5);
    await page.keyboard.press("Escape");
    await openPanel(cdp!);
    await captureState(page, "word-window");
    const paid = appRequests.filter((request) => request.path === "/api/proofread" && !isMemoryOnly(request.body)
      && (bodyText(request.body) === sentence || bodySentences(request.body).includes(sentence)));
    expect(paid, "one request for the finished sentence").toHaveLength(1);
    expect(appRequests.filter((request) => request.path === "/api/learning")).toEqual([]);
    await clickAxNode(cdp!, "button", (name) => name.startsWith("Accept suggestion 1"));
    await expect(page.locator("#field")).toHaveValue("We have to postpone the meeting.");
    await cdp!.detach();
    await page.close();

    const whole = await open("330px");
    await typeFixtureText(whole, "#field", letter);
    // Two mistakes; apart from them the heavy sentence and two words.
    await badge("2 corrections and 3 suggestions");
    await whole.waitForTimeout(1_500);
    await captureState(whole, "letter-underlines");
    await openPanel(cdp!);
    await captureState(whole, "letter-window");
    expect(appRequests.filter((request) => request.path === "/api/learning")).toEqual([]);
    expect(blockedRequests, "the test must not reach a remote origin or provider").toEqual([]);
  } finally {
    await (cdp as CDPSession | null)?.detach().catch(() => undefined);
    await context?.close().catch(() => undefined);
  }
});
