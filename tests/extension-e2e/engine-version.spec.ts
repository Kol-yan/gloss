import { expect, test, type CDPSession } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness, type Harness } from "./harness";

// The packaged extension meets a gloss engine that speaks a newer API. The
// window at the field names what to update, and no text is sent for a check.

const runFile = promisify(execFile);
const FIXTURE = `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body style="margin:24px;height:600px">
<textarea id="compose" style="box-sizing:border-box;width:340px;height:120px;margin-top:300px"></textarea></body></html>`;

type DomNode = {
  nodeName: string; nodeValue?: string; backendNodeId: number;
  children?: DomNode[]; shadowRoots?: DomNode[]; contentDocument?: DomNode;
};

let packageParent = "";
let extensionPackage = "";
let harness: Harness | null = null;

test.beforeAll(async () => {
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-engine-version-package-"));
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

function flatten(node: DomNode): DomNode[] {
  const inner = [...(node.children ?? []), ...(node.shadowRoots ?? []), ...(node.contentDocument ? [node.contentDocument] : [])];
  return [node, ...inner.flatMap(flatten)];
}

// The window lives in a closed shadow root, so it is read over the browser protocol.
async function panelNodes(cdp: CDPSession): Promise<DomNode[]> {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }) as unknown as { root: DomNode };
  const host = flatten(root).find((node) => node.nodeName === "GLOSS-WRITING-PANEL");
  return host ? flatten(host) : [];
}

for (const width of [1_100, 390]) {
  test(`names the extension as the part to update, ${width} px`, async () => {
    const clients = new Set<string>();
    harness = await startHarness({
      extensionPath: extensionPackage,
      fixtureHtml: FIXTURE,
      viewport: { width, height: 640 },
      onApiRequest: (request) => {
        if (request.path === "/api/me") {
          return { body: { learner: { id: "version-learner", displayName: "Fixture" }, aiEnabled: true, accessMode: "hosted",
            quotas: { proofread: { used: 0, limit: 100 } } } };
        }
        if (request.path === "/api/meta") {
          return { body: { server: "9.0.0", api: 2, minClient: { desktop: "9.0.0", extension: "9.0.0" } } };
        }
        return undefined;
      },
    });
    harness.context.on("request", (request) => {
      const client = request.headers()["x-gloss-client"];
      if (client) clients.add(client);
    });
    const { page } = harness;
    const field = page.locator("#compose");
    await field.focus();
    await field.pressSequentially("Yesterday I goed to the shop.");
    await expect.poll(() => harness!.apiRequests.some((request) => request.path === "/api/meta"), { timeout: 20_000 }).toBe(true);

    const cdp = await harness.context.newCDPSession(page);
    const text = async () => (await panelNodes(cdp)).map((node) => node.nodeValue ?? "").join(" ");
    await expect.poll(async () => (await panelNodes(cdp)).some((node) => node.nodeName === "BUTTON"), { timeout: 20_000 }).toBe(true);
    const badge = (await panelNodes(cdp)).find((node) => node.nodeName === "BUTTON")!;
    const { model } = await cdp.send("DOM.getBoxModel", { backendNodeId: badge.backendNodeId });
    const [left, top, right, , , bottom] = model.border;
    await page.mouse.click((left + right) / 2, (top + bottom) / 2);
    await expect.poll(text, { timeout: 20_000 }).toContain("Update the gloss extension");
    if (process.env.GLOSS_ENGINE_VERSION_SHOTS) {
      await page.screenshot({ path: path.join(process.env.GLOSS_ENGINE_VERSION_SHOTS, `extension-field-update-${width}.png`) });
    }

    expect(harness.apiRequests.filter((request) => request.path === "/api/proofread")).toEqual([]);
    expect([...clients].every((client) => /^extension\/\d+\.\d+\.\d+\S* \(chrome\)$/u.test(client))).toBe(true);
    expect(clients.size).toBe(1);
  });
}
