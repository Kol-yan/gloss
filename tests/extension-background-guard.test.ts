import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  localCheck: vi.fn(),
  fetch: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
  listener: undefined as undefined | ((message: unknown, sender: unknown, sendResponse: (value: unknown) => void) => boolean),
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
    mocks.get.mockReset().mockImplementation(async (defaults: Record<string, unknown>) => ({
      ...defaults, appOrigin: "http://localhost:3000", checksEnabled: true, checksOffSites: [],
    }));
    mocks.set.mockReset().mockResolvedValue(undefined);
    mocks.listener = undefined;
    vi.stubGlobal("fetch", mocks.fetch);
    vi.stubGlobal("chrome", {
      runtime: {
        id: "gloss-extension", lastError: undefined,
        getURL: (path: string) => `chrome-extension://gloss-extension/${path}`,
        openOptionsPage: vi.fn(),
        onInstalled: { addListener: vi.fn() }, onStartup: { addListener: vi.fn() },
        onMessage: { addListener: (listener: typeof mocks.listener) => { mocks.listener = listener; } },
      },
      contextMenus: { removeAll: vi.fn(), create: vi.fn(), onClicked: { addListener: vi.fn() } },
      storage: {
        local: { get: mocks.get, set: mocks.set },
        onChanged: { addListener: vi.fn() },
      },
      permissions: { contains: vi.fn().mockResolvedValue(true) },
      tabs: { create: vi.fn(), sendMessage: vi.fn() },
      action: { setBadgeBackgroundColor: vi.fn(), setBadgeText: vi.fn(), setTitle: vi.fn() },
    });
    await import("../extension/background.js");
  });

  it("routes a permitted local check to the packaged checker without network access", async () => {
    const reply = await send(
      { type: "local-check", fieldId: "field-1", text: "Local text." },
      { id: "gloss-extension", frameId: 0, url: "https://mail.example/editor", tab: { id: 7, url: "https://mail.example/editor" } },
    );
    expect(reply).toEqual({ ok: true, fieldId: "field-1", text: "Local text.", suggestions: [] });
    expect(mocks.localCheck).toHaveBeenCalledOnce();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("blocks local checks on off sites before loading the engine", async () => {
    mocks.get.mockImplementation(async (defaults: Record<string, unknown>) => ({
      ...defaults, appOrigin: "http://localhost:3000", checksEnabled: true, checksOffSites: ["mail.example"],
    }));
    const reply = await send(
      { type: "local-check", fieldId: "field-1", text: "Local text." },
      { id: "gloss-extension", frameId: 0, url: "https://mail.example/editor", tab: { id: 7, url: "https://mail.example/editor" } },
    );
    expect(reply).toEqual({ ok: false, error: "not_allowed" });
    expect(mocks.localCheck).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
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
