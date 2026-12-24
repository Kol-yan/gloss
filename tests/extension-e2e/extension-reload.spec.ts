// Reloading or updating the extension must leave one working badge in a page
// that stays open, and nothing drawn by the copy that was cut off.
import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness, type Harness } from "./harness";

const fixtureHtml = `<!doctype html><html lang="en"><body>
  <div id="rich" contenteditable="true" style="width:600px;height:120px;margin:40px;border:1px solid;font:16px/24px Arial"></div>
</body></html>`;

let harness: Harness | null = null;
let packageParent = "";
test.describe.configure({ timeout: 120_000 });
test.beforeAll(async () => {
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-reload-package-"));
  await promisify(execFile)(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: path.join(packageParent, "extension") },
  });
});
test.afterAll(async () => { if (packageParent) await rm(packageParent, { recursive: true, force: true }); });
test.afterEach(async () => { await harness?.close(); harness = null; });

type DomNode = { nodeName: string; attributes?: string[]; children?: DomNode[]; shadowRoots?: DomNode[] };

async function drawn(page: Page, cdp: CDPSession): Promise<{ badges: number; lines: number; words: number }> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: DomNode };
  const classes: string[] = [];
  const visit = (node: DomNode) => {
    const at = node.attributes?.indexOf("class") ?? -1;
    if (at >= 0) classes.push(...node.attributes![at + 1].split(" "));
    for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) visit(child);
  };
  visit(root);
  // A sentence on its way to the AI has a passing line of its own.
  const waiting = classes.filter((entry) => entry === "is-waiting").length;
  const count = (name: string) => classes.filter((entry) => entry === name).length;
  return { badges: count("widget"), lines: count("gs-line") - waiting, words: await page.locator(".gloss-extension-owned").count() };
}

test("one live badge after the extension reloads under an open page", async () => {
  const extensionPath = path.join(packageParent, "extension");
  harness = await startHarness({ extensionPath, fixtureHtml, loadExtensionWithCdp: true,
    browserArgs: ["--host-resolver-rules=MAP 127.0.0.1:47931 ~NOTFOUND, MAP gloss.li ~NOTFOUND"] });
  const { context, page } = harness;
  const cdp = await context.newCDPSession(page);
  await page.click("#rich");
  await page.keyboard.type("This is somthing good.");
  await expect.poll(() => drawn(page, cdp), { timeout: 30_000 }).toEqual({ badges: 1, lines: 1, words: 1 });

  // The test's request filter can miss a worker that starts again and then
  // holds back the files of its checker. The rules above keep the network shut.
  await context.unrouteAll({ behavior: "ignoreErrors" });

  for (let round = 1; round <= 2; round += 1) {
    // Loading the same folder again is what an update does: the old copy is
    // cut off and the browser starts the new one.
    const session = await context.browser()!.newBrowserCDPSession();
    await session.send("Extensions.loadUnpacked", { path: extensionPath });
    await session.detach();
    // Nobody clicks or reloads the page: the field still has the focus. From
    // the first moment there is never a second badge or a doubled line.
    const seen: string[] = [];
    for (let look = 0; look < 40; look += 1) {
      const { badges, lines } = await drawn(page, cdp);
      if (seen.at(-1) !== `${badges} ${lines}`) seen.push(`${badges} ${lines}`);
      await page.waitForTimeout(100);
    }
    expect(seen.filter((entry) => Number(entry.split(" ")[0]) > 1 || Number(entry.split(" ")[1]) > 1), seen.join(", ")).toEqual([]);
    await expect.poll(() => drawn(page, cdp), { timeout: 20_000 }).toEqual({ badges: 1, lines: 1, words: 1 });
    await page.keyboard.type(" My freind too.");
    await expect.poll(() => drawn(page, cdp), { timeout: 20_000 }).toEqual({ badges: 1, lines: 2, words: 1 });
    await page.mouse.wheel(0, 40);
    await page.waitForTimeout(1_000);
    expect(await drawn(page, cdp)).toEqual({ badges: 1, lines: 2, words: 1 });
    await page.keyboard.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
    await page.keyboard.type("This is somthing good.");
    await expect.poll(() => drawn(page, cdp), { timeout: 20_000 }).toEqual({ badges: 1, lines: 1, words: 1 });
  }
});
