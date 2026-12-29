import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect as expectBrowser, type BrowserContext, type Page } from "@playwright/test";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The production settings page (desktop/settings.html with its styles and
// scripts) in headless Chromium at the size of the real window. Only the Tauri
// bridge is a stub: it keeps the settings the way the app does and records
// every command. The profile lives under the system temp directory and is
// removed afterwards. Skipped where Chromium cannot launch.

const desktop = (name: string) => fileURLToPath(new URL(`../desktop/${name}`, import.meta.url));

const BRIDGE = `
const listeners = {};
window.__calls = [];
window.__chosen = null;
window.__refuse = {};
window.__holdLanguageSave = false;
window.__resolveLanguageSave = null;
window.__holdKeySave = false;
window.__resolveKeySave = null;
window.__overview = Object.assign({
  os: "macos", version: "0.1.0-alpha.1", build: "12", engineVersion: "0.1.0-alpha.1", engineProblem: null,
  accessibility: "granted", accessSection: "Accessibility", microphone: "granted", inputMonitoring: "on",
  extensionLink: "connected", shortcutError: null, newVersion: "0.1.0-alpha.2", versionChecked: true, problem: null,
  currentProgram: "Notes", availablePrograms: ["Calendar", "Mail", "Notes", "Slack", "Terminal"],
  settings: { serverUrl: "http://127.0.0.1:61274", checkShortcut: "Control+Alt+G", dictationShortcut: "RightOption", dictationKey: "",
    dictationMaxDurationMinutes: 15, checkAsYouType: true, checkForUpdates: true, appearance: "system", disabledPrograms: ["Terminal"] },
  account: { signedIn: true, displayName: "Example", accessMode: "byok", aiEnabled: true, checks: null, dictationSeconds: null,
    notice: null, remembered: true, shortcutPressed: false },
}, window.__start || {});
window.__publish = (change) => {
  window.__overview = { ...window.__overview, ...change };
  (listeners.overview || []).forEach((run) => run({ payload: structuredClone(window.__overview) }));
};
const model = { provider: "groq", providerName: "Groq", model: "m", name: "Model", recommended: true, phrase: "", tooltip: "", preview: false, mode: null, checked: true };
const second = { ...model, model: "n", name: "Second model" };
const task = { models: [model, second], allModels: [model, second], fallbackModels: [], selected: { provider: "groq", model: "m" }, backup: null };
const answers = {
  "/api/ai-settings": { providers: [
    { id: "groq", name: "Groq", group: "Text", recommended: true, serves: "Text", phrase: "", tooltip: "", keyAdded: true, more: false, keyPage: "" },
    { id: "meta", name: "Meta", group: "Text", recommended: false, serves: "Text", phrase: "Models", tooltip: "", keyAdded: false, more: true, keyPage: "",
      options: [{ id: "zero_retention", label: "Keep no records", about: "Only this provider receives this setting.", on: false }] },
  ],
    tasks: { dictation: task, writing: task, practice: task, answers: task } },
  "/api/ai-settings/usage": { month: "2026-12", answeredFromMemory: 3,
    rows: [{ provider: "groq", providerName: "Groq", costMicros: 730000, requests: 9, priceUnknown: false, unpricedRequests: 0 }],
    tasks: [{ task: "writing", costMicros: 730000, requests: 9, priceUnknown: false, unpricedRequests: 0 }], operations: [] },
  "/api/ai-settings/check-languages": { languages: ["en", "fr"] },
  "/api/ai-settings/dictionary": { id: "mac", words: ["Figma"] },
};
window.__TAURI__ = {
  core: { async invoke(command, args) {
    window.__calls.push([command, args === undefined ? null : args]);
    if (window.__refuse[command]) throw window.__refuse[command];
    const save = (change) => { window.__overview = { ...window.__overview, settings: { ...window.__overview.settings, ...change } }; };
    if (command === "save_disabled_programs") save({ disabledPrograms: args.programs });
    if (command === "save_dictation_settings") save({ dictationShortcut: args.dictation, dictationMaxDurationMinutes: args.maxDurationMinutes });
    if (command === "save_shortcuts") save({ checkShortcut: args.check, dictationShortcut: args.dictation });
    if (command === "set_dictation_enabled") save({ dictationShortcut: args.enabled ? "RightOption" : "Off" });
    if (command === "choose_app") return window.__chosen;
    if (command === "login_item_state") return "off";
    if (command === "take_pending_settings_page") return null;
    if (command === "forget_texts") return { status: "done" };
    if (command === "ai_settings_request") {
      if (args.path === "/api/ai-settings/check-languages" && args.method === "PUT" && window.__holdLanguageSave) {
        return await new Promise((resolve) => {
          window.__resolveLanguageSave = () => resolve(JSON.stringify({ languages: JSON.parse(args.body).languages }));
        });
      }
      if (args.path === "/api/ai-settings/keys/meta" && args.method === "PUT" && window.__holdKeySave) {
        return await new Promise((resolve) => {
          window.__resolveKeySave = () => resolve(JSON.stringify({ ok: true }));
        });
      }
      return JSON.stringify(answers[args.path] || { status: "loaded", models: [], nextOffset: null });
    }
    return structuredClone(window.__overview);
  } },
  event: { listen(name, run) { (listeners[name] = listeners[name] || []).push(run); return Promise.resolve(() => {}); } },
};
`;

type Stub = {
  __calls: Array<[string, Record<string, unknown> | null]>; __chosen: string | null; __refuse: Record<string, string>;
  __holdLanguageSave: boolean; __resolveLanguageSave: (() => void) | null;
  __holdKeySave: boolean; __resolveKeySave: (() => void) | null;
  __overview: { settings: { disabledPrograms: string[] } }; __publish: (change: Record<string, unknown>) => void;
};

async function canLaunchChromium(): Promise<boolean> {
  const profile = mkdtempSync(join(tmpdir(), "gloss-settings-probe-"));
  let context: BrowserContext | undefined;
  try {
    context = await chromium.launchPersistentContext(profile, { headless: true });
    return true;
  } catch {
    return false;
  } finally {
    try {
      await context?.close();
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  }
}

const browserAvailable = await canLaunchChromium();

describe.runIf(browserAvailable)("Mac settings in headless Chromium", { timeout: 60_000 }, () => {
  let server: Server;
  let origin = "";
  let profile = "";
  let context: BrowserContext;

  beforeAll(async () => {
    const script = (name: string) => buildSync({ entryPoints: [desktop(`src/${name}.ts`)], bundle: true, format: "iife", write: false, logLevel: "silent" })
      .outputFiles[0]!.text;
    const files: Record<string, [string, string]> = {
      "/": ["text/html", readFileSync(desktop("settings.html"), "utf8").replaceAll('type="module"', "defer").replace(/\s*<script [^>]*checker\.ts"><\/script>/, "")],
      "/src/settings.ts": ["text/javascript", script("settings")],
      "/src/ai-settings.ts": ["text/javascript", script("ai-settings")],
      ...Object.fromEntries(["suggestion-ui", "styles", "general"].map((name) =>
        [`/src/${name}.css`, ["text/css", readFileSync(desktop(`src/${name}.css`), "utf8")]])),
    };
    server = createServer((request, response) => {
      const file = files[request.url ?? ""];
      if (file) response.writeHead(200, { "content-type": file[0] }).end(file[1]);
      else response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    if (port <= 3600 || port === 4173) throw new Error(`unexpected loopback port ${port}`);
    origin = `http://127.0.0.1:${port}`;
    profile = mkdtempSync(join(tmpdir(), "gloss-settings-"));
    context = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 920, height: 680 } });
  }, 60_000);

  afterAll(async () => {
    try {
      await context?.close();
    } finally {
      try {
        await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
      } finally {
        if (profile) rmSync(profile, { recursive: true, force: true });
      }
    }
  }, 60_000);

  async function open(section: string, start: Record<string, unknown> = {}): Promise<Page> {
    const page = await context.newPage();
    await page.addInitScript({ content: `window.__start = ${JSON.stringify(start)};${BRIDGE}` });
    await page.goto(origin);
    await page.locator("#version", { hasText: "gloss 0.1.0" }).waitFor();
    await page.locator(`[data-nav="${section}"]`).click();
    return page;
  }
  const calls = (page: Page, command: string) =>
    page.evaluate((name) => (window as unknown as Stub).__calls.filter((call) => call[0] === name).map((call) => call[1]), command);
  const settled = async (page: Page, command: string, count: number) => {
    await expect.poll(async () => (await calls(page, command)).length).toBe(count);
    return (await calls(page, command)).at(-1);
  };
  const publish = (page: Page, change: Record<string, unknown>) =>
    page.evaluate((next) => (window as unknown as Stub).__publish(next), change);
  const menu = (page: Page) => page.locator(".app-menu-item").allInnerTexts();
  const blocked = (page: Page) => page.locator("#disabled-programs .setting-name").allInnerTexts();

  describe("Block list", () => {
    it("adds the last used app first, then the open ones, and removes with one click", async () => {
      const page = await open("blocklist");
      expect(await blocked(page)).toEqual(["Terminal"]);
      expect(await page.locator('[data-page="blocklist"] button').allInnerTexts()).toEqual(["Remove", "+ Add app"]);
      await page.locator(".app-add").click();
      expect((await menu(page)).map((text) => text.replace(/\s+/g, " "))).toEqual(["Notes Last used", "Calendar", "Mail", "Slack", "Choose another app\u2026"]);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      expect(await settled(page, "save_disabled_programs", 1)).toEqual({ programs: ["Terminal", "Calendar"] });
      await expect.poll(() => blocked(page)).toEqual(["Terminal", "Calendar"]);
      // The keyboard stays where it was, so the next app takes no mouse.
      expect(await page.evaluate(() => document.activeElement?.className)).toContain("app-add");
      await page.locator('[aria-label="Remove Terminal"]').focus();
      await page.keyboard.press("Enter");
      expect(await settled(page, "save_disabled_programs", 2)).toEqual({ programs: ["Calendar"] });
      expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute("aria-label"))).toBe("Remove Calendar");
      await page.close();
    });

    it("blocks an app from the folder under the name macOS runs it by", async () => {
      const page = await open("blocklist");
      await page.evaluate(() => { (window as unknown as Stub).__chosen = "Playground"; });
      await page.locator(".app-add").click();
      await page.locator(".app-menu-item").last().click();
      expect(await settled(page, "save_disabled_programs", 1)).toEqual({ programs: ["Terminal", "Playground"] });
      // Cancel changes nothing, and a failure is said on the page.
      await page.evaluate(() => { (window as unknown as Stub).__chosen = null; });
      await page.locator(".app-add").click();
      await page.locator(".app-menu-item").last().click();
      await settled(page, "choose_app", 2);
      await page.evaluate(() => { (window as unknown as Stub).__refuse.choose_app = "That is not an app."; });
      await page.locator(".app-add").click();
      await page.locator(".app-menu-item").last().click();
      await page.locator("#disabled-programs-error", { hasText: "That is not an app." }).waitFor();
      expect(await calls(page, "save_disabled_programs")).toHaveLength(1);
      await page.close();
    });

    it("saves two quick changes, and takes back one that was refused", async () => {
      const page = await open("blocklist", {});
      await page.evaluate(() => {
        document.querySelector<HTMLElement>('[aria-label="Remove Terminal"]')!.click();
        document.querySelector<HTMLElement>(".app-add")!.click();
        document.querySelector<HTMLElement>(".app-menu-item")!.click();
      });
      expect(await settled(page, "save_disabled_programs", 2)).toEqual({ programs: ["Notes"] });
      await expect.poll(() => blocked(page)).toEqual(["Notes"]);
      await page.evaluate(() => { (window as unknown as Stub).__refuse.save_disabled_programs = "Settings could not be saved."; });
      await page.locator('[aria-label="Remove Notes"]').click();
      await page.locator("#disabled-programs-error", { hasText: "Settings could not be saved." }).waitFor();
      expect(await blocked(page)).toEqual(["Notes"]);
      await page.close();
    });

    it("keeps the open menu through news from the app, and keeps a change made in the menu bar", async () => {
      const page = await open("blocklist");
      await page.locator(".app-add").click();
      const settings = await page.evaluate(() => (window as unknown as Stub).__overview.settings);
      await publish(page, { availablePrograms: ["Mail", "Zed"], settings: { ...settings, disabledPrograms: ["Terminal", "Slack"] } });
      expect(await page.locator(".app-menu").count()).toBe(1);
      await page.locator(".app-menu-item", { hasText: "Mail" }).click();
      expect(await settled(page, "save_disabled_programs", 1)).toEqual({ programs: ["Terminal", "Slack", "Mail"] });
      await page.locator(".app-add").click();
      expect(await menu(page)).toContain("Zed");
      await page.keyboard.press("Escape");
      expect(await page.locator(".app-menu").count()).toBe(0);
      expect(await page.evaluate(() => document.activeElement?.className)).toContain("app-add");
      await page.locator(".app-add").click();
      await page.locator('[data-page="blocklist"] .title').click({ position: { x: 5, y: 5 } });
      expect(await page.locator(".app-menu").count()).toBe(0);
      await page.close();
    });

    it("keeps typing a name where the system lists no apps", async () => {
      const page = await open("blocklist", { os: "windows", availablePrograms: [], currentProgram: null });
      expect(await page.locator(".app-add").count()).toBe(0);
      await page.locator('[aria-label="App name"]').fill("Slack");
      await publish(page, { shortcutError: null });
      expect(await page.locator('[aria-label="App name"]').inputValue()).toBe("Slack");
      await page.keyboard.press("Enter");
      expect(await settled(page, "save_disabled_programs", 1)).toEqual({ programs: ["Terminal", "Slack"] });
      await page.close();
    });
  });

  it("does not restore a removed language's focus after the person moved elsewhere during the save", async () => {
    const page = await open("general");
    await page.evaluate(() => { (window as unknown as Stub).__holdLanguageSave = true; });
    const remove = page.getByRole("button", { name: "Remove French" });
    await remove.focus();
    await page.keyboard.press("Enter");
    const addLanguage = page.getByRole("combobox", { name: "Add a language to check" });
    await expectBrowser(addLanguage).toBeDisabled();
    await page.locator("#dictation-enabled").focus();
    await page.waitForFunction(() => typeof (window as unknown as Stub).__resolveLanguageSave === "function");
    await page.evaluate(() => {
      const stub = window as unknown as Stub;
      stub.__holdLanguageSave = false;
      stub.__resolveLanguageSave?.();
    });
    await expectBrowser(addLanguage).toBeEnabled();
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("dictation-enabled");
    await page.close();
  });

  describe("General", () => {
    const order = (page: Page) => page.locator('main[data-page="general"] > .card').evaluateAll((cards) => cards.map((card) => card.id));
    const fits = (page: Page) => page.evaluate(() => {
      const area = document.querySelector(".content")!;
      return area.scrollHeight <= area.clientHeight || document.querySelector("#advanced summary")!.getBoundingClientRect().bottom <= area.getBoundingClientRect().bottom;
    });

    it("shows access second, or first while some is missing, all of it above the line of a new version", async () => {
      const page = await open("general");
      expect(await page.locator("#window-status").innerText()).toContain("is out");
      expect(await order(page)).toEqual(["general-main", "permissions", ""]);
      expect(await fits(page)).toBe(true);
      await publish(page, { accessibility: "missing", microphone: "missing" });
      expect(await order(page)).toEqual(["permissions", "general-main", ""]);
      expect(await fits(page)).toBe(true);
      await publish(page, { accessibility: "granted", microphone: "granted" });
      expect(await order(page)).toEqual(["general-main", "permissions", ""]);
      await page.close();
    });

    it("has only a switch for dictation, and leads to Shortcuts when the old key is taken", async () => {
      const page = await open("general");
      const toggle = page.locator("#dictation-enabled");
      expect(await toggle.isChecked()).toBe(true);
      await page.locator(".switch:has(#dictation-enabled)").click();
      expect(await settled(page, "set_dictation_enabled", 1)).toEqual({ enabled: false });
      await expect.poll(() => page.locator("#microphone-row").isVisible()).toBe(false);
      expect(await toggle.isChecked()).toBe(false);
      await page.evaluate(() => { (window as unknown as Stub).__refuse.set_dictation_enabled = "That shortcut is already used by another app."; });
      await page.locator(".switch:has(#dictation-enabled)").click();
      await page.locator("#dictation-switch-problem", { hasText: "Not saved" }).waitFor();
      expect(await toggle.isChecked()).toBe(false);
      await page.locator("#dictation-switch-problem .st-action").click();
      expect(await page.locator('main[data-page="shortcuts"]').isVisible()).toBe(true);
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("dictation-shortcut");
      await page.close();
    });

    it("shows Forget my texts as a deletion and asks before it", async () => {
      const page = await open("general");
      await page.locator("#advanced summary").click();
      const error = await page.evaluate(() => {
        const probe = document.body.appendChild(document.createElement("i"));
        probe.style.color = "var(--error)";
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      const style = (id: string, name: "color" | "backgroundColor") =>
        page.locator(id).evaluate((node, key) => getComputedStyle(node)[key], name);
      expect(await style("#forget-texts", "color")).toBe(error);
      await page.locator("#forget-texts").click();
      expect(await style("#forget-texts-confirm", "backgroundColor")).toBe(error);
      expect(await page.locator("#forget-texts-summary").innerText()).toContain("Your words and progress stay.");
      expect(await calls(page, "forget_texts")).toHaveLength(0);
      await page.locator("#forget-texts-confirm").click();
      await settled(page, "forget_texts", 1);
      await page.close();
    });
  });

  it("changes every key on one Shortcuts card, a combination of one's own included", async () => {
    const page = await open("shortcuts");
    expect(await page.locator('[data-page="shortcuts"] .card').count()).toBe(1);
    expect(await page.locator('[data-page="shortcuts"] .setting-name').allInnerTexts()).toEqual(["Check selected text", "Dictation", "Longest recording"]);
    await page.locator("#change-check-key").click();
    await page.keyboard.press("Control+Shift+J");
    expect(await settled(page, "save_shortcuts", 1)).toEqual({ check: "Control+Shift+J", dictation: "RightOption" });
    await expect.poll(() => page.locator("#check-key").innerText()).toBe("\u2303\u21e7J");
    await page.locator("#dictation-shortcut").selectOption("custom");
    await page.locator("#dictation-key").click();
    await page.keyboard.press("Control+Shift+K");
    expect(await settled(page, "save_dictation_settings", 1)).toEqual({ dictation: "Control+Shift+K", maxDurationMinutes: 15 });
    await publish(page, { shortcutError: "That shortcut is already used by another app." });
    for (const id of ["#check-problem", "#dictation-problem"]) expect(await page.locator(id).innerText()).toContain("Not working");
    expect(await page.locator("#change-check-key").isVisible()).toBe(false);
    await page.locator("#check-problem .st-action").click();
    expect(await page.locator("#check-key").innerText()).toContain("Press keys");
    await page.close();
  });

  it("gives every page the same title line and card width", async () => {
    const page = await open("general");
    const seen: Record<string, number[]> = {};
    for (const [name, card] of Object.entries({
      general: "#general-main", shortcuts: '[data-page="shortcuts"] .card', dictionary: "#dictionary-words",
      blocklist: '[data-page="blocklist"] .card', models: "#ai-model-card", usage: ".usage-card >> nth=0",
    })) {
      await page.locator(`[data-nav="${name}"]`).click();
      const box = (await page.locator(card).boundingBox())!;
      const title = (await page.locator(".title:visible").boundingBox())!;
      seen[name] = [box.x, box.width, title.x];
    }
    for (const place of Object.values(seen)) expect(place).toEqual(seen.general);
    expect(seen.general![1]).toBe(580);
    await page.close();
  });

  it("puts the Models tabs under the title, smaller and on its line", async () => {
    const page = await open("models");
    const facts = await page.locator(".htab").first().evaluate((tab) => {
      const title = document.querySelector("#ai-root .title")!;
      return { size: parseFloat(getComputedStyle(tab).fontSize), title: parseFloat(getComputedStyle(title).fontSize),
        shift: tab.getBoundingClientRect().left - title.getBoundingClientRect().left, text: title.firstChild!.textContent };
    });
    expect(facts.text).toBe("Models");
    expect(facts.size).toBeLessThan(facts.title);
    expect(facts.shift).toBe(0);
    await page.close();
  });

  it("uses one roving tab stop and arrow navigation for model tasks", async () => {
    const page = await open("models");
    const tabs = page.getByRole("tab");
    await expectBrowser(tabs).toHaveCount(4);
    await expectBrowser(page.getByRole("tablist")).toBeVisible();
    await expectBrowser(page.locator('[role="tab"][aria-selected="true"][tabindex="0"]')).toHaveCount(1);
    await expectBrowser(page.locator('[role="tab"][aria-selected="false"][tabindex="-1"]')).toHaveCount(3);
    const initial = await page.locator('[role="tab"][aria-selected="true"]').getAttribute("data-task");
    await page.locator('[role="tab"][aria-selected="true"]').focus();
    await page.keyboard.press("ArrowRight");
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute("data-task"))).not.toBe(initial);
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute("aria-selected"))).toBe("true");
    await page.keyboard.press("End");
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute("data-task"))).toBe("answers");
    await page.keyboard.press("Home");
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute("data-task"))).toBe("dictation");
    await page.close();
  });

  it("makes the model list one tab stop and moves in it with arrows without choosing", async () => {
    const page = await open("models");
    const rows = page.locator('#ai-model-card [role="radio"]');
    await expectBrowser(rows).toHaveCount(2);
    await expectBrowser(rows.first()).toHaveAttribute("tabindex", "0");
    await expectBrowser(rows.nth(1)).toHaveAttribute("tabindex", "-1");
    await rows.first().focus();
    await page.keyboard.press("ArrowDown");
    await expectBrowser(rows.nth(1)).toBeFocused();
    await expectBrowser(rows.nth(1)).toHaveAttribute("aria-checked", "false");
    await page.keyboard.press("ArrowDown");
    await expectBrowser(rows.first()).toBeFocused();
    await page.close();
  });

  it("walks a provider's menu with arrows and returns to its button on Escape", async () => {
    const page = await open("providers");
    const button = page.getByRole("button", { name: "Groq key options" });
    await button.focus();
    await page.keyboard.press("Enter");
    await expectBrowser(button).toBeFocused();
    await expectBrowser(button).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("ArrowDown");
    await expectBrowser(page.getByRole("menuitem", { name: "Test" })).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expectBrowser(page.getByRole("menuitem", { name: "Remove" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expectBrowser(page.getByRole("menu")).toHaveCount(0);
    await expectBrowser(button).toBeFocused();
    await page.close();
  });

  it("keeps provider dialogs modal and returns focus to the opener on Escape", async () => {
    const page = await open("providers");
    const opener = page.getByRole("button", { name: /More providers/i });
    await opener.click();
    const dialog = page.getByRole("dialog", { name: "More providers" });
    await expectBrowser(dialog).toBeVisible();
    const close = dialog.getByRole("button", { name: "Close" });
    await close.focus();
    await page.keyboard.press("Shift+Tab");
    expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute("aria-label"))).toBe("Close");
    await page.keyboard.press("Escape");
    await expectBrowser(dialog).toBeHidden();
    expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toContain("More providers");

    await opener.click();
    await page.getByRole("button", { name: "Meta" }).click();
    const keyDialog = page.getByRole("dialog", { name: "Meta" });
    const tip = keyDialog.locator(".opt-row .q");
    await tip.focus();
    await expectBrowser(tip.locator(".tb")).toBeVisible();
    // With the pointer resting on the text, hiding it must not show it again.
    await tip.locator(".tb").hover();
    await page.keyboard.press("Escape");
    await expectBrowser(keyDialog).toBeVisible();
    await expectBrowser(tip.locator(".tb")).toBeHidden();
    expect(await tip.evaluate((node) => document.activeElement === node)).toBe(true);
    await page.keyboard.press("Escape");
    await expectBrowser(keyDialog).toBeHidden();
    // Closing the key window returns to the list it came from, focus on its row.
    await expectBrowser(page.getByRole("dialog", { name: "More providers" })).toBeVisible();
    expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe("Meta");
    await page.close();
  });

  it("does not let an old provider save close or steal focus from a newer dialog", async () => {
    const page = await open("providers");
    const openMore = page.getByRole("button", { name: /More providers/i });
    const openMeta = async () => {
      // Closing a key window returns to the More providers list, which is
      // then already open for the next round.
      const more = page.getByRole("dialog", { name: "More providers" });
      if (!(await more.isVisible().catch(() => false))) await openMore.click();
      await page.getByRole("button", { name: "Meta" }).click();
      await expectBrowser(page.getByRole("dialog", { name: "Meta" })).toBeVisible();
    };
    await openMeta();
    await page.locator("#ai-key").fill("fixture-key-old");
    await page.evaluate(() => { (window as unknown as Stub).__holdKeySave = true; });
    await page.getByRole("button", { name: "Add" }).click();
    await page.waitForFunction(() => typeof (window as unknown as Stub).__resolveKeySave === "function");
    await page.getByRole("button", { name: "Close" }).click();
    await openMeta();
    await page.locator("#ai-key").fill("fixture-key-current");
    await page.locator("#ai-key").evaluate((node) => {
      const input = node as HTMLInputElement;
      input.focus();
      input.setSelectionRange(2, 8);
    });
    await page.evaluate(() => {
      const root = document.getElementById("ai-root")!;
      const state = window as unknown as { __rootMutations: number; __rootObserver: MutationObserver };
      state.__rootMutations = 0;
      state.__rootObserver = new MutationObserver((entries) => { state.__rootMutations += entries.length; });
      state.__rootObserver.observe(root, { childList: true });
      const stub = window as unknown as Stub;
      stub.__holdKeySave = false;
      stub.__resolveKeySave?.();
    });
    await expectBrowser.poll(() => page.evaluate(() => (window as unknown as { __rootMutations: number }).__rootMutations)).toBeGreaterThan(0);
    await expectBrowser(page.getByRole("dialog", { name: "Meta" })).toBeVisible();
    expect(await page.locator("#ai-key").inputValue()).toBe("fixture-key-current");
    expect(await page.locator("#ai-key").evaluate((node) => {
      const input = node as HTMLInputElement;
      return { focused: document.activeElement === input, start: input.selectionStart, end: input.selectionEnd };
    })).toEqual({ focused: true, start: 2, end: 8 });
    await page.evaluate(() => (window as unknown as { __rootObserver?: MutationObserver }).__rootObserver?.disconnect());
    await page.close();
  });

  it("copies the usage details from the keyboard and says so in place of the link", async () => {
    const page = await open("usage");
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => { (window as unknown as { __copied: string }).__copied = text; } } }));
    const link = page.locator('[data-action="copy-usage"]');
    await link.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => link.innerText()).toBe("Copied");
    expect(await page.locator('.usage-copy [role="status"]').textContent()).toBe("Copied");
    expect(await link.evaluate((button) => document.activeElement === button)).toBe(true);
    const text = await page.evaluate(() => (window as unknown as { __copied: string }).__copied);
    expect(text).toContain("gloss usage, December 2026\ngloss 0.1.0-alpha.1 (build 12), engine 0.1.0-alpha.1, macOS\n");
    expect(text).toContain("Writing: $0.73, 9 requests");
    expect(text).toContain("Answered from memory: 3 sentences");
    await expect.poll(() => link.innerText(), { timeout: 15_000 }).toBe("Copy details");
    await page.close();
  });

  it("copies the engine version, which the sidebar no longer shows", async () => {
    const page = await open("general");
    expect(await page.locator(".side-foot").innerText()).not.toContain("Engine");
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => { document.title = text; } } }));
    await page.locator("#copy-version").click();
    await expect.poll(() => page.title()).toBe("gloss 0.1.0-alpha.1 (build 12), engine 0.1.0-alpha.1, macOS");
    await page.close();
  });
});
