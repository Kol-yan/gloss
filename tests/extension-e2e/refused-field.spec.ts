// A field that gloss leaves alone: the toolbar popup says why. The popup is opened as a page, and
// told which tab it belongs to, because a test cannot press the toolbar button.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { startHarness } from "./harness";

const SHOTS = process.env.GLOSS_SHOTS_DIR;
const FIELDS = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Fields</title>
<style>textarea, input, iframe { display: block; width: 300px; height: 60px; margin: 12px; } #small { height: 20px; }</style>
<input id="password" type="password"><textarea id="recovery" aria-label="Recovery codes"></textarea>
<input id="email" type="email"><input id="count" type="number"><textarea id="off" data-gramm="false"></textarea>
<input id="small"><textarea id="postcard" aria-label="Write a postcard"></textarea><div id="host"></div>
<iframe id="frame" srcdoc="<input id='inner' type='password'>"></iframe>
<script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<input id="shadowed" type="password">';</script></html>`;
const SECRET = "This field is not checked. It looks like a field for a password, card or code.";
const CHECKED = "Text fields are checked after you pause typing.";

test("the popup says why the field with the cursor is not checked", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "gloss-refused-field-"));
  const extensionPath = path.join(folder, "package");
  await promisify(execFile)(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: extensionPath },
  });
  const harness = await startHarness({ fixtureHtml: FIELDS, extensionPath });
  try {
    const { page, context, worker, extensionId } = harness;
    const tabId = await worker.evaluate(async () => {
      const { chrome } = globalThis as unknown as { chrome: { tabs: { query(filter: object): Promise<Array<{ id: number }>> } } };
      return (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id;
    });
    const popup = await context.newPage();
    await popup.addInitScript((id) => {
      (globalThis as unknown as { chrome: { tabs: { query: unknown } } }).chrome.tabs.query = async () => [{ id }];
    }, tabId);
    const says = async (selector: string, line: string, shot?: string) => {
      await (selector === "#inner" ? page.frameLocator("#frame").locator(selector) : page.locator(selector)).focus();
      await popup.goto(`chrome-extension://${extensionId}/popup.html`);
      await expect(popup.locator("#checks-status"), selector).toHaveText(line);
      if (!SHOTS || !shot) return;
      for (const [label, width] of [["desktop", 1280], ["phone", 390]] as const) {
        await popup.setViewportSize({ width, height: 520 });
        await popup.screenshot({ path: path.join(SHOTS, `X-popup-${shot}-${label}.png`) });
      }
    };
    await says("#password", SECRET, "secret");
    await says("#recovery", SECRET);
    await says("#shadowed", SECRET);
    await says("#inner", SECRET);
    await says("#email", "This field is not checked. It is for a name, address or contact.", "personal");
    await says("#count", "This field is not checked. It is for a search, number or date.", "structured");
    await says("#off", "This field is not checked. The site turned writing checks off in it.", "site");
    await says("#small", "This field is not checked. It is too small for underlines.", "small");
    await says("#postcard", CHECKED);
  } finally {
    await harness.close();
    await rm(folder, { recursive: true, force: true });
  }
});
