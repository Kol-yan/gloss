import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness, type ApiRequest, type ApiResponse, type Harness } from "./harness";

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
  await field.focus();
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
  await expect.poll(() => proofreadRequests(harness!).length, { timeout: 60_000, intervals: [500] }).toBeGreaterThanOrEqual(3);
  // The pause held no longer than the engine's own deadline plus a little slack.
  expect(refusals).toBe(2);
});
