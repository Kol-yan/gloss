// The question of the first start with the packaged extension in a real
// Chromium: nothing on a page is read before "Turn on checks".
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { NO_MAC_APP, consentPages, waitForQuestion } from "./harness";

// A folder for the pictures of every state, when somebody wants to look.
const SHOTS = process.env.GLOSS_SHOTS_DIR;
const ID = "eopbffapghhildghekakcmpejicjnfib";
const PAGE = `<!doctype html><title>Page</title><p>A reluctant reader.</p>
<textarea id=field style="width:400px;height:120px">He go to school every day.</textarea>`;

type Values = Record<string, unknown>;
type Extension = {
  storage: { local: { get(keys: null): Promise<Values>; clear(): Promise<void> } };
  tabs: { query(filter: object): Promise<Array<{ id: number }>> };
  contextMenus: { onClicked: { dispatch(info: object, tab: object): void } };
};

let root = "";
let extensionPath = "";
let server: Server;
let origin = "";
let context: BrowserContext | null = null;
// What reached the address a person could have set under Advanced.
let requests: string[] = [];

test.beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "gloss-consent-"));
  extensionPath = path.join(root, "extension");
  await promisify(execFile)(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: extensionPath },
  });
  server = createServer((request, response) => {
    requests.push(request.url ?? "");
    response.setHeader("content-type", "text/html").end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
test.afterAll(async () => {
  server.close();
  await rm(root, { recursive: true, force: true });
});
test.beforeEach(() => { requests = []; });
test.afterEach(async () => { await context?.close(); context = null; });

const RULES = NO_MAC_APP.replace("NOTFOUND", "NOTFOUND, MAP gloss.li ~NOTFOUND");

/** A browser that has the extension from its start. The same `profile` is the same person. */
async function browser(profile: string): Promise<{ context: BrowserContext; worker: Worker }> {
  context = await chromium.launchPersistentContext(path.join(root, profile), {
    channel: "chromium", headless: true, args: [RULES, `--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
  });
  return { context, worker: context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker") };
}

/** What an installation, a reload and an update do in a browser that is already open. */
async function load(into: BrowserContext): Promise<void> {
  const session = await into.browser()!.newBrowserCDPSession();
  await session.send("Extensions.loadUnpacked", { path: extensionPath });
  await session.detach();
}

const stored = (worker: Worker) => worker.evaluate(() => (globalThis as unknown as { chrome: Extension }).chrome.storage.local.get(null));

async function open(into: BrowserContext): Promise<Page> {
  const page = await into.newPage();
  await page.goto(origin);
  return page;
}

async function write(page: Page): Promise<void> {
  await page.bringToFront();
  await page.locator("#field").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" She have two freinds.");
}

const checked = (page: Page) => expect.poll(async () => [
  await page.locator("#field.gloss-extension-owned").count(), await page.locator("gloss-writing-panel").count(),
], { timeout: 30_000 }).toEqual([1, 1]);

/** Long enough for a check to have started, drawn or sent something. */
async function untouched(page: Page): Promise<void> {
  await write(page);
  await page.waitForTimeout(2_500);
  expect(await page.locator(".gloss-extension-owned, gloss-writing-panel, gloss-ui").count()).toBe(0);
  expect(requests.filter((url) => url !== "/" && url !== "/favicon.ico")).toEqual([]);
}

async function popup(into: BrowserContext): Promise<Page> {
  const page = await into.newPage();
  await page.setViewportSize({ width: 320, height: 600 });
  await page.goto(`chrome-extension://${ID}/popup.html`);
  return page;
}

async function shots(page: Page, name: string, sizes: Record<string, { width: number; height: number }>): Promise<void> {
  if (!SHOTS) return;
  for (const [label, size] of Object.entries(sizes)) {
    await page.setViewportSize(size);
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.screenshot({ path: path.join(SHOTS, `C-${name}-${label}-${scheme}.png`) });
    }
  }
}

test("a new copy asks first, and Turn on checks works in tabs from before the installation", async () => {
  context = await chromium.launchPersistentContext(path.join(root, "installed-later"), {
    channel: "chromium", headless: true, ignoreDefaultArgs: ["--disable-extensions"], args: [RULES, "--enable-unsafe-extension-debugging"],
  });
  const before = await open(context);
  await load(context);
  await expect.poll(() => consentPages(context!).length, { timeout: 20_000 }).toBe(1);
  const [question] = consentPages(context);
  await expect(question.getByRole("heading", { level: 1 })).toHaveText("Turn on writing checks?");
  await expect(question.locator("body")).toHaveCSS("font-family", /^"Avenir Next"/u);
  await shots(question, "consent", { desktop: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } });
  await untouched(before);
  const after = await open(context);
  await untouched(after);

  await Promise.all([question.waitForEvent("close"), question.getByRole("button", { name: "Turn on checks" }).click()]);
  // Nobody reloads anything.
  for (const page of [before, after]) {
    await write(page);
    await checked(page);
  }
});

test("Not now leaves checks off after a restart too, and the menu turns them on with one press", async () => {
  let { worker, ...first } = await browser("refused");
  await waitForQuestion(first.context, worker);
  const [question] = consentPages(first.context);
  // The question may be the only tab left. Its answer must not close the browser.
  for (const other of first.context.pages()) if (other !== question) await other.close();
  await Promise.all([question.waitForEvent("close"), question.getByRole("button", { name: "Not now" }).click()]);
  await expect.poll(() => first.context.pages().length).toBe(1);
  expect(await stored(worker)).toEqual({ consentAsked: true });
  await untouched(await open(first.context));
  await first.context.close();

  ({ worker, ...first } = await browser("refused"));
  const page = await open(first.context);
  await untouched(page);
  expect(consentPages(first.context)).toHaveLength(0);
  expect(await stored(worker)).toEqual({ consentAsked: true });

  const menu = await popup(first.context);
  await expect(menu.getByText("gloss reads nothing until you turn them on.")).toBeVisible();
  await expect(menu.getByRole("switch")).toHaveCount(0);
  // The font of the design, not the one Chrome gives to extension pages.
  await expect(menu.locator("body")).toHaveCSS("font-family", /^"Avenir Next"/u);
  await shots(menu, "popup-not-now", { popup: { width: 320, height: 209 } });
  await menu.getByRole("button", { name: "Turn on checks" }).click();
  await expect(menu.getByRole("switch", { name: "Check text with the browser extension" })).toBeChecked();
  await shots(menu, "popup-after-turning-on", { popup: { width: 320, height: 420 } });
  await write(page);
  await checked(page);
  // From here it is the ordinary switch: off is off, and the first question is settled.
  await menu.bringToFront();
  await menu.getByRole("switch", { name: "Check text with the browser extension" }).click();
  await expect(page.locator(".gloss-extension-owned")).toHaveCount(0);
  await menu.reload();
  await expect(menu.getByRole("switch", { name: "Check text with the browser extension" })).not.toBeChecked();
});

test("a closed question counts as no, and the menu items lead back to it", async () => {
  const { context: own, worker } = await browser("closed");
  await waitForQuestion(own, worker);
  await consentPages(own)[0].close();
  const page = await open(own);
  await untouched(page);
  for (const menuItemId of ["gloss-add-word", "gloss-check-selection"]) {
    await worker.evaluate(async (item) => {
      const { chrome } = globalThis as unknown as { chrome: Extension };
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      chrome.contextMenus.onClicked.dispatch({ menuItemId: item, selectionText: "reluctant", frameId: 0 }, tab!);
    }, menuItemId);
    // The second item finds the question that is already open.
    await expect.poll(() => consentPages(own).length).toBe(1);
  }
  await page.waitForTimeout(500);
  expect(consentPages(own)).toHaveLength(1);
  expect(own.pages().filter((other) => other.url().includes("text="))).toEqual([]);
  expect(await stored(worker)).toEqual({ consentAsked: true });

  // Settings has the same switch: it answers, and the open question goes away.
  const settings = await own.newPage();
  await settings.goto(`chrome-extension://${ID}/options.html`);
  const box = settings.getByRole("checkbox", { name: "Check my writing on all sites" });
  await expect(box).not.toBeChecked();
  await box.click();
  await expect.poll(() => consentPages(own).length).toBe(0);
  await write(page);
  await checked(page);
});

test("an update leaves a working copy on and asks nothing, and does not turn on a copy nobody answered", async () => {
  context = await chromium.launchPersistentContext(path.join(root, "updated"), {
    channel: "chromium", headless: true, ignoreDefaultArgs: ["--disable-extensions"], args: [RULES, "--enable-unsafe-extension-debugging"],
  });
  const page = await open(context);
  await load(context);
  await expect.poll(() => consentPages(context!).length, { timeout: 20_000 }).toBe(1);
  await consentPages(context)[0].close();
  await load(context);
  await page.waitForTimeout(1_500);
  expect(consentPages(context)).toHaveLength(0);
  await untouched(page);

  // A copy from before the question kept no value while its checks were on.
  const worker = context.serviceWorkers().at(-1)!;
  await worker.evaluate(() => (globalThis as unknown as { chrome: Extension }).chrome.storage.local.clear());
  await load(context);
  await write(page);
  await checked(page);
  expect(consentPages(context)).toHaveLength(0);
});
