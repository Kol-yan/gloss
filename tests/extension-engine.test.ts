import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApi, isLoopbackOrigin } from "../extension/lib/api.mjs";
import {
  discoverLocalEngine,
  MAC_APP_CONNECTION_URL,
  parseEngineConnection,
} from "../extension/lib/open-settings.mjs";

const TOKEN = "test-session-token-abc";
const ENGINE_ORIGIN = "http://127.0.0.1:41234";
const HOSTED_ORIGIN = "https://gloss.li";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("local engine bridge discovery", () => {
  it("asks with a POST, for which the browser adds the Origin itself", async () => {
    const fetch = vi.fn().mockResolvedValue(json({ origin: ENGINE_ORIGIN, sessionToken: TOKEN }));
    await expect(discoverLocalEngine(fetch)).resolves.toEqual({ origin: ENGINE_ORIGIN, sessionToken: TOKEN });
    expect(MAC_APP_CONNECTION_URL).toBe("http://127.0.0.1:47931/connection");
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(MAC_APP_CONNECTION_URL);
    expect(init).toMatchObject({ method: "POST", mode: "cors", credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer" });
    const headers = new Headers(init.headers);
    expect(headers.get("X-Gloss-Extension-Client")).toBe("gloss");
    expect(headers.has("Origin")).toBe(false);
  });

  it("accepts localhost as well as 127.0.0.1", () => {
    expect(parseEngineConnection({ origin: "http://localhost:8080", sessionToken: TOKEN }))
      .toEqual({ origin: "http://localhost:8080", sessionToken: TOKEN });
    expect(isLoopbackOrigin("http://localhost:8080")).toBe(true);
    expect(isLoopbackOrigin("https://gloss.li")).toBe(false);
  });

  it.each([
    ["a hosted origin", { origin: HOSTED_ORIGIN, sessionToken: TOKEN }],
    ["an origin with a path", { origin: `${ENGINE_ORIGIN}/api`, sessionToken: TOKEN }],
    ["an origin with credentials", { origin: "http://user:pass@127.0.0.1:41234", sessionToken: TOKEN }],
    ["a missing token", { origin: ENGINE_ORIGIN }],
    ["a token with spaces", { origin: ENGINE_ORIGIN, sessionToken: "two words are not a token" }],
    ["a short token", { origin: ENGINE_ORIGIN, sessionToken: "short" }],
    ["a non-object answer", "gloss"],
    ["an array answer", [ENGINE_ORIGIN, TOKEN]],
  ])("refuses %s", (_label, answer) => {
    expect(parseEngineConnection(answer)).toBeNull();
  });

  it("treats every failure as no engine", async () => {
    expect(await discoverLocalEngine(vi.fn().mockResolvedValue(json({}, 500)))).toBeNull();
    expect(await discoverLocalEngine(vi.fn().mockResolvedValue(new Response("not json", { status: 200 })))).toBeNull();
    expect(await discoverLocalEngine(vi.fn().mockRejectedValue(new Error("connection refused")))).toBeNull();
    expect(await discoverLocalEngine(vi.fn().mockResolvedValue(json({ origin: HOSTED_ORIGIN, sessionToken: TOKEN })))).toBeNull();
  });
});

describe("engine session header", () => {
  function setup(answer: Response, target: { origin?: string; sessionToken?: string }) {
    const fetch = vi.fn(async () => answer.clone());
    const api = createApi({
      fetch,
      resolveOrigin: async () => target,
      randomId: () => "11111111-1111-4111-8111-111111111111",
    });
    return { api, fetch };
  }

  const meAnswer = () => json({
    learner: { id: "learner-a", displayName: "Ana" },
    accessMode: "hosted",
    aiEnabled: true,
    quotas: { proofread: { used: 0, limit: 20 } },
  });

  it("adds X-Gloss-Session to a request to a loopback engine", async () => {
    const { api, fetch } = setup(meAnswer(), { origin: ENGINE_ORIGIN, sessionToken: TOKEN });
    await expect(api.me()).resolves.toMatchObject({ ok: true, origin: ENGINE_ORIGIN });
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).get("X-Gloss-Session")).toBe(TOKEN);
  });

  it("never sends the token to the hosted server", async () => {
    const { api, fetch } = setup(meAnswer(), { origin: HOSTED_ORIGIN, sessionToken: TOKEN });
    await api.me();
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).has("X-Gloss-Session")).toBe(false);
  });

  it("never sends the token to an explicit non-loopback custom server", async () => {
    const { api, fetch } = setup(meAnswer(), { origin: "https://gloss.example", sessionToken: TOKEN });
    await api.me();
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).has("X-Gloss-Session")).toBe(false);
  });

  it("sends no session header when the engine has no token", async () => {
    const { api, fetch } = setup(meAnswer(), { origin: ENGINE_ORIGIN });
    await api.me();
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).has("X-Gloss-Session")).toBe(false);
  });

  it("keeps the pinned origin check before dispatch", async () => {
    const fetch = vi.fn(async () => meAnswer().clone());
    const resolveOrigin = vi.fn(async (expectedOrigin?: string) => expectedOrigin === HOSTED_ORIGIN
      ? { error: "settings" }
      : { origin: ENGINE_ORIGIN, sessionToken: TOKEN });
    const api = createApi({ fetch, resolveOrigin, randomId: () => "request-1" });
    await expect(api.me({ origin: HOSTED_ORIGIN })).resolves.toEqual({ ok: false, error: "settings" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
  storage: {} as Record<string, unknown>,
  listener: undefined as undefined | ((message: unknown, sender: unknown, sendResponse: (value: unknown) => void) => boolean),
}));

vi.mock("../extension/writing-local-checker.js", () => ({
  getHarperInitializationCount: () => 1,
  handleLocalCheck: vi.fn(),
}));

describe("background engine discovery", () => {
  const sender = { id: "gloss-extension", frameId: 0, url: "https://mail.example/editor", tab: { id: 1, url: "https://mail.example/editor" } };

  async function send(message: unknown) {
    if (!mocks.listener) throw new Error("background listener is not ready");
    return new Promise((resolve) => {
      expect(mocks.listener!(message, sender, resolve)).toBe(true);
    });
  }

  function routeBridge(connection: Response | Error) {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.startsWith("http://127.0.0.1:47931/connection")) {
        if (connection instanceof Error) throw connection;
        return connection.clone();
      }
      return meAnswer();
    });
  }

  const meAnswer = () => json({
    learner: { id: "learner-a" },
    accessMode: "hosted",
    aiEnabled: true,
    quotas: { proofread: { used: 0, limit: 20 } },
  });

  beforeEach(async () => {
    vi.resetModules();
    mocks.fetch.mockReset();
    mocks.storage = {};
    mocks.get.mockReset().mockImplementation(async (defaults: Record<string, unknown>) => ({ ...defaults, ...mocks.storage }));
    mocks.set.mockReset().mockImplementation(async (value: Record<string, unknown>) => { Object.assign(mocks.storage, value); });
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
      tabs: { create: vi.fn(), remove: vi.fn(), sendMessage: vi.fn() },
      action: { setBadgeBackgroundColor: vi.fn(), setBadgeText: vi.fn(), setTitle: vi.fn() },
    });
    await import("../extension/background.js");
  });

  const meCall = () => mocks.fetch.mock.calls.find(([url]) => String(url).endsWith("/api/me"));
  const bridgeCalls = () => mocks.fetch.mock.calls.filter(([url]) => String(url).startsWith("http://127.0.0.1:47931/"));

  it("finds the app engine for the default hosted setting and sends its token", async () => {
    routeBridge(json({ origin: ENGINE_ORIGIN, sessionToken: TOKEN }));
    mocks.storage.appOrigin = HOSTED_ORIGIN;

    await expect(send({ type: "status" })).resolves.toMatchObject({ ok: true, origin: ENGINE_ORIGIN });
    expect(bridgeCalls()).toHaveLength(1);
    const [url, init] = meCall() as [string, RequestInit];
    expect(url).toBe(`${ENGINE_ORIGIN}/api/me`);
    expect(new Headers(init.headers).get("X-Gloss-Session")).toBe(TOKEN);
  });

  it("uses the engine address when a loopback server was configured", async () => {
    routeBridge(json({ origin: ENGINE_ORIGIN, sessionToken: TOKEN }));
    mocks.storage.appOrigin = "http://localhost:3000";

    await expect(send({ type: "status" })).resolves.toMatchObject({ ok: true, origin: ENGINE_ORIGIN });
    const [url] = meCall() as [string];
    expect(url).toBe(`${ENGINE_ORIGIN}/api/me`);
  });

  it("falls back to the configured origin when the bridge refuses or is malformed", async () => {
    routeBridge(json({ origin: "https://elsewhere.example", sessionToken: TOKEN }));
    mocks.storage.appOrigin = HOSTED_ORIGIN;

    await expect(send({ type: "status" })).resolves.toMatchObject({ ok: true, origin: HOSTED_ORIGIN });
    const [url, init] = meCall() as [string, RequestInit];
    expect(url).toBe(`${HOSTED_ORIGIN}/api/me`);
    expect(new Headers(init.headers).has("X-Gloss-Session")).toBe(false);
  });

  it("falls back to the configured origin when the app is not running", async () => {
    routeBridge(new Error("connection refused"));
    mocks.storage.appOrigin = HOSTED_ORIGIN;

    await expect(send({ type: "status" })).resolves.toMatchObject({ ok: true, origin: HOSTED_ORIGIN });
    expect(bridgeCalls()).toHaveLength(1);
    const [, init] = meCall() as [string, RequestInit];
    expect(new Headers(init.headers).has("X-Gloss-Session")).toBe(false);
  });

  it("leaves an explicit non-loopback custom server alone", async () => {
    routeBridge(json({ origin: ENGINE_ORIGIN, sessionToken: TOKEN }));
    mocks.storage.appOrigin = "https://gloss.example";

    await expect(send({ type: "status" })).resolves.toMatchObject({ ok: true, origin: "https://gloss.example" });
    expect(bridgeCalls()).toHaveLength(0);
    const [url, init] = meCall() as [string, RequestInit];
    expect(url).toBe("https://gloss.example/api/me");
    expect(new Headers(init.headers).has("X-Gloss-Session")).toBe(false);
  });

  it("keeps an operation on its pinned engine origin and rejects another server", async () => {
    routeBridge(json({ origin: ENGINE_ORIGIN, sessionToken: TOKEN }));
    mocks.storage.appOrigin = HOSTED_ORIGIN;
    await send({ type: "status" });

    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.startsWith("http://127.0.0.1:47931/connection")) return json({ origin: ENGINE_ORIGIN, sessionToken: TOKEN });
      if (url.endsWith("/api/me")) return meAnswer();
      return json({ expressions: [] });
    });

    await expect(send({
      type: "words",
      expectedIdentity: { learnerId: "learner-a", origin: ENGINE_ORIGIN },
    })).resolves.toMatchObject({ ok: true });
    expect(mocks.fetch.mock.calls.some(([url]) => String(url).endsWith("/api/expressions"))).toBe(true);

    const before = mocks.fetch.mock.calls.length;
    await expect(send({
      type: "words",
      expectedIdentity: { learnerId: "learner-a", origin: HOSTED_ORIGIN },
    })).resolves.toMatchObject({ ok: false, error: "settings" });
    expect(mocks.fetch.mock.calls.length).toBe(before);
  });
});
