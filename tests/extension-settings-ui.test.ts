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

async function createOptionsHarness(initialSites: string[] = [], initialWords: string[] = [], serverDown = false) {
  const selectors = [
    "#settings", "#controls", "#app-origin", "#status", "#use-default", "#test",
    "#checks-enabled", "#off-sites", "#no-off-sites", "#off-sites-help",
    "#dictionary-words", "#no-dictionary-words", "#dictionary-status", "#version", "#check-languages", "#languages-status",
  ];
  const elements = new Map(selectors.map((selector) => [selector, new OptionsElement()]));
  let stored = { ...DEFAULT_SETTINGS, checksOffSites: initialSites };
  let savedWords = [...initialWords];
  let languages = ["en"];
  const languageWrites: string[][] = [];
  const settingsWrites: unknown[] = [];
  const dictionaryRequests: Array<{ type: string; word?: string }> = [];
  const directWrites: unknown[] = [];
  const backgroundStorage = {
    async get(defaults: Record<string, unknown>) { return { ...defaults, ...stored }; },
    async set(value: typeof stored) { stored = value; },
  };
  const extension = {
    runtime: {
      getManifest: () => ({ version: "0.1.0" }),
      async sendMessage(message: { type: string; patch?: Record<string, unknown>; word?: string; languages?: string[] }) {
        if (message.type === "settings.write" && message.patch) {
          settingsWrites.push(message);
          return writeSettingsOperation(message.patch, backgroundStorage);
        }
        if (message.type === "dictionary.list") {
          dictionaryRequests.push({ type: message.type });
          return { ok: true, words: [...savedWords] };
        }
        if (message.type === "dictionary.remove" && typeof message.word === "string") {
          dictionaryRequests.push({ type: message.type, word: message.word });
          savedWords = savedWords.filter((word) => word !== message.word);
          return { ok: true, words: [...savedWords] };
        }
        if (message.type === "check-languages") {
          if (serverDown) return { ok: false, error: "unreachable" };
          if (message.languages) languageWrites.push([...message.languages]);
          if (message.languages) languages = ["en", ...message.languages.filter((code) => code !== "en")];
          return { ok: true, languages, available: [
            { code: "en", label: "English" }, { code: "ru", label: "Russian" }, { code: "es", label: "Spanish" },
          ] };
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
    .replace("void Promise.all([loadSettings(), loadDictionary(), loadLanguages()]);", "globalThis.__optionsInit = Promise.all([loadSettings(), loadDictionary(), loadLanguages()]);");
  const realm: Record<string, unknown> = {
    browser: extension,
    extensionApi: { api: extension },
    document: {
      querySelector: (selector: string) => elements.get(selector),
      createElement: () => new OptionsElement(),
    },
    window: { addEventListener: () => undefined },
    Option: class extends OptionsElement {
      constructor(text: string, value: string) { super(); this.textContent = text; this.value = value; }
    },
    displayVersion: () => "gloss 0.1.0",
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
    languageWrites,
    dictionaryRequests,
    directWrites,
    get stored() { return stored; },
    get savedWords() { return savedWords; },
  };
}

describe("extension options settings transport", () => {
  it("adds and removes a language to check through the server", async () => {
    const options = await createOptionsHarness();
    const area = options.elements.get("#check-languages")!;
    expect(area.children[0].textContent).toBe("English");
    expect(area.children[0].children).toEqual([]);
    const add = area.children[1];
    expect(add.children.map((option) => option.textContent)).toEqual(["Add language", "Russian", "Spanish"]);
    add.value = "es";
    add.listeners.get("change")?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(options.languageWrites).toEqual([["en", "es"]]);
    expect(area.children[1].textContent).toBe("Spanish");
    area.children[1].children[0].listeners.get("click")?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(options.languageWrites[1]).toEqual(["en"]);
    expect(area.children).toHaveLength(2);
  });

  it("says how to get the languages when no server answers", async () => {
    const options = await createOptionsHarness([], [], true);
    expect(options.elements.get("#check-languages")!.children).toEqual([]);
    expect(options.elements.get("#languages-status")!.textContent).toBe("Connect gloss to choose languages.");
  });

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

  it("lists saved dictionary words and removes one through the background", async () => {
    const options = await createOptionsHarness([], ["recieve", "teh"]);
    const list = options.elements.get("#dictionary-words")!;

    expect(list.children.map((item) => item.children[0]?.textContent)).toEqual(["recieve", "teh"]);
    expect(list.hidden).toBe(false);
    expect(options.elements.get("#no-dictionary-words")?.hidden).toBe(true);
    expect(options.dictionaryRequests).toEqual([{ type: "dictionary.list" }]);

    const remove = list.children[0]?.children[1];
    expect(remove?.textContent).toBe("Remove");
    expect(remove?.attributes.get("aria-label")).toBe("Remove recieve from your personal dictionary");
    await remove?.listeners.get("click")?.();

    expect(options.dictionaryRequests[1]).toEqual({ type: "dictionary.remove", word: "recieve" });
    expect(options.savedWords).toEqual(["teh"]);
    expect(options.elements.get("#dictionary-words")?.children.map((item) => item.children[0]?.textContent))
      .toEqual(["teh"]);
    expect(options.elements.get("#dictionary-status")?.textContent)
      .toBe("Removed recieve from your personal dictionary.");

    await options.elements.get("#dictionary-words")?.children[0]?.children[1]?.listeners.get("click")?.();

    expect(options.dictionaryRequests[2]).toEqual({ type: "dictionary.remove", word: "teh" });
    expect(options.elements.get("#dictionary-words")?.children).toEqual([]);
    expect(options.elements.get("#dictionary-words")?.hidden).toBe(true);
    expect(options.elements.get("#no-dictionary-words")?.hidden).toBe(false);
    expect(options.elements.get("#dictionary-status")?.textContent)
      .toBe("Removed teh from your personal dictionary.");
  });

  it("shows a clear empty state when the personal dictionary has no words", async () => {
    const options = await createOptionsHarness();

    expect(options.elements.get("#dictionary-words")?.children).toEqual([]);
    expect(options.elements.get("#dictionary-words")?.hidden).toBe(true);
    expect(options.elements.get("#no-dictionary-words")?.hidden).toBe(false);
    expect(options.elements.get("#dictionary-status")?.textContent).toBe("");
  });
});
