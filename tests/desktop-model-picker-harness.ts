import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import type { AiSettingsView } from "../src/shared/ai-settings";

const url = process.argv.find((entry) => entry.startsWith("--url="))?.slice(6);
const output = process.argv.find((entry) => entry.startsWith("--out="))?.slice(6);
if (!url || !output) throw new Error("Usage: tsx tests/desktop-model-picker-harness.ts --url=<settings-url> --out=<directory>");

const viewports = [{ width: 920, height: 680 }, { width: 640, height: 680 }];
const replaysOnly = process.argv.includes("--replays-only");
const states = ["provider-lists-loading", "openrouter-preset-group", "preset-field", "sticky-header", "chosen-not-checked"] as const;
type ShotState = (typeof states)[number];
type HarnessState = ShotState | "controller-replay" | "saved-fallback-loading";

declare global {
  interface Window {
    __providerWaiters: Array<() => void>;
    __glossCalls: Array<{ method: string; path: string }>;
    __releaseProviderLists: () => void;
  }
}

const overview = {
  settings: { serverUrl: "http://127.0.0.1:47931", checkShortcut: "Control+Alt+G", dictationShortcut: "RightCommand",
    dictationMaxDurationMinutes: 5, checkAsYouType: true, disabledPrograms: [] },
  currentProgram: null,
  account: { signedIn: false, displayName: null, accessMode: null, aiEnabled: null, checks: null,
    dictationSeconds: null, notice: null, remembered: true, shortcutPressed: false },
  os: "macos", accessibility: "granted", shortcutError: null, inputMonitoring: "off", version: "Harness",
};

function testModel(index: number, checked = false) {
  return { provider: "openrouter", providerName: "OpenRouter", model: `vendor/model-${index}`, name: `Model ${index}`,
    recommended: false, phrase: "", tooltip: "", preview: false, mode: null, checked };
}

function settingsView(): AiSettingsView {
  const groq = [
    { provider: "groq", providerName: "Groq", model: "openai/gpt-oss-120b", name: "GPT-OSS 120B",
      recommended: true, phrase: "Fast text inference", tooltip: "", preview: false, mode: null, checked: true },
    { provider: "groq", providerName: "Groq", model: "openai/gpt-oss-20b", name: "GPT-OSS 20B",
      recommended: false, phrase: "", tooltip: "", preview: false, mode: null, checked: true },
  ];
  return {
    providers: [
      { id: "groq", name: "Groq", group: "Text", recommended: true, phrase: "", tooltip: "", keyAdded: true, more: false, keyPage: "" },
      { id: "openrouter", name: "OpenRouter", group: "Text", recommended: false, phrase: "", tooltip: "", keyAdded: true, more: false, keyPage: "" },
    ],
    tasks: {
      dictation: { models: [], fallbackModels: [], selected: null, backup: null },
      writing: { models: groq, fallbackModels: [{ ...groq[1]!, sameModel: false }], selected: { provider: "groq", model: groq[0]!.model }, backup: null },
      practice: { models: groq, fallbackModels: [{ ...groq[1]!, sameModel: false }], selected: { provider: "groq", model: groq[0]!.model }, backup: null },
    },
  };
}

function initScript(state: HarnessState): string {
  const view = settingsView();
  if (state === "saved-fallback-loading") {
    view.tasks.writing.backup = { provider: "openrouter", model: "vendor/model-7" };
  }
  const models = state === "openrouter-preset-group"
    ? [testModel(0, true), testModel(1, true)]
    : Array.from({ length: state === "controller-replay" ? 30 : 300 }, (_, index) => testModel(index));
  return `(() => {
    localStorage.setItem("gloss.keys-step-seen", "1");
    window.__glossState = ${JSON.stringify(state)};
    window.__glossView = ${JSON.stringify(view)};
    window.__glossOpenRouterModels = ${JSON.stringify(models)};
    window.__glossCalls = [];
    window.__providerWaiters = [];
    window.__providerListsReleased = false;
    window.__allProvidersReady = new Promise(resolve => window.__resolveProvidersReady = resolve);
    window.__releaseProviderLists = () => {
      window.__providerListsReleased = true;
      window.__providerWaiters.splice(0).forEach(release => release());
      window.__resolveProvidersReady();
    };
    const nativeSettingsPathAllowed = path =>
      (path === "/api/ai-settings" || path.startsWith("/api/ai-settings/")) &&
      !path.includes("//") && !path.includes("..") && path.length <= 128 && /^[a-z0-9/_-]+$/.test(path);
    window.__TAURI__ = {
      core: { invoke: async (command, args) => {
        if (command === "get_overview" || command === "refresh_account") return ${JSON.stringify(overview)};
        if (command === "take_pending_settings_page") return null;
        if (command === "ai_settings_request") {
          const call = { method: args.method, path: args.path, body: args.body ? JSON.parse(args.body) : null };
          window.__glossCalls.push(call);
          if (!nativeSettingsPathAllowed(call.path)) throw new Error("Bad response");
          if (call.path === "/api/ai-settings") return JSON.stringify(window.__glossView);
          if (call.path.startsWith("/api/ai-settings/models/")) {
            const loadPage = () => {
              const request = new URL(call.path, "http://settings.local");
              const segments = request.pathname.split("/");
              const provider = decodeURIComponent(segments[4] || "");
              const offset = Number(segments[6] || 0);
              const all = provider === "openrouter" ? window.__glossOpenRouterModels : [];
              const models = all.slice(offset, offset + 100);
              const nextOffset = offset + models.length < all.length ? offset + models.length : null;
              return JSON.stringify({ status: "loaded", models, nextOffset });
            };
            if (["provider-lists-loading", "controller-replay", "saved-fallback-loading"].includes(window.__glossState)) {
              if (window.__providerListsReleased) return loadPage();
              return await new Promise(resolve => window.__providerWaiters.push(() => resolve(loadPage())));
            }
            return loadPage();
          }
          if (call.path === "/api/ai-settings/choice" && call.method === "PUT") {
            if (window.__glossState === "controller-replay") await window.__allProvidersReady;
            window.__glossView.tasks[call.body.task].selected = call.body.primary;
            window.__glossView.tasks[call.body.task].backup = call.body.backup;
            return JSON.stringify(window.__glossView);
          }
          if (call.path === "/api/ai-settings/check") {
            const model = window.__glossOpenRouterModels.find((item) => item.model === call.body.model);
            if (model) model.checkResult = { ok: true, message: "Works" };
            return JSON.stringify({ ok: true, message: "Works" });
          }
          return JSON.stringify({ ok: true, message: "Key works" });
        }
        return null;
      } },
      event: { listen: async () => () => {} },
    };
  })();`;
}

async function capture(page: import("@playwright/test").Page, path: string) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(Array.from(document.images).map((image) => image.decode().catch(() => undefined)));
  });
  await page.screenshot({ path, fullPage: false });
}

async function openWritingSettings(
  page: import("@playwright/test").Page,
  viewport: { width: number; height: number },
  state: HarnessState,
) {
  await page.setViewportSize(viewport);
  await page.addInitScript(initScript(state));
  await page.goto(url!);
  await page.getByRole("button", { name: "Models" }).click();
  await page.getByRole("tab", { name: "Writing" }).click();
}

async function runSavedFallbackReplay(
  context: Awaited<ReturnType<typeof chromium.launchPersistentContext>>,
  viewport: { width: number; height: number },
) {
  const page = await context.newPage();
  try {
    await openWritingSettings(page, viewport, "saved-fallback-loading");
    await page.waitForFunction(() => window.__providerWaiters.length === 2);
    const fallback = page.locator("#ai-fallback");
    await fallback.waitFor();
    if (!(await fallback.innerText()).includes("OpenRouter · vendor/model-7")) {
      throw new Error("saved fallback disappeared while provider lists were pending");
    }
    const filename = `P-saved-fallback-loading-${viewport.width}x${viewport.height}.png`;
    await capture(page, join(output!, filename));
    console.log(`PASS ${filename}`);
  } finally {
    await page.close();
  }
}

async function runChoiceDuringLoadingReplay(
  context: Awaited<ReturnType<typeof chromium.launchPersistentContext>>,
  viewport: { width: number; height: number },
) {
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  try {
    await openWritingSettings(page, viewport, "controller-replay");
    await page.waitForFunction(() => window.__providerWaiters.length === 2);
    await page.locator('.mrow[data-action="choose"][data-choice="groq|openai/gpt-oss-20b"]').click();
    await page.waitForFunction(() => window.__glossCalls.some((call) =>
      call.method === "PUT" && call.path === "/api/ai-settings/choice"));
    await page.evaluate(() => window.__releaseProviderLists());
    await page.locator('.mrow.sel[data-choice="groq|openai/gpt-oss-20b"]').waitFor();
    await page.getByRole("button", { name: /Choose another model/ }).click();
    await page.locator("#ai-model-picker .model-search").fill("model-7");
    const matchingModel = page.locator('#ai-model-picker .model-option[data-choice="openrouter|vendor/model-7"]');
    await matchingModel.waitFor({ timeout: 10000 });
    const filename = `P-choice-during-loading-${viewport.width}x${viewport.height}.png`;
    await capture(page, join(output!, filename));
    if (pageErrors.length) throw new Error(`page error: ${pageErrors.join(" | ")}`);
    console.log(`PASS ${filename}`);
  } finally {
    await page.close();
  }
}

async function runPresetEscapeReplay(
  context: Awaited<ReturnType<typeof chromium.launchPersistentContext>>,
  viewport: { width: number; height: number },
) {
  const page = await context.newPage();
  try {
    await openWritingSettings(page, viewport, "openrouter-preset-group");
    await page.getByRole("button", { name: /Choose another model/ }).click();
    const picker = page.locator("#ai-model-picker");
    await picker.locator(".preset-row").click();
    const help = picker.getByText("OpenRouter presets", { exact: true });
    await help.focus();
    await page.keyboard.press("Escape");
    await picker.locator(".preset-input").waitFor({ state: "detached" });
    await picker.waitFor();
    if (await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.action) !== "toggle-preset") {
      throw new Error("Escape from preset help did not return focus to the preset row");
    }
    const listFilename = `P-preset-escape-returns-to-list-${viewport.width}x${viewport.height}.png`;
    await capture(page, join(output!, listFilename));
    console.log(`PASS ${listFilename}`);
    await page.keyboard.press("Escape");
    await picker.waitFor({ state: "detached" });
    const closedFilename = `P-picker-escape-closed-${viewport.width}x${viewport.height}.png`;
    await capture(page, join(output!, closedFilename));
    console.log(`PASS ${closedFilename}`);
    console.log(`PASS preset Escape from help ${viewport.width}x${viewport.height}`);
  } finally {
    await page.close();
  }
}

async function main() {
  mkdirSync(output!, { recursive: true });
  const profile = mkdtempSync(join(tmpdir(), "gloss-model-picker-"));
  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | null = null;
  const replayFailures: string[] = [];
  try {
    context = await chromium.launchPersistentContext(profile, { headless: true });
    context.setDefaultTimeout(3000);
    for (const viewport of viewports) {
      if (!replaysOnly) {
        for (const state of states) {
        const page = await context.newPage();
        const pageErrors: string[] = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));
        try {
          await page.setViewportSize(viewport);
          await page.addInitScript(initScript(state));
          await page.goto(url!);
          await page.getByRole("button", { name: "Models" }).click();
          await page.getByRole("tab", { name: "Writing" }).click();
          await page.getByRole("button", { name: /Choose another model/ }).click();
          const picker = page.locator("#ai-model-picker");
          await picker.waitFor();

          if (state === "provider-lists-loading") {
            await page.getByText("Loading OpenRouter models…").waitFor();
            if (!(await picker.getByText("GPT-OSS 120B").count())) throw new Error("saved model is missing while lists load");
          } else if (state === "openrouter-preset-group") {
            const group = page.locator('#ai-model-picker [role="group"][aria-label="OpenRouter"]');
            const preset = group.getByRole("button", { name: "Use a preset…" });
            await picker.locator(".model-list").evaluate((element) => { element.scrollTop = element.scrollHeight; });
            await preset.scrollIntoViewIfNeeded();
            if (!(await preset.isVisible())) throw new Error("Use a preset is not visible inside the OpenRouter group");
            const presetBox = await preset.boundingBox();
            const viewportHeight = page.viewportSize()?.height ?? 0;
            if (!presetBox || presetBox.y < 0 || presetBox.y + presetBox.height > viewportHeight) {
              throw new Error("Use a preset is outside the visible viewport");
            }
            if (await page.locator('#ai-model-picker a[href]').count()) throw new Error("picker contains a bare link");
          } else if (state === "preset-field") {
            await page.locator("#ai-model-picker .preset-row").click();
            await page.locator("#ai-model-picker .preset-input").waitFor();
            if (await page.locator("#ai-model-picker .model-list, #ai-model-picker .model-search").count()) {
              throw new Error("preset field did not replace the list");
            }
          } else if (state === "sticky-header") {
            const list = page.locator("#ai-model-picker .model-list");
            await list.waitFor();
            await list.evaluate((element) => { element.scrollTop = 900; });
            const title = page.locator('#ai-model-picker .model-group-title').filter({ hasText: "OpenRouter" });
            await title.waitFor();
            const listBox = await list.boundingBox();
            const titleBox = await title.boundingBox();
            if (!listBox || !titleBox || titleBox.y < listBox.y - 1 || titleBox.y > listBox.y + 4) {
              throw new Error("OpenRouter group title is not pinned at the top of the scrolled list");
            }
          } else {
            await page.locator("#ai-model-picker .model-search").fill("model-7");
            await page.locator('#ai-model-picker .model-option[data-choice="openrouter|vendor/model-7"]').click();
            await page.locator(".check-result").filter({ hasText: "Works" }).waitFor({ timeout: 10000 });
            const chosen = page.locator(".mrow.sel");
            if (!(await chosen.textContent())?.includes("Works")) throw new Error("chosen unchecked model lacks its Works result");
          }

          const filename = `P-${state}-${viewport.width}x${viewport.height}.png`;
          await capture(page, join(output!, filename));
          if (pageErrors.length) throw new Error(`page error: ${pageErrors.join(" | ")}`);
          console.log(`PASS ${filename}`);
        } finally {
          await page.close();
        }
        }
      }
      for (const [name, replay] of [
        ["choice during loading", () => runChoiceDuringLoadingReplay(context!, viewport)],
        ["saved fallback during loading", () => runSavedFallbackReplay(context!, viewport)],
        ["Escape from preset help", () => runPresetEscapeReplay(context!, viewport)],
      ] as const) {
        try {
          await replay();
        } catch (error) {
          replayFailures.push(`${name} ${viewport.width}x${viewport.height}: ${String(error)}`);
          console.error(`FAIL ${name} ${viewport.width}x${viewport.height}: ${String(error)}`);
        }
      }
    }
    const screenStates = replaysOnly ? viewports.length * 2 : states.length * viewports.length + viewports.length * 4;
    console.log(`captured ${screenStates} settings.html states; controller replays completed`);
    if (replayFailures.length) throw new Error(replayFailures.join("\n"));
  } finally {
    if (context) await context.close();
    rmSync(profile, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => { console.error(error); process.exit(1); });
