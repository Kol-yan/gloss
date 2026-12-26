// After a fix the caret must stay where the person was writing, so the next
// typed letters land there and not after the corrected word.
import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness, type Harness } from "./harness";

const TEXT = "This is somthing good. My sister like tea.";
const FIXED = "This is something good. My sister like tea.";
const style = "box-sizing:border-box;width:600px;height:90px;margin:20px;display:block;font:16px/24px Arial";
const fixtureHtml = `<!doctype html><html lang="en"><body>
  <textarea id="area" style="${style}"></textarea>
  <input id="line" type="text" style="${style}">
  <div id="rich" contenteditable="true" style="${style};border:1px solid"></div>
</body></html>`;

let harness: Harness | null = null;
let packageParent = "";
test.describe.configure({ timeout: 90_000 });
// The packaged extension carries the device-local checker the test relies on.
test.beforeAll(async () => {
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-caret-package-"));
  await promisify(execFile)(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: path.join(packageParent, "extension") },
  });
});
test.afterAll(async () => { if (packageParent) await rm(packageParent, { recursive: true, force: true }); });
test.beforeEach(async () => {
  harness = await startHarness({ extensionPath: path.join(packageParent, "extension"), fixtureHtml });
});
test.afterEach(async () => { await harness?.close(); harness = null; });

type AxNode = { role?: { value?: string }; name?: { value?: string }; backendDOMNodeId?: number };

async function button(cdp: CDPSession, name: string): Promise<AxNode | undefined> {
  const { nodes } = await cdp.send("Accessibility.getFullAXTree") as { nodes: AxNode[] };
  return nodes.find((node) => node.role?.value === "button" && node.name?.value === name);
}

async function hoverWord(page: Page, id: string): Promise<void> {
  const box = (await page.locator(id).boundingBox())!;
  const x = await page.evaluate(() => {
    const context = document.createElement("canvas").getContext("2d")!;
    context.font = "16px Arial";
    return context.measureText("This is som").width;
  });
  const y = id === "#line" ? box.y + box.height / 2 : box.y + 14;
  await page.mouse.move(box.x + 300, box.y + box.height + 6);
  await page.mouse.move(box.x + x, y, { steps: 4 });
}

type Case = { id: string; rest: string };
// In a long text the window follows only when typing rests, and the text is not
// read again for every step. The fix, the caret and Undo are the same.
const REST = `\n${"The rest of a long letter goes on like this. ".repeat(200)}`;
const CASES: Case[] = [
  ...["#area", "#line", "#rich"].map((id) => ({ id, rest: "" })),
  ...["#area", "#rich"].map((id) => ({ id, rest: REST })),
];

for (const { id, rest } of CASES) {
  test(`typing goes on at the caret after a fix in ${id}${rest ? " with a long text" : ""}`, async () => {
    const { page } = harness!;
    await page.goto(harness!.fixtureOrigin);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Accessibility.enable");
    if (rest) {
      await page.locator(id).evaluate((el, text) => {
        if (el instanceof HTMLTextAreaElement) el.value = text;
        else el.replaceChildren(document.createElement("br"), Object.assign(document.createElement("div"), { textContent: text.trim() }));
      }, rest);
      await page.locator(id).evaluate((el) => {
        (el as HTMLElement).focus();
        if (el instanceof HTMLTextAreaElement) el.setSelectionRange(0, 0);
        else document.getSelection()!.collapse(el, 0);
      });
    } else await page.click(id);
    await page.keyboard.type(TEXT);
    const accept = "Accept: somthing to something";
    await expect.poll(async () => {
      await hoverWord(page, id);
      await page.waitForTimeout(500);
      return Boolean(await button(cdp, accept));
    }, { timeout: 30_000 }).toBe(true);
    const node = (await button(cdp, accept))!;
    const { model } = await cdp.send("DOM.getBoxModel", { backendNodeId: node.backendDOMNodeId! });
    const [left, top, right, , , bottom] = model.border;
    await page.mouse.click((left + right) / 2, (top + bottom) / 2);
    const text = () => page.locator(id).evaluate((el) =>
      (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement ? el.value : (el as HTMLElement).innerText).replace(/\u00a0/g, " ").split("\n")[0]);
    await expect.poll(text).toBe(FIXED);
    await page.keyboard.type(" Yes");
    await expect.poll(text).toBe(`${FIXED} Yes`);
    if (!rest) return;
    // The browser's own Undo takes back the letters and then the fix.
    await expect.poll(async () => {
      await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
      return text();
    }).toBe(TEXT);
  });
}
