import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Suggestion } from "@/shared/contracts";
import { MAX_DICTIONARY_WORDS as EXTENSION_LIMIT, readDictionaryWords, syncDictionary, writeDictionaryWordOperation } from "../extension/lib/dictionary.mjs";
import { createApi } from "../extension/lib/api.mjs";
import { pageChecks, readSettings, withSiteChecks } from "../extension/lib/settings.mjs";
import { mergeCheckSuggestions } from "@/shared/writing/check-pipeline";
import { MAX_DICTIONARY_WORDS, mergeDictionaryWords, respectDictionary } from "@/shared/writing/dictionary";
import { createDoc, editorReducer } from "@/shared/writing/editor-reducer";

const ai = (text: string, original: string, replacement: string, extra: Partial<Suggestion> = {}): Suggestion => ({
  id: `${original}-${replacement}`, source: "ai", category: "error", start: text.indexOf(original), end: text.indexOf(original) + original.length,
  original, replacement, reason: "", meaningChange: false, ...extra,
} as Suggestion);

function browser(stored: Record<string, unknown> = {}) {
  return {
    stored,
    async get(defaults: Record<string, unknown>) { return { ...defaults, ...stored }; },
    async set(next: Record<string, unknown>) { Object.assign(stored, structuredClone(next)); },
  };
}

function mac(words: string[], id = "mac-1") {
  const state = { words, id, down: false, requests: [] as unknown[] };
  const exchange = async (change?: { add?: string[]; remove?: string[] }) => {
    if (state.down) return { ok: false, error: "unreachable" };
    if (change) {
      state.requests.push(change);
      state.words = mergeDictionaryWords(state.words.filter((word) => !change.remove?.includes(word)), change.add);
    }
    return { ok: true, id: state.id, words: state.words };
  };
  return { state, exchange };
}

describe("one dictionary for the Mac and the browser", () => {
  it("unites both lists, loses nothing and copies both first", async () => {
    const storage = browser({ dictionaryWords: ["recieve", "Vercel"] });
    const app = mac(["Figma", "vercel"]);
    expect(await syncDictionary(app.exchange, storage)).toBe(true);
    expect(app.state.words).toEqual(["Figma", "recieve", "vercel"]);
    expect(await readDictionaryWords(storage)).toEqual(["Figma", "recieve", "vercel"]);
    expect(storage.stored.dictionaryBackup).toMatchObject([{ browser: ["recieve", "Vercel"], mac: ["Figma", "vercel"] }]);
  });

  it("changes nothing in the browser when the app does not take the words", async () => {
    const storage = browser({ dictionaryWords: ["Vercel"] });
    const refuses = async (change?: unknown) => change ? { ok: false } : { ok: true, id: "mac-1", words: ["Figma"] };
    expect(await syncDictionary(refuses, storage)).toBe(false);
    expect(await readDictionaryWords(storage)).toEqual(["Vercel"]);
    expect(storage.stored.dictionarySync).toBeUndefined();
  });

  it("follows a removal on the Mac and keeps changes made while the app is closed", async () => {
    const storage = browser({ dictionaryWords: ["Vercel", "Figma"] });
    const app = mac([]);
    await syncDictionary(app.exchange, storage);
    app.state.words = ["Figma"];
    await syncDictionary(app.exchange, storage);
    expect(await readDictionaryWords(storage)).toEqual(["Figma"]);

    app.state.down = true;
    await writeDictionaryWordOperation("Kubernetes", "add", storage);
    await writeDictionaryWordOperation("figma", "remove", storage);
    expect(await syncDictionary(app.exchange, storage)).toBe(false);
    app.state.down = false;
    app.state.words = ["Figma", "Notion"];
    await syncDictionary(app.exchange, storage);
    expect(await readDictionaryWords(storage)).toContain("Kubernetes");
    expect(app.state.words).toContain("Notion");
    expect(storage.stored.dictionarySync).toEqual({ id: "mac-1", unsent: [] });
  });

  it("asks only the engine on this computer", async () => {
    const asked: string[] = [];
    const api = createApi({
      fetch: async (url: string) => { asked.push(String(url)); return new Response("{}", { status: 404 }); },
      resolveOrigin: async () => "https://gloss.li", randomId: () => "id",
    } as never) as unknown as { dictionary(change: unknown, context: unknown): Promise<{ ok: boolean }> };
    expect((await api.dictionary({ add: ["Vercel"] }, { origin: "https://gloss.li" })).ok).toBe(false);
    expect(asked).toEqual([]);
  });

  it("has room for two full lists of the earlier limit", () => {
    expect(MAX_DICTIONARY_WORDS).toBe(10_000);
    expect(EXTENSION_LIMIT).toBe(MAX_DICTIONARY_WORDS);
  });
});

describe("dictionary words in AI answers", () => {
  const text = "We host it on Vercel and he go home.";

  it("drops a fix that only respells the word, whatever its case", () => {
    const fixes = [ai(text, "Vercel", "Versailles"), ai(text, "Vercel", "vessel"), ai(text, "go", "goes")];
    expect(respectDictionary(fixes, ["vercel"]).map((fix) => fix.original)).toEqual(["go"]);
    expect(respectDictionary(fixes, [])).toHaveLength(3);
  });

  it("keeps the other changes of a longer fix and gives the word back", () => {
    const [fix] = respectDictionary([ai(text, "on Vercel and he go home", "on Vercell and he goes home")], ["Vercel"]);
    expect(fix.replacement).toBe("on Vercel and he goes home");
  });

  it("holds in the merge every surface uses", () => {
    const merged = mergeCheckSuggestions(text, [], [ai(text, "Vercel", "vessel"), ai(text, "go", "goes")], () => false, ["Vercel"]);
    expect(merged.map((item) => item.original)).toEqual(["go"]);
  });

  it("takes an open suggestion away in the editor without calling it stale", () => {
    const doc = createDoc(text, [ai(text, "Vercel", "vessel"), ai(text, "go", "goes")]);
    const next = editorReducer(doc, { type: "respectDictionary", words: ["Vercel"] });
    expect(next.suggestions.map((item) => item.original)).toEqual(["go"]);
    expect(next.stale.items).toEqual([]);
  });

  it("reaches the page and the Mac text check, not only the local rules", () => {
    expect(readFileSync("extension/content/writing-controller.js", "utf8")).toMatch(/mergeCheckSuggestions\([^\n]*dictionaryWords\)/);
    expect(readFileSync("desktop/src/checker.ts", "utf8")).toContain("dictionary-changed");
  });
});

describe("sites where checks are off", () => {
  it("treats example.com and www.example.com as one site", () => {
    const settings = readSettings({ checksEnabled: true, checksOffSites: ["example.com"] });
    expect(pageChecks(settings, { host: "www.example.com", origin: "https://www.example.com" }).on).toBe(false);
    expect(pageChecks(settings, { host: "docs.example.com", origin: "https://docs.example.com" }).on).toBe(true);
    expect(withSiteChecks(settings, "www.example.com", false)).toMatchObject({ checksOffSites: [] });
  });
});
