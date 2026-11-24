import { chromium } from "@playwright/test";
import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const runFile = promisify(execFile);

// The owner types this text on the real Mac app engine and sees only instant
// underlines: no count, no sentence card. The regression was the engine
// address: the background re-discovers it through the Mac app bridge, but the
// router's view of the server went stale a few seconds after typing started,
// so every sentence check failed with "settings".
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

const FIXTURE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Engine connection fixture</title>
  <style>
    body { margin: 0; padding: 48px; font: 16px/24px Arial, sans-serif; background: #fff; }
    #sample { display: block; box-sizing: border-box; width: 560px;
      height: 120px; padding: 10px 12px; border: 2px solid #667;
      font: 16px/24px "Courier New", monospace; background: #fff; }
  </style>
</head>
<body>
  <label for="sample">Writing sample</label>
  <textarea id="sample"></textarea>
</body>
</html>`;

type ApiRequest = { method: string; path: string; body: unknown; session: string | null };
type AxNode = { role?: { value?: string }; name?: { value?: string }; backendDOMNodeId?: number; ignored?: boolean };
type CdpNode = {
  nodeName?: string;
  backendNodeId?: number;
  attributes?: string[];
  children?: CdpNode[];
  shadowRoots?: CdpNode[];
  contentDocument?: CdpNode;
};
type ViewBox = { x: number; y: number; width: number; height: number };

const SESSION_TOKEN = "bridge-fixture-token1";

function cors(res: ServerResponse, origin: string): void {
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Headers", "Accept, Content-Type, X-Gloss-Learner, X-Gloss-Session");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Vary", "Origin");
}

function json(res: ServerResponse, status: number, body: unknown, origin: string): void {
  cors(res, origin || "*");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.writeHead(status);
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  if (!chunks.length) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function descendants(node: CdpNode): CdpNode[] {
  return [
    ...(node.children ?? []),
    ...(node.shadowRoots ?? []),
    ...(node.contentDocument ? [node.contentDocument] : []),
  ].flatMap((child) => [child, ...descendants(child)]);
}

function attr(node: CdpNode, name: string): string | undefined {
  const index = node.attributes?.indexOf(name) ?? -1;
  return index >= 0 ? node.attributes?.[index + 1] : undefined;
}

async function boxOf(cdp: CDPSession, backendNodeId: number): Promise<ViewBox> {
  const box = (await cdp.send("DOM.getBoxModel", { backendNodeId })) as {
    model: { border: number[] };
  };
  const xs = box.model.border.filter((_, i) => i % 2 === 0);
  const ys = box.model.border.filter((_, i) => i % 2 === 1);
  return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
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

async function axNodes(cdp: CDPSession): Promise<AxNode[]> {
  await cdp.send("Accessibility.enable");
  const result = (await cdp.send("Accessibility.getFullAXTree")) as { nodes: AxNode[] };
  return result.nodes.filter((node) => node.ignored !== true);
}

async function waitAx(cdp: CDPSession, role: string, matches: (name: string) => boolean, timeout = 30_000): Promise<AxNode> {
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

async function axNames(cdp: CDPSession): Promise<string[]> {
  return (await axNodes(cdp)).map((node) => `${node.role?.value}:${node.name?.value}`);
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

test.describe("sentence suggestions through the Mac app connection path", () => {
  let packageParent = "";
  let profileParent = "";
  let engine: Server | null = null;
  let fixture: Server | null = null;
  let bridge: Server | null = null;
  const apiRequests: ApiRequest[] = [];

  test.beforeAll(async () => {
    // A free bridge port: the owner's Mac app already answers on 47931 and
    // must never be disturbed, so the packaged test copy points at its own
    // fixture bridge instead. Only files in the temp package are rewritten.
    const portProbe = createServer();
    await listen(portProbe, 0, "127.0.0.1");
    const bridgePort = (portProbe.address() as { port: number }).port;
    await closeServer(portProbe);
    packageParent = await mkdtemp(path.join(tmpdir(), "gloss-engine-connection-package-"));
    const output = path.join(packageParent, "extension");
    await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? "",
        NODE_ENV: process.env.NODE_ENV ?? "test",
        GLOSS_EXTENSION_PACKAGE_OUT: output,
      },
    });
    const rewritePort = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir)) {
        const full = path.join(dir, entry);
        if ((await stat(full)).isDirectory()) {
          await rewritePort(full);
        } else if (/\.(m?js|json)$/.test(entry)) {
          const text = await readFile(full, "utf8");
          if (text.includes("47931")) await writeFile(full, text.split("47931").join(String(bridgePort)));
        }
      }
    };
    await rewritePort(output);
    await readFile(path.join(output, "manifest.json"), "utf8");

    engine = createServer(async (req, res) => {
      const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
      if (req.method === "OPTIONS") {
        cors(res, origin || "*");
        res.writeHead(204);
        res.end();
        return;
      }
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const session = typeof req.headers["x-gloss-session"] === "string" ? req.headers["x-gloss-session"] : null;
      const body = await readBody(req);
      apiRequests.push({ method: req.method ?? "GET", path: pathname, body, session });
      if (req.method === "GET" && pathname === "/api/me") {
        json(res, 200, {
          learner: { id: "engine-fixture-learner" },
          aiEnabled: true,
          accessMode: "hosted",
          quotas: { proofread: { used: 0, limit: 100 } },
        }, origin);
        return;
      }
      if (pathname === "/api/expressions") {
        json(res, 200, { expressions: [] }, origin);
        return;
      }
      if (pathname === "/api/words/today" && req.method === "GET") {
        json(res, 200, { day: "2026-11-23", words: [], ownWords: [] }, origin);
        return;
      }
      if (pathname === "/api/ai-settings") {
        json(res, 200, { providers: [] }, origin);
        return;
      }
      if (pathname === "/api/learning") {
        json(res, 200, { suggestions: [] }, origin);
        return;
      }
      if (pathname === "/api/expressions/writing") {
        json(res, 200, { expressionIds: [] }, origin);
        return;
      }
      if (pathname === "/api/detect") {
        const sentences = (body as { sentences?: Array<{ hash?: string }> } | null)?.sentences ?? [];
        json(res, 200, {
          sentences: sentences.map((sentence) => ({
            hash: sentence.hash,
            needs_correction: 1,
            needs_clarity: 0,
            needs_word_choice: 0,
          })),
        }, origin);
        return;
      }
      if (pathname === "/api/proofread") {
        const text = (body as { text?: unknown } | null)?.text;
        if (typeof text !== "string") {
          json(res, 400, { error: { code: "invalid_request" } }, origin);
          return;
        }
        const suggestions = HUNKS.filter((hunk) => text.includes(hunk.original)).map((hunk) => {
          const start = text.indexOf(hunk.original);
          return {
            id: `engine-${start}-${start + hunk.original.length}`,
            source: "ai",
            category: "error",
            start,
            end: start + hunk.original.length,
            original: hunk.original,
            replacement: hunk.replacement,
            reason: "Engine fixture correction.",
            meaningChange: false,
          };
        });
        json(res, 200, { checkRunId: "engine-fixture-run", textHash: "d".repeat(64), suggestions }, origin);
        return;
      }
      if (pathname.startsWith("/api/suggestions/")) {
        json(res, 200, {}, origin);
        return;
      }
      json(res, 404, { error: { code: "not_found" } }, origin);
    });
    await listen(engine, 0, "127.0.0.1");
    const enginePort = (engine.address() as { port: number }).port;
    const engineOrigin = `http://127.0.0.1:${enginePort}`;

    fixture = createServer((req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(FIXTURE);
    });
    await listen(fixture, 0, "127.0.0.1");
    const fixturePort = (fixture.address() as { port: number }).port;

    // The Mac app bridge: the only way the extension learns the engine
    // address. The stored settings keep the default hosted server, exactly
    // like on the owner's machine.
    bridge = createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname === "/" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("gloss");
        return;
      }
      if (pathname === "/connection" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ origin: engineOrigin, sessionToken: SESSION_TOKEN }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await listen(bridge, bridgePort, "127.0.0.1");
    (globalThis as { __glossEngineOrigins?: { engine: string; fixture: string } }).__glossEngineOrigins = {
      engine: engineOrigin,
      fixture: `http://127.0.0.1:${fixturePort}`,
    };
  });

  test.afterAll(async () => {
    if (engine) await closeServer(engine);
    if (fixture) await closeServer(fixture);
    if (bridge) await closeServer(bridge);
    engine = fixture = bridge = null;
    if (packageParent) await rm(packageParent, { recursive: true, force: true });
    if (profileParent) await rm(profileParent, { recursive: true, force: true });
  });

  test("typing reaches the engine through the bridge and shows badge 3 with a sentence card", async () => {
    test.setTimeout(180_000);
    const origins = (globalThis as { __glossEngineOrigins?: { engine: string; fixture: string } }).__glossEngineOrigins;
    if (!origins) throw new Error("Engine fixture did not start");
    profileParent = await mkdtemp(path.join(tmpdir(), "gloss-engine-connection-profile-"));
    const extensionPath = path.join(packageParent, "extension");
    const context = await chromium.launchPersistentContext(path.join(profileParent, "profile"), {
      channel: "chromium",
      headless: true,
      args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
    });
    try {
      const page = await context.newPage();
      await page.goto(origins.fixture, { waitUntil: "domcontentloaded" });
      const field = page.locator("#sample");
      await field.focus();
      // The discovered engine address used to go stale seconds after typing
      // started, so every sentence check failed with "settings" while the
      // learner kept typing.
      await page.waitForTimeout(6500);
      await field.pressSequentially(SAMPLE_TEXT, { delay: 12 });
      await expect(field).toHaveValue(SAMPLE_TEXT);

      const cdp = await context.newCDPSession(page);
      await cdp.send("DOM.enable");
      // The sentence check must reach the engine on its own: opening the
      // panel first would re-probe the bridge through an unrelated request
      // and hide the stale-cache failure this test guards against.
      {
        const deadline = Date.now() + 15_000;
        for (;;) {
          if (apiRequests.some((request) => request.path === "/api/detect")) break;
          if (Date.now() > deadline) {
            throw new Error(
              `No /api/detect reached the engine; requests so far: ${JSON.stringify(apiRequests.map((request) => request.path))}`,
            );
          }
          await page.waitForTimeout(200);
        }
      }
      // A flagged sentence is proofread without opening anything: typing
      // alone must reach /api/proofread, light the badge and offer the card.
      // On the owner's machine only detect arrived and the screen stayed empty.
      {
        const deadline = Date.now() + 30_000;
        for (;;) {
          if (apiRequests.some((request) => request.path === "/api/proofread")) break;
          if (Date.now() > deadline) {
            throw new Error(
              `No /api/proofread reached the engine; requests so far: ${JSON.stringify(apiRequests.map((request) => request.path))}`,
            );
          }
          await page.waitForTimeout(200);
        }
      }
      // The badge counts the sentence fixes while the panel stays closed.
      await waitAx(cdp, "button", (name) => name === "Open gloss writing suggestions, 3 open", 30_000);
      // Hover the first underline: the sentence card offers the correction.
      {
        const underline = await firstUnderlineBox(cdp);
        if (!underline) throw new Error("No underline to hover");
        await page.mouse.move(underline.x + Math.max(1, underline.width / 2), underline.y + 1);
        await waitAx(cdp, "dialog", (name) => name === "Writing suggestion", 15_000);
        // Put the hover card away so the panel steps below start clean.
        await page.keyboard.press("Escape");
        await page.mouse.move(60, 60);
        await page.waitForTimeout(500);
      }
      // Each panel step is retried until its visible effect sticks: analyses
      // landing mid-click re-render the panel and a single click can miss.
      for (let attempt = 0; attempt < 6; attempt += 1) {
        try {
          await pressAx(cdp, page, "button", (name) => name.startsWith("Open gloss writing suggestions"));
        } catch { /* The badge re-rendered under the click; try again. */ }
        try {
          await waitAx(cdp, "dialog", (name) => name === "Writing suggestions", 5_000);
          break;
        } catch { /* Missed a re-render; try again. */ }
        if (attempt === 5) throw new Error("The writing dialog did not open");
      }
      let expanded = false;
      for (let attempt = 0; attempt < 6 && !expanded; attempt += 1) {
        try {
          await pressAx(cdp, page, "button", (name) => name === "Show more");
        } catch { /* The compact window re-rendered under the click; try again. */ }
        await page.waitForTimeout(1000);
        expanded = (await axNames(cdp)).some((name) => name.startsWith("tab:AI"));
      }
      if (!expanded) throw new Error("The panel did not expand");
      let aiOpen = false;
      for (let attempt = 0; attempt < 6 && !aiOpen; attempt += 1) {
        await clickAxMouse(cdp, "tab", (name) => name === "AI" || name.startsWith("AI "));
        try {
          await waitAx(cdp, "tabpanel", (name) => name === "AI suggestions", 5_000);
          aiOpen = true;
        } catch { /* The tab click missed a re-render; try again. */ }
      }
      if (!aiOpen) throw new Error("The AI tab did not open");
      // Wait for every sentence analysis so the panel no longer re-renders
      // under the close click.
      await waitAx(cdp, "button", (name) => name === "Replace go with went");
      await waitAx(cdp, "button", (name) => name === "Replace buyed a with bought an");
      await waitAx(cdp, "button", (name) => name === "Replace of with have");
      let closed = false;
      for (let attempt = 0; attempt < 6 && !closed; attempt += 1) {
        await clickAxMouse(cdp, "button", (name) => name === "Close writing suggestions");
        await page.waitForTimeout(1500);
        closed = !(await axNames(cdp)).some((name) => name === "dialog:Writing suggestions");
      }
      if (!closed) throw new Error("The panel did not close");

      const badge = await waitAx(cdp, "button", (name) => name === "Open gloss writing suggestions, 3 open");
      expect(badge.backendDOMNodeId).toBeDefined();

      // Hover the first underline: the sentence card offers the correction.
      const underline = await firstUnderlineBox(cdp);
      if (!underline) throw new Error("No underline to hover");
      await page.mouse.move(underline.x + Math.max(1, underline.width / 2), underline.y + 1);
      await waitAx(cdp, "dialog", (name) => name === "Writing suggestion", 15_000);

      const detectCalls = apiRequests.filter((request) => request.path === "/api/detect");
      const proofreadCalls = apiRequests.filter((request) => request.path === "/api/proofread");
      expect(detectCalls.length).toBeGreaterThan(0);
      expect(proofreadCalls.length).toBeGreaterThan(0);
      // Every engine request carried the bridge session token: the answers
      // came through the Mac app connection path, not a stubbed API.
      for (const request of [...detectCalls, ...proofreadCalls]) {
        expect(request.session).toBe(SESSION_TOKEN);
      }
    } finally {
      await context.close();
    }
  });
});
