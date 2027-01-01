// Moving from a copy installed by hand to the one from the store, with two
// copies that share nothing but the messages the browser passes between them.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { CHROME_STORE_ID, MANUAL_ID, createHandover } from "../extension/lib/handover.mjs";
import { markDismissedFindings, writeDismissedFindings } from "../extension/lib/dismissals.mjs";
import { readSettings } from "../extension/lib/settings.mjs";

const STORE = "abcdefghijklmnopabcdefghijklmnop";
const HOUR = 3_600_000;
type Values = Record<string, unknown>;
type Listener = (message: Values, sender: { id: string }, respond: (value: unknown) => void) => boolean;
type Copy = { stored: Values; storage: ReturnType<typeof memory>; listener?: Listener; removed: boolean; failWrites: boolean };

function memory(copy: { stored: Values; failWrites: boolean }) {
  return {
    get: async (keys: string[] | Values) => structuredClone(Array.isArray(keys)
      ? Object.fromEntries(keys.filter((key) => key in copy.stored).map((key) => [key, copy.stored[key]]))
      : { ...keys, ...copy.stored }),
    set: async (values: Values) => {
      if (copy.failWrites) throw new Error("full");
      Object.assign(copy.stored, structuredClone(values));
    },
  };
}

function browser() {
  const copies = new Map<string, Copy>();
  const timers: Array<{ run: () => void; ms: number }> = [];
  const install = (id: string, stored: Values = {}) => {
    const copy = { stored, removed: false, failWrites: false } as Copy;
    copy.storage = memory(copy);
    copies.set(id, copy);
    return copy;
  };
  // Every start is a new service worker with the same storage.
  const start = (id: string, storeId = STORE) => {
    const copy = copies.get(id)!;
    return createHandover({
      storage: copy.storage, storeId,
      setTimer: (run, ms) => timers.push({ run, ms }),
      management: { uninstallSelf: async () => { copy.removed = true; copies.delete(id); } },
      runtime: {
        id,
        onMessageExternal: { addListener: (listener: Listener) => { copy.listener = listener; } },
        sendMessage: (to: string, message: Values) => new Promise((resolve, reject) => {
          const listener = copies.get(to)?.listener;
          if (!listener) reject(new Error("Receiving end does not exist."));
          else listener(structuredClone(message), { id }, (value) => resolve(structuredClone(value)));
        }),
      },
    });
  };
  const pass = (ms: number) => { for (const timer of timers.splice(0)) if (timer.ms === ms) timer.run(); };
  return { copies, install, start, pass };
}

const SETTINGS = {
  appOrigin: "http://localhost:3000", checksEnabled: true, checksOffSites: ["mail.example", "www.docs.example"],
  checksPausedSites: { "news.example": Date.now() + HOUR }, appearance: "dark", dictionaryWords: ["Figma", "Vercel"],
  dictionarySync: { id: "mac-list", unsent: [{ word: "Vercel", add: true }, { word: "Old", add: false }] },
};

describe("moving to the store copy", () => {
  it("takes every setting over, and only then the other copy steps back and leaves", async () => {
    const chrome = browser();
    const manual = chrome.install(MANUAL_ID, structuredClone(SETTINGS));
    const item = { category: "error", original: "goed", replacement: "went", lead: "I " };
    await writeDismissedFindings("remember", [item], "https://mail.example", manual.storage);
    const old = chrome.start(MANUAL_ID)!;
    await old.ready();
    expect(manual.stored.checksEnabled).toBe(true);

    const store = chrome.install(STORE, { checksEnabled: true });
    const next = chrome.start(STORE)!;
    expect(next.silent()).toBe(true);
    await next.ready();
    expect(next.silent()).toBe(false);
    expect(store.stored).toMatchObject({ ...SETTINGS, handover: "done" });
    const [marked] = await markDismissedFindings("I goed", [{ ...item, start: 2, end: 6 }], "https://mail.example", store.storage) as Array<{ dismissed?: boolean }>;
    expect(marked.dismissed).toBe(true);
    // One copy checks from here on, also before the other one is gone.
    expect(old.replaced()).toBe(true);
    expect(manual.stored.checksEnabled).toBe(false);
    expect(manual.removed).toBe(false);
    chrome.pass(1_000);
    expect(manual.removed).toBe(true);
  });

  it("keeps the other copy at work when the settings could not be saved, and tries again", async () => {
    const chrome = browser();
    const manual = chrome.install(MANUAL_ID, structuredClone(SETTINGS));
    await chrome.start(MANUAL_ID)!.ready();
    const store = chrome.install(STORE, { checksEnabled: true });
    store.failWrites = true;
    const next = chrome.start(STORE)!;
    await next.ready();
    expect(next.silent()).toBe(true);
    expect(manual.stored.checksEnabled).toBe(true);
    chrome.pass(1_000);
    expect(manual.removed).toBe(false);
    store.failWrites = false;
    const again = chrome.start(STORE)!;
    await again.ready();
    expect(again.silent()).toBe(false);
    expect(store.stored.dictionaryWords).toEqual(SETTINGS.dictionaryWords);
  });

  it("asks again when something changed in between", async () => {
    const chrome = browser();
    const manual = chrome.install(MANUAL_ID, structuredClone(SETTINGS));
    await chrome.start(MANUAL_ID)!.ready();
    const store = chrome.install(STORE, { checksEnabled: true });
    const write = store.storage.set;
    store.storage.set = async (values) => {
      if (!store.stored.appOrigin) manual.stored.checksOffSites = ["late.example"];
      await write(values);
    };
    await chrome.start(STORE)!.ready();
    expect(store.stored.checksOffSites).toContain("late.example");
    expect(store.stored.handover).toBe("done");
  });

  it("joins what both copies have when the older one turns up later", async () => {
    const chrome = browser();
    const store = chrome.install(STORE, { checksEnabled: true, checksOffSites: ["shop.example"], dictionaryWords: ["Zod"], dictionarySync: { id: "mac-list", unsent: [] } });
    const page = "https://mail.example";
    const at = (original: string) => ({ category: "error", original, replacement: "x", lead: "" });
    await writeDismissedFindings("remember", [at("one")], page, store.storage);
    const next = chrome.start(STORE)!;
    await next.ready();
    expect(next.silent()).toBe(false);
    expect(store.stored.handover).toBeUndefined();

    const manual = chrome.install(MANUAL_ID, { ...structuredClone(SETTINGS), checksEnabled: false });
    await writeDismissedFindings("remember", [at("two")], page, manual.storage);
    await chrome.start(MANUAL_ID)!.ready();
    expect(readSettings(store.stored)).toMatchObject({ checksOffSites: ["mail.example", "shop.example", "www.docs.example"], checksEnabled: true });
    expect(store.stored.dictionaryWords).toEqual(["Vercel", "Zod"]);
    const marks = () => markDismissedFindings("one two", [{ ...at("one"), start: 0, end: 3 }, { ...at("two"), start: 0, end: 3 }], page, store.storage) as Promise<Array<{ dismissed?: boolean }>>;
    expect((await marks()).map((mark) => mark.dismissed)).toEqual([true, true]);
    await writeDismissedFindings("forget", [at("two")], page, store.storage);
    expect((await marks()).map((mark) => mark.dismissed)).toEqual([true, undefined]);
    chrome.pass(1_000);
    expect(manual.removed).toBe(true);
  });

  it("leaves a copy added after the move in place, silent while the store copy is there", async () => {
    const chrome = browser();
    chrome.install(STORE, { checksEnabled: true, handover: "done", checksOffSites: ["shop.example"] });
    await chrome.start(STORE)!.ready();
    const manual = chrome.install(MANUAL_ID, { checksEnabled: true });
    const old = chrome.start(MANUAL_ID)!;
    await old.ready();
    chrome.pass(1_000);
    expect(manual.removed).toBe(false);
    expect(manual.stored.checksEnabled).toBe(false);
    chrome.copies.delete(STORE);
    old.refresh();
    await vi.waitFor(() => expect(old.replaced()).toBe(false));
    expect(manual.stored.checksEnabled).toBe(true);
  });

  it("waits for the answer to its own question, whatever the other copy was set to", async () => {
    const chrome = browser();
    const manual = chrome.install(MANUAL_ID, structuredClone(SETTINGS));
    const store = chrome.install(STORE, { consentAsked: true });
    const next = chrome.start(STORE)!;
    await next.ready();
    const old = chrome.start(MANUAL_ID)!;
    await old.ready();
    // "Not now" or no answer: nothing moves, and the other copy goes on.
    expect(store.stored).toEqual({ consentAsked: true });
    expect([next.silent(), old.replaced(), manual.stored.checksEnabled]).toEqual([true, false, true]);

    store.stored.checksEnabled = true;
    await next.ready();
    expect(next.silent()).toBe(false);
    expect(store.stored).toMatchObject({ dictionaryWords: SETTINGS.dictionaryWords, checksEnabled: true, handover: "done" });
    chrome.pass(1_000);
    expect(manual.removed).toBe(true);
  });

  it("does not turn on a copy nobody has answered when the store copy goes away", async () => {
    const chrome = browser();
    chrome.install(STORE, { checksEnabled: true, handover: "done" });
    await chrome.start(STORE)!.ready();
    const manual = chrome.install(MANUAL_ID, { consentAsked: true });
    const old = chrome.start(MANUAL_ID)!;
    await old.ready();
    expect(old.replaced()).toBe(true);
    chrome.copies.delete(STORE);
    old.refresh();
    await vi.waitFor(() => expect(old.replaced()).toBe(false));
    expect(manual.stored).not.toHaveProperty("checksEnabled");
  });

  it("answers no other extension", async () => {
    const chrome = browser();
    const manual = chrome.install(MANUAL_ID, structuredClone(SETTINGS));
    await chrome.start(MANUAL_ID)!.ready();
    const respond = vi.fn();
    expect(manual.listener!({ type: "gloss-handover", step: "take" }, { id: "x".repeat(32) }, respond)).toBe(false);
    expect(respond).not.toHaveBeenCalled();
  });

  it("is off without a store ID, in Firefox and in a build with another ID", () => {
    const chrome = browser();
    chrome.install(MANUAL_ID);
    chrome.install("{e29035ac-6fe1-400e-9267-aadecd6a5123}");
    expect(chrome.start(MANUAL_ID, "")).toBeNull();
    expect(chrome.start("{e29035ac-6fe1-400e-9267-aadecd6a5123}")).toBeNull();
  });

  it("knows the same IDs as the Mac app", () => {
    const hosts = readFileSync("desktop/src-tauri/src/browser_link/hosts.rs", "utf8");
    expect(hosts).toContain(`const CHROME_STORE_ID: &str = "${CHROME_STORE_ID}";`);
    expect(hosts).toContain(`EXTENSION_IDS: [&str; 2] = ["${MANUAL_ID}", CHROME_STORE_ID];`);
    expect(CHROME_STORE_ID).toMatch(/^(?:[a-p]{32})?$/u);
    expect(CHROME_STORE_ID).not.toBe(MANUAL_ID);
  });
});
