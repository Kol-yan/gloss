import { describe, expect, it } from "vitest";
import {
  addPersonalDictionaryWord,
  normalizePersonalWord,
  readPersonalDictionary,
} from "@/shared/writing/personal-dictionary";

function storageWith(value: string | null = null) {
  let stored = value;
  return {
    getItem: () => stored,
    setItem: (_key: string, next: string) => { stored = next; },
  };
}

describe("browser personal dictionary", () => {
  it("normalizes lexical words and rejects tokens outside the word shape", () => {
    expect(normalizePersonalWord("  Café  ")).toBe("café");
    expect(normalizePersonalWord("can't")).toBe("can't");
    expect(normalizePersonalWord("word_123")).toBeNull();
    expect(normalizePersonalWord("https://example.test")).toBeNull();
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
