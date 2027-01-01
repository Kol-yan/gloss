import { chromium, expect, type BrowserContext, type Page, type Route, type Worker } from "@playwright/test";
import { build } from "esbuild";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { CHECKER_READY_HTML, CHECKER_READY_PATH, HANG_MS, isCheckerReadyRequest, recordChecks, waitForChecker } from "./settling";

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
  userDataDir?: string;
  fixtureHtml?: string;
  fixturePages?: Record<string, string>;
  viewport?: { width: number; height: number };
  deviceScaleFactor?: number;
  hasTouch?: boolean;
  onApiRequest?: (request: ApiRequest) => ApiResponse | undefined | Promise<ApiResponse | undefined>;
  // Defaults keep the bundled Chromium and the --load-extension flags.
  browserChannel?: "chromium" | "chrome";
  browserArgs?: string[];
  // Branded Chrome no longer accepts --load-extension: load the unpacked
  // extension through the browser protocol (needs --enable-unsafe-extension-debugging).
  loadExtensionWithCdp?: boolean;
  // Starts the on-device checker before the fixture opens. For specs about
  // drawing; the first start itself has its own spec, worker-lifecycle.
  checkerReady?: boolean;
};

// The extension asks the Mac app's port as soon as the browser starts, before
// a test can close its network. For test browsers that port does not exist, so
// an app that runs on this Mac cannot change a result.
export const NO_MAC_APP = "--host-resolver-rules=MAP 127.0.0.1:47931 ~NOTFOUND";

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

type ExtensionStorage = { chrome: { storage: { local: { get(keys: null): Promise<Record<string, unknown>> } } } };
export const consentPages = (context: BrowserContext) => context.pages().filter((page) => page.url().endsWith("/consent.html"));

/** A new copy asks before it checks anything. Waits until the question is there, or was answered in this profile before. */
export async function waitForQuestion(context: BrowserContext, worker: Worker): Promise<void> {
  await expect.poll(async () => {
    const stored = await worker.evaluate(() => (globalThis as unknown as ExtensionStorage).chrome.storage.local.get(null));
    return typeof stored.checksEnabled === "boolean" || consentPages(context).length > 0;
  }, { timeout: HANG_MS }).toBe(true);
}

/** Presses "Turn on checks", as a person does right after the installation. */
export async function turnOnChecks(context: BrowserContext, worker: Worker): Promise<void> {
  await waitForQuestion(context, worker);
  const [question] = consentPages(context);
  if (!question) return;
  await Promise.all([question.waitForEvent("close"), question.getByRole("button", { name: "Turn on checks" }).click()]);
}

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
    const body = request.body as { text?: unknown; sentences?: unknown; memoryOnly?: unknown } | null;
    // Memory-only lookups omit text and carry sentences only. The default
    // mock is a warm engine memory: sentences it knows (the "goed" lesson and
    // the punctuation lesson below) come back answered, every other sentence
    // index is reported unknown, exactly like the real service.
    if (body?.memoryOnly === true) {
      const sentences = body.sentences;
      if (!Array.isArray(sentences) || !sentences.every((sentence) => typeof sentence === "string")) {
        return { status: 400, body: { error: { code: "invalid_request" } } };
      }
      const joined = sentences.join(" ");
      const suggestions: Array<Record<string, unknown>> = [];
      const unknown: number[] = [];
      let offset = 0;
      sentences.forEach((sentence, index) => {
        if (sentence === "I went home") {
          suggestions.push({
            id: `fixture-memory-insert-${offset + sentence.length}`,
            category: "error",
            start: offset + sentence.length,
            end: offset + sentence.length,
            original: "",
            replacement: ",",
            reason: "Add punctuation.",
            meaningChange: false,
          });
        } else if (sentence.includes("goed")) {
          let at = sentence.indexOf("goed");
          while (at >= 0) {
            suggestions.push({
              id: `fixture-memory-${offset + at}`,
              category: "error",
              start: offset + at,
              end: offset + at + 4,
              original: "goed",
              replacement: "good",
              reason: "Use the correct form.",
              meaningChange: false,
            });
            at = sentence.indexOf("goed", at + 4);
          }
        } else {
          unknown.push(index);
        }
        offset += sentence.length + 1;
      });
      return {
        body: {
          textHash: "a".repeat(64),
          suggestions,
          unknown,
        },
      };
    }
    const text = body?.text;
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
    // A script that keeps a page loading, for what happens before it is ready.
    if (pathname === "/slow.js") {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
        res.end("");
      }, 4_000);
      return;
    }
    if (options.checkerReady && pathname === CHECKER_READY_PATH) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(CHECKER_READY_HTML);
      return;
    }
    if (options.fixturePages && Object.hasOwn(options.fixturePages, pathname)) {
      const contentType = pathname.endsWith(".css") ? "text/css; charset=utf-8" : "text/html; charset=utf-8";
      res.writeHead(200, { "Content-Type": contentType });
      res.end(options.fixturePages[pathname]);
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
    // What starting the checker sent can arrive after the fixture has opened.
    const own = !options.checkerReady || !isCheckerReadyRequest(request.body);
    if (own) apiRequests.push(request);
    const custom = own ? await options.onApiRequest?.(request) : undefined;
    const response = custom ?? defaultApiResponse(request);
    json(res, response.status ?? 200, response.body, origin);
  });

  let context: BrowserContext | null = null;
  let packagePath: string | null = null;
  let isClosed = false;
  try {
    const [fixturePort, apiPort] = await Promise.all([listen(fixtureServer), listen(apiServer)]);
    fixtureOrigin = `http://127.0.0.1:${fixturePort}`;
    apiOrigin = `http://127.0.0.1:${apiPort}`;

    packagePath = options.extensionPath ?? path.resolve(process.cwd(), "extension");

    const profilePath = options.userDataDir ?? path.join(tempRoot, "profile");
    const cdpLoad = options.loadExtensionWithCdp === true;
    context = await chromium.launchPersistentContext(profilePath, {
      channel: options.browserChannel ?? "chromium",
      headless: true,
      // Playwright passes --disable-extensions by default, which keeps a
      // CDP-loaded unpacked extension disabled; drop it for that path only.
      ...(cdpLoad ? { ignoreDefaultArgs: ["--disable-extensions"] } : {}),
      ...(options.viewport ? { viewport: options.viewport } : {}),
      ...(options.deviceScaleFactor ? { deviceScaleFactor: options.deviceScaleFactor } : {}),
      ...(options.hasTouch ? { hasTouch: true } : {}),
      args: [
        NO_MAC_APP,
        ...(cdpLoad
          ? ["--enable-unsafe-extension-debugging"]
          : [`--disable-extensions-except=${packagePath}`, `--load-extension=${packagePath}`]),
        ...(options.browserArgs ?? []),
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

    if (cdpLoad) {
      // The closed-network allowlist above is already in place before the
      // extension's service worker starts fetching.
      const browser = context.browser();
      if (!browser) throw new Error("The persistent context exposes no browser to load the extension through");
      const session = await browser.newBrowserCDPSession();
      try {
        await session.send("Extensions.loadUnpacked", { path: packagePath });
      } finally {
        await session.detach().catch(() => undefined);
      }
    }

    // CDP-loaded extensions may start their worker only after a matching page
    // opens. Close that page so the fixture starts afresh with seeded storage.
    if (cdpLoad && !context.serviceWorkers().length) {
      const bootstrap = await context.newPage();
      await bootstrap.goto(fixtureOrigin, { waitUntil: "domcontentloaded" });
    }
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker", { timeout: HANG_MS });
    const extensionId = new URL(worker.url()).host;
    extensionOrigin = `chrome-extension://${extensionId}`;
    // A control extension without gloss (words-of-day) has no such page.
    if (existsSync(path.join(packagePath, "consent.html"))) await waitForQuestion(context, worker);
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

    // The switch is on now, so the question of the first start closes itself.
    await expect.poll(() => consentPages(context!).length, { timeout: HANG_MS }).toBe(0);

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
    if (cdpLoad) {
      for (const previous of context.pages()) {
        if (previous !== page) await previous.close();
      }
    }
    if (options.checkerReady) {
      await recordChecks({ worker });
      await page.goto(`${fixtureOrigin}${CHECKER_READY_PATH}`, { waitUntil: "domcontentloaded" });
      const cdp = await context.newCDPSession(page);
      await waitForChecker(page, cdp);
      await cdp.detach();
      apiRequests.length = 0;
    }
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
