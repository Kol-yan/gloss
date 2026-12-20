import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness, type Harness } from "./harness";

const BRIDGE = "content/e4-local-check-bridge.js";
const SOURCE = "gloss-e4-local-check";
const TEST_FIELDS = Array.from({ length: 28 }, (_item, index) => `<textarea id="field-${index}">He are late.</textarea>`).join("");
const TEST_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>textarea{display:block;width:420px;height:48px;margin:8px}</style></head><body>${TEST_FIELDS}</body></html>`;
const runFile = promisify(execFile);

type DomNode = { nodeName?: string; attributes?: string[]; children?: DomNode[]; shadowRoots?: DomNode[]; contentDocument?: DomNode };

// The service worker may probe the loopback local-server discovery endpoint;
// like panel.spec.ts, tolerate only that benign probe while staying local.
function isBlockedLocalDiscovery(request: { url: string; method: string; serviceWorker: boolean }): boolean {
  try {
    const url = new URL(request.url);
    return request.serviceWorker && request.method === "GET"
      && url.hostname === "127.0.0.1" && (url.pathname === "/connection" || url.pathname === "/");
  } catch {
    return false;
  }
}

function expectDeniedOnlyLocalDiscovery(harness: Harness): void {
  expect(harness.deniedRequests.filter((request) => !isBlockedLocalDiscovery(request))).toEqual([]);
}

// A cold focus may dispatch one memory-only proofread lookup (sentences only,
// no text) against the engine's warm memory. It never reaches a model, so it
// is not a paid call; every non-memory-only proofread still fails below.
function isMemoryOnlyProofread(request: Harness["apiRequests"][number]): boolean {
  const body = request.body as { memoryOnly?: unknown; text?: unknown; sentences?: unknown } | null;
  return request.path === "/api/proofread" && body?.memoryOnly === true
    && body.text === undefined && Array.isArray(body.sentences);
}

async function writingPanelButtonIsVisible(cdp: CDPSession): Promise<boolean> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as { root: DomNode };
  const attr = (node: DomNode, name: string): string | undefined => {
    const index = node.attributes?.indexOf(name) ?? -1;
    return index >= 0 ? node.attributes?.[index + 1] : undefined;
  };
  const nodes = [root];
  while (nodes.length) {
    const node = nodes.pop();
    if (!node) continue;
    if (node.nodeName === "BUTTON" && (attr(node, "aria-label") ?? "").startsWith("Open gloss writing suggestions")) {
      return !node.attributes?.includes("hidden");
    }
    nodes.push(...(node.children ?? []), ...(node.shadowRoots ?? []), ...(node.contentDocument ? [node.contentDocument] : []));
  }
  return false;
}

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
    expectDeniedOnlyLocalDiscovery(harness);

    const browser = harness.context.browser();
    if (!browser) throw new Error("Persistent Chromium browser is unavailable");
    const cdp = await browser.newBrowserCDPSession();
    const pageCdp = await harness.context.newCDPSession(harness.page);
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
      expectDeniedOnlyLocalDiscovery(harness);

      for (let index = 0; index < 28; index += 1) await harness.page.locator(`#field-${index}`).focus();
      await expect.poll(() => writingPanelButtonIsVisible(pageCdp), { timeout: 8_000 }).toBe(true);
      const pageLocalCheck = await sendLocalCheck(harness.page, "many-fields-after-restart", "He are late.");
      expect(pageLocalCheck).toMatchObject({ ok: true, initializationCount: 1 });
      expect((pageLocalCheck as { suggestions: unknown[] }).suggestions.length).toBeGreaterThan(0);
      expect(harness.apiRequests.filter((request) => ["/api/detect", "/api/proofread", "/api/learning", "/api/expressions/writing"].includes(request.path) && !isMemoryOnlyProofread(request)))
        .toEqual([]);
      expectDeniedOnlyLocalDiscovery(harness);
    } finally {
      await pageCdp.detach().catch(() => undefined);
      await cdp.detach().catch(() => undefined);
    }
  });
});
