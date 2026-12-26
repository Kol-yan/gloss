import { expect, test, type CDPSession } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness } from "./harness";
import { connectionAnswered, HANG_MS, passFrames, waitForWritingChecks } from "./settling";

// The device finds "buyed" at once; AI answers later and corrects "buyed a".
// The person already points at the word, so the open card has to go on with
// the wider correction instead of disappearing under a pointer that is still.

const TEXT = "We went out and buyed a apple.";
const DEVICE_FIX = "Accept: buyed to bought";
const AI_FIX = "Accept: buyed a to bought an";
const SHOTS = process.env.GLOSS_CARD_ANSWER_SHOTS_DIR?.trim() ?? "";
const FIXTURE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Card and answer fixture</title>
<style>body { margin: 40px 20px; } textarea { box-sizing: border-box; width: min(560px, 100%); height: 140px; padding: 8px; border: 1px solid #667; font: 16px/24px "Courier New", monospace; }</style></head>
<body><textarea id="field" aria-label="Message"></textarea></body>
</html>`;

let packageParent = "";
let extensionPath = "";

test.beforeAll(async () => {
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-card-answer-package-"));
  extensionPath = path.join(packageParent, "extension");
  await promisify(execFile)(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: extensionPath },
  });
});

test.afterAll(async () => {
  if (packageParent) await rm(packageParent, { recursive: true, force: true });
});

async function buttons(cdp: CDPSession): Promise<string[]> {
  const { nodes } = await cdp.send("Accessibility.getFullAXTree") as {
    nodes: Array<{ ignored?: boolean; role?: { value?: string }; name?: { value?: string } }>;
  };
  return nodes.filter((node) => !node.ignored && node.role?.value === "button").map((node) => node.name?.value ?? "");
}

for (const viewport of [{ name: "desktop", width: 1280, height: 800 }, { name: "phone", width: 390, height: 844 }]) {
  test(`the open card goes on with the AI correction when it arrives (${viewport.name})`, async () => {
    test.setTimeout(HANG_MS * 2);
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let asked = false;
    const instance = await startHarness({
      extensionPath,
      checkerReady: true,
      fixtureHtml: FIXTURE,
      viewport: { width: viewport.width, height: viewport.height },
      async onApiRequest(request) {
        const body = request.body as { text?: string; memoryOnly?: boolean } | null;
        if (request.path !== "/api/proofread" || body?.memoryOnly || typeof body?.text !== "string") return;
        asked = true;
        await released;
        const start = body.text.indexOf("buyed a");
        return { body: { textHash: "a".repeat(64), suggestions: [{
          id: "ai-buyed", category: "error", start, end: start + "buyed a".length,
          original: "buyed a", replacement: "bought an", reason: "Use the past form.",
        }] } };
      },
    });
    try {
      const { page } = instance;
      const cdp = await instance.context.newCDPSession(page);
      await waitForWritingChecks(page);
      const field = page.locator("#field");
      await field.focus();
      await connectionAnswered(page);
      await field.pressSequentially(TEXT);
      await expect.poll(() => asked, { timeout: 30_000 }).toBe(true);

      const box = (await field.boundingBox())!;
      const letter = await page.evaluate(() => {
        const context = document.createElement("canvas").getContext("2d")!;
        context.font = getComputedStyle(document.querySelector("#field")!).font;
        return context.measureText("m").width;
      });
      const point = { x: box.x + 9 + letter * (TEXT.indexOf("buyed") + 2.5), y: box.y + 9 + 21 };
      // The device's own finding can still be on its way to the page.
      await expect(async () => {
        await page.mouse.move(point.x + 1, point.y);
        await page.mouse.move(point.x, point.y);
        await passFrames(page, 5);
        expect(await buttons(cdp)).toContain(DEVICE_FIX);
      }).toPass({ timeout: 30_000 });
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `G-card-before-ai-answer-${viewport.name}.png`) });

      // From here the pointer stays where it is.
      release();
      await expect.poll(() => buttons(cdp), { timeout: 30_000 }).toContain(AI_FIX);
      expect(await buttons(cdp)).not.toContain(DEVICE_FIX);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `G-card-after-ai-answer-${viewport.name}.png`) });

      // Dismiss is the end of the card, whatever else could be found there.
      const dismiss = await cdp.send("Accessibility.getFullAXTree") as { nodes: Array<{ role?: { value?: string }; name?: { value?: string }; backendDOMNodeId?: number }> };
      const node = dismiss.nodes.find((item) => item.role?.value === "button" && item.name?.value === "Dismiss")!;
      const { model } = await cdp.send("DOM.getBoxModel", { backendNodeId: node.backendDOMNodeId! });
      await page.mouse.click((model.content[0] + model.content[4]) / 2, (model.content[1] + model.content[5]) / 2);
      await expect.poll(async () => (await buttons(cdp)).some((name) => name.startsWith("Accept:"))).toBe(false);
      await passFrames(page);
      expect((await buttons(cdp)).filter((name) => name.startsWith("Accept:"))).toEqual([]);
    } finally {
      release();
      await instance.close();
    }
  });
}
