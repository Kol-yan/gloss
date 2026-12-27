// Dismiss pressed while the extension still waits for the answer about the
// connection: it counts, also after the answer, a new check and a reload.
import { expect, test, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { saveToast } from "../../extension/lib/router.mjs";
import { startHarness, type ApiRequest, type ApiResponse, type Harness } from "./harness";

const runFile = promisify(execFile);
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Reply</title><style>body { margin: 0; font: 16px/1.5 Arial, sans-serif; } main { max-width: 640px; margin: 24px auto; padding: 0 16px; }
  textarea { box-sizing: border-box; width: 100%; height: 160px; padding: 12px; font: 16px/24px Arial, sans-serif; }</style></head>
  <body><main><h1>Reply</h1><textarea id="reply" aria-label="Reply">I typed somthing here and recieve it.</textarea></main></body></html>`;
const SIGNED_IN: ApiResponse = { body: {
  learner: { id: "e3-fixture-learner", displayName: "Fixture learner" },
  aiEnabled: true, accessMode: "hosted", quotas: { proofread: { used: 0, limit: 100 } },
} };

let packageParent = "";
let diagnostic = "";
let instance: Harness | null = null;

test.beforeAll(async () => {
  packageParent = await mkdtemp(path.join(tmpdir(), "gloss-dismiss-early-package-"));
  const production = path.join(packageParent, "production");
  diagnostic = path.join(packageParent, "diagnostic-open-roots");
  await runFile(path.resolve("node_modules/.bin/tsx"), ["extension/packaging/build.ts"], {
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", GLOSS_EXTENSION_PACKAGE_OUT: production },
  });
  await cp(production, diagnostic, { recursive: true });
  for (const relative of ["content/panel.js", "content/ui.js"]) {
    const file = path.join(diagnostic, relative);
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

async function shot(page: Page, name: string): Promise<void> {
  const directory = process.env.GLOSS_DISMISS_SHOTS?.trim();
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: path.join(directory, `${name}.png`) });
}

const lines = (page: Page) => page.locator("gloss-ui .gs-line");

for (const [size, viewport] of [["desktop", { width: 1280, height: 720 }], ["phone", { width: 390, height: 780 }]] as const) {
  test(`a Dismiss before the connection answer survives it and a reload (${size})`, async () => {
    let connect: () => void = () => undefined;
    const connected = new Promise<void>((resolve) => { connect = resolve; });
    let asked = 0;
    let answered = 0;
    instance = await startHarness({
      extensionPath: diagnostic, fixtureHtml: PAGE, viewport,
      onApiRequest: async (request: ApiRequest) => {
        if (request.path === "/api/me") {
          asked += 1;
          await connected;
          answered += 1;
          return SIGNED_IN;
        }
        if (request.path === "/api/expressions") return { body: { expressions: [] } };
        return undefined;
      },
    });
    const { page } = instance;
    await page.clock.install();
    await page.locator("#reply").focus();
    await expect(lines(page)).toHaveCount(2, { timeout: 30_000 });
    await expect.poll(() => asked).toBeGreaterThan(0);

    const box = await lines(page).first().boundingBox();
    if (!box) throw new Error("The underline has no box");
    await page.mouse.move(box.x + box.width / 2, box.y + 1);
    await expect(page.getByRole("button", { name: "Accept: somthing to something" })).toBeVisible();
    await shot(page, `D-1-before-connection-card-${size}`);
    await page.getByRole("button", { name: "Dismiss" }).click();
    await expect(lines(page)).toHaveCount(1);
    expect(answered).toBe(0);

    connect();
    await expect.poll(() => answered).toBeGreaterThan(0);
    await page.clock.fastForward(1500);
    await expect(lines(page)).toHaveCount(1);
    await shot(page, `D-2-after-connection-${size}`);

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#reply").focus();
    await expect(lines(page)).toHaveCount(1, { timeout: 30_000 });
    await page.clock.fastForward(1500);
    await expect(lines(page)).toHaveCount(1);
    await shot(page, `D-3-after-reload-${size}`);
    const left = await lines(page).first().boundingBox();
    if (!left) throw new Error("The underline has no box");
    await page.mouse.move(left.x + left.width / 2, left.y + 1);
    await expect(page.getByRole("button", { name: "Accept: recieve to receive" })).toBeVisible();

    if (process.env.GLOSS_DISMISS_SHOTS) {
      for (const error of ["app_closed", "signed_out"]) {
        await instance.worker.evaluate(async (toast) => {
          const { chrome } = globalThis as unknown as { chrome: { tabs: {
            query(filter: object): Promise<{ id: number; url?: string }[]>; sendMessage(id: number, message: object): Promise<unknown>;
          } } };
          for (const tab of await chrome.tabs.query({})) await chrome.tabs.sendMessage(tab.id, { type: "toast", toast }).catch(() => undefined);
        }, saveToast({ ok: false, error }, "word"));
        await expect(page.locator("gloss-ui .toast")).toContainText("The word was not saved.");
        await shot(page, `D-4-word-not-saved-${error.replace("_", "-")}-${size}`);
      }
      const options = await instance.context.newPage();
      await options.setViewportSize(viewport);
      await options.goto(`chrome-extension://${instance.extensionId}/options.html`);
      await options.locator(".privacy").scrollIntoViewIfNeeded();
      await shot(options, `D-5-settings-what-is-stored-${size}`);
    }
  });
}
