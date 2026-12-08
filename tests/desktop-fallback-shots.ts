import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "@playwright/test";

function arg(name: string): string {
  const value = process.argv.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
  if (!value) throw new Error(`missing required ${name}=<value>`);
  return value;
}

const URL = arg("--url");
const OUT = arg("--out");
const pageUrl = new globalThis.URL(URL);

const model = {
  provider: "openrouter",
  providerName: "A very long connected provider display name",
  model: "openai/gpt-oss-120b",
  name: "A very long model display name that must end in an ellipsis before its badge",
  recommended: false,
  phrase: "",
  tooltip: "",
  preview: false,
  mode: null,
};

const settingsView = {
  providers: [
    { id: "groq", name: "Groq", group: "Text", recommended: true, phrase: "", tooltip: "", keyAdded: true, more: false, keyPage: "" },
    { id: "openrouter", name: "OpenRouter", group: "Text", recommended: false, phrase: "", tooltip: "", keyAdded: true, more: false, keyPage: "" },
  ],
  tasks: {
    dictation: { models: [], fallbackModels: [], selected: null, backup: null },
    writing: {
      models: [{ ...model, provider: "groq", providerName: "Groq", model: "openai/gpt-oss-120b", name: "GPT-OSS 120B", mode: null }],
      fallbackModels: [{ ...model, sameModel: true }],
      selected: { provider: "groq", model: "openai/gpt-oss-120b" },
      backup: null,
    },
    practice: { models: [], fallbackModels: [], selected: null, backup: null },
  },
};

const overview = {
  settings: {
    serverUrl: "http://127.0.0.1:47931",
    checkShortcut: "Control+Alt+G",
    dictationShortcut: "RightCommand",
    dictationMaxDurationMinutes: 5,
    checkAsYouType: true,
    disabledPrograms: [],
  },
  currentProgram: null,
  account: {
    signedIn: false, displayName: null, accessMode: null, aiEnabled: null, checks: null,
    dictationSeconds: null, notice: null, remembered: true, shortcutPressed: false,
  },
  os: "macos",
  accessibility: "granted",
  shortcutError: null,
  inputMonitoring: "off",
  version: "Harness",
};

const checks: string[] = [];

async function main() {
  mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  try {
    for (const viewport of [
      { name: "desktop-1280", width: 1280, height: 820 },
      { name: "phone-390", width: 390, height: 820 },
    ]) {
      const page = await browser.newPage({ viewport });
      try {
        page.on("console", (message) => console.log(`${viewport.name} console: ${message.type()} ${message.text()}`));
        page.on("pageerror", (error) => console.log(`${viewport.name} pageerror: ${error.message}`));
        await page.addInitScript(`(() => {
          localStorage.setItem("gloss.keys-step-seen", "1");
          const overview = ${JSON.stringify(overview)};
          const settingsRequests = [];
          const settingsPageHandlers = [];
          window.__TAURI_TEST__ = {
            settingsRequestCount: () => settingsRequests.length,
            resolveSettingsRequest: (index, value) => settingsRequests[index]?.(JSON.stringify(value)),
            settingsPageListenerCount: () => settingsPageHandlers.length,
            repeatSettingsPage: () => settingsPageHandlers[0]?.({ payload: "models-writing-fallback" }),
          };
          window.__TAURI__ = {
            core: { invoke: async (command) => {
              if (command === "take_pending_settings_page") return "models-writing-fallback";
              if (command === "ai_settings_request") {
                return await new Promise((resolve) => settingsRequests.push(resolve));
              }
              if (command === "get_overview" || command === "refresh_account") return overview;
              return null;
            } },
            event: { listen: async (name, listener) => {
              if (name === "settings-page") settingsPageHandlers.push(listener);
              return () => undefined;
            } },
          };
        })();`);

        await page.goto(pageUrl.href, { waitUntil: "domcontentloaded" });
        const field = page.locator("#ai-fallback");
        const menu = page.locator(".fallback-options");
        await page.waitForFunction("window.__TAURI_TEST__?.settingsRequestCount() === 1");
        await page.waitForFunction("window.__TAURI_TEST__?.settingsPageListenerCount() === 1");
        await page.evaluate("window.__TAURI_TEST__.repeatSettingsPage()");
        await page.waitForFunction("window.__TAURI_TEST__?.settingsRequestCount() === 2");
        await page.evaluate(`window.__TAURI_TEST__.resolveSettingsRequest(1, ${JSON.stringify(settingsView)})`);
        await field.waitFor({ state: "visible", timeout: 5000 }).catch(async () => {
          console.log(`${viewport.name} page did not render fallback field: ${await page.locator("body").innerText()}`);
          throw new Error("the linked fallback field did not render");
        });
        await menu.waitFor({ state: "visible", timeout: 5000 });
        await page.waitForFunction(() => document.activeElement?.id === "ai-fallback");
        await page.evaluate(`window.__TAURI_TEST__.resolveSettingsRequest(0, ${JSON.stringify(settingsView)})`);
        await page.waitForTimeout(25);

        const geometry = (await page.evaluate(`(() => {
          const menuElement = document.querySelector(".fallback-options");
          if (!menuElement) throw new Error("fallback list is missing");
          const label = menuElement.querySelector(".fallback-option-label");
          const badge = menuElement.querySelector(".rec");
          if (!label || !badge) throw new Error("fallback option content is missing");
          const box = (element) => {
            const rect = element.getBoundingClientRect();
            return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
          };
          return {
            viewportWidth: window.innerWidth,
            menu: box(menuElement),
            label: box(label),
            badge: box(badge),
            labelScrollWidth: label.scrollWidth,
            labelClientWidth: label.clientWidth,
            focused: document.activeElement?.id === "ai-fallback",
            pageName: document.querySelector("#ai-root")?.innerText.includes("Writing") ?? false,
          };
        })()`)) as {
          viewportWidth: number;
          menu: { left: number; right: number; top: number; bottom: number };
          label: { left: number; right: number; top: number; bottom: number };
          badge: { left: number; right: number; top: number; bottom: number };
          labelScrollWidth: number;
          labelClientWidth: number;
          focused: boolean;
          pageName: boolean;
        };

        const assert = (ok: boolean, message: string) => {
          if (!ok) throw new Error(`${viewport.name}: ${message}`);
          checks.push(`${viewport.name}: ${message}`);
        };
        assert(geometry.focused, "an older overlapping Settings load keeps the Fallback control focused");
        assert(geometry.pageName, "the Writing Models page opened from the fallback link");
        assert(geometry.menu.left >= 0 && geometry.menu.right <= geometry.viewportWidth, "the menu stays within the viewport");
        assert(geometry.badge.left >= geometry.menu.left && geometry.badge.right <= geometry.menu.right, "the Same model badge stays inside the menu");
        assert(geometry.label.right <= geometry.badge.left, "the label truncates before the badge");
        assert(geometry.labelScrollWidth > geometry.labelClientWidth, "the long label is actually truncated");

        // The list shot and the linked-page shot must show different states: close
        // the open list first and keep the Fallback control focused, then capture
        // the page exactly as the link leaves it with the field in focus.
        const listShot = join(OUT, `F-fallback-list-${viewport.name}.png`);
        await page.screenshot({ path: listShot, fullPage: true });

        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "hidden", timeout: 5000 });
        await page.waitForFunction(() => document.activeElement?.id === "ai-fallback");
        assert((await page.locator(".fallback-options").count()) === 0, "Escape closes the fallback list");
        assert((await page.evaluate(() => document.activeElement?.id)) === "ai-fallback", "the Fallback control keeps focus after closing the list");

        const linkedShot = join(OUT, `F-linked-writing-fallback-focused-${viewport.name}.png`);
        await page.screenshot({ path: linkedShot, fullPage: true });
      } finally {
        await page.close();
      }
    }
    console.log(`screenshots=4 assertions=${checks.length} (production settings page with fixture-only Tauri IPC)`);
    for (const check of checks) console.log(`PASS ${check}`);
  } finally {
    await browser.close();
  }
}

main().catch((error: unknown) => { console.error(error); process.exit(1); });
