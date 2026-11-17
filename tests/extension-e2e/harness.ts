import { chromium, type BrowserContext, type Page, type Route, type Worker } from "@playwright/test";
import { build } from "esbuild";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

export type ApiRequest = { method: string; path: string; body: unknown; learnerId: string | null };
export type ApiResponse = { status?: number; body: unknown };
export type RoutedRequest = { url: string; method: string; serviceWorker: boolean; allowed: boolean };

export type Harness = {
  context: BrowserContext;
  page: Page;
  worker: Worker;
  extensionId: string;
  fixtureOrigin: string;
  apiOrigin: string;
  requests: RoutedRequest[];
  apiRequests: ApiRequest[];
  deniedRequests: RoutedRequest[];
  close(): Promise<void>;
};

export type HarnessOptions = {
  extensionPath?: string;
  legacyChecks?: boolean;
  userDataDir?: string;
  fixtureHtml?: string;
  viewport?: { width: number; height: number };
  hasTouch?: boolean;
  onApiRequest?: (request: ApiRequest) => ApiResponse | undefined | Promise<ApiResponse | undefined>;
};

const FIXTURE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Local extension fixture</title>
  <style>
    body { margin: 0; min-height: 1400px; font: 16px/1.5 Arial, sans-serif; }
    .field { display: block; box-sizing: border-box; width: 260px; height: 88px; margin: 24px; padding: 9px 12px; border: 2px solid #667; font: 16px/24px "Courier New", monospace; }
    #single { height: 34px; white-space: nowrap; }
    #vertical-scroll { white-space: pre; }
    #rich { box-sizing: border-box; width: 260px; min-height: 44px; margin: 24px; padding: 9px 12px; border: 2px solid #667; font: 16px/24px "Courier New", monospace; }
    #clipper { position: absolute; left: 420px; top: 160px; width: 170px; height: 46px; overflow: hidden; }
    #clipped { position: absolute; left: -16px; top: -16px; margin: 0; width: 260px; height: 76px; }
    #scaled { transform: scale(1.25); transform-origin: top left; }
  </style>
</head>
<body>
  <textarea class="field" id="apply">goed then goed</textarea>
  <input class="field" id="single" value="I goed home.">
  <textarea class="field" id="unicode">Café 👩🏽‍💻 I goed here.</textarea>
  <textarea class="field" id="wrapped">One two three four five six seven goed nine ten eleven twelve.</textarea>
  <textarea class="field" id="scrolled" wrap="off">One two three four five six seven goed nine ten eleven twelve.</textarea>
  <textarea class="field" id="vertical-scroll" wrap="off">first line\nsecond line\nthird line\nfourth goed line\nfifth line</textarea>
  <div id="moving"><textarea class="field" id="moving-field">One two three four five six seven goed nine ten eleven twelve.</textarea></div>
  <div id="clipper"><textarea class="field" id="clipped">goed I home, and more text.</textarea></div>
  <div id="scaled"><textarea class="field" id="scaled-field">One two three four five six seven goed nine ten eleven twelve.</textarea></div>
  <textarea class="field" id="insert">I went home</textarea>
  <div class="field" contenteditable="true" id="rich">I <b>goed</b> home.</div>
  <div class="field" contenteditable="false" tabindex="0" id="not-editable">I goed here.</div>
  <div class="field ace_editor" contenteditable="true" tabindex="0" id="ace">I goed here.</div>
  <div class="field monaco-editor" contenteditable="true" tabindex="0" id="monaco">I goed here.</div>
  <div id="shadow-host"></div>
  <p id="phrase">Quick <strong>brown</strong> fox jumps.</p>
  <p id="hidden-phrase" hidden>Quick brown fox sleeps.</p>
  <p id="editable-phrase" contenteditable="true">Quick brown fox edits.</p>
  <div id="cm-root"></div>
  <script src="/codemirror.js"></script>
  <script>
    const fieldRoot = document.getElementById("shadow-host").attachShadow({ mode: "open" });
    const shadowField = document.createElement("textarea");
    shadowField.id = "shadow-input";
    shadowField.value = "I goed in shadow.";
    fieldRoot.append(shadowField);
  </script>
</body>
</html>`;

function json(res: ServerResponse, status: number, body: unknown, origin: string): void {
  res.writeHead(status, {
    "Access-Control-Allow-Origin": origin || "null",
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Headers": "Accept, Content-Type, X-Gloss-Learner",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    Vary: "Origin",
  });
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

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") reject(new Error("Loopback server did not bind to a TCP port"));
      else resolve(address.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function defaultApiResponse(request: ApiRequest): ApiResponse {
  if (request.path === "/probe") return { body: { ok: true } };
  if (request.path === "/api/me") {
    return {
      body: {
        learner: { id: "e3-fixture-learner", displayName: "Fixture learner" },
        aiEnabled: true,
        accessMode: "hosted",
        quotas: { proofread: { used: 0, limit: 100 } },
      },
    };
  }
  if (request.path === "/api/expressions") {
    return { body: { expressions: [{ expression: { text: "quick brown fox", meaning: "a test phrase" } }] } };
  }
  if (request.path === "/api/proofread") {
    const text = (request.body as { text?: unknown } | null)?.text;
    if (typeof text !== "string") return { status: 400, body: { error: { code: "invalid_request" } } };
    if (text === "I went home") {
      const at = text.length;
      return {
        body: {
          textHash: "a".repeat(64),
          suggestions: [{
            id: `fixture-insert-${at}`,
            category: "error",
            start: at,
            end: at,
            original: "",
            replacement: ",",
            reason: "Add punctuation.",
            meaningChange: false,
          }],
        },
      };
    }
    const start = text.indexOf("goed");
    return {
      body: {
        textHash: "a".repeat(64),
        suggestions: start < 0 ? [] : [{
          id: `fixture-${start}`,
          category: "error",
          start,
          end: start + 4,
          original: "goed",
          replacement: "good",
          reason: "Use the correct form.",
          meaningChange: false,
        }],
      },
    };
  }
  if (/^\/api\/suggestions\/[^/]+$/.test(request.path)) return { body: {} };
  return { status: 404, body: { error: { code: "not_found" } } };
}

async function makeLegacyTestPackage(sourcePath: string, tempRoot: string): Promise<string> {
  const target = path.join(tempRoot, "extension-e3-test");
  await cp(sourcePath, target, { recursive: true });
  const manifestPath = path.join(target, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    content_scripts: { js: string[] }[];
  };
  const scripts = manifest.content_scripts[0]?.js;
  if (!scripts) throw new Error("Extension content script entry is missing");
  const controllerFiles = new Set(["content/writing-controller.js", "content/panel.js"]);
  const withoutNewController = scripts.filter((script) => !controllerFiles.has(script));
  const ensureAfter = (script: string, after: string) => {
    const index = withoutNewController.indexOf(script);
    if (index !== -1) return;
    const afterIndex = withoutNewController.indexOf(after);
    if (afterIndex === -1) throw new Error(`Cannot place ${script} after ${after}`);
    withoutNewController.splice(afterIndex + 1, 0, script);
  };
  ensureAfter("content/checks.js", "content/geometry.js");
  ensureAfter("content/main.js", "content/checks.js");
  const starter = "content/e3-test-start.js";
  const mainIndex = withoutNewController.indexOf("content/main.js");
  withoutNewController.splice(mainIndex + 1, 0, starter);
  manifest.content_scripts[0].js = withoutNewController;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(path.join(target, starter), `(() => {
    const ext = globalThis.browser ?? globalThis.chrome;
    globalThis.glossChecks?.setEnabled(true, (message) => ext.runtime.sendMessage(message), {
      open() {},
      async saveMeaning() { return false; },
    });
    void globalThis.glossHighlight?.start((force) => ext.runtime.sendMessage({ type: "words", force }));
  })();\n`);
  for (const file of ["content/ui.js", "content/highlight.js"]) {
    const filePath = path.join(target, file);
    const source = await readFile(filePath, "utf8");
    await writeFile(filePath, source.replaceAll('mode: "closed"', 'mode: "open"'));
  }
  return target;
}

async function buildCodeMirrorFixture(): Promise<string> {
  const result = await build({
    stdin: {
      contents: `import { EditorView } from "@codemirror/view";
new EditorView({ parent: document.querySelector("#cm-root"), doc: "I goed home." });\n`,
      resolveDir: process.cwd(),
      sourcefile: "codemirror-fixture.js",
      loader: "js",
    },
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2020",
    write: false,
  });
  return result.outputFiles[0].text;
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "gloss-extension-e2e-"));
  const requests: RoutedRequest[] = [];
  const apiRequests: ApiRequest[] = [];
  const deniedRequests: RoutedRequest[] = [];
  const codemirror = await buildCodeMirrorFixture();
  const fixtureHtml = options.fixtureHtml ?? FIXTURE_HTML;
  let fixtureOrigin = "";
  let apiOrigin = "";
  let extensionOrigin = "";

  const fixtureServer = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", fixtureOrigin || "http://127.0.0.1").pathname;
    res.setHeader("Cache-Control", "no-store");
    if (pathname === "/codemirror.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(codemirror);
      return;
    }
    if (pathname !== "/" && pathname !== "/fixture.html") {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(fixtureHtml);
  });

  const apiServer = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", apiOrigin || "http://127.0.0.1").pathname;
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : extensionOrigin;
    if (req.method === "OPTIONS") {
      json(res, 204, {}, origin);
      return;
    }
    const learnerHeader = req.headers["x-gloss-learner"];
    const request: ApiRequest = {
      method: req.method ?? "GET",
      path: pathname,
      body: await readBody(req),
      learnerId: typeof learnerHeader === "string" ? learnerHeader : null,
    };
    apiRequests.push(request);
    const custom = await options.onApiRequest?.(request);
    const response = custom ?? defaultApiResponse(request);
    json(res, response.status ?? 200, response.body, origin);
  });

  let context: BrowserContext | null = null;
  let packagePath: string | null = null;
  let ownsPackage = false;
  let isClosed = false;
  try {
    const [fixturePort, apiPort] = await Promise.all([listen(fixtureServer), listen(apiServer)]);
    fixtureOrigin = `http://127.0.0.1:${fixturePort}`;
    apiOrigin = `http://127.0.0.1:${apiPort}`;

    if (options.legacyChecks) {
      const sourcePath = options.extensionPath ?? path.resolve(process.cwd(), "extension");
      packagePath = await makeLegacyTestPackage(sourcePath, tempRoot);
      ownsPackage = true;
    } else {
      packagePath = options.extensionPath ?? path.resolve(process.cwd(), "extension");
    }

    const profilePath = options.userDataDir ?? path.join(tempRoot, "profile");
    context = await chromium.launchPersistentContext(profilePath, {
      channel: "chromium",
      headless: true,
      ...(options.viewport ? { viewport: options.viewport } : {}),
      ...(options.hasTouch ? { hasTouch: true } : {}),
      args: [
        `--disable-extensions-except=${packagePath}`,
        `--load-extension=${packagePath}`,
      ],
    });
    const allowedOrigins = new Set([fixtureOrigin, fixtureOrigin.replace("127.0.0.1", "localhost"), apiOrigin]);
    await context.route("**/*", async (route: Route) => {
      const request = route.request();
      const url = request.url();
      let allowed = false;
      try {
        const parsed = new URL(url);
        allowed = parsed.protocol === "chrome-extension:"
          || (parsed.protocol === "file:" && parsed.pathname.startsWith(packagePath ?? ""))
          || allowedOrigins.has(parsed.origin);
      } catch {
        allowed = false;
      }
      const routed = {
        url,
        method: request.method(),
        serviceWorker: Boolean(request.serviceWorker()),
        allowed,
      };
      requests.push(routed);
      if (allowed) await route.continue();
      else {
        deniedRequests.push(routed);
        await route.abort("blockedbyclient");
      }
    });

    let worker = context.serviceWorkers()[0];
    if (!worker) worker = await context.waitForEvent("serviceworker", { timeout: 15_000 });
    const extensionId = new URL(worker.url()).host;
    extensionOrigin = `chrome-extension://${extensionId}`;
    await worker.evaluate(async (origin) => {
      const chromeApi = (globalThis as typeof globalThis & {
        chrome: { storage: { local: { set(value: Record<string, unknown>): Promise<void> } } };
      }).chrome;
      await chromeApi.storage.local.set({
        appOrigin: origin,
        expectedIdentity: { learnerId: "e3-fixture-learner", origin },
        checksEnabled: true,
        checksOffSites: [],
      });
    }, apiOrigin);

    // Prove that a fetch from the extension service worker crosses the same
    // context route used to enforce the closed network allowlist.
    const probe = await worker.evaluate(async (origin) => {
      const response = await fetch(`${origin}/probe`, { method: "POST", credentials: "include" });
      return response.ok;
    }, apiOrigin);
    if (!probe || !requests.some((request) => request.url === `${apiOrigin}/probe` && request.serviceWorker && request.allowed)) {
      throw new Error("Browser context routing did not intercept the extension service worker probe");
    }

    const page = await context.newPage();
    await page.goto(fixtureOrigin, { waitUntil: "domcontentloaded" });
    return {
      context,
      page,
      worker,
      extensionId,
      fixtureOrigin,
      apiOrigin,
      requests,
      apiRequests,
      deniedRequests,
      async close() {
        if (isClosed) return;
        isClosed = true;
        await context?.close();
        await closeServer(fixtureServer);
        await closeServer(apiServer);
        await rm(tempRoot, { recursive: true, force: true });
        if (!ownsPackage) packagePath = null;
      },
    };
  } catch (error) {
    await context?.close().catch(() => undefined);
    await closeServer(fixtureServer);
    await closeServer(apiServer);
    await rm(tempRoot, { recursive: true, force: true });
    throw error;
  }
}
