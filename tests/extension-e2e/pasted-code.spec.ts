// A script in a field of a page: gloss marks nothing in it and asks nobody.
import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { AFTER, BEFORE, PYTHON_SCRIPT, RUSSIAN_ASK } from "../fixtures/checked-text/script";
import { startHarness, type ApiRequest, type ApiResponse, type Harness } from "./harness";

const runFile = promisify(execFile);
const page = (field: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Page</title>
  <style>body { font: 16px/1.5 Arial, sans-serif; } .field { box-sizing: border-box; display: block; width: 560px; height: 160px; padding: 12px; border: 1px solid; }</style></head>
  <body>${field}</body></html>`;

let packageParent = "";
let instance: Harness | null = null;

test.beforeAll(async () => {
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-pasted-code-package-"));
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
  ["textarea", `<textarea id="reply" class="field" aria-label="Reply"></textarea>`],
  ["rich field", `<div id="reply" class="field" contenteditable="true" role="textbox" aria-label="Reply" style="white-space: pre-wrap"></div>`],
] as const) {
  test(`pasted code makes no request (${name})`, async () => {
    const sent: ApiRequest[] = [];
    instance = await startHarness({
      extensionPath: path.join(packageParent, "production"),
      fixturePages: { "/code": page(field) },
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
    await tab.goto(`${instance.fixtureOrigin}/code`);
    await tab.clock.install();
    const reply = tab.locator("#reply");
    const write = async (text: string) => {
      await reply.click();
      await tab.keyboard.press("ControlOrMeta+A");
      await tab.keyboard.insertText(text);
    };
    await write(`${RUSSIAN_ASK}\n${PYTHON_SCRIPT}`);
    await tab.clock.fastForward(8_000);
    expect(sent).toEqual([]);

    // The same field still checks a person's own sentences.
    await write(`${BEFORE}\n${PYTHON_SCRIPT}\n${AFTER}`);
    await tab.keyboard.type(" Thanks a lot.");
    await expect.poll(() => JSON.stringify(sent.map(({ body }) => body)), { timeout: 25_000 }).toContain("Thanks a lot.");
    expect(JSON.stringify(sent.map(({ body }) => body))).not.toContain("glob");
  });
}
