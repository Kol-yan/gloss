import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { DEFAULT_ORIGIN, originPermission, parseAppOrigin } from "../extension/capture.mjs";
import {
  DEFAULT_SETTINGS,
  MAX_OFF_SITES,
  displaySite,
  readSettings,
  siteFromInput,
  withSiteChecks,
  writeSettingsOperation,
} from "../extension/lib/settings.mjs";
import { runsOnMac } from "../extension/lib/platform.mjs";
import { MAC_ONLY, connectionProblem } from "../extension/lib/status.mjs";
import { MAX_DICTIONARY_WORDS, normalizeDictionaryWord } from "../extension/lib/dictionary.mjs";
import { STATUS_LINE_CSS, renderStatusLine, statusLineFor } from "../src/shared/suggestions/ui/status-line";
import { afterEach, describe, expect, it, vi } from "vitest";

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

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  // Every word in it, as a person reads them.
  get words(): string {
    return [this.textContent, ...this.children.map((child) => typeof child === "string" ? child : child.words)].join(" ").trim();
  }

  find(test: (element: OptionsElement) => boolean): OptionsElement | undefined {
    if (test(this)) return this;
    for (const child of this.children) {
      const found = typeof child === "string" ? undefined : child.find(test);
      if (found) return found;
    }
    return undefined;
  }

  append(...children: OptionsElement[]): void {
    this.children.push(...children);
  }

  replaceChildren(...children: OptionsElement[]): void {
    this.children = children;
  }

  focus(): void {}
}

type Status = { ok: boolean; error?: string; byok?: boolean; origin?: string; starting?: boolean };
const MAC: Status = { ok: true, byok: true, origin: "http://127.0.0.1:43180" };

async function createOptionsHarness(initialSites: string[] = [], initialWords: string[] = [], serverDown = false, firstStatus: Status = MAC, os = "mac") {
  let status = serverDown ? { ok: false, error: "app_closed" } : firstStatus;
  let refuseWrites = false;
  const opened: string[] = [];
  const selectors = [
    "#settings", "#controls", "#app-origin", "#status", "#use-default", "#checks-enabled", "#checks-help", "#checks-problem",
    "#off-sites", "#add-site", "#new-site", "#sites-problem", "#connection", "#get-mac", "#languages",
    "#dictionary-words", "#no-dictionary-words", "#dictionary-problem", "#dictionary-help", "#add-word", "#new-word",
    "#version", "#check-languages", "#languages-status",
  ];
  const elements = new Map(selectors.map((selector) => [selector, new OptionsElement()]));
  let stored = { ...DEFAULT_SETTINGS, checksEnabled: true, checksOffSites: initialSites };
  let savedWords = [...initialWords];
  let languages = ["en"];
  const languageWrites: string[][] = [];
  const settingsWrites: unknown[] = [];
  const dictionaryRequests: Array<{ type: string; word?: string }> = [];
  const directWrites: unknown[] = [];
  const backgroundStorage = {
    async get(defaults: Record<string, unknown>) { return { ...defaults, ...stored }; },
    async set(value: typeof stored) { stored = { ...stored, ...value }; },
  };
  const extension = {
    runtime: {
      getManifest: () => ({ version: "0.1.0" }),
      getPlatformInfo: async () => ({ os }),
      async sendMessage(message: { type: string; patch?: Record<string, unknown>; word?: string; languages?: string[]; target?: string }) {
        if (refuseWrites) return { ok: false, error: "unavailable" };
        if (message.type === "open") {
          opened.push(String(message.target));
          return { ok: true };
        }
        if (message.type === "dictionary.add" && typeof message.word === "string") {
          dictionaryRequests.push({ type: message.type, word: message.word });
          savedWords = [...savedWords, message.word];
          return { ok: true, words: [...savedWords] };
        }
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
        if (message.type === "status") return status;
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
    .replace("void Promise.all([loadSettings(), ", "globalThis.__optionsInit = Promise.all([loadSettings(), ");
  const realm: Record<string, unknown> = {
    browser: extension,
    extensionApi: { api: extension },
    document: {
      querySelector: (selector: string) => elements.get(selector),
      createElement: () => new OptionsElement(),
      head: new OptionsElement(),
    },
    setTimeout, clearTimeout,
    followAppearance: () => undefined,
    brandFragment: (text: string) => text,
    connectionProblem, runsOnMac, MAC_ONLY, displaySite, siteFromInput, MAX_DICTIONARY_WORDS, normalizeDictionaryWord,
    STATUS_LINE_CSS, statusLineFor, renderStatusLine,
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
  };
  vi.stubGlobal("document", realm.document);
  runInNewContext(source, realm);
  await (realm.__optionsInit as Promise<void>);
  const press = async (selector: string, action: string) => {
    const button = elements.get(selector)!.find((element) => element.attributes.get("data-status-action") === action);
    await button?.listeners.get("click")?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const submit = async (form: string, input: string, value: string) => {
    elements.get(input)!.value = value;
    await elements.get(form)!.listeners.get("submit")?.({ preventDefault() {} });
  };
  return {
    elements,
    opened,
    press,
    submit,
    set status(next: Status) { status = next; },
    set refuseWrites(next: boolean) { refuseWrites = next; },
    settingsWrites,
    languageWrites,
    dictionaryRequests,
    directWrites,
    get stored() { return stored; },
    get savedWords() { return savedWords; },
  };
}

afterEach(() => { vi.unstubAllGlobals(); });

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
    expect(options.elements.get("#languages-status")!.textContent).toBe("Open gloss to choose languages.");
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

  it("adds a word and removes one through the background", async () => {
    const options = await createOptionsHarness([], ["Figma"]);
    const list = options.elements.get("#dictionary-words")!;
    expect(options.elements.get("#no-dictionary-words")!.hidden).toBe(true);
    await options.submit("#add-word", "#new-word", " Vercel ");
    expect(options.savedWords).toEqual(["Figma", "Vercel"]);
    expect(options.elements.get("#new-word")!.value).toBe("");
    expect(list.children.map((item) => item.children[0].textContent)).toEqual(["Figma", "Vercel"]);
    expect(list.children[0].children[1].attributes.get("aria-label")).toBe("Remove Figma");
    await list.children[0].children[1].listeners.get("click")?.();
    expect(options.savedWords).toEqual(["Vercel"]);
    await list.children[0].children[1].listeners.get("click")?.();
    expect(list.hidden).toBe(true);
    expect(options.elements.get("#no-dictionary-words")!.hidden).toBe(false);
  });

  it("refuses two words and keeps them in the field", async () => {
    const options = await createOptionsHarness();
    await options.submit("#add-word", "#new-word", "two words");
    expect(options.savedWords).toEqual([]);
    expect(options.elements.get("#new-word")!.value).toBe("two words");
    expect(options.elements.get("#dictionary-problem")!.words).toContain("One word at a time");
  });

  it("says a word was not saved and saves it with Try again", async () => {
    const options = await createOptionsHarness();
    options.refuseWrites = true;
    await options.submit("#add-word", "#new-word", "Vercel");
    expect(options.elements.get("#dictionary-problem")!.words).toContain("Not saved");
    options.refuseWrites = false;
    await options.press("#dictionary-problem", "retry");
    expect(options.savedWords).toEqual(["Vercel"]);
    expect(options.elements.get("#dictionary-problem")!.children).toEqual([]);
  });

  it("turns checks off for a site from its name or its address", async () => {
    const options = await createOptionsHarness();
    await options.submit("#add-site", "#new-site", "https://www.example.com/page?x=1");
    expect(options.stored.checksOffSites).toEqual(["www.example.com"]);
    expect(options.elements.get("#off-sites")!.children[0].children[0].textContent).toBe("example.com");
    await options.submit("#add-site", "#new-site", "not a site");
    expect(options.stored.checksOffSites).toHaveLength(1);
    expect(options.elements.get("#sites-problem")!.words).toContain("Not a site address");
  });
});

describe("the connection line", () => {
  const line = (options: Awaited<ReturnType<typeof createOptionsHarness>>) => options.elements.get("#connection")!;

  it("says it is connected to gloss for Mac, with nothing to press", async () => {
    const options = await createOptionsHarness();
    expect(line(options).words).toContain("Connected to gloss for Mac");
    expect(line(options).children[0].attributes.get("data-severity")).toBe("good");
    expect(options.elements.get("#get-mac")!.hidden).toBe(true);
    expect(options.elements.get("#checks-help")!.attributes.get("aria-label")).toContain("the sentences you changed go to gloss on this Mac");
  });

  it("says Not connected and opens the Mac app", async () => {
    const options = await createOptionsHarness([], [], true);
    expect(line(options).words).toContain("Not connected");
    expect(line(options).children[0].attributes.get("data-severity")).toBe("warn");
    expect(options.elements.get("#get-mac")!.hidden).toBe(false);
    await options.press("#connection", "open-gloss");
    expect(options.opened).toEqual(["mac"]);
  });

  it.each(["win", "linux", "cros"])("offers no app and no languages on %s", async (os) => {
    const options = await createOptionsHarness([], [], false, { ok: false, error: "mac_only" }, os);
    expect(line(options).children).toEqual([MAC_ONLY]);
    expect(options.elements.get("#get-mac")!.hidden).toBe(true);
    expect(options.elements.get("#languages")!.hidden).toBe(true);
    expect(options.elements.get("#checks-help")!.attributes.get("aria-label")).toContain("not sent anywhere");
  });

  it("never says Mac about another server", async () => {
    const options = await createOptionsHarness([], [], false, { ok: true, origin: "https://gloss.example" });
    expect(line(options).words).toContain("Connected to gloss.example");
    expect(options.elements.get("#checks-help")!.attributes.get("aria-label")).toContain("go to the address under Advanced");
    expect(options.elements.get("#dictionary-help")!.attributes.get("aria-label")).toBe("gloss does not mark these words in this browser.");
    expect(connectionProblem({ ok: false, error: "unreachable" }, false)).toEqual({ kind: "offline" });
    expect(connectionProblem({ ok: false, error: "update_app" }, true)).toEqual({ kind: "update", target: "update_app" });
  });
});
