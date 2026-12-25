import { describe, expect, it } from "vitest";
import {
  addPersonalDictionaryWord,
  readPersonalDictionary,
  syncPersonalDictionary,
} from "@/shared/writing/personal-dictionary";
import { cleanDictionaryWord } from "@/shared/writing/dictionary";

function storageWith(value: string | null = null) {
  let stored = value;
  return {
    getItem: () => stored,
    setItem: (_key: string, next: string) => { stored = next; },
  };
}

describe("browser personal dictionary", () => {
  it("normalizes lexical words and rejects tokens outside the word shape", () => {
    expect(cleanDictionaryWord("  Café  ")).toBe("Café");
    expect(cleanDictionaryWord("can't")).toBe("can't");
    expect(cleanDictionaryWord("word_123")).toBeNull();
    expect(cleanDictionaryWord("https://example.test")).toBeNull();
  });

  it("stores the word locally, reloads a sorted list and ignores malformed stored data", () => {
    const storage = storageWith();
    expect(addPersonalDictionaryWord("somthing", storage)).toEqual(["somthing"]);
    expect(addPersonalDictionaryWord("Somthing", storage)).toEqual(["somthing"]);
    expect(addPersonalDictionaryWord("recieve", storage)).toEqual(["recieve", "somthing"]);
    expect(readPersonalDictionary(storage)).toEqual(["recieve", "somthing"]);
    expect(readPersonalDictionary(storageWith("{bad json"))).toEqual([]);
  });
});

function browser(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries));
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
  };
}

const LIST = "gloss-personal-dictionary-v1";

describe("the editor's words join the one list on this Mac", () => {
  function mac(words: string[]) {
    let list = words;
    const sent: string[][] = [];
    return {
      sent,
      set: (next: string[]) => { list = next; },
      get list() { return list; },
      read: async () => ({ ok: true as const, data: { id: "mac-1", words: list } }),
      change: async ({ add }: { add: string[] }) => {
        sent.push(add);
        list = [...new Set([...list, ...add])].sort();
        return { ok: true as const, data: { id: "mac-1", words: list } };
      },
    };
  }

  it("unites both lists, loses nothing and keeps a copy of its own words", async () => {
    const storage = browser({ [LIST]: '["Vercel"]' });
    const app = mac(["Figma"]);
    expect(await syncPersonalDictionary(app, storage)).toBe(true);
    expect(app.list).toEqual(["Figma", "Vercel"]);
    expect(readPersonalDictionary(storage)).toEqual(["Figma", "Vercel"]);
    expect(JSON.parse(storage.map.get("gloss-personal-dictionary-backup-v1")!).words).toEqual(["Vercel"]);
  });

  it("does not bring back a word that was removed on the Mac", async () => {
    const storage = browser({ [LIST]: '["Vercel"]' });
    const app = mac([]);
    await syncPersonalDictionary(app, storage);
    app.set([]);
    await syncPersonalDictionary(app, storage);
    expect(app.sent).toHaveLength(1);
    expect(readPersonalDictionary(storage)).toEqual([]);
  });

  it("changes nothing while the app does not answer", async () => {
    const storage = browser({ [LIST]: '["Vercel"]' });
    const down = { read: async () => ({ ok: false as const }), change: async () => ({ ok: false as const }) };
    expect(await syncPersonalDictionary(down, storage)).toBe(false);
    expect([...storage.map.keys()]).toEqual([LIST]);
  });
});
