import { expect, test, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness, type Harness } from "./harness";

const BRIDGE = "content/e4-local-check-bridge.js";
const SOURCE = "gloss-e4-local-check";
const TEST_PAGE = "<!doctype html><html><head><meta charset=\"utf-8\"></head><body><p>Local worker lifecycle fixture.</p></body></html>";
const runFile = promisify(execFile);

async function sendLocalCheck(page: Page, fieldId: string, text: string) {
  return page.evaluate(({ source, fieldId, text }) => new Promise<unknown>((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const timeout = setTimeout(() => reject(new Error("Local check did not answer")), 20_000);
    const receive = (event: MessageEvent) => {
      if (event.source !== window || event.data?.source !== `${source}-reply` || event.data?.requestId !== requestId) return;
      clearTimeout(timeout);
      window.removeEventListener("message", receive);
      resolve(event.data.reply);
    };
    window.addEventListener("message", receive);
    window.postMessage({ source, requestId, fieldId, text }, "*");
  }), { source: SOURCE, fieldId, text });
}

async function createProductionBackgroundPackage(): Promise<{ output: string; parent: string }> {
  const parent = await mkdtemp(path.join(tmpdir(), "gloss-e4-worker-package-"));
  const output = path.join(parent, "extension");
  await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts", "--test-runtime"], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "",
      NODE_ENV: process.env.NODE_ENV ?? "test",
      GLOSS_EXTENSION_PACKAGE_OUT: output,
    },
  });
  const manifestPath = path.join(output, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    content_scripts: { js: string[] }[];
  };
  const scripts = manifest.content_scripts[0]?.js;
  if (!scripts) throw new Error("Packaged extension content script declaration is missing");
  scripts.push(BRIDGE);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(path.join(output, BRIDGE), `(() => {
    window.addEventListener("message", async (event) => {
      if (event.source !== window || event.data?.source !== "${SOURCE}") return;
      const { requestId, fieldId, text } = event.data;
      let reply;
      try { reply = await chrome.runtime.sendMessage({ type: "local-check", fieldId, text }); }
      catch { reply = { ok: false, error: "unavailable" }; }
      window.postMessage({ source: "${SOURCE}-reply", requestId, reply }, "*");
    });
  })();\n`);
  return { output, parent };
}

test.describe("packaged MV3 local checker lifecycle", () => {
  let packageParent = "";
  let harness: Harness;

  test.beforeAll(async () => {
    const built = await createProductionBackgroundPackage();
    packageParent = built.parent;
    harness = await startHarness({ extensionPath: built.output, fixtureHtml: TEST_PAGE });
  });

  test.afterAll(async () => {
    await harness?.close();
    if (packageParent) await rm(packageParent, { recursive: true, force: true });
  });

  test("initializes one Harper engine, stays local, and initializes once after worker restart", async () => {
    const replies = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      sendLocalCheck(harness.page, `field-${index}`, "He are late.")));
    for (const reply of replies) {
      expect(reply).toMatchObject({ ok: true, initializationCount: 1 });
      expect((reply as { suggestions: unknown[] }).suggestions.length).toBeGreaterThan(0);
    }
    const firstBootId = (replies[0] as { workerBootId: string }).workerBootId;
    expect(replies.every((reply) => (reply as { workerBootId: string }).workerBootId === firstBootId)).toBe(true);
    expect(harness.apiRequests.filter((request) => request.path !== "/probe")).toEqual([]);
    expect(harness.deniedRequests).toEqual([]);

    const browser = harness.context.browser();
    if (!browser) throw new Error("Persistent Chromium browser is unavailable");
    const cdp = await browser.newBrowserCDPSession();
    try {
      const beforeRestart = await cdp.send("Target.getTargets");
      const serviceWorkers = beforeRestart.targetInfos.filter((target) =>
        target.type === "service_worker" && target.url === `chrome-extension://${harness.extensionId}/background.js`);
      expect(serviceWorkers).toHaveLength(1);
      const stopped = await cdp.send("Target.closeTarget", { targetId: serviceWorkers[0].targetId });
      expect(stopped.success).toBe(true);

      const restarted = await sendLocalCheck(harness.page, "after-restart", "He are late.");
      expect(restarted, JSON.stringify(restarted)).toMatchObject({ ok: true, initializationCount: 1 });
      expect((restarted as { workerBootId: string }).workerBootId).not.toBe(firstBootId);
      const afterRestart = await cdp.send("Target.getTargets");
      const restartedWorkers = afterRestart.targetInfos.filter((target) =>
        target.type === "service_worker" && target.url === `chrome-extension://${harness.extensionId}/background.js`);
      expect(restartedWorkers).toHaveLength(1);
      expect(harness.apiRequests.filter((request) => request.path !== "/probe")).toEqual([]);
      expect(harness.deniedRequests).toEqual([]);
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  });
});
