import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, it } from "vitest";

const ROOT = process.cwd();
type FixtureWindow = {
  GlossWriting: Record<string, unknown>;
  glossFields: { resolve(target: EventTarget | null): null; unsupportedEditorIn(target: EventTarget | null): null };
  glossGeometry: Record<string, unknown>;
  glossWritingChecks: { setEnabled(value: boolean, send: () => Promise<unknown>, handlers: unknown): void };
  glossPanel: {
    setEnabled(value: boolean): void;
    setField(field: HTMLElement | null): void;
    render(model: unknown, handlers?: unknown): void;
    showCompact(id: string): void;
    widgetElement(): HTMLButtonElement;
    isOpen(): boolean;
  };
  glossUi: {
    setTheme(value: "light" | "dark"): void;
    showCard(anchor: Record<string, number>, suggestion: Record<string, unknown>, handlers: {
      apply?: (replacement: string) => void;
      close?: (options?: { restoreFocus?: boolean }) => void;
      returnFocus?: () => void;
      dismiss?: () => void;
      seeMore?: () => void;
    }, options?: { focus?: boolean }): void;
    hideCard(options?: { restoreFocus?: boolean }): void;
    focusCard(): void;
  };
  __cardCloseRequests: boolean[];
  __hostEscape?: boolean;
  __hostPrevented?: boolean;
  __resolveCalls: number;
  __hostShortcutHandled: number;
  __testShadowFor: (host: HTMLElement) => ShadowRoot | null;
};
// Set to keep the pictures the checks take; otherwise they go with the profile.
const SHOTS = process.env.GLOSS_EXTENSION_KEYBOARD_SHOTS;
const FIXTURE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
  body { margin: 0; padding: 32px; min-height: 100vh; font: 16px/1.5 system-ui, sans-serif; background: #f8f5f0; color: #203139; }
  textarea, input { display: block; box-sizing: border-box; width: min(340px, calc(100vw - 64px)); height: 72px; margin: 0 0 18px; padding: 10px; border: 1px solid #d6cec1; border-radius: 12px; font: inherit; }
  button.host { display: block; margin: 0 0 18px; padding: 8px 14px; font: inherit; }
  a.host { display: inline-block; margin: 0 0 18px; color: #0a665f; }
</style></head><body>
  <textarea id="source" aria-label="Writing field">I typed somthing here.</textarea>
  <button class="host" id="host-button" type="button">Host action</button>
  <input id="host-input" aria-label="Other host field" value="abcdefghi">
  <a class="host" id="host-link" href="#end">Host link</a><span id="end"></span>
</body></html>`;

const SHARED_ENTRY = `
import { SUGGESTION_UI_CSS } from "./src/shared/suggestions/ui/styles";
import { renderBadgeFace } from "./src/shared/suggestions/ui/badge-face";
import { renderSuggestionCard } from "./src/shared/suggestions/ui/suggestion-card";
import { renderSuggestionWindow } from "./src/shared/suggestions/ui/suggestion-window";
import { renderStatusLine } from "./src/shared/suggestions/ui/status-line";
import { badgeAccessibleName, badgeTitle, openSuggestionCounts } from "./src/shared/suggestions/view-model";
globalThis.GlossWriting = {
  SUGGESTION_UI_CSS, renderBadgeFace, renderSuggestionCard, renderSuggestionWindow,
  renderStatusLine, badgeAccessibleName, badgeTitle, openSuggestionCounts,
};
`;

const sharedBundlePromise = build({
  stdin: { contents: SHARED_ENTRY, resolveDir: ROOT, sourcefile: "extension-keyboard-shared-fixture.js", loader: "js" },
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2020",
  write: false,
});

async function sharedScript(): Promise<string> {
  return (await sharedBundlePromise).outputFiles[0].text;
}

async function installSurface(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.setContent(FIXTURE);
  await page.addScriptTag({ content: await sharedScript() });
  await page.addScriptTag({ path: path.join(ROOT, "extension/content/ui.js") });
  await page.addScriptTag({ path: path.join(ROOT, "extension/content/panel.js") });
  await page.evaluate((choice) => {
    const scope = globalThis as unknown as FixtureWindow;
    const source = document.querySelector("#source");
    if (!(source instanceof HTMLTextAreaElement)) throw new Error("Missing source field");
    scope.glossUi.setTheme(choice);
    scope.glossPanel.setEnabled(true);
    scope.glossPanel.setField(source);
    scope.glossPanel.render({
      compactItems: [{ id: "fix-somthing", suggestion: {
        id: "fix-somthing", category: "error", start: 8, end: 16,
        original: "somthing", replacement: "something", reason: "Test correction.", meaningChange: false,
      } }],
      canCheckAll: false,
    });
  }, theme);
}

async function assertPanelEscape(context: BrowserContext): Promise<void> {
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  try {
    await installSurface(page, "light");
    await page.evaluate(() => (globalThis as unknown as FixtureWindow).glossPanel.showCompact("fix-somthing"));
    const other = page.locator("#host-input");
    await other.focus();
    await other.evaluate((node) => (node as HTMLInputElement).setSelectionRange(2, 7));
    await other.evaluate((node) => {
      node.addEventListener("keydown", (event) => {
        const scope = globalThis as unknown as FixtureWindow;
        const keyEvent = event as KeyboardEvent;
        scope.__hostEscape = true;
        scope.__hostPrevented = keyEvent.defaultPrevented;
      });
    });
    await page.keyboard.press("Escape");
    const hostResult = await page.evaluate(() => {
      const scope = globalThis as unknown as FixtureWindow;
      const otherField = document.querySelector("#host-input") as HTMLInputElement;
      return {
        active: (document.activeElement as HTMLElement | null)?.id ?? null,
        selection: [otherField.selectionStart, otherField.selectionEnd],
        hostEscape: scope.__hostEscape === true,
        defaultPrevented: scope.__hostPrevented === true,
        open: scope.glossPanel.isOpen(),
      };
    });
    assert.deepEqual(hostResult, {
      active: "host-input", selection: [2, 7], hostEscape: true, defaultPrevented: false, open: false,
    });

    await page.evaluate(() => (globalThis as unknown as FixtureWindow).glossPanel.showCompact("fix-somthing"));
    await page.evaluate(() => (globalThis as unknown as FixtureWindow).glossPanel.widgetElement().focus());
    await page.keyboard.press("Tab");
    await page.keyboard.press("Escape");
    const overlayResult = await page.evaluate(() => ({
      active: (document.activeElement as HTMLElement | null)?.id ?? null,
      open: (globalThis as unknown as FixtureWindow).glossPanel.isOpen(),
    }));
    assert.deepEqual(overlayResult, { active: "source", open: false });
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
}

async function assertCardEscapeKeepsWindow(context: BrowserContext): Promise<void> {
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  try {
    await installSurface(page, "dark");
    await page.evaluate(() => (globalThis as unknown as FixtureWindow).glossPanel.showCompact("fix-somthing"));
    const showCard = () => page.evaluate(() => {
      const scope = globalThis as unknown as FixtureWindow;
      scope.__cardCloseRequests = [];
      scope.glossUi.showCard({ left: 48, top: 96, right: 208, bottom: 120 }, {
        id: "fix-somthing", original: "somthing", replacement: "something", category: "error",
      }, {
        apply() {},
        close(options) {
          scope.__cardCloseRequests.push(options?.restoreFocus === true);
          scope.glossUi.hideCard(options);
        },
        returnFocus() { (document.querySelector("#source") as HTMLElement | null)?.focus(); },
      }, { focus: false });
    });
    await showCard();
    const other = page.locator("#host-input");
    await other.focus();
    await other.evaluate((node) => (node as HTMLInputElement).setSelectionRange(2, 7));
    await page.keyboard.press("Escape");
    const hostResult = await page.evaluate(() => ({
      active: (document.activeElement as HTMLElement | null)?.id ?? null,
      selection: [
        (document.querySelector("#host-input") as HTMLInputElement).selectionStart,
        (document.querySelector("#host-input") as HTMLInputElement).selectionEnd,
      ],
      panelOpen: (globalThis as unknown as FixtureWindow).glossPanel.isOpen(),
      closeRequests: (globalThis as unknown as FixtureWindow).__cardCloseRequests,
    }));
    assert.deepEqual(hostResult, {
      active: "host-input", selection: [2, 7], panelOpen: false, closeRequests: [false],
    });

    await page.evaluate(() => (globalThis as unknown as FixtureWindow).glossPanel.showCompact("fix-somthing"));
    await showCard();
    await page.evaluate(() => (globalThis as unknown as FixtureWindow).glossUi.focusCard());
    await page.keyboard.press("Escape");
    const cardResult = await page.evaluate(() => ({
      active: (document.activeElement as HTMLElement | null)?.id ?? null,
      panelOpen: (globalThis as unknown as FixtureWindow).glossPanel.isOpen(),
      closeRequests: (globalThis as unknown as FixtureWindow).__cardCloseRequests,
    }));
    assert.deepEqual(cardResult, { active: "source", panelOpen: true, closeRequests: [true] });
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
}

async function assertHostTabOrder(context: BrowserContext): Promise<void> {
  const page = await context.newPage();
  try {
    await installSurface(page, "light");
    await page.locator("#source").focus();
    const order: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      await page.keyboard.press("Tab");
      order.push(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.id ?? ""));
    }
    assert.deepEqual(order, ["host-button", "host-input", "host-link"]);
  } finally {
    await page.close();
  }
}

async function assertHostShortcutPriority(context: BrowserContext): Promise<void> {
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  try {
    await installSurface(page, "light");
    await page.addScriptTag({ content: `(() => {
      const noop = function () {};
      Object.assign(globalThis.GlossWriting, {
        createDoc: noop,
        editorReducer: noop,
        SentenceCheckSession: noop,
        LargeTextHold: noop,
        mergeCheckSuggestions: noop,
        AdviceCheck: noop,
        buildCheckRows: noop,
        fixAllCandidates: noop,
        CHECK_PAUSE_MS: 300,
        UNFINISHED_PAUSE_MS: 300,
        sentenceReady: noop,
      });
      globalThis.__resolveCalls = 0;
      globalThis.glossFields = {
        resolve() { globalThis.__resolveCalls += 1; return null; },
        unsupportedEditorIn() { return null; },
      };
      globalThis.glossGeometry = {};
    })();` });
    await page.addScriptTag({ path: path.join(ROOT, "extension/content/writing-controller.js") });
    await page.evaluate(() => (globalThis as unknown as FixtureWindow).glossWritingChecks.setEnabled(true, async () => ({ ok: false }), {}));
    const field = page.locator("#source");
    await field.focus();
    await field.evaluate((node) => {
      node.addEventListener("keydown", (event) => {
        const scope = globalThis as unknown as FixtureWindow;
        const keyEvent = event as KeyboardEvent;
        if (keyEvent.key !== "Enter" || !keyEvent.altKey) return;
        scope.__hostShortcutHandled += 1;
        keyEvent.preventDefault();
        scope.__hostPrevented = keyEvent.defaultPrevented;
      });
    });
    await page.evaluate(() => {
      const scope = globalThis as unknown as FixtureWindow;
      scope.__hostShortcutHandled = 0;
      scope.__resolveCalls = 0;
    });
    await page.keyboard.press("Alt+Enter");
    const result = await page.evaluate(() => {
      const scope = globalThis as unknown as FixtureWindow;
      return {
      hostHandled: scope.__hostShortcutHandled,
      defaultPrevented: scope.__hostPrevented,
      controllerFieldResolutions: scope.__resolveCalls,
      };
    });
    assert.deepEqual(result, { hostHandled: 1, defaultPrevented: true, controllerFieldResolutions: 0 });
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
}

async function captureFocusShots(context: BrowserContext, shotsDirectory: string): Promise<void> {
  await mkdir(shotsDirectory, { recursive: true });
  for (const theme of ["light", "dark"] as const) {
    for (const viewport of [
      { name: "desktop", width: 1280, height: 800 },
      { name: "phone", width: 390, height: 844 },
    ]) {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.emulateMedia({ colorScheme: theme });
        await page.setContent(FIXTURE.replace(/\s*<button class="host"[\s\S]*?<\/a><span id="end"><\/span>/u, ""));
        await page.addScriptTag({ content: await sharedScript() });
        await page.addScriptTag({ content: `(() => {
          const attachShadow = Element.prototype.attachShadow;
          const roots = new WeakMap();
          Element.prototype.attachShadow = function (options) {
            const root = attachShadow.call(this, options);
            if (options?.mode === "closed") roots.set(this, root);
            return root;
          };
          globalThis.__testShadowFor = (host) => roots.get(host) ?? null;
        })();` });
        await page.addScriptTag({ path: path.join(ROOT, "extension/content/ui.js") });
        await page.addScriptTag({ path: path.join(ROOT, "extension/content/panel.js") });
        await page.evaluate((choice) => {
          const scope = globalThis as unknown as FixtureWindow;
          const source = document.querySelector("#source") as HTMLTextAreaElement;
          scope.glossUi.setTheme(choice);
          scope.glossPanel.setEnabled(true);
          scope.glossPanel.setField(source);
          scope.glossPanel.render({
            compactItems: [{ id: "fix-somthing", suggestion: {
              id: "fix-somthing", category: "error", start: 8, end: 16,
              original: "somthing", replacement: "something", reason: "Test correction.", meaningChange: false,
            } }],
            canCheckAll: false,
          });
          source.focus();
        }, theme);
        await page.keyboard.press("Tab");
        const focused = await page.evaluate(() => {
          const widget = (globalThis as unknown as FixtureWindow).glossPanel.widgetElement();
          const style = getComputedStyle(widget);
          return {
            role: widget.tagName.toLowerCase(),
            name: widget.getAttribute("aria-label"),
            focusVisible: widget.matches(":focus-visible"),
            outlineWidth: style.outlineWidth,
            outlineStyle: style.outlineStyle,
            outlineColor: style.outlineColor,
          };
        });
        assert.deepEqual(focused, {
          role: "button", name: "Open gloss writing suggestions, 1 correction", focusVisible: true,
          outlineWidth: "3px", outlineStyle: "solid",
          outlineColor: theme === "light" ? "rgb(13, 122, 114)" : "rgb(143, 217, 207)",
        });
        const shot = path.join(shotsDirectory, `extension-badge-focus-${theme}-${viewport.name}.png`);
        await page.screenshot({
          path: shot,
          clip: { x: 0, y: 0, width: Math.min(viewport.width, 420), height: 180 },
        });

        await page.evaluate(() => (globalThis as unknown as FixtureWindow).glossPanel.showCompact("fix-somthing"));
        await page.evaluate(() => (globalThis as unknown as FixtureWindow).glossPanel.widgetElement().focus());
        await page.keyboard.press("Tab");
        const windowFocus = await page.evaluate(() => {
          const widget = (globalThis as unknown as FixtureWindow).glossPanel.widgetElement();
          const root = widget.getRootNode() as ShadowRoot;
          const dialog = root.querySelector('[role="dialog"]');
          const focused = root.activeElement as HTMLElement | null;
          const style = focused ? getComputedStyle(focused) : null;
          return {
            dialogName: dialog?.getAttribute("aria-label") ?? null,
            role: focused?.tagName === "BUTTON" ? "button" : null,
            name: focused?.getAttribute("aria-label") ?? focused?.textContent?.trim() ?? "",
            focusVisible: focused?.matches(":focus-visible") ?? false,
            outlineWidth: style?.outlineWidth ?? "",
            outlineStyle: style?.outlineStyle ?? "",
            outlineColor: style?.outlineColor ?? "",
          };
        });
        assert.equal(windowFocus.dialogName, "Writing suggestions");
        assert.equal(windowFocus.role, "button");
        assert.equal(windowFocus.focusVisible, true);
        assert.equal(windowFocus.outlineWidth, "2px");
        assert.equal(windowFocus.outlineStyle, "solid");
        assert.equal(windowFocus.outlineColor, theme === "light" ? "rgb(13, 122, 114)" : "rgb(143, 217, 207)");
        await page.screenshot({ path: path.join(shotsDirectory, `extension-window-${theme}-${viewport.name}.png`), fullPage: true });

        // The card is checked on its own, not under the window.
        await page.keyboard.press("Escape");
        await page.evaluate(() => {
          (globalThis as unknown as FixtureWindow).glossUi.showCard({ left: 48, top: 96, right: 208, bottom: 120 }, {
            id: "fix-somthing", original: "somthing", replacement: "something", category: "error",
            reason: "Test correction.",
          }, { apply() {}, close() {}, returnFocus() {}, dismiss() {}, seeMore() {} }, { focus: true });
        });
        await page.keyboard.press("Tab");
        const cardFocus = await page.evaluate(() => {
          const scope = globalThis as unknown as FixtureWindow;
          const host = document.activeElement as HTMLElement | null;
          const root = host ? scope.__testShadowFor(host) : null;
          const dialog = root?.querySelector('[role="dialog"]');
          const focused = root?.activeElement as HTMLElement | null;
          const style = focused ? getComputedStyle(focused) : null;
          return {
            dialogName: dialog?.getAttribute("aria-label") ?? null,
            role: focused?.tagName === "BUTTON" ? "button" : null,
            name: focused?.getAttribute("aria-label") ?? focused?.textContent?.trim() ?? "",
            focusVisible: focused?.matches(":focus-visible") ?? false,
            outlineWidth: style?.outlineWidth ?? "",
            outlineStyle: style?.outlineStyle ?? "",
            outlineColor: style?.outlineColor ?? "",
          };
        });
        assert.equal(cardFocus.dialogName, "Writing suggestion");
        assert.equal(cardFocus.role, "button");
        assert.equal(cardFocus.name, "Dismiss");
        assert.equal(cardFocus.focusVisible, true);
        assert.equal(cardFocus.outlineWidth, "2px");
        assert.equal(cardFocus.outlineStyle, "solid");
        assert.equal(cardFocus.outlineColor, theme === "light" ? "rgb(13, 122, 114)" : "rgb(143, 217, 207)");
        // The card keeps its own colors: its links stay plain text in both themes.
        assert.equal(await page.evaluate(() => {
          const scope = globalThis as unknown as FixtureWindow;
          const focused = scope.__testShadowFor(document.activeElement as HTMLElement)?.activeElement;
          return focused ? getComputedStyle(focused).backgroundColor : null;
        }), "rgba(0, 0, 0, 0)");
        await page.screenshot({ path: path.join(shotsDirectory, `extension-card-${theme}-${viewport.name}.png`), fullPage: true });
      } finally {
        await page.close();
      }
    }
  }
}

function chromeApiStub(theme: "light" | "dark"): string {
  return `(() => {
    const settings = {
      appOrigin: "https://gloss.li", checksEnabled: true, checksOffSites: ["docs.example.com"],
      checksPausedSites: {}, appearance: "${theme}", dictionaryWords: ["Figma", "Kubernetes"],
    };
    const status = { ok: true, aiEnabled: true, origin: "https://gloss.example" };
    const languages = { ok: true, languages: ["en", "es"], available: [
      { code: "en", label: "English" }, { code: "es", label: "Spanish" }, { code: "fr", label: "French" },
    ] };
    globalThis.chrome = {
      runtime: {
        id: "gloss-test-extension",
        getManifest: () => ({ version: "0.1.0", version_name: "0.1.0-alpha.1" }),
        openOptionsPage: async () => {},
        sendMessage: async (message) => {
          if (message.type === "status") return status;
          if (message.type === "dictionary.list") return { ok: true, words: settings.dictionaryWords };
          if (message.type === "check-languages") return languages;
          if (message.type === "settings.write") return { ok: true, settings: { ...settings, ...message.patch } };
          if (message.type === "dictionary.remove") return { ok: true, words: settings.dictionaryWords.filter((word) => word !== message.word) };
          return { ok: true, settings };
        },
      },
      permissions: { contains: async () => true },
      tabs: {
        query: async () => [{ id: 1 }],
        sendMessage: async () => ({ ok: true, host: "docs.example.com", highlight: { on: false }, checks: { on: true } }),
      },
      storage: {
        local: { get: async (defaults = {}) => ({ ...defaults, ...settings }) },
        onChanged: { addListener() {} },
      },
    };
  })();`;
}

async function startExtensionFileServer(): Promise<{ origin: string; close: () => Promise<void> }> {
  const extensionRoot = path.resolve(ROOT, "extension");
  const statusLineBundle = await build({
    entryPoints: [path.join(ROOT, "src/shared/suggestions/ui/status-line.ts")],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2020",
    write: false,
  });
  const statusLineScript = statusLineBundle.outputFiles[0].text;
  const types: Record<string, string> = {
    ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
    ".png": "image/png", ".svg": "image/svg+xml",
  };
  const server = createServer((request, response) => {
    let pathname = "/";
    try { pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname; } catch { response.writeHead(400).end(); return; }
    if (pathname === "/lib/status-line.mjs") {
      response.setHeader("content-type", "text/javascript");
      response.end(statusLineScript);
      return;
    }
    const file = path.resolve(extensionRoot, `.${decodeURIComponent(pathname)}`);
    if (file !== extensionRoot && !file.startsWith(`${extensionRoot}${path.sep}`)) { response.writeHead(404).end(); return; }
    readFile(file).then((data) => {
      response.setHeader("content-type", types[path.extname(file)] ?? "application/octet-stream");
      response.end(data);
    }).catch(() => response.writeHead(404).end());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Unable to start extension fixture server");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

async function assertPopupAndOptions(context: BrowserContext, shotsDirectory: string): Promise<void> {
  const server = await startExtensionFileServer();
  await mkdir(shotsDirectory, { recursive: true });
  try {
    for (const theme of ["light", "dark"] as const) {
      const popup = await context.newPage();
      const popupErrors: string[] = [];
      popup.on("pageerror", (error) => popupErrors.push(error.message));
      try {
        await popup.setViewportSize({ width: 320, height: 720 });
        await popup.addInitScript({ content: chromeApiStub(theme) });
        await popup.goto(`${server.origin}/popup.html`);
        await popup.waitForFunction((choice) => document.documentElement.dataset.theme === choice
          && document.querySelectorAll("#site-buttons button").length === 2
          && !(document.querySelector("#highlight") as HTMLInputElement | null)?.disabled, theme);
        assert.equal(await popup.getByRole("button", { name: "Settings" }).count(), 1);
        assert.equal(await popup.getByRole("switch", { name: "Check text with the browser extension" }).count(), 1);
        assert.equal(await popup.getByRole("button", { name: "Turn off on docs.example.com", exact: true }).count(), 1);
        assert.equal(await popup.getByRole("button", { name: "Turn off on docs.example.com for 1 hour" }).count(), 1);
        assert.equal(await popup.getByRole("switch", { name: "Highlight My words" }).count(), 1);
        for (const id of ["account", "browser-checks-status", "checks-status", "highlight-status"]) {
          assert.equal(await popup.locator(`#${id}`).getAttribute("aria-live"), "polite");
        }
        const order: string[] = [];
        for (let index = 0; index < 5; index += 1) {
          await popup.keyboard.press("Tab");
          order.push(await popup.evaluate(() => {
            const active = document.activeElement as HTMLElement | null;
            return active?.id || active?.textContent?.trim() || "";
          }));
        }
        assert.deepEqual(order, ["settings", "browser-checks", "Turn off on docs.example.com", "Turn off on docs.example.com for 1 hour", "highlight"]);
        const ring = await popup.evaluate(() => {
          const active = document.activeElement as HTMLElement;
          const style = getComputedStyle(active);
          return { visible: active.matches(":focus-visible"), width: style.outlineWidth, color: style.outlineColor };
        });
        assert.deepEqual(ring, { visible: true, width: "3px", color: theme === "light" ? "rgb(13, 122, 114)" : "rgb(143, 217, 207)" });
        await popup.screenshot({ path: path.join(shotsDirectory, `extension-popup-${theme}.png`), fullPage: true });
        assert.deepEqual(popupErrors, []);
      } finally {
        await popup.close();
      }

      for (const viewport of [
        { name: "desktop", width: 1280, height: 900 },
        { name: "phone", width: 390, height: 844 },
      ]) {
        const options = await context.newPage();
        const optionErrors: string[] = [];
        options.on("pageerror", (error) => optionErrors.push(error.message));
        try {
          await options.setViewportSize({ width: viewport.width, height: viewport.height });
          await options.addInitScript({ content: chromeApiStub(theme) });
          await options.goto(`${server.origin}/options.html`);
          await options.waitForFunction((choice) => document.documentElement.dataset.theme === choice
            && !(document.querySelector("#checks-enabled") as HTMLInputElement | null)?.disabled
            && (document.querySelector("#new-site") as HTMLInputElement | null)?.getAttribute("aria-label") === "Add a site", theme);
          assert.equal(await options.getByRole("checkbox", { name: "Check my writing on all sites" }).count(), 1);
          assert.equal(await options.getByRole("button", { name: "Why: The text you check goes to this server." }).count(), 1);
          assert.equal(await options.getByRole("note", { name: "When you pause typing, the text of that field goes to the address under Advanced. Password fields are never checked." }).count(), 1);
          assert.equal(await options.getByRole("button", { name: "Remove Spanish" }).count(), 1);
          assert.equal(await options.getByRole("combobox", { name: "Add a language to check" }).count(), 1);
          assert.equal(await options.getByRole("textbox", { name: "Add a site" }).count(), 1);
          assert.equal(await options.getByRole("button", { name: "Turn writing checks on for docs.example.com" }).count(), 1);
          assert.equal(await options.getByRole("textbox", { name: "Add a word" }).count(), 1);
          assert.equal(await options.getByRole("button", { name: "Remove Figma" }).count(), 1);
          assert.equal(await options.getByRole("button", { name: "Remove Kubernetes" }).count(), 1);
          assert.equal(await options.locator("summary").filter({ hasText: "Advanced" }).count(), 1);
          assert.equal(await options.locator("#connection").getAttribute("aria-live"), "polite");
          assert.equal(await options.locator("#languages-status").getAttribute("role"), "status");
          assert.equal(await options.locator("#status").getAttribute("role"), "status");
          assert.equal(await options.locator("#status").getAttribute("aria-live"), "polite");

          const order: string[] = [];
          for (let index = 0; index < 16; index += 1) {
            await options.keyboard.press("Tab");
            order.push(await options.evaluate(() => {
              const active = document.activeElement as HTMLElement | null;
              return active?.id || active?.getAttribute("aria-label") || active?.textContent?.trim() || "";
            }));
          }
          assert.deepEqual(order, [
            "Why: The text you check goes to this server.", "checks-enabled", "checks-help",
            "Languages other than English are checked by AI only.", "Remove Spanish", "Add a language to check",
            "new-site", "Add", "Turn writing checks on for docs.example.com", "dictionary-help",
            "new-word", "Add", "Remove Figma", "Remove Kubernetes", "What this extension stores", "Advanced",
          ]);
          await options.keyboard.press("Enter");
          await options.keyboard.press("Tab");
          assert.equal(await options.evaluate(() => (document.activeElement as HTMLElement | null)?.id), "app-origin");
          await options.keyboard.press("Tab");
          assert.equal(await options.evaluate(() => document.activeElement?.textContent?.trim()), "Save address");
          await options.keyboard.press("Tab");
          assert.equal(await options.evaluate(() => (document.activeElement as HTMLElement | null)?.id), "use-default");
          const ring = await options.evaluate(() => {
            const active = document.activeElement as HTMLElement;
            const style = getComputedStyle(active);
            return { visible: active.matches(":focus-visible"), width: style.outlineWidth, color: style.outlineColor };
          });
          assert.deepEqual(ring, { visible: true, width: "3px", color: theme === "light" ? "rgb(13, 122, 114)" : "rgb(143, 217, 207)" });
          await options.screenshot({ path: path.join(shotsDirectory, `extension-options-${theme}-${viewport.name}.png`), fullPage: true });
          assert.deepEqual(optionErrors, []);
        } finally {
          await options.close();
        }
      }
    }
  } finally {
    await server.close();
  }
}

async function launch(profile: string): Promise<BrowserContext | null> {
  return chromium.launchPersistentContext(profile, { headless: true }).catch(() => null);
}

const probeProfile = await mkdtemp(path.join(tmpdir(), "gloss-keyboard-probe-"));
const probe = await launch(probeProfile);
await probe?.close();
await rm(probeProfile, { recursive: true, force: true });

describe.runIf(probe !== null)("extension keyboard access in Chromium", { timeout: 120_000 }, () => {
  let profile = "";
  let shotsDirectory = "";
  let context: BrowserContext;

  beforeAll(async () => {
    profile = await mkdtemp(path.join(tmpdir(), "gloss-keyboard-profile-"));
    shotsDirectory = SHOTS ? path.resolve(SHOTS) : path.join(profile, "shots");
    context = (await launch(profile))!;
  }, 60_000);

  afterAll(async () => {
    await context?.close().catch(() => undefined);
    await rm(profile, { recursive: true, force: true });
  });

  it("closes the window on Escape without taking focus from another field", () => assertPanelEscape(context));
  it("closes only the card on Escape and leaves the window under it", () => assertCardEscapeKeepsWindow(context));
  it("keeps the Tab order of the page", () => assertHostTabOrder(context));
  it("gives the page the first use of Alt+Enter", () => assertHostShortcutPriority(context));
  it("names and rings the badge, window and card in both themes", () => captureFocusShots(context, shotsDirectory));
  it("walks the popup and options pages with Tab in both themes", () => assertPopupAndOptions(context, shotsDirectory));
});
