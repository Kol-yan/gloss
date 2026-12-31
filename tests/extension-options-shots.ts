// Pictures of the extension settings page and the toolbar window from the real package files, with a stand-in
// for the browser. Run: npx tsx tests/extension-options-shots.ts --out=<dir> [--prefix=options-]
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { buildExtensionPackage } from "../extension/packaging/build";

const arg = (name: string) => process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const out = arg("out");
if (!out) throw new Error("missing --out=<dir>");
const prefix = arg("prefix") ?? "options-";

type State = { name: string; page?: string; status: object; words?: string[]; sites?: string[]; appearance?: string; open?: boolean; off?: boolean; type?: string; origin?: string; os?: string };
const MAC = { ok: true, byok: true, aiEnabled: true, origin: "http://127.0.0.1:43180" };
const DOWN = { ok: false, error: "app_closed" };
const FULL = { words: ["Figma", "Kubernetes", "Vercel"], sites: ["docs.example.com"] };
const STATES: State[] = [
  { name: "connected", status: MAC, ...FULL },
  { name: "not-connected", status: DOWN, ...FULL },
  { name: "connecting", status: { ...DOWN, starting: true }, ...FULL },
  { name: "empty", status: MAC },
  { name: "other-server", status: { ok: true, aiEnabled: true, origin: "https://gloss.example" }, origin: "https://gloss.example", ...FULL },
  { name: "not-a-word", status: MAC, type: "two words", ...FULL },
  { name: "open-details", status: MAC, open: true, ...FULL },
  { name: "not-a-mac", status: { ok: false, error: "mac_only" }, os: "win", ...FULL },
  { name: "popup-not-a-mac", page: "popup.html", status: { ok: false, error: "mac_only" }, os: "win" },
  { name: "popup-not-a-mac-checks-off", page: "popup.html", status: { ok: false, error: "mac_only" }, os: "win", off: true },
  { name: "popup", page: "popup.html", status: MAC },
  { name: "popup-no-app", page: "popup.html", status: { ok: false, error: "no_app" } },
  { name: "popup-no-app-checks-off", page: "popup.html", status: { ok: false, error: "no_app" }, off: true },
];

function stub(state: State): string {
  return `(() => { const s = ${JSON.stringify(state)}; let words = s.words || [];
    const settings = { appOrigin: s.origin || "https://gloss.li", checksEnabled: !s.off, checksOffSites: s.sites || [], checksPausedSites: {}, appearance: s.appearance || "system" };
    window.chrome = { runtime: { id: "x", getPlatformInfo: async () => ({ os: s.os || "mac" }), getManifest: () => ({ version: "0.1.0.12", version_name: "0.1.0-alpha.1" }), openOptionsPage: async () => {},
      sendMessage: async (m) => m.type === "status" ? s.status : m.type === "dictionary.list" ? { ok: true, words }
        : m.type === "check-languages" ? (s.status.ok ? { ok: true, languages: ["en"], available: [{ code: "en", label: "English" }, { code: "es", label: "Spanish" }] } : { ok: false })
        : { ok: true, settings, words } },
      permissions: { contains: async () => true }, tabs: { query: async () => [{ id: 1 }],
        sendMessage: async () => ({ ok: true, host: "docs.example.com", highlight: { on: false }, checks: { on: true } }) },
      storage: { local: { get: async (d) => ({ ...d, ...settings }) }, onChanged: { addListener() {} } } }; })();`;
}

async function main(): Promise<void> {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "gloss-options-shots-"));
  const root = await buildExtensionPackage({ outputDirectory: path.join(temp, "package") });
  const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".png": "image/png" };
  const server = http.createServer((request, response) => {
    const file = path.join(root, path.normalize(new URL(request.url ?? "/", "http://x").pathname));
    fs.readFile(file).then((data) => response.setHeader("content-type", types[path.extname(file)] ?? "text/plain").end(data), () => response.writeHead(404).end());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  let failed = 0;
  const browser = await chromium.launch();
  try {
    await fs.mkdir(out!, { recursive: true });
    for (const scheme of ["light", "dark"] as const) for (const width of [920, 390]) {
      await Promise.all(STATES.map(async (state) => {
        if (state.page && width === 920) return;
        const context = await browser.newContext({ colorScheme: scheme, viewport: { width: state.page ? 320 : width, height: 720 } });
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.addInitScript({ content: stub(state) });
        await page.goto(`http://127.0.0.1:${port}/${state.page ?? "options.html"}`);
        await page.waitForTimeout(500);
        if (state.open) for (const summary of await page.locator("summary").all()) await summary.click();
        if (state.type) {
          await page.locator("#new-word").fill(state.type);
          await page.locator("#new-word").press("Enter");
        }
        const wide = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
        if (errors.length || wide) failed += 1;
        console.log(JSON.stringify({ state: state.name, scheme, width, pass: !errors.length && !wide, errors }));
        await page.screenshot({ path: path.join(out!, `${prefix}${state.name}-${scheme}-${width}.png`), fullPage: true });
        await context.close();
      }));
    }
  } finally {
    await browser.close();
    server.close();
    await fs.rm(temp, { recursive: true, force: true });
  }
  console.log(failed ? `FAIL ${failed}` : "PASS");
  if (failed) process.exitCode = 1;
}

void main();
