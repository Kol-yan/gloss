import { expect, test, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { CHECK_PAUSE_MS } from "../../src/shared/writing/check-pipeline";
import { startHarness, type ApiRequest, type Harness } from "./harness";
import { connectionAnswered, HANG_MS, stopExtensionClock, waitForWritingChecks } from "./settling";

const runFile = promisify(execFile);

// Wave 109 task B timing scenarios at the extension boundary (D-plan T9 and
// the T5 shape): a focus-only activation sends one memory-only lookup and
// never a model check; a trusted edit arms the dispatch pause.
// The test moves the extension's clock by hand, so a pause never ends because a
// computer is slow.
//
// The first start of the on-device checker holds the background worker, for
// many seconds on a slow computer, and every answer to the page waits behind
// it. These tests count requests, so they start with the checker running.

const TYPING_GAP_MS = 200;

const FIXTURE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Check timing fixture</title>
<style>textarea { width: 560px; height: 140px; }</style></head>
<body><textarea id="field"></textarea></body>
</html>`;

function bodyOf(request: ApiRequest): Record<string, unknown> {
  return typeof request.body === "object" && request.body !== null
    ? request.body as Record<string, unknown>
    : {};
}

function proofreadRequests(instance: Harness): ApiRequest[] {
  return instance.apiRequests.filter((request) => request.path === "/api/proofread");
}

function modelRequests(instance: Harness): ApiRequest[] {
  return proofreadRequests(instance).filter((request) => bodyOf(request).memoryOnly !== true);
}

// The extension sends only what it saw being typed, and only once it knows who
// the person is. It asks that when a field gets focus.
async function focusAndConnect(page: Page, selector: string): Promise<void> {
  await waitForWritingChecks(page);
  await page.locator(selector).focus();
  await connectionAnswered(page);
}

function sentenceCount(request: ApiRequest): number {
  const sentences = bodyOf(request).sentences;
  return Array.isArray(sentences) ? sentences.length : -1;
}

test.describe("extension check timing on the virtual clock", () => {
  let instance: Harness | null = null;
  let packageParent = "";
  let extensionPackage = "";

  test.beforeAll(async () => {
    packageParent = await mkdtemp(path.join(tmpdir(), "gloss-check-timing-package-"));
    extensionPackage = path.join(packageParent, "production");
    await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: extensionPackage },
    });
  });

  test.afterAll(async () => {
    if (packageParent) await rm(packageParent, { recursive: true, force: true });
  });

  test.afterEach(async () => {
    await instance?.close();
    instance = null;
  });

  test("T9: cold focus sends nothing from a filled-in field, and an edit sends only the changed sentence, once", async () => {
    test.setTimeout(HANG_MS * 2);
    const words = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
    const sentences = words.map((word) => `We saw ${word} birds near the lake.`);
    const text = sentences.join(" ");
    instance = await startHarness({
      extensionPath: extensionPackage,
      checkerReady: true,
      fixtureHtml: FIXTURE.replace(
        '<textarea id="field"></textarea>',
        `<textarea id="field">${text}</textarea>`,
      ),
    });
    const page = instance.page;
    const field = page.locator("#field");
    // The focus lookup follows the account answer, so by then it is on its way.
    await focusAndConnect(page, "#field");
    const runFor = await stopExtensionClock(page);

    // Ten virtual seconds of focus alone: still no model check.
    await runFor(10_000);
    expect(proofreadRequests(instance!)).toEqual([]);

    // A trusted edit at the end of sentence 12 ("lake" -> "lakes", the
    // sentence still ends with its period) arms the dispatch pause.
    await field.evaluate((element) => {
      const input = element as HTMLTextAreaElement;
      input.setSelectionRange(input.value.length - 1, input.value.length - 1);
    });
    await page.keyboard.type("s");
    await runFor(CHECK_PAUSE_MS - 1);
    // A check sent too early would reach the background before this question.
    await connectionAnswered(page);
    expect(modelRequests(instance!).length).toBe(0);
    await runFor(1);
    await expect.poll(() => modelRequests(instance!).length, { timeout: 30_000 }).toBe(1);
    expect(bodyOf(modelRequests(instance!)[0]).sentences).toEqual(["We saw twelve birds near the lakes."]);
    await runFor(10_000);
    expect(modelRequests(instance!).length).toBe(1);
    // The other eleven sentences left the page in no request at all.
    expect(JSON.stringify(instance!.apiRequests)).not.toContain("We saw one");
  });

  test("slowed typing sends exactly one model check after the pause, with all three sentences", async () => {
    test.setTimeout(HANG_MS * 2);
    instance = await startHarness({ extensionPath: extensionPackage, checkerReady: true, fixtureHtml: FIXTURE });
    const page = instance.page;
    const field = page.locator("#field");
    await focusAndConnect(page, "#field");
    const runFor = await stopExtensionClock(page);

    // Trusted keystrokes with a virtual 200 ms gap between chunks: the pause
    // restarts on every edit, so nothing is sent while typing continues.
    for (const chunk of ["I has a cat. ", "She go to school. ", "We was happy."]) {
      await runFor(TYPING_GAP_MS);
      await page.keyboard.type(chunk);
    }
    await expect(field).toHaveValue("I has a cat. She go to school. We was happy.");
    await runFor(CHECK_PAUSE_MS - 1);
    // A check sent too early would reach the background before this question.
    await connectionAnswered(page);
    expect(modelRequests(instance!).length).toBe(0);
    await runFor(1);
    await expect.poll(() => modelRequests(instance!).length, { timeout: 30_000 }).toBe(1);
    expect(sentenceCount(modelRequests(instance!)[0])).toBe(3);

    await runFor(5_000);
    expect(modelRequests(instance!).length).toBe(1);
  });

  test("T23: the same text typed in a second field and a second tab sends no further proofread HTTP", async () => {
    test.setTimeout(HANG_MS * 2);
    const standard = "The aquarium opens tomorrow. We can book seats online.";
    const source = "tomorrow";
    instance = await startHarness({
      extensionPath: extensionPackage,
      checkerReady: true,
      fixtureHtml: FIXTURE.replace("</body>", '<textarea id="field-b"></textarea></body>'),
      fixturePages: {
        "/other.html": FIXTURE.replace('<textarea id="field"></textarea>',
          `<textarea id="field-c">${standard}</textarea>`),
      },
      onApiRequest(request) {
        if (request.path !== "/api/proofread") return;
        const body = bodyOf(request);
        const start = standard.indexOf(source);
        return { body: {
          textHash: "a".repeat(64),
          suggestions: [{
            id: "same-fix", category: "error", start, end: start + source.length,
            original: source, replacement: "on Friday", reason: "Use the exact day.",
          }],
          ...(body.memoryOnly ? { unknown: [] } : {}),
        } };
      },
    });
    const page = instance.page;
    const expectFix = async (target: typeof page) => {
      const cdp = await instance!.context.newCDPSession(target);
      try {
        await expect.poll(async () => {
          const { nodes } = await cdp.send("Accessibility.getFullAXTree");
          return nodes.some((node) => node.role?.value === "button"
            && node.name?.value === "Open gloss writing suggestions, 1 correction");
        }, { timeout: 30_000 }).toBe(true);
      } finally {
        await cdp.detach();
      }
    };

    await focusAndConnect(page, "#field");
    await page.locator("#field").pressSequentially(standard);
    await expectFix(page);
    expect(modelRequests(instance!)).toHaveLength(1);
    expect(proofreadRequests(instance!)).toHaveLength(1);

    await page.locator("#field-b").pressSequentially(standard);
    await expectFix(page);
    expect(proofreadRequests(instance!)).toHaveLength(1);

    const other = await instance.context.newPage();
    try {
      await other.goto(`${instance.fixtureOrigin}/other.html`);
      await other.bringToFront();
      await other.locator("#field-c").click();
      await expectFix(other);
      expect(proofreadRequests(instance!)).toHaveLength(1);
    } finally {
      await other.close();
    }
  });
});
