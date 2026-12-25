// The stages the published pictures are taken on: the built extension on a
// local page and the real dictation bar of the Mac app. Nothing here reaches a
// provider or the internet; the extension harness refuses every other address.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Browser, Locator, Page } from "@playwright/test";
import { buildSync } from "esbuild";
import { startHarness, type ApiRequest, type ApiResponse, type Harness, type HarnessOptions } from "../extension-e2e/harness";

const runFile = promisify(execFile);

/** The extension as it is packaged, with open shadow roots so a script can point at what it draws. */
export async function buildShotExtension(): Promise<{ dir: string; remove(): Promise<void> }> {
  const parent = await mkdtemp(path.join(tmpdir(), "gloss-shots-extension-"));
  const dir = path.join(parent, "extension");
  await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts", "--test-runtime"], {
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: dir },
  });
  for (const relative of ["content/panel.js", "content/ui.js"]) {
    const file = path.join(dir, relative);
    const source = await readFile(file, "utf8");
    if (!source.includes('mode: "closed"')) throw new Error(`No closed shadow root in ${relative}`);
    await writeFile(file, source.replaceAll('mode: "closed"', 'mode: "open"'));
  }
  return { dir, remove: () => rm(parent, { recursive: true, force: true }) };
}

// An account without a model: everything on the picture comes from the checker
// on the device. A caller may add a saved word.
function quietApi(request: ApiRequest): ApiResponse | undefined {
  if (request.path === "/api/me" || request.path === "/probe") return undefined;
  if (request.path === "/api/expressions/writing") return { body: { expressionIds: [] } };
  if (request.path === "/api/expressions") return { body: { expressions: [] } };
  if (request.path === "/api/learning") return { body: { suggestions: [] } };
  if (request.path === "/api/detect") {
    const sentences = (request.body as { sentences?: Array<{ hash: string }> } | null)?.sentences ?? [];
    return { body: { sentences: sentences.map(({ hash }) => ({ hash, needs_correction: 0, needs_clarity: 0, needs_word_choice: 0 })) } };
  }
  if (request.path === "/api/proofread") return { body: { textHash: "a".repeat(64), suggestions: [], unknown: [] } };
  return { status: 404, body: { error: { code: "not_found" } } };
}

export function openExtension(
  extensionPath: string,
  html: string,
  options: Pick<HarnessOptions, "viewport" | "deviceScaleFactor"> & { api?: (request: ApiRequest) => ApiResponse | undefined } = {},
): Promise<Harness> {
  const { api, ...rest } = options;
  return startHarness({
    deviceScaleFactor: 2, ...rest, extensionPath, fixtureHtml: html, checkerReady: true,
    onApiRequest: (request) => api?.(request) ?? quietApi(request),
  });
}

/** Red lines only: advice and saved words have lines of their own. */
export const underlines = (page: Page): Locator => page.locator("gloss-ui .gs-line:not(.is-ai):not(.is-learning):not(.is-waiting)");
export const badge = (page: Page): Locator => page.getByRole("button", { name: /^Open gloss writing suggestions/ });
export const card = (page: Page): Locator => page.getByRole("dialog", { name: "Writing suggestion", exact: true });

/** The red lines, and the number on the badge. */
export async function redCount(page: Page): Promise<{ lines: number; badge: number }> {
  return { lines: await underlines(page).count(), badge: Number((await badge(page).innerText()).trim() || 0) };
}

/** Waits until the page shows `count` red lines and the badge says the same. */
export async function waitForRed(page: Page, count: number): Promise<void> {
  const deadline = Date.now() + 30_000;
  let seen = { lines: -1, badge: -1 };
  while (Date.now() < deadline) {
    seen = await redCount(page).catch(() => seen);
    if (seen.lines === count && seen.badge === count) return;
    await page.waitForTimeout(100);
  }
  throw new Error(`Expected ${count} red lines and ${count} on the badge, got ${JSON.stringify(seen)}`);
}

const BRIDGE = `
window.__listeners = {};
window.__TAURI__ = {
  core: { invoke: () => Promise.resolve(null) },
  event: { emit: () => Promise.resolve() },
  webviewWindow: { getCurrentWebviewWindow: () => ({
    listen: (name, handler) => { (window.__listeners[name] ||= []).push(handler); return Promise.resolve(() => {}); },
  }) },
};`;

export interface PillState { phase: string; text: string; level?: number; elapsedMs?: number }

/** The dictation bar: desktop/dictation.html with its own styles and script, on a transparent page. */
export async function openDictationBar(browser: Browser): Promise<{ page: Page; show(state: PillState): Promise<void>; close(): Promise<void> }> {
  const script = buildSync({ entryPoints: ["desktop/src/island.ts"], bundle: true, write: false, format: "esm", target: "es2022" }).outputFiles[0].text;
  const files: Record<string, [string, string]> = {
    "/dictation.html": ["text/html", await readFile("desktop/dictation.html", "utf8")],
    "/src/styles.css": ["text/css", await readFile("desktop/src/styles.css", "utf8")],
    "/src/island.ts": ["text/javascript", script],
    "/brand/logo.svg": ["image/svg+xml", await readFile("desktop/public/brand/logo.svg", "utf8")],
  };
  const server = createServer((request, response) => {
    const file = files[request.url ?? ""];
    response.writeHead(file ? 200 : 404, { "content-type": file?.[0] ?? "text/plain" });
    response.end(file?.[1]);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const page = await browser.newPage({ viewport: { width: 440, height: 152 }, deviceScaleFactor: 2, colorScheme: "light" });
  await page.addInitScript(BRIDGE);
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/dictation.html`);
  await page.waitForFunction(() => "dictation-island-state" in (window as unknown as { __listeners: object }).__listeners);
  return {
    page,
    async show(state) {
      const payload = { recordingId: 1, level: 0.5, elapsedMs: 5000, maxDurationSeconds: 300, appName: "Notes", appIcon: null, mode: "stream", anchor: null, ...state };
      await page.evaluate((next) => {
        const listeners = (window as unknown as { __listeners: Record<string, Array<(event: { payload: unknown }) => void>> }).__listeners;
        for (const handler of listeners["dictation-island-state"] ?? []) handler({ payload: next });
      }, payload);
      await page.waitForTimeout(600);
    },
    async close() { await page.close(); server.close(); },
  };
}
