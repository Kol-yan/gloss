import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect as expectBrowser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveDictationMode } from "../src/server/dictation/cleanup-guard";

// Exercise the production Mac Settings documents and bundled TypeScript in
// headless Chromium. Only Tauri's bridge is mocked; its settings API replies
// are deterministic fixtures and every request is recorded for assertions.

const desktop = (name: string) => fileURLToPath(new URL(`../desktop/${name}`, import.meta.url));

const DEFAULTS = {
  clean: resolveDictationMode("clean").defaultText!,
  grammar: resolveDictationMode("grammar").defaultText!,
  rephrase: resolveDictationMode("rephrase").defaultText!,
} as const;

const BRIDGE = `
window.__requests = [];
window.__dictation = structuredClone(window.__fixture.dictation);
window.__aiSettings = structuredClone(window.__fixture.aiSettings);
window.__failDictationSave = 0;
window.__holdDictationSave = false;
window.__resolveDictationSave = null;
window.__probeResult = structuredClone(window.__fixture.probeResult);
window.__TAURI__ = {
  core: { async invoke(command, args) {
    if (command === "ai_settings_request") {
      const request = { method: args.method, path: args.path, body: args.body ? JSON.parse(args.body) : null };
      window.__requests.push(request);
      if (request.path === "/api/ai-settings") return JSON.stringify(window.__aiSettings);
      if (request.path === "/api/ai-settings/dictation-editing" && request.method === "GET") {
        return JSON.stringify(window.__dictation);
      }
      if (request.path === "/api/ai-settings/dictation-editing" && request.method === "PUT") {
        if (window.__holdDictationSave) {
          await new Promise((resolve) => { window.__resolveDictationSave = resolve; });
          window.__holdDictationSave = false;
          window.__resolveDictationSave = null;
        }
        if (window.__failDictationSave > 0) {
          window.__failDictationSave -= 1;
          throw new Error("Settings could not be saved.");
        }
        const body = request.body || {};
        for (const key of ["enabled", "model", "level", "keepHistory"]) {
          if (Object.prototype.hasOwnProperty.call(body, key)) window.__dictation[key] = body[key];
        }
        if (body.prompt) {
          const mode = window.__dictation.modes.find((item) => item.id === body.prompt.id);
          if (mode) {
            const text = body.prompt.text.trim();
            mode.text = text || mode.defaultText || "";
            mode.changed = mode.defaultText === null ? Boolean(text) : mode.text !== mode.defaultText;
          }
        }
        if (Object.prototype.hasOwnProperty.call(body, "model")) delete window.__dictation.modelCheck;
        return JSON.stringify(window.__dictation);
      }
      if (request.path.startsWith("/api/ai-settings/models/")) {
        return JSON.stringify({ status: "loaded", models: [], nextOffset: null });
      }
      if (request.path === "/api/ai-settings/check") return JSON.stringify(window.__probeResult);
      if (request.path === "/api/ai-settings/choice" && request.method === "PUT") {
        const task = request.body.task;
        const data = window.__aiSettings.tasks[task];
        data.selected = request.body.primary;
        data.backup = request.body.backup;
        return JSON.stringify(window.__aiSettings);
      }
      if (request.path === "/api/ai-settings/usage") return JSON.stringify({ month: "2026-12", rows: [], tasks: [], operations: [] });
      if (request.path === "/api/ai-settings/check-languages") return JSON.stringify({ languages: ["en"] });
      if (request.path === "/api/ai-settings/dictionary") return JSON.stringify({ id: "mac", words: [] });
      return JSON.stringify({ status: "loaded", models: [], nextOffset: null });
    }
    if (command === "take_pending_settings_page") return null;
    if (command === "login_item_state") return "off";
    return structuredClone(window.__fixture.overview);
  } },
  event: { listen() { return Promise.resolve(() => {}); } },
};
`;

type RequestRecord = { method: string; path: string; body: Record<string, unknown> | null };
type BrowserStub = {
  __requests: RequestRecord[];
  __failDictationSave: number;
  __holdDictationSave: boolean;
  __resolveDictationSave: (() => void) | null;
  __dictation: DictationFixture;
  __probeResult: { ok: boolean; message: string };
};
type ModeFixture = { id: "clean" | "grammar" | "rephrase" | "custom"; text: string; changed: boolean; defaultText: string | null };
type DictationFixture = {
  enabled: boolean;
  model: { provider: string; model: string } | null;
  level: ModeFixture["id"];
  keepHistory: boolean;
  modes: ModeFixture[];
  modelCheck?: { choice: { provider: string; model: string }; result: { ok: boolean; message: string } };
};

function model(id: string, name: string, failed = false) {
  return {
    provider: "groq", providerName: "Groq", model: id, name, recommended: true,
    phrase: "Fast", tooltip: "Fixture model", preview: false, mode: null, checked: true,
    ...(failed ? { checkResult: { ok: false, message: "The provider did not answer." } } : {}),
  };
}

function fixture(options: { changed?: Partial<Record<ModeFixture["id"], string>>; enabled?: boolean; level?: ModeFixture["id"];
  keepHistory?: boolean; model?: { provider: string; model: string } | null; modelCheck?: boolean; failedProbe?: boolean;
  backup?: boolean; textModel?: "none" | "without_key" } = {}) {
  const selected = { provider: "groq", model: "openai/gpt-oss-120b" };
  const second = { provider: "groq", model: "openai/gpt-oss-20b" };
  const primaryModel = model(selected.model, "GPT-OSS 120B", options.modelCheck);
  const secondModel = { ...model(second.model, "GPT-OSS 20B"), checked: false };
  const task = (backup: boolean) => ({
    models: [primaryModel, secondModel], allModels: [primaryModel, secondModel], fallbackModels: [secondModel],
    selected, backup: backup ? second : null,
  });
  const changed = options.changed ?? {};
  const modes: ModeFixture[] = (["clean", "grammar", "rephrase"] as const).map((id) => ({
    id, text: changed[id] ?? DEFAULTS[id], changed: changed[id] !== undefined, defaultText: DEFAULTS[id],
  }));
  modes.push({ id: "custom", text: changed.custom ?? "", changed: changed.custom !== undefined, defaultText: null });
  const dictation: DictationFixture = {
    enabled: options.enabled ?? true,
    model: options.model ?? null,
    level: options.level ?? "clean",
    keepHistory: options.keepHistory ?? true,
    modes,
  };
  if (options.modelCheck) {
    dictation.modelCheck = { choice: options.model ?? selected, result: { ok: false, message: "The provider did not answer." } };
  }
  const listed = options.textModel === "none" ? [] : [primaryModel, secondModel];
  const writing = options.textModel
    ? { ...task(false), models: listed, allModels: listed, fallbackModels: [], ...(listed.length ? {} : { selected: null }) }
    : task(options.backup ?? false);
  return {
    dictation,
    probeResult: options.failedProbe ? { ok: false, message: "The provider did not answer." } : { ok: true, message: "" },
    overview: {
      os: "macos", version: "0.1.0-alpha.1", build: "12", engineVersion: "0.1.0-alpha.1", engineProblem: null,
      accessibility: "granted", accessSection: "Accessibility", microphone: "granted", inputMonitoring: "on",
      extensionLink: "connected", shortcutError: null, newVersion: null, versionChecked: true, problem: null,
      currentProgram: "Notes", availablePrograms: ["Notes"], settings: {
        serverUrl: "http://127.0.0.1:61274", checkShortcut: "Control+Alt+G", dictationShortcut: "RightOption", dictationKey: "",
        dictationMaxDurationMinutes: 15, checkAsYouType: true, checkForUpdates: true, appearance: "system", disabledPrograms: [],
      }, account: { signedIn: true, displayName: "Example", accessMode: "byok", aiEnabled: true, checks: null,
        dictationSeconds: null, notice: null, remembered: true, shortcutPressed: false },
    },
    aiSettings: {
      providers: [
        { id: "groq", name: "Groq", group: "Text", recommended: true, serves: "Text", phrase: "Fast", tooltip: "Fixture provider", keyAdded: !options.textModel, more: false, keyPage: "" },
      ],
      tasks: { dictation: task(false), writing, practice: task(false), answers: task(false) },
    },
  };
}

async function canLaunchChromium(): Promise<boolean> {
  const profile = mkdtempSync(join(tmpdir(), "gloss-dictation-probe-"));
  let context: BrowserContext | undefined;
  try {
    context = await chromium.launchPersistentContext(profile, { headless: true });
    return true;
  } catch {
    return false;
  } finally {
    try { await context?.close(); } finally { rmSync(profile, { recursive: true, force: true }); }
  }
}

const browserAvailable = await canLaunchChromium();
describe.runIf(browserAvailable)("Mac Dictation settings in headless Chromium", { timeout: 60_000 }, () => {
  let server: Server;
  let origin = "";
  let profile = "";
  let context: BrowserContext;

  beforeAll(async () => {
    const script = (name: string) => buildSync({
      entryPoints: [desktop(`src/${name}.ts`)], bundle: true, format: "iife", write: false, logLevel: "silent",
    }).outputFiles[0]!.text;
    const files: Record<string, [string, string]> = {
      "/": ["text/html", readFileSync(desktop("settings.html"), "utf8")
        .replaceAll('type="module"', "defer").replace(/\s*<script [^>]*checker\.ts"><\/script>/, "")],
      "/src/settings.ts": ["text/javascript", script("settings")],
      "/src/ai-settings.ts": ["text/javascript", script("ai-settings")],
      "/brand/logo.svg": ["image/svg+xml", readFileSync(desktop("public/brand/logo.svg"), "utf8")],
      "/provider-logos/lobe-icons/groq.svg": ["image/svg+xml", readFileSync(desktop("public/provider-logos/lobe-icons/groq.svg"), "utf8")],
      ...Object.fromEntries(["suggestion-ui", "styles", "general"].map((name) =>
        [`/src/${name}.css`, ["text/css", readFileSync(desktop(`src/${name}.css`), "utf8")]])),
    };
    server = createServer((request, response) => {
      const url = request.url ?? "/";
      const file = files[url];
      if (file) response.writeHead(200, { "content-type": file[0] }).end(file[1]);
      else response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    if (port <= 3600 || port === 4173) throw new Error(`unexpected loopback port ${port}`);
    origin = `http://127.0.0.1:${port}`;
    profile = mkdtempSync(join(tmpdir(), "gloss-dictation-settings-"));
    context = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 920, height: 680 } });
    context.setDefaultTimeout(5_000);
  }, 60_000);

  afterAll(async () => {
    try { await context?.close(); } finally {
      try { await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())); }
      finally { if (profile) rmSync(profile, { recursive: true, force: true }); }
    }
  }, 60_000);

  async function open(section: string, options: Parameters<typeof fixture>[0] = {}, width = 920): Promise<Page> {
    const page = await context.newPage();
    await page.setViewportSize({ width, height: width < 500 ? 844 : 680 });
    await page.addInitScript({ content: `window.__fixture = ${JSON.stringify(fixture(options))};${BRIDGE}` });
    await page.goto(origin);
    await page.locator("#version").waitFor({ state: "attached" });
    await expectBrowser(page.locator("#version")).toContainText("gloss 0.1.0");
    if (section) await page.locator(`[data-nav="${section}"]`).click();
    return page;
  }

  const calls = (page: Page, path: string, method?: string) => page.evaluate(({ path, method }) =>
    (window as unknown as BrowserStub).__requests.filter((request) => request.path === path && (!method || request.method === method)), { path, method });
  const dictationCalls = (page: Page, method?: string) => calls(page, "/api/ai-settings/dictation-editing", method);
  const mode = (page: Page, id: ModeFixture["id"]) => page.getByRole("radio", { name: ({ clean: "Clean up", grammar: "Fix grammar", rephrase: "Rephrase", custom: "Custom" })[id] });
  const pressSwitch = async (page: Page, input: string) => {
    const toggle = page.locator(input);
    await toggle.focus();
    await page.keyboard.press("Space");
  };
  const openPrompt = async (page: Page) => {
    await page.getByRole("button", { name: "Edit prompt", exact: true }).click();
    return page.getByRole("dialog");
  };
  const textbox = (dialog: Locator) => dialog.getByRole("textbox");

  it("keeps the four prompts independent and editing a fixed mode never selects Custom", async () => {
    const page = await open("dictation");
    await expectBrowser(page.locator("#dictation-models #ai-model-card")).toBeVisible();
    await mode(page, "grammar").check();
    const before = (await dictationCalls(page, "PUT")).length;
    const dialog = await openPrompt(page);
    await textbox(dialog).fill("Keep my grammar, including my original phrasing.");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    const promptSave = await dictationCalls(page, "PUT");
    expect(promptSave).toHaveLength(before + 1);
    expect(promptSave.at(-1)?.body).toEqual({ prompt: { id: "grammar", text: "Keep my grammar, including my original phrasing." } });
    await expectBrowser(mode(page, "grammar")).toBeChecked();
    await expectBrowser(mode(page, "custom")).not.toBeChecked();

    await mode(page, "clean").check();
    const cleanDialog = await openPrompt(page);
    await expectBrowser(textbox(cleanDialog)).toHaveValue(DEFAULTS.clean);
    await cleanDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await mode(page, "rephrase").check();
    const rephraseDialog = await openPrompt(page);
    await expectBrowser(textbox(rephraseDialog)).toHaveValue(DEFAULTS.rephrase);
    await rephraseDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await mode(page, "grammar").check();
    const grammarDialog = await openPrompt(page);
    await expectBrowser(textbox(grammarDialog)).toHaveValue("Keep my grammar, including my original phrasing.");
    await grammarDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.close();
  });

  it("seeds empty Custom from the selected mode, cancels without a write, and saves selection in one PUT", async () => {
    const page = await open("dictation");
    await mode(page, "rephrase").check();
    const beforeCustom = (await dictationCalls(page, "PUT")).length;
    await mode(page, "custom").click();
    let dialog = page.getByRole("dialog");
    await expectBrowser(dialog.getByRole("heading")).toContainText("Custom");
    await expectBrowser(textbox(dialog)).toHaveValue(DEFAULTS.rephrase);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expectBrowser(mode(page, "rephrase")).toBeChecked();
    expect(await dictationCalls(page, "PUT")).toHaveLength(beforeCustom);

    await mode(page, "custom").click();
    dialog = page.getByRole("dialog");
    await textbox(dialog).fill("Use short paragraphs and keep my words.");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    const saves = await dictationCalls(page, "PUT");
    expect(saves).toHaveLength(beforeCustom + 1);
    expect(saves.at(-1)?.body).toEqual({ level: "custom", prompt: { id: "custom", text: "Use short paragraphs and keep my words." } });
    await expectBrowser(mode(page, "custom")).toBeChecked();
    await page.close();
  });

  it("marks the editing model when the person turned editing on without one, with the way to the choice in the row", async () => {
    const row = (page: Page) => page.locator("#ai-model-card");
    const none = await open("dictation", { textModel: "none" });
    await expectBrowser(row(none).locator('[data-severity="error"] .st-dot')).toBeVisible();
    await expectBrowser(row(none)).toContainText("No text model");
    await row(none).getByRole("button", { name: "Add provider", exact: true }).click();
    await expectBrowser(none.getByRole("dialog")).toContainText("Groq");
    await none.close();

    // The chosen model has lost its key; there are models to choose from.
    const lost = await open("dictation", { textModel: "without_key" });
    await expectBrowser(row(lost)).toContainText("No text model");
    await row(lost).getByRole("button", { name: "Choose", exact: true }).click();
    await expectBrowser(row(lost).getByRole("option").first()).toBeVisible();
    await lost.close();

    // Editing that is off is no problem, and neither is a model that works.
    const off = await open("dictation", { textModel: "none", enabled: false });
    await expectBrowser(off.locator("#dictation-edit-enabled")).not.toBeChecked();
    await expectBrowser(off.getByText("No text model")).toHaveCount(0);
    await off.close();
    const fine = await open("dictation");
    await expectBrowser(row(fine)).toBeVisible();
    await expectBrowser(fine.getByText("No text model")).toHaveCount(0);
    await fine.close();
  });

  it("stages each built-in reset until Save and has no reset for Custom", async () => {
    const changed = { clean: "My clean prompt.", grammar: "My grammar prompt.", rephrase: "My rephrase prompt." };
    const page = await open("dictation", { changed, level: "grammar" });
    for (const id of ["clean", "grammar", "rephrase"] as const) {
      await mode(page, id).check();
      const dialog = await openPrompt(page);
      const reset = dialog.getByRole("button", { name: "Reset to default", exact: true });
      await expectBrowser(reset).toBeEnabled();
      const before = (await dictationCalls(page, "PUT")).length;
      await reset.click();
      await expectBrowser(textbox(dialog)).toHaveValue(DEFAULTS[id]);
      expect(await dictationCalls(page, "PUT")).toHaveLength(before);
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      const saves = await dictationCalls(page, "PUT");
      expect(saves.at(-1)?.body).toEqual({ prompt: { id, text: DEFAULTS[id] } });
      await expectBrowser(mode(page, "custom")).not.toBeChecked();
    }
    await page.close();

    const customPage = await open("dictation", { changed: { custom: "An existing Custom prompt." }, level: "custom" });
    const custom = await openPrompt(customPage);
    await expectBrowser(custom.getByRole("button", { name: "Reset to default", exact: true })).toHaveCount(0);
    await custom.getByRole("button", { name: "Cancel", exact: true }).click();
    await customPage.close();
  });

  it("keeps a failed prompt payload and retries with the exact same request", async () => {
    const page = await open("dictation");
    await mode(page, "grammar").check();
    const dialog = await openPrompt(page);
    const payload = "Save this exact custom instruction, including its punctuation!";
    await textbox(dialog).fill(payload);
    await page.evaluate(() => { (window as unknown as BrowserStub).__failDictationSave = 1; });
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expectBrowser(page.locator("#dictation-prompt-problem")).toContainText("not saved");
    await expectBrowser(textbox(dialog)).toHaveValue(payload);
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    const saves = await dictationCalls(page, "PUT");
    expect(saves.slice(-2).map((request) => request.body)).toEqual([
      { prompt: { id: "grammar", text: payload } }, { prompt: { id: "grammar", text: payload } },
    ]);
    await page.close();
  });

  it("does not submit a second prompt PUT while the first is pending", async () => {
    const page = await open("dictation");
    const dialog = await openPrompt(page);
    await textbox(dialog).fill("Save once while the bridge is pending.");
    await page.evaluate(() => { (window as unknown as BrowserStub).__holdDictationSave = true; });
    const save = dialog.getByRole("button", { name: "Save", exact: true });
    await save.click();
    await page.waitForFunction(() => typeof (window as unknown as BrowserStub).__resolveDictationSave === "function");
    await expectBrowser(save).toBeDisabled();
    await save.click({ force: true });
    expect(await dictationCalls(page, "PUT")).toHaveLength(1);
    await page.evaluate(() => (window as unknown as BrowserStub).__resolveDictationSave?.());
    await expectBrowser(dialog).toBeHidden();
    await page.close();
  });

  it("confirms dirty close through Cancel, Escape, and outside click", async () => {
    const closeWays = ["cancel", "escape", "outside"] as const;
    for (const closeWay of closeWays) {
      const page = await open("dictation");
      const dialog = await openPrompt(page);
      await textbox(dialog).fill(`Unsaved ${closeWay} text.`);
      if (closeWay === "cancel") await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      else if (closeWay === "escape") await page.keyboard.press("Escape");
      else await page.mouse.click(8, 8);
      const confirm = page.getByRole("alertdialog");
      await expectBrowser(confirm).toBeVisible();
      await confirm.getByRole("button", { name: /keep editing|continue editing/i }).click();
      await expectBrowser(dialog).toBeVisible();
      await expectBrowser(textbox(dialog)).toHaveValue(`Unsaved ${closeWay} text.`);
      await page.close();
    }
  });

  it("roundtrips the editing switch and the local dictation-history switch", async () => {
    const page = await open("dictation");
    const enabled = page.getByRole("switch", { name: "Edit dictated text" });
    await pressSwitch(page, "#dictation-edit-enabled");
    await expectBrowser(enabled).not.toBeChecked();
    await expectBrowser(page.locator("#dictation-editing-details")).toBeHidden();
    await expectBrowser(page.locator("#dictation-models #ai-model-card")).toBeHidden();
    await pressSwitch(page, "#dictation-edit-enabled");
    await expectBrowser(enabled).toBeChecked();
    await expectBrowser(page.locator("#dictation-models #ai-model-card")).toBeVisible();
    const editing = await dictationCalls(page, "PUT");
    expect(editing.slice(-2).map((request) => request.body)).toEqual([{ enabled: false }, { enabled: true }]);

    await page.locator('[data-nav="general"]').click();
    await page.locator("#advanced summary").click();
    const history = page.getByRole("switch", { name: "Keep dictation history" });
    await pressSwitch(page, "#dictation-keep-history");
    await expectBrowser(history).not.toBeChecked();
    await pressSwitch(page, "#dictation-keep-history");
    await expectBrowser(history).toBeChecked();
    const historySaves = await dictationCalls(page, "PUT");
    expect(historySaves.slice(-2).map((request) => request.body)).toEqual([{ keepHistory: false }, { keepHistory: true }]);
    await page.close();
  });

  it("inherits the Writing model, saves a dedicated choice through the editing probe, and returns to inheritance", async () => {
    const page = await open("dictation");
    const row = page.locator("#dictation-models #ai-model-card");
    await expectBrowser(row).toContainText("Same as Writing");
    await expectBrowser(row.locator("[data-action=toggle-models]")).toHaveAttribute("aria-expanded", "false");
    await row.locator("[data-action=toggle-models]").click();
    await expectBrowser(page.locator("#ai-model-picker")).toBeVisible();
    await page.locator('#ai-model-picker [data-action="pick-model"][data-choice="groq|openai/gpt-oss-20b"]').click();
    await expectBrowser(row).toContainText("GPT-OSS 20B");
    const checks = await calls(page, "/api/ai-settings/check", "POST");
    expect(checks.at(-1)?.body).toEqual({ task: "writing", provider: "groq", model: "openai/gpt-oss-20b", editing: true });
    await row.locator("[data-action=toggle-models]").click();
    await page.locator('#ai-model-picker [data-action="pick-model"][data-choice=""]').click();
    await expectBrowser(row).toContainText("Same as Writing");
    await page.close();
  });

  it("shows and retries a known failed editing model with the writing task and editing flag", async () => {
    const page = await open("dictation", { modelCheck: true, failedProbe: true });
    const status = page.locator("#dictation-models #ai-model-card .st-line");
    await expectBrowser(status).toContainText("Did not answer");
    await expectBrowser(status.getByRole("button", { name: "Try again" })).toBeVisible();
    await status.getByRole("button", { name: "Try again" }).click();
    const checks = await calls(page, "/api/ai-settings/check", "POST");
    expect(checks.at(-1)?.body).toEqual({ task: "writing", provider: "groq", model: "openai/gpt-oss-120b", editing: true });
    await expectBrowser(status).toContainText("Did not answer");
    await expectBrowser(status.locator(".st-text")).not.toContainText("The provider did not answer.");
    await page.close();
  });

  it("keeps one chevron on Writing Fallback and none on Dictation", async () => {
    const page = await open("dictation", { backup: true });
    await expectBrowser(page.locator("#dictation-models #ai-fallback")).toHaveCount(0);
    await page.locator('[data-nav="models"]').click();
    await page.getByRole("tab", { name: "Writing" }).click();
    const fallback = page.locator("#ai-fallback");
    await expectBrowser(fallback).toBeVisible();
    await expectBrowser(fallback.locator(".select-chevron, .chev")).toHaveCount(1);
    await page.close();
  });

  it("keeps the prompt modal usable at 390px and traps focus", async () => {
    const page = await open("dictation", { changed: { custom: `${"A careful instruction for the long prompt dialog. ".repeat(30)}` } }, 390);
    const custom = page.getByRole("radio", { name: "Custom" });
    await custom.check();
    const dialog = await openPrompt(page);
    const field = dialog.getByRole("textbox");
    await expectBrowser(field).toBeFocused();
    await expectBrowser(field).toHaveValue(`${"A careful instruction for the long prompt dialog. ".repeat(30)}`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).focus();
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.close();
  });

});
