import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { DEFAULT_ORIGIN, originPermission, parseAppOrigin } from "../extension/capture.mjs";
import {
  DEFAULT_SETTINGS,
  MAX_OFF_SITES,
  readSettings,
  withSiteChecks,
  writeSettingsOperation,
} from "../extension/lib/settings.mjs";
import { accountLines } from "../extension/lib/status.mjs";
import { describe, expect, it } from "vitest";

type Listener = (event?: { preventDefault?: () => void }) => unknown;

class OptionsElement {
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  textContent = "";
  type = "";
  className = "";
  children: OptionsElement[] = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Listener>();

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, listener);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  append(...children: OptionsElement[]): void {
    this.children.push(...children);
  }

  replaceChildren(...children: OptionsElement[]): void {
    this.children = children;
  }

  focus(): void {}
}

async function createOptionsHarness(initialSites: string[] = []) {
  const selectors = [
    "#settings", "#controls", "#app-origin", "#status", "#use-default", "#test",
    "#checks-enabled", "#off-sites", "#no-off-sites", "#off-sites-help",
  ];
  const elements = new Map(selectors.map((selector) => [selector, new OptionsElement()]));
  let stored = { ...DEFAULT_SETTINGS, checksOffSites: initialSites };
  const settingsWrites: unknown[] = [];
  const directWrites: unknown[] = [];
  const backgroundStorage = {
    async get(defaults: Record<string, unknown>) { return { ...defaults, ...stored }; },
    async set(value: typeof stored) { stored = value; },
  };
  const extension = {
    runtime: {
      async sendMessage(message: { type: string; patch?: Record<string, unknown> }) {
        if (message.type === "settings.write" && message.patch) {
          settingsWrites.push(message);
          return writeSettingsOperation(message.patch, backgroundStorage);
        }
        if (message.type === "status") return { ok: true, checks: { used: 0, limit: 30 } };
        return { ok: false, error: "invalid" };
      },
    },
    permissions: { contains: async () => true },
    storage: {
      local: {
        async get(defaults: Record<string, unknown>) { return { ...defaults, ...stored }; },
        async set(value: unknown) { directWrites.push(value); },
      },
    },
  };
  const source = readFileSync("extension/options.js", "utf8")
    .replace(/^import .*;$/gm, "")
    .replace("void loadSettings();", "globalThis.__optionsInit = loadSettings();");
  const realm: Record<string, unknown> = {
    browser: extension,
    document: {
      querySelector: (selector: string) => elements.get(selector),
      createElement: () => new OptionsElement(),
    },
    DEFAULT_ORIGIN,
    originPermission,
    parseAppOrigin,
    DEFAULT_SETTINGS,
    MAX_OFF_SITES,
    readSettings,
    withSiteChecks,
    accountLines,
  };
  runInNewContext(source, realm);
  await (realm.__optionsInit as Promise<void>);
  return {
    elements,
    settingsWrites,
    directWrites,
    get stored() { return stored; },
  };
}

describe("extension options settings transport", () => {
  it("sends settings changes through the background operation", async () => {
    const options = await createOptionsHarness(["mail.example"]);

    const saveAddress = options.elements.get("#settings")?.listeners.get("submit");
    options.elements.get("#app-origin")!.value = "https://custom.example";
    await saveAddress?.({ preventDefault() {} });

    expect(options.settingsWrites).toEqual([{
      type: "settings.write",
      patch: { appOrigin: "https://custom.example" },
    }]);

    const checks = options.elements.get("#checks-enabled")!;
    checks.checked = false;
    await checks.listeners.get("change")?.();
    expect(options.settingsWrites[1]).toEqual({ type: "settings.write", patch: { checksEnabled: false } });

    const offSiteButton = options.elements.get("#off-sites")?.children[0]?.children[1];
    await offSiteButton?.listeners.get("click")?.();
    expect(options.settingsWrites[2]).toEqual({
      type: "settings.write",
      patch: { checksOffSite: { host: "mail.example", off: false } },
    });
    expect(options.directWrites).toEqual([]);
    expect(options.stored.checksEnabled).toBe(false);
    expect(options.stored.checksOffSites).toEqual([]);
  });
});
