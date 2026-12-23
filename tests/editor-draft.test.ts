// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDraft, readDraft, saveDraft } from "@/features/editor/draft";

let store: Map<string, string>;

beforeEach(() => {
  store = new Map();
  vi.stubGlobal("window", {
    sessionStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("editor draft", () => {
  it("gives the learner's own text back until it is emptied", () => {
    saveDraft("a", "My text.");
    expect(readDraft("a")).toBe("My text.");
    expect(readDraft("a")).toBe("My text.");
    saveDraft("a", "");
    expect(store.size).toBe(0);
  });

  it("never shows one learner's text to another, and removes it", () => {
    saveDraft("a", "Private.");
    expect(readDraft("b")).toBeNull();
    expect(readDraft("a")).toBeNull();
  });

  it("drops a damaged draft and survives blocked storage", () => {
    store.set("gloss-editor-draft-v1", "{");
    expect(readDraft("a")).toBeNull();
    expect(store.size).toBe(0);
    vi.stubGlobal("window", { get sessionStorage() { throw new Error("blocked"); } });
    expect(() => { saveDraft("a", "x"); clearDraft(); }).not.toThrow();
    expect(readDraft("a")).toBeNull();
  });
});
