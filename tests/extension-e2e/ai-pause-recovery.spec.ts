import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness, type ApiRequest, type ApiResponse, type Harness } from "./harness";
import { waitForWritingChecks } from "./settling";

// Replays the day the free primary model ran out: the engine answers the
// sentence check with a provider pause that names a retry time hours away.
// The extension must not hold the check for that whole time: it asks again
// after a short wait, and the AI check resumes by itself with no page reload
// and no restart of the browser or the engine.

const runFile = promisify(execFile);
const FIXTURE = `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body>
<textarea id="compose" style="width:420px;height:80px"></textarea></body></html>`;

let packageParent = "";
let extensionPackage = "";
let harness: Harness | null = null;

test.beforeAll(async () => {
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-ai-pause-package-"));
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
  await harness?.close();
  harness = null;
});

function proofreadRequests(instance: Harness): ApiRequest[] {
  return instance.apiRequests.filter((request) => request.path === "/api/proofread");
}

// The paid re-check only: a memory-only lookup on focus also posts to
// /api/proofread and must not count as the resumed AI check.
function paidProofreadRequests(instance: Harness): ApiRequest[] {
  return proofreadRequests(instance).filter((request) => (request.body as { memoryOnly?: unknown } | null)?.memoryOnly !== true);
}

function okAnswer(request: ApiRequest): ApiResponse {
  const text = (request.body as { text?: string } | null)?.text ?? "";
  const start = text.indexOf("goed");
  return { body: {
    textHash: "c".repeat(64),
    suggestions: start < 0 ? [] : [{
      id: `pause-${start}`, category: "error", start, end: start + 4,
      original: "goed", replacement: "went", reason: "Use the past tense.", meaningChange: false,
    }],
  } };
}

async function typeSentence(instance: Harness): Promise<void> {
  const field = instance.page.locator("#compose");
  await waitForWritingChecks(instance.page);
  await field.focus();
  // Text typed before the extension runs on the page counts as filled in by
  // the page, so type only after it has answered this focus.
  await expect.poll(() => instance.apiRequests.some((request) => request.path === "/api/words/today"), { timeout: 20_000 })
    .toBe(true);
  await field.pressSequentially("Yesterday I goed to the shop.");
}

test("asks the engine again within a minute after a long pause with no fallback, and the AI check resumes", async () => {
  test.setTimeout(150_000);
  let refusing = true;
  harness = await startHarness({
    extensionPath: extensionPackage,
    fixtureHtml: FIXTURE,
    onApiRequest: (request) => {
      if (request.path === "/api/me") {
        return { body: { learner: { id: "pause-learner", displayName: "Fixture" }, aiEnabled: true, accessMode: "hosted",
          quotas: { proofread: { used: 0, limit: 100 } } } };
      }
      if (request.path !== "/api/proofread") return undefined;
      if (refusing) {
        return { status: 429, body: { error: {
          code: "rate_limited", message: "Please wait.", retryAt: Date.now() + 4 * 3_600_000,
          task: "writing", fallbackConfigured: false,
        } } };
      }
      return okAnswer(request);
    },
  });
  await typeSentence(harness);
  await expect.poll(() => proofreadRequests(harness!).length, { timeout: 20_000 }).toBe(1);
  refusing = false;
  // The pause names a time four hours away; the extension asks again after about a minute.
  await expect.poll(() => proofreadRequests(harness!).length, { timeout: 100_000, intervals: [1_000] }).toBeGreaterThanOrEqual(2);
  const later = proofreadRequests(harness!).at(-1);
  expect((later?.body as { text?: string }).text).toContain("goed");
});

test("resumes after the page was hidden during the pause and shown again", async () => {
  test.setTimeout(180_000);
  let refusing = true;
  harness = await startHarness({
    extensionPath: extensionPackage,
    fixtureHtml: FIXTURE,
    onApiRequest: (request) => {
      if (request.path === "/api/me") {
        return { body: { learner: { id: "pause-learner", displayName: "Fixture" }, aiEnabled: true, accessMode: "hosted",
          quotas: { proofread: { used: 0, limit: 100 } } } };
      }
      if (request.path !== "/api/proofread") return undefined;
      if (refusing) {
        return { status: 429, body: { error: {
          code: "rate_limited", message: "Please wait.", retryAt: Date.now() + 4 * 3_600_000,
          task: "writing", fallbackConfigured: false,
        } } };
      }
      return okAnswer(request);
    },
  });
  await typeSentence(harness);
  await expect.poll(() => paidProofreadRequests(harness!).length, { timeout: 20_000 }).toBe(1);
  refusing = false;
  // The learner switches to another tab for a while, then comes back. Hiding
  // the page must not throw away the pending ask-again: it resumes by itself
  // when the pause ends, with no new typing.
  // Headless Chromium keeps every page "visible" and reports document.hidden
  // per world, so flip it in the content script's own isolated world over CDP:
  // that is the document the writing controller reads when a tab is hidden.
  const session = await harness.context.newCDPSession(harness.page);
  const isolatedIds: number[] = [];
  session.on("Runtime.executionContextCreated", (event: unknown) => {
    const context = (event as { context: { id: number; auxData?: { isDefault?: boolean } } }).context;
    if (context.auxData?.isDefault === false) isolatedIds.push(context.id);
  });
  await session.send("Runtime.enable");
  const setHidden = async (hidden: boolean): Promise<void> => {
    await expect.poll(() => isolatedIds.length, { timeout: 10_000 }).toBeGreaterThan(0);
    for (const contextId of isolatedIds) {
      await session.send("Runtime.evaluate", {
        contextId,
        expression: `Object.defineProperty(document, 'hidden', {value: ${hidden}, configurable: true}); document.dispatchEvent(new Event('visibilitychange'))`,
      });
    }
  };
  await setHidden(true);
  await expect.poll(() => harness!.page.evaluate(() => document.querySelector("gloss-writing-panel")), { timeout: 10_000 }).toBeNull();
  await setHidden(false);
  await expect.poll(() => harness!.page.evaluate(() => document.querySelector("gloss-writing-panel")), { timeout: 10_000 }).not.toBeNull();
  await expect.poll(() => paidProofreadRequests(harness!).length, { timeout: 100_000, intervals: [1_000] }).toBeGreaterThanOrEqual(2);
});

test("resumes when the extension service worker stops during the pause", async () => {
  test.setTimeout(180_000);
  let refusing = true;
  harness = await startHarness({
    extensionPath: extensionPackage,
    fixtureHtml: FIXTURE,
    onApiRequest: (request) => {
      if (request.path === "/api/me") {
        return { body: { learner: { id: "pause-learner", displayName: "Fixture" }, aiEnabled: true, accessMode: "hosted",
          quotas: { proofread: { used: 0, limit: 100 } } } };
      }
      if (request.path !== "/api/proofread") return undefined;
      if (refusing) {
        return { status: 429, body: { error: {
          code: "rate_limited", message: "Please wait.", retryAt: Date.now() + 4 * 3_600_000,
          task: "writing", fallbackConfigured: false,
        } } };
      }
      return okAnswer(request);
    },
  });
  await typeSentence(harness);
  await expect.poll(() => paidProofreadRequests(harness!).length, { timeout: 20_000 }).toBe(1);
  refusing = false;
  // MV3 service workers stop after about 30 s idle. Stopping it here must not
  // lose the scheduled ask-again: the next check wakes it or an alarm does.
  const browser = harness.context.browser();
  if (!browser) throw new Error("Browser unavailable");
  const cdp = await browser.newBrowserCDPSession();
  try {
    const targets = await cdp.send("Target.getTargets");
    const serviceWorker = targets.targetInfos.find((target) =>
      target.type === "service_worker" && target.url === `chrome-extension://${harness!.extensionId}/background.js`);
    expect(serviceWorker).toBeTruthy();
    const stopped = await cdp.send("Target.closeTarget", { targetId: serviceWorker!.targetId });
    expect(stopped.success).toBe(true);
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  await expect.poll(() => paidProofreadRequests(harness!).length, { timeout: 100_000, intervals: [1_000] }).toBeGreaterThanOrEqual(2);
});

test("resumes by itself when both models asked to wait only a few seconds", async () => {
  test.setTimeout(90_000);
  let refusals = 0;
  harness = await startHarness({
    extensionPath: extensionPackage,
    fixtureHtml: FIXTURE,
    onApiRequest: (request) => {
      if (request.path === "/api/me") {
        return { body: { learner: { id: "pause-learner", displayName: "Fixture" }, aiEnabled: true, accessMode: "hosted",
          quotas: { proofread: { used: 0, limit: 100 } } } };
      }
      if (request.path !== "/api/proofread") return undefined;
      if (refusals < 2) {
        refusals += 1;
        return { status: 429, body: { error: {
          code: "rate_limited", message: "Please wait.", retryAt: Date.now() + 6_000,
          task: "writing", fallbackConfigured: true,
        } } };
      }
      return okAnswer(request);
    },
  });
  await typeSentence(harness);
  await expect.poll(() => paidProofreadRequests(harness!).length, { timeout: 60_000, intervals: [500] }).toBeGreaterThanOrEqual(3);
  // The pause held no longer than the engine's own deadline plus a little slack.
  expect(refusals).toBe(2);
});
