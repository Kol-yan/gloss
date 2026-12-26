import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The Mac check window redraws itself after every decision. The keyboard has to
// stay in it, and a redraw must not pull focus in from somewhere else.
const ENTRY = `
import { createCompactWindow } from "./desktop/src/compact-window";
const item = (id, original, replacement) => ({
  id, original, replacement, category: "error", kind: "error", start: 0, end: original.length, reason: "Test correction.", meaningChange: false,
});
const host = document.getElementById("window");
globalThis.checkWindow = createCompactWindow({ host, send() {}, fit() {}, onClose() {}, onSettings() {} });
globalThis.model = (ids) => ({ token: "t", items: ids.map((id) => item(id, "wrod" + id, "word" + id)) });
`;

type Scope = { checkWindow: { show(model: unknown): void }; model(ids: string[]): unknown };

function launch(profile: string) {
  return chromium.launchPersistentContext(profile, { headless: true }).catch(() => null);
}

const probeProfile = mkdtempSync(join(tmpdir(), "gloss-check-window-"));
const probe = await launch(probeProfile);

describe.runIf(probe !== null)("keyboard focus in the Mac check window", { timeout: 60_000 }, () => {
  let script = "";

  beforeAll(async () => {
    const bundle = await build({
      stdin: { contents: ENTRY, resolveDir: process.cwd(), loader: "ts" },
      bundle: true, format: "iife", write: false, logLevel: "silent",
    });
    script = bundle.outputFiles[0]!.text;
  });

  afterAll(async () => {
    await probe?.close();
    rmSync(probeProfile, { recursive: true, force: true });
  });

  const open = async () => {
    const page = await probe!.newPage();
    await page.setContent('<button id="outside">Outside</button><div id="window"></div>');
    await page.addScriptTag({ content: script });
    await page.evaluate(() => {
      const scope = globalThis as unknown as Scope;
      scope.checkWindow.show(scope.model(["1", "2"]));
    });
    return page;
  };
  const redraw = (page: Awaited<ReturnType<typeof open>>, ids: string[]) => page.evaluate((next) => {
    const scope = globalThis as unknown as Scope;
    scope.checkWindow.show(scope.model(next));
  }, ids);
  const focused = (page: Awaited<ReturnType<typeof open>>) => page.evaluate(() =>
    document.activeElement?.getAttribute("data-focus") ?? document.activeElement?.id ?? "");

  it("keeps focus on the same control after a redraw", async () => {
    const page = await open();
    await page.locator('[data-focus="dismiss"]').first().focus();
    await redraw(page, ["2"]);
    expect(await focused(page)).toBe("dismiss");
    await page.close();
  });

  it("does not take focus from outside", async () => {
    const page = await open();
    await page.locator("#outside").focus();
    await redraw(page, ["2"]);
    expect(await focused(page)).toBe("outside");
    await page.close();
  });
});
