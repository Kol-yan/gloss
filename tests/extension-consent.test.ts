// The question of the first start, in the background script: who is asked, what
// counts as an answer, and what stays shut before it.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { consentGiven, writeSettingsOperation } from "../extension/lib/settings.mjs";

type Values = Record<string, unknown>;
type Installed = (details: { reason: string }) => void;

const mocks = vi.hoisted(() => ({
  stored: {} as Record<string, unknown>,
  installed: [] as Array<(details: { reason: string }) => void>,
  changed: [] as Array<(changes: Record<string, unknown>, area: string) => void>,
  message: undefined as undefined | ((message: unknown, sender: unknown, respond: (value: unknown) => void) => boolean),
  clicked: undefined as undefined | ((info: unknown, tab: unknown) => void),
  create: vi.fn(), update: vi.fn(), contexts: vi.fn(), sendToTab: vi.fn(), script: vi.fn(), fetch: vi.fn(), native: vi.fn(), localCheck: vi.fn(),
}));
vi.mock("../extension/writing-local-checker.js", () => ({ getHarperInitializationCount: () => 0, handleLocalCheck: mocks.localCheck }));

const CONSENT = "consent.html";
const page = { id: "gloss", frameId: 0, url: "https://mail.example/", tab: { id: 7, url: "https://mail.example/" } };
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function start(stored: Values = {}, scheme = "chrome-extension") {
  vi.resetModules();
  mocks.stored = stored;
  mocks.installed = [];
  mocks.changed = [];
  for (const mock of [mocks.create, mocks.update, mocks.sendToTab, mocks.script, mocks.fetch, mocks.native, mocks.localCheck]) mock.mockReset();
  mocks.contexts.mockReset().mockResolvedValue([]);
  mocks.create.mockResolvedValue({ id: 1 });
  mocks.sendToTab.mockRejectedValue(new Error("no receiver"));
  mocks.script.mockResolvedValue([]);
  mocks.native.mockImplementation(() => { throw new Error("no helper"); });
  mocks.fetch.mockRejectedValue(new Error("no app"));
  vi.stubGlobal("fetch", mocks.fetch);
  vi.stubGlobal("chrome", {
    runtime: {
      id: "gloss", getURL: (path: string) => `${scheme}://gloss/${path}`, getPlatformInfo: async () => ({ os: "mac" }),
      getManifest: () => ({ content_scripts: [{ js: ["content/main.js"] }] }), getContexts: mocks.contexts, connectNative: mocks.native,
      onInstalled: { addListener: (listener: Installed) => mocks.installed.push(listener) }, onStartup: { addListener: vi.fn() },
      onMessage: { addListener: (listener: typeof mocks.message) => { mocks.message = listener; } },
    },
    contextMenus: { removeAll: async () => undefined, create: (_item: unknown, done: () => void) => done(),
      onClicked: { addListener: (listener: typeof mocks.clicked) => { mocks.clicked = listener; } } },
    storage: {
      local: {
        get: async (keys: Values) => ({ ...keys, ...mocks.stored }),
        set: async (values: Values) => {
          const changes = Object.fromEntries(Object.entries(values).map(([key, newValue]) => [key, { oldValue: mocks.stored[key], newValue }]));
          Object.assign(mocks.stored, values);
          for (const listener of mocks.changed) listener(changes, "local");
        },
      },
      onChanged: { addListener: (listener: (typeof mocks.changed)[number]) => mocks.changed.push(listener) },
    },
    permissions: { contains: async () => true, getAll: async () => ({}) },
    scripting: { executeScript: mocks.script },
    tabs: { create: mocks.create, update: mocks.update, sendMessage: mocks.sendToTab, query: async () => [{ id: 3 }] },
    windows: { update: vi.fn() },
    action: {},
  });
  await import("../extension/background.js");
}

const install = async (reason: string) => { for (const listener of mocks.installed) listener({ reason }); await settle(); };
const send = (message: unknown, sender: unknown) => new Promise<Values>((resolve) => { mocks.message!(message, sender, resolve as (value: unknown) => void); });
const consentUrl = (scheme = "chrome-extension") => ({ url: `${scheme}://gloss/${CONSENT}` });

describe("the question of the first start", () => {
  beforeEach(() => vi.unstubAllGlobals());

  it("is asked once by a new copy, which stays out of open tabs until then", async () => {
    await start();
    await install("install");
    expect(mocks.create.mock.calls).toEqual([[consentUrl()]]);
    expect(mocks.script).not.toHaveBeenCalled();
    expect(mocks.stored).toEqual({ consentAsked: true });
    // An update or a reload of a copy nobody has answered turns nothing on and asks nothing.
    await install("update");
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.stored).toEqual({ consentAsked: true });

    const sender = { id: "gloss", url: consentUrl().url, tab: { id: 1 } };
    expect(await send({ type: "settings.write", patch: { checksEnabled: true } }, sender)).toMatchObject({ ok: true });
    await settle();
    expect(mocks.stored.checksEnabled).toBe(true);
    expect(mocks.script).toHaveBeenCalledExactlyOnceWith({ target: { tabId: 3, allFrames: true }, files: ["content/main.js"] });
  });

  it("is not for a copy that worked before: its checks stay as they were", async () => {
    await start({ dictionaryWords: ["Figma"] });
    await install("update");
    expect(mocks.stored.checksEnabled).toBe(true);
    expect(mocks.script).toHaveBeenCalledTimes(1);
    await start({ checksEnabled: false });
    await install("update");
    expect(mocks.stored).toEqual({ checksEnabled: false });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("is asked by Firefox itself at the installation", async () => {
    await start({}, "moz-extension");
    await install("install");
    expect(mocks.stored.checksEnabled).toBe(true);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("stands before everything that takes text from a page", async () => {
    await start({ consentAsked: true });
    expect(await send({ type: "page", host: "mail.example", origin: "https://mail.example" }, page)).toMatchObject({ ok: true, checks: { on: false, globalOff: true } });
    for (const type of ["local-check", "check", "analyze", "learning", "writing-evidence", "own-use", "decide", "today-words", "proofread-details", "check-memory.watch"]) {
      expect(await send({ type, text: "He go home." }, page), type).toEqual({ ok: false, error: "checks_off" });
    }
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.localCheck).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.native).not.toHaveBeenCalled();
  });

  it("is where the menu items and My words lead before an answer", async () => {
    await start({ consentAsked: true });
    mocks.clicked!({ menuItemId: "gloss-add-word", selectionText: "reluctant", frameId: 0 }, page.tab);
    mocks.clicked!({ menuItemId: "gloss-check-selection", selectionText: "He go home." }, page.tab);
    await settle();
    expect(await send({ type: "words", force: true }, page)).toEqual({ ok: false, error: "checks_off" });
    expect(mocks.create.mock.calls).toEqual([[consentUrl()], [consentUrl()], [consentUrl()]]);
    // A tab that still asks is shown, not opened again.
    mocks.contexts.mockResolvedValue([{ tabId: 5, windowId: 2 }]);
    mocks.clicked!({ menuItemId: "gloss-add-word", selectionText: "reluctant", frameId: 0 }, page.tab);
    await settle();
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith(5, { active: true });
    expect(mocks.create).toHaveBeenCalledTimes(3);
    expect(mocks.sendToTab).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("stays open when another setting changes, and any page of the extension can answer it", async () => {
    await start({ consentAsked: true });
    const local = (globalThis as unknown as { chrome: { storage: { local: never } } }).chrome.storage.local;
    await writeSettingsOperation({ checksOffSite: { host: "mail.example", off: true } }, local);
    expect(mocks.stored).toEqual({ consentAsked: true, checksOffSites: ["mail.example"] });
    expect(await consentGiven(local)).toBe(false);
    await writeSettingsOperation({ checksEnabled: true }, local);
    await writeSettingsOperation({ checksEnabled: false }, local);
    expect(await consentGiven(local)).toBe(true);
  });
});
