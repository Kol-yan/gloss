import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import {
  DEFAULT_SETTINGS,
  MAX_OFF_SITES,
  displaySite,
  readSettings,
} from "../extension/lib/settings.mjs";
import { REPLACED, accountLines, checksLine, extensionSwitchLine, highlightLine } from "../extension/lib/status.mjs";
import { describe, expect, it } from "vitest";

type Listener = (event?: { preventDefault?: () => void }) => unknown;
type SaveResult = { ok: boolean; error?: string; settings?: ReturnType<typeof readSettings> };

class PopupElement {
  checked = false;
  disabled = false;
  hidden = false;
  textContent = "";
  children: unknown[] = [];
  listeners = new Map<string, Listener>();

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, listener);
  }

  replaceChildren(...children: unknown[]): void {
    this.children = children;
    this.textContent = children.filter((child): child is string => typeof child === "string").join("");
  }

  append(...children: unknown[]): void {
    this.children.push(...children);
  }
}

class PopupButton {
  type = "";
  textContent = "";
  disabled = false;
  listeners = new Map<string, Listener>();

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, listener);
  }
}

function turn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function createPopupHarness(options: {
  pageAvailable?: boolean;
  initiallyEnabled?: boolean;
  unanswered?: boolean;
  saveResults?: SaveResult[];
  deferStorageRead?: boolean;
  stalePageChecks?: boolean;
} = {}) {
  const pageAvailable = options.pageAvailable !== false;
  const elements = new Map<string, PopupElement>();
  for (const id of [
    "controls-section", "site-buttons", "checks-status", "highlight", "highlight-status", "highlight-row",
    "account", "account-note", "open-app-row", "settings", "open-app", "get-mac",
    "browser-checks", "browser-checks-status", "version", "checks-off", "checks-off-note", "turn-on", "main",
  ]) elements.set(id, new PopupElement());

  const stored: Omit<typeof DEFAULT_SETTINGS, "checksEnabled"> & { checksEnabled: boolean | null } = {
    ...DEFAULT_SETTINGS, checksEnabled: options.unanswered ? null : options.initiallyEnabled !== false,
  };
  const saved: Array<{ type: string; patch?: Record<string, unknown> }> = [];
  const saveResults = [...(options.saveResults ?? [{ ok: true }])];
  let resolveRead: ((value: boolean) => void) | null = null;
  const pageChecksFor = (enabled: boolean) => enabled
    ? { on: true, offHere: false, pausedHere: false, globalOff: false, isApp: false }
    : { on: false, offHere: false, pausedHere: false, globalOff: true, isApp: false };
  const initialPageChecks = pageChecksFor(stored.checksEnabled === true);
  const extension = {
    runtime: {
      getManifest: () => ({ version: "0.1.0" }),
      id: "test-extension",
      async sendMessage(message: { type: string; patch?: Record<string, unknown> }) {
        if (message.type === "status") return { ok: true };
        if (message.type === "settings.write") {
          saved.push(message);
          const result = saveResults.shift() ?? { ok: true };
          if (result.ok && typeof message.patch?.checksEnabled === "boolean") {
            stored.checksEnabled = message.patch.checksEnabled;
          }
          return result;
        }
        return { ok: true };
      },
      openOptionsPage: async () => undefined,
    },
    tabs: {
      async query() {
        return pageAvailable ? [{ id: 1 }] : [];
      },
      async sendMessage(_id: number, message: { type: string }) {
        if (!pageAvailable) return null;
        if (message.type !== "page-state") return null;
        return {
          ok: true,
          host: "site.invalid",
          checks: options.stalePageChecks ? { ...initialPageChecks } : pageChecksFor(stored.checksEnabled === true),
          highlight: { on: false },
          editor: null,
        };
      },
    },
    storage: {
      local: {
        async get(defaults: Record<string, unknown>) {
          if (!options.deferStorageRead) return { ...defaults, ...stored };
          return new Promise((resolve) => {
            resolveRead = (value: boolean) => resolve({ ...defaults, checksEnabled: value });
          });
        },
      },
    },
  };

  const source = readFileSync("extension/popup.js", "utf8")
    .replace(/^import .*;$/gm, "")
    .replace("void init();", "globalThis.__popupInit = init();");
  const realm: Record<string, unknown> = {
    browser: extension,
    extensionApi: { api: extension },
    document: {
      getElementById: (id: string) => elements.get(id),
      createElement: () => new PopupButton(),
    },
    window: { close() {} },
    DEFAULT_SETTINGS,
    MAX_OFF_SITES,
    displaySite,
    readSettings,
    accountLines,
    checksLine,
    highlightLine,
    extensionSwitchLine,
    brandFragment: (value: unknown) => value,
    displayVersion: () => "gloss 0.1.0",
    followAppearance: () => undefined,
    runsOnMac: async () => true,
    REPLACED,
  };
  runInNewContext(source, realm);
  const initPromise = realm.__popupInit as Promise<void>;
  if (!options.deferStorageRead) await initPromise;
  await turn();

  const browserChecks = elements.get("browser-checks") as PopupElement;
  return {
    elements,
    saved,
    browserChecks,
    browserStatus: elements.get("browser-checks-status") as PopupElement,
    initPromise,
    resolveRead(value: boolean) {
      resolveRead?.(value);
    },
    async toggle(checked: boolean) {
      browserChecks.checked = checked;
      await browserChecks.listeners.get("change")?.();
      await turn();
    },
  };
}

describe("extension browser switch", () => {
  it("keeps the browser switch available when the page cannot be checked", async () => {
    const popup = await createPopupHarness({ pageAvailable: false });

    expect(popup.elements.get("controls-section")?.hidden).toBe(true);
    expect(popup.browserChecks.hidden).toBe(false);
    expect(popup.browserChecks.disabled).toBe(false);
    expect(popup.browserChecks.checked).toBe(true);
  });

  it("offers one button before the first question is answered, and turns checks on with it", async () => {
    const popup = await createPopupHarness({ unanswered: true, saveResults: [{ ok: false }, { ok: true }] });
    const view = () => [popup.elements.get("checks-off")?.hidden, popup.elements.get("main")?.hidden];
    const press = () => popup.elements.get("turn-on")?.listeners.get("click")?.();
    expect(view()).toEqual([false, true]);
    await press();
    expect(view()).toEqual([false, true]);
    expect(popup.elements.get("checks-off-note")?.textContent).toBe("The setting could not be saved. Please try again.");
    await press();
    expect(view()).toEqual([true, false]);
    expect(popup.browserChecks.checked).toBe(true);
    expect(popup.saved).toEqual(Array(2).fill({ type: "settings.write", patch: { checksEnabled: true } }));
  });

  it("keeps the browser switch disabled until the stored setting loads", async () => {
    const popup = await createPopupHarness({ deferStorageRead: true });
    expect(popup.browserChecks.disabled).toBe(true);

    popup.resolveRead(true);
    await popup.initPromise;
    await turn();

    expect(popup.browserChecks.disabled).toBe(false);
    expect(popup.browserChecks.checked).toBe(true);
  });

  it("shows the browser switch on and says the extension handles writing checks in this browser", async () => {
    const popup = await createPopupHarness({ initiallyEnabled: true });

    expect(popup.browserChecks.checked).toBe(true);
    expect(popup.browserStatus.textContent).toBe("The extension handles writing checks in this browser.");
  });

  it("turns browser checks off and explains that gloss for Mac can take over", async () => {
    const popup = await createPopupHarness({ initiallyEnabled: true });

    await popup.toggle(false);

    expect(popup.saved).toEqual([{ type: "settings.write", patch: { checksEnabled: false } }]);
    expect(popup.browserChecks.checked).toBe(false);
    expect(popup.browserStatus.textContent)
      .toBe("Extension checks are off in this browser. gloss for Mac can check text if it is running.");
  });

  it("updates visible site checks after saving off despite a stale on page-state", async () => {
    const popup = await createPopupHarness({ initiallyEnabled: true, stalePageChecks: true });
    expect(popup.elements.get("site-buttons")?.children).toHaveLength(2);

    await popup.toggle(false);

    expect(popup.elements.get("site-buttons")?.children).toHaveLength(0);
    expect(popup.elements.get("checks-status")?.textContent).toBe("Writing checks are off in this browser.");
  });

  it("updates visible site checks after saving on despite a stale global-off page-state", async () => {
    const popup = await createPopupHarness({ initiallyEnabled: false, stalePageChecks: true });
    expect(popup.elements.get("site-buttons")?.children).toHaveLength(0);

    await popup.toggle(true);

    expect(popup.elements.get("site-buttons")?.children).toHaveLength(2);
    expect(popup.elements.get("checks-status")?.textContent)
      .toBe("Text fields are checked after you pause typing.");
  });

  it("restores the browser switch when the setting cannot be saved", async () => {
    const popup = await createPopupHarness({
      initiallyEnabled: true,
      saveResults: [{ ok: false, error: "unavailable" }],
    });

    await popup.toggle(false);

    expect(popup.browserChecks.checked).toBe(true);
    expect(popup.browserStatus.textContent).toBe("The setting could not be saved. Please try again.");
    expect(popup.browserChecks.disabled).toBe(false);
  });

  it("persists the browser switch through the background settings operation", async () => {
    const popup = await createPopupHarness({ initiallyEnabled: false });

    expect(popup.browserChecks.checked).toBe(false);
    await popup.toggle(true);

    expect(popup.saved).toEqual([{ type: "settings.write", patch: { checksEnabled: true } }]);
    expect(popup.browserStatus.textContent).toBe("The extension handles writing checks in this browser.");
  });
});
