import { expect, test, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness, type Harness } from "./harness";

// A translator page keeps its source text in a <textarea> that is one line
// high until the text grows: 411 x 32 CSS px when empty, role="combobox",
// rows="1", spellcheck="false" (measured on Google Translate, Dec 24 2026).
// This is a local copy of that field; nothing here reaches the network.

const runFile = promisify(execFile);
const SHOT_DIR = process.env.GLOSS_ONE_LINE_SHOTS_DIR?.trim() ?? "";
const FIXTURE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Translator copy</title>
<style>
body{margin:0;padding:40px 16px;font:16px/1.5 Arial,sans-serif;color:#202124;background:#fff}
.box{box-sizing:border-box;width:min(520px,100%);min-height:200px;padding:16px;border:1px solid #dadce0;border-radius:8px}
#source{display:block;box-sizing:border-box;width:min(411px,100%);height:32px;padding:0;border:0;outline:0;resize:none;overflow:hidden;font:24px/32px Arial,sans-serif}
#search{display:block;box-sizing:border-box;width:300px;height:32px;margin-top:24px;font:inherit}
</style></head><body>
<div class="box"><textarea id="source" role="combobox" rows="1" spellcheck="false" autocomplete="off" autocapitalize="off" aria-label="Source text" aria-autocomplete="list" aria-expanded="false"></textarea></div>
<input id="search" type="text" aria-label="Search">
<script>
const source = document.getElementById("source");
source.addEventListener("input", () => { source.style.height = "32px"; source.style.height = source.scrollHeight + "px"; });
</script></body></html>`;

type Box = { x: number; y: number; width: number; height: number };
const apart = (a: Box, b: Box) =>
  a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;

let packageParent = "";
let openPackage = "";
let instance: Harness | null = null;

test.beforeAll(async () => {
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-one-line-package-"));
  const production = path.join(packageParent, "production");
  openPackage = path.join(packageParent, "open-roots");
  await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: production },
  });
  await cp(production, openPackage, { recursive: true });
  for (const relative of ["content/panel.js", "content/ui.js"]) {
    const file = path.join(openPackage, relative);
    await writeFile(file, (await readFile(file, "utf8")).replaceAll('mode: "closed"', 'mode: "open"'));
  }
  if (SHOT_DIR) await mkdir(SHOT_DIR, { recursive: true });
});

test.afterEach(async () => {
  await instance?.close();
  instance = null;
});

test.afterAll(async () => {
  if (packageParent) await rm(packageParent, { recursive: true, force: true });
});

async function shoot(page: Page, name: string): Promise<void> {
  if (SHOT_DIR) await page.screenshot({ path: path.join(SHOT_DIR, `A-${name}.png`), animations: "disabled" });
}

for (const [name, viewport] of [
  ["desktop", { width: 1280, height: 800 }],
  ["phone", { width: 390, height: 844 }],
] as const) {
  test(`checks a one-line translator textarea and leaves a search input alone (${name})`, async () => {
    instance = await startHarness({ extensionPath: openPackage, fixtureHtml: FIXTURE, viewport, checkerReady: true });
    const page = instance.page;
    const field = page.locator("#source");
    const badge = page.getByRole("button", { name: /^Open gloss writing suggestions/ });
    const lines = page.locator("gloss-ui .gs-line");

    await field.focus();
    const empty = (await field.boundingBox())!;
    expect(empty.height).toBe(32);
    if (name === "desktop") expect(empty.width).toBe(411);
    await expect(badge).toBeVisible();
    await shoot(page, `extension-translate-empty-${name}`);

    await field.pressSequentially("He buyed a apple.");
    await expect(lines.first()).toBeVisible();
    await expect(badge).toHaveAttribute("data-state", "count");
    const oneLine = (await field.boundingBox())!;
    expect(oneLine.height).toBe(32);
    expect(apart((await badge.boundingBox())!, oneLine), "the badge stays off the text").toBe(true);
    await shoot(page, `extension-translate-one-line-${name}`);

    await field.pressSequentially(" She go to school every day and they was late again.");
    await expect.poll(async () => (await field.boundingBox())!.height).toBeGreaterThan(32);
    await expect(badge).toHaveAttribute("data-state", "count");
    const box = (await badge.boundingBox())!;
    for (const line of await lines.all()) {
      expect(apart(box, (await line.boundingBox())!), "the badge stays off the underlines").toBe(true);
    }
    await shoot(page, `extension-translate-grown-${name}`);

    await page.clock.install();
    await page.locator("#search").focus();
    await page.keyboard.type("He buyed a apple.");
    await expect(badge).toHaveCount(0);
    // Underlines of the field before stay; the input gets none of its own.
    await page.clock.fastForward(1_500);
    const search = (await page.locator("#search").boundingBox())!;
    // Read at once: the field before gets its last answer about now.
    const drawn = await lines.evaluateAll((all) => all.map((line) => {
      const { x, y, width, height } = line.getBoundingClientRect();
      return { x, y, width, height };
    }));
    for (const line of drawn) expect(apart(search, line)).toBe(true);
    await shoot(page, `extension-search-input-${name}`);
  });
}
