// A large text put into a field of a page waits for "Check with AI".
import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { prose } from "../helpers/large-text";
import { startHarness, type ApiRequest, type ApiResponse, type Harness } from "./harness";

const runFile = promisify(execFile);
const page = (field: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Page</title>
  <style>body { font: 16px/1.5 Arial, sans-serif; } .field { box-sizing: border-box; display: block; width: 560px; height: 160px; padding: 12px; border: 1px solid; }</style></head>
  <body>${field}</body></html>`;

let packageParent = "";
let instance: Harness | null = null;

test.beforeAll(async () => {
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-large-text-package-"));
  await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts", "--test-runtime"], {
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: path.join(packageParent, "production") },
  });
  // Open shadow roots, so the test can press what a person presses.
  for (const relative of ["content/panel.js", "content/ui.js"]) {
    const file = path.join(packageParent, "production", relative);
    await writeFile(file, (await readFile(file, "utf8")).replaceAll('mode: "closed"', 'mode: "open"'));
  }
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
  test(`a large text leaves only after the click (${name})`, async () => {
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
    const sentences = () => sent.map(({ body }) => body as { sentences?: string[]; memoryOnly?: boolean })
      .filter((body) => body.memoryOnly !== true).flatMap((body) => body.sentences ?? []);
    await write(prose(2600));
    await tab.clock.fastForward(8_000);
    expect(sent).toEqual([]);

    // What the person types next goes by itself.
    await tab.keyboard.press("ControlOrMeta+End");
    await tab.keyboard.press("End");
    await tab.keyboard.type(" She go home yesterday.");
    await expect.poll(sentences, { timeout: 25_000 }).toEqual(["She go home yesterday."]);

    await tab.locator("gloss-writing-panel .widget").click();
    await tab.locator("gloss-writing-panel").getByRole("button", { name: "Check with AI" }).click();
    await expect.poll(() => sentences().length, { timeout: 25_000 }).toBeGreaterThan(25);
    await expect(tab.locator("gloss-writing-panel").getByRole("button", { name: "Check with AI" })).toHaveCount(0);
    expect(new Set(sentences()).size).toBe(sentences().length);
  });
}
