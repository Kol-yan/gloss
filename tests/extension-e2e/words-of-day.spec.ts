import { expect, test, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness, type ApiRequest, type ApiResponse, type Harness } from "./harness";

const runFile = promisify(execFile);
const FIXTURE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Words of the day</title>
<style>body{margin:24px;font:16px/1.5 system-ui,sans-serif;color:#203139;background:#fffdf9}textarea{box-sizing:border-box;width:min(560px,calc(100vw - 48px));height:120px;padding:12px;border:1px solid #7d8a8f;border-radius:8px;font:16px/1.5 system-ui,sans-serif}@media(prefers-color-scheme:dark){body{color:#e9efef;background:#14191b}textarea{color:#e9efef;background:#1f282b;border-color:#526462}}</style></head>
<body><label for="study">Writing field</label><textarea id="study" aria-label="Writing field"></textarea></body></html>`;
const OWN_USE_FIXTURE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Own use mark spacing</title>
<style>body{margin:24px;font:16px/1.5 system-ui,sans-serif;color:#203139;background:#fffdf9}#study{box-sizing:border-box;width:min(560px,calc(100vw - 48px));height:120px;padding:12px;border:1px solid #7d8a8f;border-radius:8px;font:16px/1.5 system-ui,sans-serif;white-space:pre-wrap;overflow:auto}@media(prefers-color-scheme:dark){body{color:#e9efef;background:#14191b}#study{color:#e9efef;background:#1f282b;border-color:#526462}}</style></head>
<body><div id="study" role="textbox" aria-label="Writing field" contenteditable="true"></div></body></html>`;
const WORDS = [
  { id: "saved-id", text: "bottleneck", reason: "You saved this core word; you know it but have not used it yourself yet.", usedToday: false },
  { id: "starter-id", text: "take off", reason: "This common word is ready for independent use.", usedToday: false },
  { id: "word-check-id", text: "leave", reason: "You marked this common word as known but unused.", usedToday: false },
];
const OWN_WORDS = WORDS.map(({ id, text }) => ({ id, text }));
const CAPTURES = [
  { name: "desktop-light", viewport: { width: 1365, height: 900 }, color: "light" as const },
  { name: "desktop-dark", viewport: { width: 1365, height: 900 }, color: "dark" as const },
  { name: "phone-light", viewport: { width: 390, height: 844 }, color: "light" as const },
  { name: "phone-dark", viewport: { width: 390, height: 844 }, color: "dark" as const },
];
const SCREEN_LAYOUTS: Record<string, number[]> = {
  "no-overlay": [0, 1, 2, 3],
  mark: [1, 2],
};

let packageParent = "";
let diagnosticPackage = "";
let screenshotDirectory = "";
let instance: Harness | null = null;

async function buildDiagnosticPackage(): Promise<{ parent: string; diagnostic: string }> {
  const parent = await mkdtemp(path.join(tmpdir(), "gloss-wave12-words-package-"));
  const production = path.join(parent, "production");
  const diagnostic = path.join(parent, "diagnostic-open-roots");
  try {
    await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: production },
    });
    await cp(production, diagnostic, { recursive: true });
    for (const relative of ["content/panel.js", "content/ui.js"]) {
      const file = path.join(diagnostic, relative);
      const source = await readFile(file, "utf8");
      if (!source.includes('mode: "closed"')) throw new Error(`Closed shadow root not found in ${relative}`);
      await writeFile(file, source.replaceAll('mode: "closed"', 'mode: "open"'));
    }
  } catch (error) {
    await rm(parent, { recursive: true, force: true });
    throw error;
  }
  return { parent, diagnostic };
}

function response(request: ApiRequest): ApiResponse | undefined {
  if (request.path === "/api/words/today" && request.method === "GET") {
    return { body: { day: "2026-11-17", words: WORDS, ownWords: OWN_WORDS } };
  }
  if (request.path === "/api/words/today" && request.method === "POST") {
    const body = request.body as { documentId?: unknown; wordIds?: unknown } | null;
    const ids = Array.isArray(body?.wordIds) ? body.wordIds : [];
    return { body: {
      day: "2026-11-17",
      recorded: ids,
      words: WORDS.map((word) => ({ ...word, usedToday: ids.includes(word.id) })),
    } };
  }
  if (request.path === "/api/learning") return { body: { suggestions: [] } };
  if (request.path === "/api/expressions") return { body: { expressions: [] } };
  if (request.path === "/api/expressions/writing") return { body: { expressionIds: [] } };
  if (request.path === "/api/me") return { body: {
    learner: { id: "e3-fixture-learner", displayName: "Fixture learner" },
    aiEnabled: true, accessMode: "hosted", quotas: { proofread: { used: 0, limit: 100 } },
  } };
  if (request.path === "/probe") return { body: { ok: true } };
  return undefined;
}

async function start(options: {
  viewport?: { width: number; height: number };
  clockTime?: string;
  fixtureHtml?: string;
  onApiRequest?: (request: ApiRequest) => ApiResponse | undefined | Promise<ApiResponse | undefined>;
} = {}): Promise<Harness> {
  return startHarness({
    extensionPath: diagnosticPackage,
    fixtureHtml: options.fixtureHtml ?? FIXTURE,
    ...options,
    onApiRequest: options.onApiRequest ?? response,
  });
}

async function capture(page: Page, state: string, beforeCapture?: () => Promise<void>): Promise<void> {
  for (const index of SCREEN_LAYOUTS[state] ?? [0, 3]) {
    const layout = CAPTURES[index];
    await page.setViewportSize(layout.viewport);
    await page.emulateMedia({ colorScheme: layout.color });
    await beforeCapture?.();
    await page.screenshot({
      path: path.join(screenshotDirectory, `Q-extension-words-${state}-${layout.name}.png`),
      fullPage: false,
      animations: "disabled",
    });
  }
}

async function captureE(page: Page, name: string): Promise<void> {
  const raw = process.env.GLOSS_WAVE26_E_SHOTS_DIR?.trim() ?? "";
  if (!raw) return;
  const directory = path.resolve(raw);
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: path.join(directory, name), fullPage: false, animations: "disabled" });
}

async function focus(page: Page) {
  const field = page.getByRole("textbox", { name: "Writing field" });
  await field.focus();
  await expect(page.getByRole("button", { name: /^Open gloss writing suggestions/ })).toBeVisible();
  return field;
}

async function pauseClock(page: Page): Promise<void> {
  const future = await page.evaluate(() => Date.now() + 60_000);
  await page.clock.pauseAt(new Date(future));
}

async function expectNoForeignRequests(instance: Harness): Promise<void> {
  // The service worker may probe the loopback local-server discovery
  // endpoint; like panel.spec.ts, tolerate only that benign probe.
  const discovery = (url: string): boolean => {
    try {
      const parsed = new URL(url);
      return parsed.hostname === "127.0.0.1" && (parsed.pathname === "/connection" || parsed.pathname === "/");
    } catch {
      return false;
    }
  };
  expect(instance.deniedRequests.filter((request) => !(request.serviceWorker && discovery(request.url)))).toEqual([]);
  expect(instance.requests.filter((request) => request.serviceWorker && !request.allowed && !discovery(request.url))).toEqual([]);
}

test.describe.configure({ mode: "serial", timeout: 120_000 });

test.beforeAll(async () => {
  const built = await buildDiagnosticPackage();
  packageParent = built.parent;
  diagnosticPackage = built.diagnostic;
  screenshotDirectory = process.env.GLOSS_WAVE12_SHOTS?.trim()
    ? path.resolve(process.env.GLOSS_WAVE12_SHOTS)
    : await mkdtemp(path.join(tmpdir(), "gloss-wave12-words-shots-"));
  await mkdir(screenshotDirectory, { recursive: true });
});

test.afterAll(async () => {
  await instance?.close();
  if (packageParent) await rm(packageParent, { recursive: true, force: true });
});

test.afterEach(async () => {
  await instance?.close();
  instance = null;
});

test("shows no floating today's words overlays, keeps own-use marks and the My words list", async () => {
  instance = await start({ viewport: CAPTURES[0].viewport, clockTime: "2026-11-17T10:00:00.000Z" });
  const page = instance.page;
  await page.emulateMedia({ colorScheme: "light" });
  const field = await focus(page);
  await expect.poll(() => instance?.apiRequests.filter((request) => request.path === "/api/words/today" && request.method === "GET").length ?? 0)
    .toBeGreaterThan(0);
  await pauseClock(page);

  await field.pressSequentially("x");
  // No once-per-day floating reminder pill may appear while typing.
  await expect(page.locator("gloss-ui .today-reminder[role='status']")).toHaveCount(0);
  await page.clock.runFor(6_000);
  await expect(page.locator("gloss-ui .today-reminder[role='status']")).toHaveCount(0);
  await capture(page, "no-overlay");

  // No badge-hover tooltip may appear either: today's words live in the
  // panel's My words section only.
  const widget = page.getByRole("button", { name: /^Open gloss writing suggestions/ });
  await expect(widget).toBeVisible();
  await widget.hover();
  await expect(page.locator("gloss-ui .today-tip[role='tooltip']")).toHaveCount(0);
  await page.mouse.move(4, 4);

  // Reload and check again: still no floating reminder for the same UTC day.
  await page.clock.resume();
  await page.reload();
  await expect.poll(() => instance?.apiRequests.filter((request) => request.path === "/api/words/today").length ?? 0)
    .toBeGreaterThan(0);
  const reloadedField = await focus(page);
  const reloadedWidget = page.getByRole("button", { name: /^Open gloss writing suggestions/ });
  await reloadedWidget.click();
  await page.getByRole("button", { name: "Show more" }).click();
  // The request may be served from the worker cache after reload. Wait for
  // the visible word row so the typing check starts after data is ready.
  await expect(page.locator("gloss-writing-panel .gs-section-row[aria-label='bottleneck, not yet']")).toBeVisible();
  await reloadedWidget.click();
  await reloadedField.focus();
  await pauseClock(page);
  await reloadedField.pressSequentially("bottlenecks ");
  await expect(page.locator("gloss-ui .today-reminder[role='status']")).toHaveCount(0);
  await expect.poll(() => instance?.apiRequests.filter((request) =>
    request.path === "/api/words/today" && request.method === "POST").length ?? 0).toBe(1);
  await expect(reloadedField).toHaveValue("bottlenecks ");
  await reloadedWidget.hover();
  await expect(page.locator("gloss-ui .today-tip[role='tooltip']")).toHaveCount(0);
  await page.mouse.move(4, 4);
  await expect(page.locator("gloss-ui .daily-mark").first()).toBeVisible();
  const highlight = page.locator("gloss-ui .daily-word-highlight").first();
  await expect(highlight).toBeVisible();
  const highlightBox = await highlight.boundingBox();
  const checkBox = await page.locator("gloss-ui .daily-mark").first().boundingBox();
  expect(highlightBox).not.toBeNull();
  expect(checkBox).not.toBeNull();
  expect(checkBox!.x).toBeGreaterThanOrEqual(highlightBox!.x + highlightBox!.width);
  const highlightStyle = await highlight.evaluate((element) => {
    const style = getComputedStyle(element);
    return { background: style.backgroundColor, underline: style.borderBottomWidth };
  });
  expect(highlightStyle.background).not.toBe("rgba(0, 0, 0, 0)");
  expect(highlightStyle.underline).toBe("2px");

  const typed = await field.evaluate((element) => ({
    value: (element as HTMLTextAreaElement).value,
    start: (element as HTMLTextAreaElement).selectionStart,
    end: (element as HTMLTextAreaElement).selectionEnd,
  }));
  expect(typed).toEqual({ value: "bottlenecks ", start: 12, end: 12 });

  await expect.poll(() => instance?.apiRequests.filter((request) =>
    request.path === "/api/words/today" && request.method === "POST").length ?? 0).toBe(1);
  const ownUseRequest = instance.apiRequests.find((request) => request.path === "/api/words/today" && request.method === "POST");
  expect(ownUseRequest?.body).toEqual({ documentId: expect.any(String), wordIds: ["saved-id"] });
  expect(JSON.stringify(ownUseRequest?.body)).not.toContain(typed.value);
  expect(JSON.stringify(ownUseRequest?.body)).not.toContain("bottleneck");
  // The words pipeline never carries field text: the own-use report holds
  // only ids (sentence checks via /api/proofread legitimately carry text
  // and belong to the shared check core).
  const wordsTraffic = instance.apiRequests.filter((request) => request.path === "/api/words/today");
  expect(JSON.stringify(wordsTraffic)).not.toContain(typed.value);
  expect(JSON.stringify(wordsTraffic)).not.toContain("bottlenecks");
  await expectNoForeignRequests(instance);
  await capture(page, "mark", async () => { await expect(page.locator("gloss-ui .daily-mark").first()).toBeVisible(); });
  await page.clock.runFor(2_000);
  await expect(page.locator("gloss-ui .daily-mark")).toHaveCount(0);
  const afterMark = await reloadedField.evaluate((element) => ({
    value: (element as HTMLTextAreaElement).value,
    start: (element as HTMLTextAreaElement).selectionStart,
    end: (element as HTMLTextAreaElement).selectionEnd,
  }));
  expect(afterMark).toEqual({ value: "bottlenecks ", start: 12, end: 12 });
  await page.clock.resume();

  // The suggestions window still opens over a clean field, with no floating
  // overlay covering it. (The full My words list inside the window needs a
  // finding or an extra; the suggestion pipeline currently yields none in
  // this harness, so that path is covered at the controller level instead.)
  await page.setViewportSize(CAPTURES[0].viewport);
  await page.emulateMedia({ colorScheme: "light" });
  await expect(reloadedWidget).toBeVisible();
  await reloadedWidget.evaluate((node) => (node as HTMLElement).click());
  await expect(page.getByRole("dialog", { name: "Writing suggestions" })).toBeVisible();
  await expect(page.locator("gloss-ui .today-reminder[role='status']")).toHaveCount(0);
  await expect(page.locator("gloss-ui .today-tip[role='tooltip']")).toHaveCount(0);
  await capture(page, "no-overlay");

  const dailyRequests = instance.apiRequests.filter((request) => request.path === "/api/words/today");
  expect(dailyRequests.some((request) => request.method === "GET")).toBe(true);
  expect(dailyRequests.every((request) => request.body === null
    || (typeof request.body === "object" && request.body !== null
      && Object.keys(request.body).sort().join(",") === "documentId,wordIds"))).toBe(true);
  await expectNoForeignRequests(instance);
});

test("counts reluctantly typed before the delayed daily-word response arrives", async () => {
  let releaseDailyResponse!: () => void;
  let notifyDailyRequest!: () => void;
  let dailyRequestCount = 0;
  const dailyRequestStarted = new Promise<void>((resolve) => { notifyDailyRequest = resolve; });
  const dailyResponseGate = new Promise<void>((resolve) => { releaseDailyResponse = resolve; });
  const reluctant = {
    id: "saved-reluctant",
    text: "reluctant",
    reason: "You saved this word and have not used it yourself yet.",
    usedToday: false,
  };
  const delayedResponse = async (request: ApiRequest): Promise<ApiResponse | undefined> => {
    if (request.path === "/api/words/today" && request.method === "GET") {
      dailyRequestCount++;
      if (dailyRequestCount === 1) notifyDailyRequest();
      await dailyResponseGate;
      return { body: { day: "2026-11-17", words: [reluctant], ownWords: [{ id: reluctant.id, text: reluctant.text }] } };
    }
    if (request.path === "/api/words/today" && request.method === "POST") {
      const body = request.body as { wordIds?: unknown } | null;
      const ids = Array.isArray(body?.wordIds) ? body.wordIds : [];
      return { body: {
        day: "2026-11-17",
        recorded: ids,
        words: [{ ...reluctant, usedToday: ids.includes(reluctant.id) }],
      } };
    }
    return response(request);
  };

  instance = await start({ viewport: CAPTURES[0].viewport, onApiRequest: delayedResponse });
  try {
    const field = await focus(instance.page);
    await dailyRequestStarted;
    await field.pressSequentially("She acted reluctantly.");
    expect(instance.apiRequests.filter((request) => request.path === "/api/words/today" && request.method === "POST"))
      .toHaveLength(0);
    releaseDailyResponse();
    await expect.poll(() => instance?.apiRequests.filter((request) =>
      request.path === "/api/words/today" && request.method === "POST").length ?? 0).toBeGreaterThan(0);
    const ownUse = instance.apiRequests.find((request) => request.path === "/api/words/today" && request.method === "POST");
    expect(ownUse?.body).toEqual({ documentId: expect.any(String), wordIds: [reluctant.id] });
    expect(JSON.stringify(ownUse?.body)).not.toContain("reluctantly");
    // Counting the word sends no text. The writing check may have sent it by now.
    const besidesChecks = instance.apiRequests.filter((request) => request.path !== "/api/proofread");
    expect(JSON.stringify(besidesChecks)).not.toContain("She acted reluctantly.");
    expect(await field.inputValue()).toBe("She acted reluctantly.");
    await expectNoForeignRequests(instance);
  } finally {
    releaseDailyResponse();
  }
});

test("keeps the own-use checkmark clear of the next letter without changing the field", async () => {
  const word = {
    id: "saved-bring-in",
    text: "bring in",
    reason: "You saved this word and have not used it yourself yet.",
    usedToday: false,
  };
  const ownUseResponse = (request: ApiRequest): ApiResponse | undefined => {
    if (request.path === "/api/words/today" && request.method === "GET") {
      return { body: { day: "2026-11-17", words: [word], ownWords: [{ id: word.id, text: word.text }] } };
    }
    if (request.path === "/api/words/today" && request.method === "POST") {
      const ids = (request.body as { wordIds?: unknown } | null)?.wordIds;
      const used = Array.isArray(ids) && ids.includes(word.id);
      return { body: { day: "2026-11-17", recorded: used ? [word.id] : [], words: [{ ...word, usedToday: used }] } };
    }
    return response(request);
  };

  instance = await start({
    viewport: CAPTURES[0].viewport,
    clockTime: "2026-11-17T10:00:00.000Z",
    fixtureHtml: OWN_USE_FIXTURE,
    onApiRequest: ownUseResponse,
  });
  const page = instance.page;
  await page.emulateMedia({ colorScheme: "light" });
  const field = page.getByRole("textbox", { name: "Writing field" });
  await field.focus();
  await expect.poll(() => instance?.apiRequests.filter((request) =>
    request.path === "/api/words/today" && request.method === "GET").length ?? 0).toBeGreaterThan(0);
  await pauseClock(page);
  await field.pressSequentially("brought in a");
  await expect.poll(() => instance?.apiRequests.filter((request) =>
    request.path === "/api/words/today" && request.method === "POST").length ?? 0).toBe(1);

  async function expectMarkClearOfNextLetter(): Promise<void> {
    const mark = page.locator("gloss-ui .daily-mark").first();
    await expect(mark).toBeVisible();
    let markBox: { x: number; y: number; width: number; height: number } | null = null;
    await expect.poll(async () => {
      markBox = await mark.boundingBox();
      return markBox !== null;
    }).toBe(true);
    const nextLetter = await field.evaluate((element) => {
      const text = element.textContent ?? "";
      const index = text.lastIndexOf("a");
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let offset = 0;
      let node = walker.nextNode();
      while (node) {
        const content = node.textContent ?? "";
        if (index >= offset && index < offset + content.length) {
          const range = document.createRange();
          range.setStart(node, index - offset);
          range.setEnd(node, index - offset + 1);
          const rect = range.getBoundingClientRect();
          return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
        }
        offset += content.length;
        node = walker.nextNode();
      }
      return null;
    });
    expect(markBox).not.toBeNull();
    expect(nextLetter).not.toBeNull();
    const overlaps = markBox!.x < nextLetter!.right && markBox!.x + markBox!.width > nextLetter!.left
      && markBox!.y < nextLetter!.bottom && markBox!.y + markBox!.height > nextLetter!.top;
    expect(overlaps).toBe(false);
    expect(await field.textContent()).toBe("brought in a");
  }

  await expectMarkClearOfNextLetter();
  await captureE(page, "E-own-use-desktop.png");
  await page.setViewportSize({ width: 390, height: 844 });
  await expectMarkClearOfNextLetter();
  await captureE(page, "E-own-use-phone.png");
  await expectNoForeignRequests(instance);
});

test("measures actual keyboard input time with the feature and a baseline control", async () => {
  const samples: Record<string, number[]> = { with: [], without: [] };
  const baselinePath = process.env.GLOSS_WAVE12_BASELINE_EXTENSION?.trim();
  const emptyExtension = baselinePath ? "" : await mkdtemp(path.join(tmpdir(), "gloss-wave12-empty-extension-"));
  const extensionPath = baselinePath ? path.resolve(baselinePath) : path.join(emptyExtension, "extension");
  if (!baselinePath) {
    await mkdir(extensionPath, { recursive: true });
    await writeFile(path.join(extensionPath, "manifest.json"), JSON.stringify({
      manifest_version: 3,
      name: "Feature-off typing control",
      version: "1.0.0",
      permissions: ["storage"],
      background: { service_worker: "worker.js" },
    }));
    await writeFile(path.join(extensionPath, "worker.js"), "chrome.runtime.onInstalled.addListener(() => {});\n");
  }
  try {
    for (const mode of ["with", "without"] as const) {
      const current = mode === "with"
        ? await start({ viewport: { width: 1280, height: 800 } })
        : await startHarness({
          extensionPath,
          fixtureHtml: FIXTURE,
          viewport: { width: 1280, height: 800 },
          onApiRequest: response,
        });
      const page = current.page;
      if (mode === "with" || baselinePath) await focus(page);
      await page.evaluate(() => {
        const input = document.querySelector("#study") as HTMLTextAreaElement;
        (window as Window & { __keyTimes?: number[] }).__keyTimes = [];
        input.addEventListener("input", (event) => {
          if (event.isTrusted) (window as Window & { __keyTimes?: number[] }).__keyTimes?.push(performance.now());
        });
      });
      const field = page.getByRole("textbox", { name: "Writing field" });
      for (let index = 0; index < 5; index += 1) {
        await field.focus();
        await field.press("Control+A");
        await field.press("Backspace");
        await field.pressSequentially("bottlenecks take off leave ");
        const gaps = await page.evaluate(() => {
          const times = (window as Window & { __keyTimes?: number[] }).__keyTimes ?? [];
          (window as Window & { __keyTimes?: number[] }).__keyTimes = [];
          return times.slice(1).map((at, index) => at - times[index]);
        });
        samples[mode].push(...gaps);
      }
      await current.close();
      if (instance === current) instance = null;
    }
  } finally {
    if (emptyExtension) await rm(emptyExtension, { recursive: true, force: true });
  }
  const summarize = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    return {
      inputs: values.length,
      meanMsPerKey: Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(3)),
      medianMsPerKey: Number(sorted[Math.floor(sorted.length / 2)]?.toFixed(3) ?? 0),
    };
  };
  const result = { withFeature: summarize(samples.with), withoutFeature: summarize(samples.without) };
  console.log(`W-TYPING-COST ${JSON.stringify(result)}`);
  expect(result.withFeature.inputs).toBeGreaterThan(100);
  expect(result.withoutFeature.inputs).toBeGreaterThan(100);
});
