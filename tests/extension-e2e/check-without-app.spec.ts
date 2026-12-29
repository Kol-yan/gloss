// "Check with gloss" on a computer without the Mac app: the person stays on the page and
// reads what is missing. The real menu cannot be opened by a test, so its click event is sent.
import path from "node:path";
import { expect, test } from "@playwright/test";
import { startHarness, type Harness } from "./harness";

const SHOTS = process.env.GLOSS_SHOTS_DIR;

type MenuEvent = { dispatch(info: object, tab: object): void };
type Extension = {
  storage: { local: { set(values: object): Promise<void> } };
  tabs: { query(filter: object): Promise<Array<{ id: number }>> };
  contextMenus: { onClicked: MenuEvent };
};

test("Check with gloss stays on the page and offers the Mac app", async () => {
  let harness: Harness | null = null;
  try {
    harness = await startHarness();
    const { page, worker, context } = harness;
    await expect(page.locator("textarea").first()).toBeVisible();
    const before = page.url();
    const tabs = context.pages().length;
    await worker.evaluate(async () => {
      const { chrome } = globalThis as unknown as { chrome: Extension };
      await chrome.storage.local.set({ appOrigin: "https://gloss.li" });
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      chrome.contextMenus.onClicked.dispatch({ menuItemId: "gloss-check-selection", selectionText: "He go to school yesterday." }, tab!);
    });
    // The message lives in a closed shadow root, so only its place can be asked for.
    await expect.poll(() => page.evaluate(() => {
      const { innerWidth, innerHeight } = window;
      return document.elementFromPoint(innerWidth - 40, innerHeight - 40)?.tagName ?? "";
    }), { timeout: 10_000 }).not.toMatch(/^(?:HTML|BODY|)$/u);
    expect(page.url()).toBe(before);
    expect(context.pages()).toHaveLength(tabs);
    if (SHOTS) {
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.screenshot({ path: path.join(SHOTS, `S-check-with-gloss-no-app-${scheme}.png`) });
      }
    }
    expect(harness.deniedRequests.filter((request) => /text=|capture=/u.test(request.url))).toEqual([]);
  } finally {
    await harness?.close();
  }
});

test("Add to My words sends nothing without the Mac app", async () => {
  let harness: Harness | null = null;
  try {
    harness = await startHarness();
    const { page, worker } = harness;
    await expect(page.locator("textarea").first()).toBeVisible();
    await worker.evaluate(async () => {
      const { chrome } = globalThis as unknown as { chrome: Extension };
      await chrome.storage.local.set({ appOrigin: "https://gloss.li" });
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      chrome.contextMenus.onClicked.dispatch({ menuItemId: "gloss-add-word", selectionText: "reluctant", frameId: 0 }, tab!);
    });
    await expect.poll(() => page.evaluate(() => {
      const { innerWidth, innerHeight } = window;
      return document.elementFromPoint(innerWidth - 40, innerHeight - 40)?.tagName ?? "";
    }), { timeout: 10_000 }).not.toMatch(/^(?:HTML|BODY|)$/u);
    expect(harness.deniedRequests.filter((request) => request.url.startsWith("https://gloss.li"))).toEqual([]);
  } finally {
    await harness?.close();
  }
});
