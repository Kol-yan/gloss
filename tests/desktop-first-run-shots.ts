// Pictures and geometry checks of the access steps, the first try and the card
// about a blocked app, from the built desktop pages under the app's own CSP.
// Run in a clean copy, after `npx vite build` in desktop/:
//   npx tsx tests/desktop-first-run-shots.ts --out=<dir> [--prefix=first-run-]
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { chromium, type Page } from "playwright";

const DIST = path.join(process.cwd(), "desktop/dist");
const arg = (name: string) => process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const TYPES: Record<string, string> = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".wasm": "application/wasm",
};

const NEW_MAC = { perApp: true, section: "System & App Protection Override", step: "try", otherApp: true, dictationKey: "RightCommand" };
const OLD_MAC = { perApp: false, section: "Accessibility" };
// The shared badge sets a style attribute, which the policy refuses in every
// window; its look does not depend on it.
const BADGE_STYLE = /Applying inline style violates/u;
type State = { page: string; data: unknown; act?: (page: Page) => Promise<void> };

const underlined = (page: Page) => page.locator("#try-marks mark").waitFor();
async function pointAtWord(page: Page): Promise<void> {
  await underlined(page);
  const box = (await page.locator("#try-marks mark").boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.locator("#try-card").waitFor({ state: "visible" });
}

async function calm(page: Page): Promise<void> {
  await page.locator('#try-badge[data-state="calm"]').waitFor();
  await page.locator("#try-field").focus();
}

const STATES: Record<string, State> = {
  steps: { page: "first-run", data: { ...NEW_MAC, access: "missing" } },
  "steps-why": { page: "first-run", data: { ...NEW_MAC, access: "missing" }, act: (page) => page.locator(".q").hover() },
  "steps-waiting": { page: "first-run", data: { ...NEW_MAC, access: "missing" }, act: (page) => page.locator("#open-access").click() },
  "steps-some-apps": { page: "first-run", data: { ...NEW_MAC, access: "partial" } },
  "steps-some-apps-waiting": { page: "first-run", data: { ...NEW_MAC, access: "partial" }, act: (page) => page.locator("#open-access").click() },
  "steps-older-macos": { page: "first-run", data: { ...OLD_MAC, access: "missing" } },
  // Access arrives while the steps are open: no reload, no click.
  "ready-mistake": {
    page: "first-run", data: { ...NEW_MAC, access: "missing" }, act: async (page) => {
      await page.evaluate(() => (window as unknown as { __send: (event: string, access: string) => void }).__send("first-run", "granted"));
      await underlined(page);
    },
  },
  "ready-card": { page: "first-run", data: { ...NEW_MAC, access: "granted" }, act: pointAtWord },
  // Fixing the sentence shows the menu bar by itself.
  "step-1-menu-bar": {
    page: "first-run", data: { ...NEW_MAC, access: "granted" }, act: async (page) => {
      await pointAtWord(page);
      await page.locator("#try-card button.gs-fix, #try-card .gs-fix").first().click();
      await page.locator("#menu-bar").waitFor({ state: "visible" });
      if (await page.locator("#try-field").inputValue() !== "He goes to school every day.") throw new Error("the fix was not written");
    },
  },
  "step-2-other-app": { page: "first-run", data: { ...NEW_MAC, access: "granted", step: "otherApp" }, act: calm },
  "step-2-other-app-last": { page: "first-run", data: { ...NEW_MAC, access: "granted", step: "otherApp", dictationKey: null }, act: calm },
  "step-2-no-key": { page: "first-run", data: { ...NEW_MAC, access: "granted", step: "otherApp", dictationKey: null, needsKey: true }, act: calm },
  "step-2-text-edit-failed": {
    page: "first-run", data: { ...NEW_MAC, access: "granted", step: "otherApp", textEditFails: true }, act: async (page) => {
      await calm(page);
      await page.locator("#ready-text-edit").click();
      await page.locator("#text-edit-problem").waitFor({ state: "visible" });
    },
  },
  "step-3-dictation": { page: "first-run", data: { ...NEW_MAC, access: "granted", step: "dictation" } },
  "step-3-dictation-words": {
    page: "first-run", data: { ...NEW_MAC, access: "granted", step: "dictation" }, act: async (page) => {
      await page.evaluate(() => (window as unknown as { __say: (words: string) => void }).__say("See you at the station at six."));
      const top = async (id: string) => (await page.locator(id).boundingBox())!.y;
      if (!(await top("#say-hint") < await top("#say-field") && await top("#say-field") < await top("#say-done"))) throw new Error("the field is out of place");
    },
  },
  "step-3-other-key": { page: "first-run", data: { ...NEW_MAC, access: "granted", step: "dictation", dictationKey: "Control+Alt+D" } },
  finished: { page: "first-run", data: { ...NEW_MAC, access: "granted", step: null } },
  // The tallest the steps get: every problem line at once.
  "ready-all-problems": {
    page: "first-run", data: { ...NEW_MAC, access: "granted", step: "otherApp", needsKey: true, textEditFails: true }, act: async (page) => {
      await calm(page);
      await page.locator("#login-toggle").click();
      await page.locator("#login-problem .st-line").waitFor();
      await page.locator("#ready-text-edit").click();
      await page.locator("#text-edit-problem").waitFor({ state: "visible" });
    },
  },
  "ready-login-refused": {
    page: "first-run", data: { ...NEW_MAC, access: "granted" }, act: async (page) => {
      await underlined(page);
      await page.locator("#login-toggle").click();
      await page.locator("#login-problem .st-line").waitFor();
    },
  },
  "blocked-app": { page: "panel", data: { phase: "notice", title: "macOS blocks gloss in Notes", detail: "", action: "grantAccessibility" } },
};

async function main(): Promise<void> {
  const out = arg("out");
  if (!out) throw new Error("missing --out=<dir>");
  await fs.mkdir(out, { recursive: true });
  const config = JSON.parse(await fs.readFile("desktop/src-tauri/tauri.conf.json", "utf8"));
  const server = http.createServer(async (request, response) => {
    try {
      const file = path.join(DIST, path.normalize(new URL(request.url ?? "/", "http://x").pathname));
      const data = await fs.readFile(file);
      response.setHeader("Content-Type", TYPES[path.extname(file)] ?? "application/octet-stream");
      // Like the app: the policy comes with the page, not with its files.
      if (file.endsWith(".html")) response.setHeader("Content-Security-Policy", config.app.security.csp);
      response.end(data);
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "gloss-first-run-shots-"));
  // With visible scroll bars, as macOS shows them with a mouse.
  const context = await chromium.launchPersistentContext(profile, { headless: true, ignoreDefaultArgs: ["--hide-scrollbars"] });
  let failed = 0;

  async function shoot(name: string, state: State, scheme: "light" | "dark", width: number): Promise<void> {
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => { if (message.type() === "error" && !BADGE_STYLE.test(message.text())) problems.push(message.text()); });
    try {
      await page.emulateMedia({ colorScheme: scheme });
      const panel = state.page === "panel";
      // The window's own size from the app's config: no step scrolls in it.
      await page.setViewportSize(panel ? { width: Math.min(width, 440), height: 150 } : { width, height: config.app.windows.find((entry: { label: string }) => entry.label === "first-run").height });
      // As source text: tsx adds a helper to compiled functions that the page
      // does not have.
      await page.addInitScript({ content: `
        const data = ${JSON.stringify(state.data)}, handlers = {};
        window.__send = (event, access) => handlers[event]({ payload: { ...data, access } });
        window.__say = (words) => handlers["first-run-words"]({ payload: words });
        window.__TAURI__ = {
          core: { invoke: async (command) => { if (command === "first_run_text_edit" && data.textEditFails) throw "TextEdit did not open."; return (command === "first_run_state" || command === "panel_state" ? data
            : command === "login_item_state" || command === "set_open_at_login" ? data.login || "off" : null); } },
          event: { listen: async (event, handler) => { handlers[event] = handler; return () => {}; } },
        };` });
      await page.goto(`${base}/${state.page}.html`);
      await page.locator("h1:visible, h2:visible").first().waitFor();
      await state.act?.(page);
      await page.waitForTimeout(200);
      const layout = await page.evaluate(() => {
        const cut = Array.from(document.querySelectorAll("button, h1, h2, p, li, .tb, .try-card")).filter((node) => {
          const box = node.getBoundingClientRect();
          return box.width > 0 && (box.left < -0.5 || box.right > innerWidth + 0.5 || box.top < -0.5 || box.bottom > innerHeight + 0.5);
        }).map((node) => `${node.tagName}#${node.id}`);
        return { cut, wide: document.documentElement.scrollWidth > innerWidth,
          tall: document.documentElement.scrollHeight - innerHeight };
      });
      if (layout.cut.length || layout.wide) problems.push(`outside the window: ${layout.cut.join(", ") || "scrolls sideways"}`);
      if (!panel && layout.tall > 0) problems.push(`scrolls down by ${layout.tall}px`);
      await page.screenshot({ path: path.join(out!, `${arg("prefix") ?? "first-run-"}${name}-${scheme}-${width}.png`) });
    } catch (error) {
      problems.push(String(error).slice(0, 300));
    } finally {
      await page.close();
    }
    if (problems.length) failed += 1;
    console.log(JSON.stringify({ name, scheme, width, pass: problems.length === 0, problems }));
  }

  try {
    const looks = (["light", "dark"] as const).flatMap((scheme) => [480, 390].map((width) => ({ scheme, width })));
    await Promise.all(looks.map(async ({ scheme, width }) => {
      for (const [name, state] of Object.entries(STATES)) await shoot(name, state, scheme, width);
    }));
  } finally {
    await context.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(profile, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ result: failed ? "FAIL" : "PASS" }));
  if (failed) process.exitCode = 1;
}

void main();
