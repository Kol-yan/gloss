// The person types while the page still loads, so gloss is not there yet. Their
// sentence is checked by the AI once, and the page's own text never leaves.
import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHarness, type ApiRequest, type ApiResponse, type Harness } from "./harness";

const runFile = promisify(execFile);
const QUOTE = "Dear team, the letter from the site stays here.";
const page = (field: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Slow page</title>
  <style>body { font: 16px/1.5 Arial, sans-serif; } .field { box-sizing: border-box; display: block; width: 560px; height: 160px; padding: 12px; border: 1px solid; }</style></head>
  <body>${field}<script src="/slow.js"></script></body></html>`;

let packageParent = "";
let instance: Harness | null = null;

test.beforeAll(async () => {
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-early-typing-package-"));
  await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: path.join(packageParent, "production") },
  });
});

test.afterEach(async () => {
  await instance?.close();
  instance = null;
});

test.afterAll(async () => {
  if (packageParent) await rm(packageParent, { recursive: true, force: true });
});

for (const [name, field] of [
  ["textarea", `<textarea id="reply" class="field" aria-label="Reply">${QUOTE}</textarea>`],
  ["rich field", `<div id="reply" class="field" contenteditable="true" role="textbox" aria-label="Reply"><p>${QUOTE}</p></div>`],
] as const) {
  test(`text typed before gloss starts is checked once (${name})`, async () => {
    const sent: ApiRequest[] = [];
    instance = await startHarness({
      extensionPath: path.join(packageParent, "production"),
      fixturePages: { "/slow": page(field) },
      onApiRequest: (request): ApiResponse | undefined => {
        if (request.path === "/api/me") return { body: {
          learner: { id: "e3-fixture-learner", displayName: "Fixture learner" },
          aiEnabled: true, accessMode: "hosted", quotas: { proofread: { used: 0, limit: 100 } },
        } };
        if (request.path === "/api/expressions") return { body: { expressions: [] } };
        if (request.path === "/api/proofread") {
          sent.push(request);
          return { body: { textHash: "e".repeat(64), suggestions: [] } };
        }
        return undefined;
      },
    });
    const { page: tab } = instance;
    await tab.goto(`${instance.fixtureOrigin}/slow`, { waitUntil: "commit" });
    await tab.clock.install();
    await tab.locator("#reply").click();
    await tab.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
    await tab.keyboard.type(" Yesterday she go to the shop.");
    // Everything above happened while the page was still loading.
    expect(await tab.evaluate(() => document.readyState)).toBe("loading");
    expect(sent).toHaveLength(0);

    await expect.poll(() => sent.length, { timeout: 25_000 }).toBeGreaterThan(0);
    await tab.clock.fastForward(4_000);
    expect(sent).toHaveLength(1);
    const body = JSON.stringify(sent[0].body);
    expect(body).toContain("Yesterday she go to the shop.");
    expect(body).not.toContain("Dear team");
  });
}
