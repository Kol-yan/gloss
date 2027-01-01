// The copy installed by hand and the store copy side by side in a real
// Chromium. The store has given no ID yet, so the test makes one and builds a
// pair of copies that know it; the released code knows none and does nothing.
import { chromium, expect, test, type BrowserContext, type Worker } from "@playwright/test";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { NO_MAC_APP, turnOnChecks, waitForQuestion } from "./harness";

// tests/extension-package.test.ts keeps this ID and the permanent key in step.
const MANUAL_ID = "eopbffapghhildghekakcmpejicjnfib";
const BUILD = `import("./extension/packaging/build.ts").then((packager) => packager.buildExtensionPackage(JSON.parse(process.argv[1])))`;

async function build(options: Record<string, unknown>): Promise<void> {
  await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", BUILD, JSON.stringify(options)]);
}

type Values = Record<string, unknown>;
type Extension = { storage: { local: { get(keys: null): Promise<Values>; set(values: Values): Promise<void> } } };

const PAGE = "<!doctype html><title>Page</title><textarea id=field style=\"width:400px;height:120px\"></textarea>";
const stored = (worker: Worker) => worker.evaluate(() => (globalThis as unknown as { chrome: Extension }).chrome.storage.local.get(null));

async function copyOf(context: BrowserContext, id: string): Promise<Worker> {
  const mine = (worker: Worker) => worker.url().includes(id);
  return context.serviceWorkers().find(mine) ?? context.waitForEvent("serviceworker", { predicate: mine });
}

test("the store copy takes the settings over and the other copy removes itself", async () => {
  // Two builds and two browser starts.
  test.setTimeout(180_000);
  const root = await mkdtemp(path.join(tmpdir(), "gloss-handover-"));
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" });
  const storeId = createHash("sha256").update(key).digest("hex").slice(0, 32)
    .replace(/./gu, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
  const manual = path.join(root, "manual");
  const store = path.join(root, "store");
  const server = createServer((_request, response) => response.setHeader("content-type", "text/html").end(PAGE));
  let context: BrowserContext | null = null;
  const open = (...copies: string[]) => chromium.launchPersistentContext(path.join(root, "profile"), {
    channel: "chromium", headless: true,
    args: [NO_MAC_APP, `--disable-extensions-except=${copies.join(",")}`, `--load-extension=${copies.join(",")}`],
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const page = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    await build({ outputDirectory: manual, testStoreId: storeId });
    await build({ outputDirectory: store, testStoreId: storeId, storeListing: true });
    const manifestFile = path.join(store, "manifest.json");
    await writeFile(manifestFile, JSON.stringify({ ...JSON.parse(await readFile(manifestFile, "utf8")), key: key.toString("base64") }));

    // Alone, the copy installed by hand works as always.
    context = await open(manual);
    const settings = {
      checksEnabled: true, checksOffSites: ["mail.example"], checksPausedSites: { "news.example": Date.now() + 3_600_000 },
      dictionaryWords: ["Figma"], appOrigin: "http://localhost:3999",
      dismissedFindings: { salt: "a".repeat(64), hashes: ["b".repeat(32)] },
    };
    await (await copyOf(context, MANUAL_ID)).evaluate((values) => (globalThis as unknown as { chrome: Extension }).chrome.storage.local.set(values), settings);
    const alone = await context.newPage();
    await alone.goto(page);
    await expect(alone.locator("#field.gloss-extension-owned")).toBeVisible();
    await context.close();

    context = await open(manual, store);
    const worker = await copyOf(context, storeId);
    // Checks were on in the other copy, and this one still asks. Until the
    // answer it takes nothing and the other copy goes on.
    await waitForQuestion(context, worker);
    expect(await stored(worker)).toEqual({ consentAsked: true });
    const before = await context.newPage();
    await before.goto(page);
    await expect(before.locator("#field.gloss-extension-owned")).toBeVisible();
    await before.close();
    await turnOnChecks(context, worker);
    await expect.poll(() => stored(worker)).toMatchObject({ ...settings, handover: "done" });
    // The other copy is gone from the browser, not only silent.
    const probe = () => worker.evaluate((id) => (globalThis as unknown as { chrome: { runtime: { sendMessage(id: string, message: Values): Promise<unknown> } } })
      .chrome.runtime.sendMessage(id, { type: "gloss-handover", step: "take" }).then(() => "here", () => "gone"), MANUAL_ID);
    await expect.poll(probe).toBe("gone");

    // One window on the page, and it is the store copy's.
    const tab = await context.newPage();
    await tab.goto(page);
    await tab.locator("#field").click();
    await tab.keyboard.type("He go to school every day.");
    await expect(tab.locator("gloss-writing-panel")).toHaveCount(1);
    await expect(tab.locator("#field.gloss-extension-owned")).toBeVisible();
  } finally {
    await context?.close();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
