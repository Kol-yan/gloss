// What a person would otherwise lose: the last phrase before leaving a field, the underlines while
// gloss is away, the ends of a long text, and the true reason when AI does not answer.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { startHarness, type ApiRequest, type ApiResponse, type Harness } from "./harness";
import { waitForWritingChecks } from "./settling";

const SHOTS = process.env.GLOSS_SHOTS_DIR;
const FIXTURE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Writing</title>
<style>body { font: 16px/1.5 Arial, sans-serif; } textarea { display: block; box-sizing: border-box; width: min(560px, 92vw); height: 130px; margin: 12px 0; padding: 10px; font: inherit; }</style></head>
<body><textarea id="first" aria-label="Message"></textarea><textarea id="second" aria-label="Note"></textarea></body></html>`;
const ME: ApiResponse = { body: {
  learner: { id: "e3-fixture-learner", displayName: "Fixture learner" }, aiEnabled: true, accessMode: "hosted", quotas: { proofread: { used: 0, limit: 100 } },
} };

let folder = "";
let harness: Harness | null = null;

test.beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "gloss-honest-checks-"));
  await promisify(execFile)(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: path.join(folder, "package") },
  });
  // Open shadow roots, so the test can read what a person reads.
  for (const relative of ["content/panel.js", "content/ui.js"]) {
    const file = path.join(folder, "package", relative);
    await writeFile(file, (await readFile(file, "utf8")).replaceAll('mode: "closed"', 'mode: "open"'));
  }
});
test.afterEach(async () => {
  await harness?.close();
  harness = null;
});
test.afterAll(async () => {
  if (folder) await rm(folder, { recursive: true, force: true });
});

const isCheck = ({ path: where, body }: ApiRequest) => where === "/api/proofread" && (body as { memoryOnly?: boolean } | null)?.memoryOnly !== true;
const checks = () => harness!.apiRequests.filter(isCheck);
const sent = () => checks().flatMap(({ body }) => (body as { sentences?: string[] }).sentences ?? []);

async function open(answer: (request: ApiRequest) => ApiResponse | undefined, signedIn = true) {
  harness = await startHarness({
    extensionPath: path.join(folder, "package"), fixtureHtml: FIXTURE, checkerReady: true,
    onApiRequest: (request) => answer(request) ?? (request.path === "/api/me" ? ME : undefined),
  });
  await waitForWritingChecks(harness.page);
  const { page } = harness;
  const panel = page.locator("gloss-writing-panel");
  await page.locator("#first").click();
  if (signedIn) await expect.poll(() => harness!.apiRequests.some((request) => request.path === "/api/words/today"), { timeout: 20_000 }).toBe(true);
  return { page, panel, first: page.locator("#first"), lines: page.locator("gloss-ui .gs-line:not(.is-waiting)") };
}

const fixOf = (request: ApiRequest): ApiResponse => {
  const text = (request.body as { text?: string }).text ?? "";
  const start = text.indexOf("good to the shop");
  return { body: { textHash: "d".repeat(64), suggestions: start < 0 ? [] : [{
    id: "went", category: "error", start, end: start + 4, original: "good", replacement: "went", reason: "Use the past tense.", meaningChange: false,
  }] } };
};

async function shot(name: string) {
  if (!SHOTS) return;
  for (const [label, width, height] of [["desktop", 1280, 800], ["phone", 390, 844]] as const) {
    await harness!.page.setViewportSize({ width, height });
    await harness!.page.waitForTimeout(300);
    await harness!.page.screenshot({ path: path.join(SHOTS, `X-${name}-${label}.png`) });
  }
}

test("the last phrase is checked also when the person leaves the field at once", async () => {
  const { page, first, lines } = await open((request) => isCheck(request) ? fixOf(request) : undefined);
  await first.pressSequentially("Yesterday I good to the shop.");
  await page.locator("#second").click();
  await expect.poll(sent, { timeout: 25_000 }).toEqual(["Yesterday I good to the shop."]);
  await first.click();
  await expect(lines).toHaveCount(1, { timeout: 20_000 });
});

test("an AI underline stays while gloss is away and when another site is turned off", async () => {
  let away = false;
  const { lines, first, page } = await open((request) => away ? { status: 503, body: {} } : isCheck(request) ? fixOf(request) : undefined);
  await first.pressSequentially("Yesterday I good to the shop.");
  await expect(lines).toHaveCount(1, { timeout: 25_000 });
  const before = checks().length;
  // Reads the page in every frame: an underline that blinks is a lost one.
  await page.evaluate(() => {
    const view = window as unknown as { lowest: number };
    view.lowest = Infinity;
    const look = () => {
      view.lowest = Math.min(view.lowest, document.querySelector("gloss-ui")?.shadowRoot?.querySelectorAll(".gs-line:not(.is-waiting)").length ?? 0);
      requestAnimationFrame(look);
    };
    look();
  });
  away = true;
  await page.locator("#second").click();
  await page.locator("#second").pressSequentially("This note is for you.");
  // Longer than the eight seconds between two looks for decisions made elsewhere.
  await page.waitForTimeout(10_000);
  await first.click();
  await harness!.worker.evaluate(async () => {
    const { chrome } = globalThis as unknown as { chrome: { storage: { local: { set(values: object): Promise<void> } } } };
    await chrome.storage.local.set({ checksOffSites: ["another.example"] });
  });
  await page.waitForTimeout(1_000);
  await expect(lines).toHaveCount(1);
  expect(await page.evaluate(() => (window as unknown as { lowest: number }).lowest)).toBe(1);
  expect(sent().slice(before).filter((sentence) => sentence.includes("shop"))).toEqual([]);
});

test("a long text is checked from its first line to its last", async () => {
  const { page, panel, first } = await open((request) => isCheck(request) ? { body: { textHash: "e".repeat(64), suggestions: [] } } : undefined);
  const line = "We talked about the plan for the summer with everybody in the office. ";
  await first.evaluate((field, text) => {
    (field as HTMLTextAreaElement).value = text;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }, `This is somthing. ${line.repeat(200)}\n${line.repeat(200)}Here is anothr word.`);
  await panel.locator(".widget").click();
  await panel.getByRole("button", { name: "Show more" }).click({ timeout: 30_000 });
  await expect(panel).toContainText("somthing");
  await expect(panel).toContainText("anothr");
  await shot("long-text");
  expect(await page.locator("#first").inputValue()).toHaveLength(line.length * 400 + 39);
});

test("the underlines of a long rich editor are under their words wherever the person scrolls", async () => {
  const { page, lines } = await open((request) => isCheck(request) ? { body: { textHash: "e".repeat(64), suggestions: [] } } : undefined);
  await page.evaluate(() => {
    const editor = document.createElement("div");
    editor.id = "rich";
    editor.contentEditable = "true";
    for (let index = 0; index < 150; index += 1) {
      const line = document.createElement("p");
      line.textContent = `Here is somthing that we talked about with everybody in the office, number ${index}.`;
      editor.append(line);
    }
    document.body.append(editor);
  });
  await page.locator("#rich").evaluate((editor) => (editor as HTMLElement).focus());
  // The words on the screen, and the underlines there, from top to bottom.
  const words = () => page.evaluate(() => [...document.querySelectorAll("#rich p")].map((line) => {
    const range = document.createRange();
    range.setStart(line.firstChild!, 8);
    range.setEnd(line.firstChild!, 16);
    return Math.round(range.getBoundingClientRect().bottom);
  }).filter((bottom) => bottom > 20 && bottom < innerHeight - 20));
  const underlined = () => lines.evaluateAll((all) => all.map((line) => Math.round(line.getBoundingClientRect().bottom))
    .sort((a, b) => a - b).filter((bottom) => bottom > 20 && bottom < innerHeight - 20));
  const matches = async () => {
    const [expected, drawn] = [await words(), await underlined()];
    return expected.length > 3 && expected.length === drawn.length && expected.every((bottom, index) => Math.abs(bottom - drawn[index]) <= 4);
  };
  await page.evaluate(() => document.querySelector("#rich")!.scrollIntoView());
  await expect.poll(matches, { timeout: 30_000 }).toBe(true);
  for (const step of [150, 900, 3_000, 2_500, -4_000, -1_200]) {
    await page.evaluate((by) => scrollBy(0, by), step);
    await expect.poll(matches, { timeout: 5_000 }).toBe(true);
  }
  // Text that moves without an edit takes its underlines along, also those outside the screen.
  await page.evaluate(() => { (document.querySelector("#rich p") as HTMLElement).style.height = "700px"; });
  await page.evaluate(() => scrollBy(0, 1_500));
  await expect.poll(matches, { timeout: 5_000 }).toBe(true);
});

const REFUSED = (retryAt: number): ApiResponse => ({ status: 429, body: { error: {
  code: "rate_limited", message: "Please wait.", retryAt, task: "writing", fallbackConfigured: false,
} } });

test("says that the provider asked to wait", async () => {
  const { panel, first } = await open((request) => isCheck(request) ? REFUSED(Date.now() + 3_600_000) : undefined);
  await first.pressSequentially("Yesterday I good to the shop.");
  await expect.poll(() => checks().length, { timeout: 25_000 }).toBe(1);
  await panel.locator(".widget").click();
  await expect(panel).toContainText("AI asked to wait");
  await shot("provider-wait");
});

test("says that a check did not finish, and Try again asks at once", async () => {
  let broken = true;
  const { panel, first, lines } = await open((request) => !isCheck(request) ? undefined
    : broken ? { status: 502, body: { error: { code: "ai_unavailable", message: "No answer." } } } : fixOf(request));
  await first.pressSequentially("Yesterday I good to the shop.");
  await expect.poll(() => checks().length, { timeout: 25_000 }).toBeGreaterThan(0);
  await panel.locator(".widget").click();
  const again = panel.getByRole("button", { name: "Try again" });
  await expect(again).toBeVisible({ timeout: 20_000 });
  await shot("check-failed");
  // After a lost answer the extension asks once more by itself. From then on only the person asks.
  let last = -1;
  await expect.poll(() => { const same = checks().length === last; last = checks().length; return same; },
    { timeout: 30_000, intervals: [4_000] }).toBe(true);
  await again.click();
  await expect.poll(() => checks().length, { timeout: 3_000 }).toBe(last + 1);
  await expect(again).toBeVisible();
  broken = false;
  await again.click();
  await expect(lines).toHaveCount(1, { timeout: 15_000 });
});

test("does not say that AI found a text good when the text was too short for it", async () => {
  const { panel, first } = await open((request) => isCheck(request) ? fixOf(request) : undefined);
  await first.pressSequentially("Thank you.");
  await panel.locator(".widget").click();
  await expect(panel).toContainText("Too short for AI. Checked on this device only.", { timeout: 20_000 });
  expect(checks()).toEqual([]);
  await shot("too-short");
});

test("says what to do when nobody is signed in", async () => {
  const { panel, first } = await open((request) => request.path === "/api/me" ? { status: 401, body: { error: { code: "unauthorized" } } } : undefined, false);
  await first.pressSequentially("Yesterday I good to the shop.");
  await panel.locator(".widget").click();
  await expect(panel).toContainText("Open gloss in this browser to use AI checks.", { timeout: 20_000 });
  await shot("not-connected");
});
