import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  localCheck: vi.fn(),
  fetch: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  remove: vi.fn(),
  openOptions: vi.fn(),
  setIcon: vi.fn(),
  set: vi.fn(),
  listener: undefined as undefined | ((message: unknown, sender: unknown, sendResponse: (value: unknown) => void) => boolean),
  storage: {} as Record<string, unknown>,
}));

vi.mock("../extension/writing-local-checker.js", () => ({
  getHarperInitializationCount: () => 1,
  handleLocalCheck: mocks.localCheck,
}));

describe("extension background guarded operations", () => {
  async function send(message: unknown, sender: Record<string, unknown>) {
    if (!mocks.listener) throw new Error("background listener is not ready");
    return new Promise((resolve) => {
      expect(mocks.listener!(message, sender, resolve)).toBe(true);
    });
  }

  beforeEach(async () => {
    vi.resetModules();
    mocks.localCheck.mockReset().mockResolvedValue({ ok: true, fieldId: "field-1", text: "Local text.", suggestions: [] });
    mocks.fetch.mockReset();
    mocks.storage = {};
    mocks.get.mockReset().mockImplementation(async (defaults: Record<string, unknown>) => ({
      ...defaults, ...mocks.storage, appOrigin: "http://localhost:3000", checksEnabled: true, checksOffSites: [],
    }));
    mocks.set.mockReset().mockImplementation(async (value: Record<string, unknown>) => { Object.assign(mocks.storage, value); });
    mocks.listener = undefined;
    mocks.create.mockReset();
    mocks.remove.mockReset().mockResolvedValue(undefined);
    mocks.openOptions.mockReset();
    mocks.setIcon.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal("fetch", mocks.fetch);
    vi.stubGlobal("chrome", {
      runtime: {
        id: "gloss-extension", lastError: undefined,
        getURL: (path: string) => `chrome-extension://gloss-extension/${path}`,
        openOptionsPage: mocks.openOptions,
        onInstalled: { addListener: vi.fn() }, onStartup: { addListener: vi.fn() },
        onMessage: { addListener: (listener: typeof mocks.listener) => { mocks.listener = listener; } },
      },
      contextMenus: { removeAll: vi.fn(), create: vi.fn(), onClicked: { addListener: vi.fn() } },
      storage: {
        local: { get: mocks.get, set: mocks.set },
        onChanged: { addListener: vi.fn() },
      },
      permissions: { contains: vi.fn().mockResolvedValue(true) },
      tabs: { create: mocks.create, remove: mocks.remove, sendMessage: vi.fn() },
      action: { setBadgeBackgroundColor: vi.fn(), setBadgeText: vi.fn(), setTitle: vi.fn(), setIcon: mocks.setIcon },
    });
    await import("../extension/background.js");
  });

  const own = { id: "gloss-extension", url: "chrome-extension://gloss-extension/panel.html" };

  it("Open Settings opens the Mac app's Providers page when the app is running", async () => {
    mocks.fetch.mockResolvedValue({ ok: true, text: async () => "gloss" } as Response);
    mocks.create.mockResolvedValue({ id: 11 });
    expect(await send({ type: "open", target: "settings" }, own)).toEqual({ ok: true });
    expect(mocks.create).toHaveBeenCalledWith({ url: "gloss://settings/providers" });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.openOptions).not.toHaveBeenCalled();
  });

  it("Open Settings starts an installed but stopped Mac app and waits for it", async () => {
    mocks.fetch.mockRejectedValueOnce(new Error("connection refused"))
      .mockResolvedValueOnce({ ok: true, text: async () => "gloss" } as Response);
    mocks.create.mockResolvedValue({ id: 12 });
    expect(await send({ type: "open", target: "settings" }, own)).toEqual({ ok: true });
    expect(mocks.create).toHaveBeenCalledWith({ url: "gloss://settings/providers" });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.remove).toHaveBeenCalledWith(12);
    expect(mocks.openOptions).not.toHaveBeenCalled();
  });

  it("Open Settings falls back to the extension settings page when the Mac app is absent", async () => {
    mocks.fetch.mockRejectedValue(new Error("connection refused"));
    mocks.create.mockResolvedValue({ id: 13 });
    expect(await send({ type: "open", target: "settings" }, own)).toEqual({ ok: true });
    expect(mocks.create).toHaveBeenCalledWith({ url: "gloss://settings/providers" });
    expect(mocks.remove).toHaveBeenCalledWith(13);
    expect(mocks.openOptions).toHaveBeenCalledTimes(1);
  });

  it("Open Settings falls back to the extension settings page when the app link cannot open", async () => {
    mocks.fetch.mockResolvedValue({ ok: true, text: async () => "gloss" } as Response);
    mocks.create.mockRejectedValueOnce(new Error("no handler"));
    expect(await send({ type: "open", target: "settings" }, own)).toEqual({ ok: true });
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(mocks.openOptions).toHaveBeenCalledTimes(1);
  });

  it("keeps a dot on the toolbar icon of one tab while a problem lasts and takes it off after", async () => {
    const page = { id: "gloss-extension", tab: { id: 7 }, url: "https://example.com/" };
    expect(await send({ type: "problem-dot", on: true }, page)).toEqual({ ok: true });
    expect(mocks.setIcon).toHaveBeenLastCalledWith({ tabId: 7, path: expect.objectContaining({ 16: "icons/icon-problem-16.png" }) });
    expect(await send({ type: "problem-dot", on: false }, page)).toEqual({ ok: true });
    expect(mocks.setIcon).toHaveBeenLastCalledWith({ tabId: 7, path: expect.objectContaining({ 16: "icons/icon-16.png" }) });
    // A message from another extension or without a tab changes nothing.
    mocks.setIcon.mockClear();
    await send({ type: "problem-dot", on: true }, { id: "other", tab: { id: 7 } });
    await send({ type: "problem-dot", on: true }, { id: "gloss-extension" });
    expect(mocks.setIcon).not.toHaveBeenCalled();
  });

  it("Set a fallback opens the Writing Fallback field while generic Settings keeps Providers", async () => {
    mocks.fetch.mockResolvedValue({ ok: true, text: async () => "gloss" } as Response);
    mocks.create.mockResolvedValue({ id: 21 });
    expect(await send({ type: "open", target: "fallback" }, own)).toEqual({ ok: true });
    expect(mocks.create).toHaveBeenCalledWith({ url: "gloss://settings/models-writing-fallback" });
  });

  it("routes a permitted local check to the packaged checker without network access", async () => {
    // No engine answers the Mac app bridge: the only fetch the background
    // may make is the loopback bridge probe, which carries no page text.
    mocks.fetch.mockRejectedValue(new Error("no bridge"));
    const reply = await send(
      { type: "local-check", fieldId: "field-1", text: "Local text." },
      { id: "gloss-extension", frameId: 0, url: "https://mail.example/editor", tab: { id: 7, url: "https://mail.example/editor" } },
    );
    expect(reply).toEqual({ ok: true, fieldId: "field-1", text: "Local text.", suggestions: [] });
    expect(mocks.localCheck).toHaveBeenCalledOnce();
    for (const call of mocks.fetch.mock.calls) {
      expect(String(call[0])).toMatch(/^http:\/\/127\.0\.0\.1:47931\//);
    }
  });

  it("limits dictionary add to a website top frame and list or remove to options", async () => {
    const page = { id: "gloss-extension", frameId: 0, url: "https://mail.example/editor", tab: { id: 7, url: "https://mail.example/editor" } };
    const options = { id: "gloss-extension", url: "chrome-extension://gloss-extension/options.html" };
    expect(await send({ type: "dictionary.add", word: "Somthing" }, page)).toMatchObject({ ok: true, words: ["somthing"] });
    expect(await send({ type: "dictionary.list" }, page)).toEqual({ ok: false, error: "invalid" });
    expect(await send({ type: "dictionary.list" }, options)).toEqual({ ok: true, words: ["somthing"] });
    expect(await send({ type: "dictionary.remove", word: "somthing" }, options)).toMatchObject({ ok: true, words: [] });
    expect(await send({ type: "dictionary.add", word: "another", }, { ...page, frameId: 2, url: "https://frame.example/editor" }))
      .toMatchObject({ ok: true, words: ["another"] });
  });

  it("blocks local checks on off sites before loading the engine", async () => {
    mocks.get.mockImplementation(async (defaults: Record<string, unknown>) => ({
      ...defaults, appOrigin: "http://localhost:3000", checksEnabled: true, checksOffSites: ["mail.example"],
    }));
    mocks.fetch.mockRejectedValue(new Error("no bridge"));
    const reply = await send(
      { type: "local-check", fieldId: "field-1", text: "Local text." },
      { id: "gloss-extension", frameId: 0, url: "https://mail.example/editor", tab: { id: 7, url: "https://mail.example/editor" } },
    );
    expect(reply).toEqual({ ok: false, error: "not_allowed" });
    expect(mocks.localCheck).not.toHaveBeenCalled();
    for (const call of mocks.fetch.mock.calls) {
      expect(String(call[0])).toMatch(/^http:\/\/127\.0\.0\.1:47931\//);
    }
  });

  it("accepts a content-page site delta only for that page host", async () => {
    const sender = { id: "gloss-extension", frameId: 0, url: "https://mail.example/editor", tab: { id: 7 } };
    expect(await send({ type: "settings.write", patch: { checksOffSite: { host: "news.example", off: true } } }, sender))
      .toEqual({ ok: false, error: "invalid" });
    expect(mocks.set).not.toHaveBeenCalled();

    expect(await send({ type: "settings.write", patch: { checksOffSite: { host: "mail.example", off: true } } }, sender))
      .toMatchObject({ ok: true, settings: { checksOffSites: ["mail.example"] } });
    expect(mocks.set).toHaveBeenCalledOnce();
  });

  it("rejects global setting changes from content pages", async () => {
    const reply = await send(
      { type: "settings.write", patch: { appOrigin: "https://attacker.example" } },
      { id: "gloss-extension", frameId: 0, url: "https://mail.example/editor", tab: { id: 7 } },
    );
    expect(reply).toEqual({ ok: false, error: "invalid" });
    expect(mocks.set).not.toHaveBeenCalled();
  });
});
