import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  ENGINE_WAIT_MS, HEARTBEAT_MS, HOST_NAME, IDLE_MS, LINK_VERSION, parseEngineConnection, RETRY_MAX_MS, RETRY_MS,
} from "../extension/lib/native-link.mjs";

// The background's link to the Mac app, driven through the real background.js
// with a fake native port and fake timers. Nothing leaves the test.
const ENGINE = { origin: "http://127.0.0.1:41234", sessionToken: "test-session-token-abc" };
const PAGE = { id: "gloss-extension", frameId: 0, url: "https://mail.example/editor", tab: { id: 1, url: "https://mail.example/editor" } };
const HOSTED = "https://gloss.li";

type Changes = Record<string, { newValue?: unknown }>;
type Message = Record<string, unknown>;

class FakePort {
  static opened: FakePort[] = [];
  sent: Message[] = [];
  closed = false;
  private hear: (message: Message) => void = () => undefined;
  private end: () => void = () => undefined;
  onMessage = { addListener: (listener: (message: Message) => void) => { this.hear = listener; } };
  onDisconnect = { addListener: (listener: () => void) => { this.end = listener; } };

  constructor(readonly host: string) { FakePort.opened.push(this); }

  postMessage(message: Message): void {
    if (this.closed) throw new Error("the port is closed");
    this.sent.push(message);
  }

  disconnect(): void { this.closed = true; }

  // The helper or the app says something, or the helper is gone.
  say(message: Message): void { this.hear(message); }
  drop(): void { this.closed = true; this.end(); }

  /** The app runs and answers the extension's first question. */
  appRuns(engine: Message = ENGINE): void {
    this.say({ type: "app", running: true });
    this.say({ type: "engine", ready: true, ...engine });
  }

  count(type: string): number { return this.sent.filter((message) => message.type === type).length; }
}

const mocks: {
  storage: Message;
  changed: Array<(changes: Changes, area: string) => void>;
  message?: (message: unknown, sender: unknown, respond: (value: unknown) => void) => boolean;
  get: Mock; platform: Mock; connect: Mock; fetch: Mock; localCheck: Mock;
} = { storage: {}, changed: [], get: vi.fn(), platform: vi.fn(), connect: vi.fn(), fetch: vi.fn(), localCheck: vi.fn() };

vi.mock("../extension/writing-local-checker.js", () => ({
  getHarperInitializationCount: () => 1,
  handleLocalCheck: (...args: unknown[]) => mocks.localCheck(...args),
}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const latest = () => FakePort.opened.at(-1)!;

async function settle(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let turn = 0; turn < 5; turn += 1) await vi.advanceTimersByTimeAsync(0);
}

/** Without the app the extension has nobody to ask and leaves gloss.li alone. */
function expectNothingSent(answer: unknown): void {
  expect(answer).toMatchObject({ ok: false });
  expect(mocks.fetch.mock.calls.filter(([url]) => String(url).startsWith(HOSTED))).toEqual([]);
}

async function loadBackground(): Promise<void> {
  vi.resetModules();
  await import("../extension/background.js");
  await settle();
}

function change(changes: Changes): void {
  for (const listener of mocks.changed) listener(changes, "local");
}

/** One message to the background, with a peek at whether it has answered. */
function send(message: Message, sender: unknown = PAGE) {
  const pending: { answer?: unknown } = {};
  mocks.message!(message, sender, (value) => { pending.answer = value; });
  return pending;
}

/** What answers on the app's port when the helper cannot start. */
function port47931(app: "none" | "old" | "current"): void {
  mocks.fetch.mockImplementation(async (url: string) => {
    if (url.endsWith("/api/me")) return json({ learner: { id: "learner-a" }, aiEnabled: true });
    if (!url.startsWith("http://127.0.0.1:47931/")) return json({});
    if (app === "none") throw new Error("connection refused");
    if (url === "http://127.0.0.1:47931/") return new Response("gloss");
    return new Response("", { status: app === "old" ? 404 : 200 });
  });
}

const requested = (path: string) => mocks.fetch.mock.calls.filter(([url]) => String(url).endsWith(path));
const asked47931 = () => mocks.fetch.mock.calls.filter(([url]) => String(url).startsWith("http://127.0.0.1:47931/"));

beforeEach(() => {
  vi.useFakeTimers();
  FakePort.opened = [];
  mocks.storage = { checksEnabled: true, appOrigin: HOSTED };
  mocks.changed = [];
  mocks.get = vi.fn(async (defaults: Message) => ({ ...defaults, ...mocks.storage }));
  mocks.platform = vi.fn(async () => ({ os: "mac" }));
  mocks.connect = vi.fn((host: string) => new FakePort(host));
  mocks.localCheck = vi.fn(async () => ({ ok: true, suggestions: [] }));
  mocks.fetch = vi.fn();
  port47931("none");
  vi.stubGlobal("fetch", mocks.fetch);
  vi.stubGlobal("chrome", {
    runtime: {
      id: "gloss-extension",
      getURL: (path: string) => `chrome-extension://gloss-extension/${path}`,
      getPlatformInfo: mocks.platform,
      connectNative: mocks.connect,
      openOptionsPage: vi.fn(),
      onInstalled: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onMessage: { addListener: (listener: typeof mocks.message) => { mocks.message = listener; } },
    },
    contextMenus: { removeAll: vi.fn(), create: vi.fn(), onClicked: { addListener: vi.fn() } },
    storage: {
      local: { get: mocks.get, set: vi.fn(async () => undefined) },
      onChanged: { addListener: (listener: (typeof mocks.changed)[number]) => { mocks.changed.push(listener); } },
    },
    permissions: { contains: vi.fn().mockResolvedValue(true) },
    tabs: { create: vi.fn(), remove: vi.fn(), sendMessage: vi.fn() },
    action: { setBadgeBackgroundColor: vi.fn(), setBadgeText: vi.fn(), setTitle: vi.fn() },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("which engine the link may name", () => {
  it.each([
    ["a hosted origin", { ...ENGINE, origin: HOSTED }],
    ["an origin with a path", { ...ENGINE, origin: `${ENGINE.origin}/api` }],
    ["an origin with credentials", { ...ENGINE, origin: "http://user:pass@127.0.0.1:41234" }],
    ["a missing token", { origin: ENGINE.origin }],
    ["a token with spaces", { ...ENGINE, sessionToken: "two words are not a token" }],
    ["a short token", { ...ENGINE, sessionToken: "short" }],
    ["a non-object answer", "gloss"],
    ["an array answer", [ENGINE.origin, ENGINE.sessionToken]],
  ])("refuses %s", (_label, answer) => {
    expect(parseEngineConnection(answer)).toBeNull();
  });

  it("accepts an engine on this computer", () => {
    expect(parseEngineConnection({ ...ENGINE, type: "engine" })).toEqual(ENGINE);
    expect(parseEngineConnection({ ...ENGINE, origin: "http://localhost:8080" })?.origin).toBe("http://localhost:8080");
  });
});

describe("the engine for one operation", () => {
  it("comes over the link, and the port of the app is not asked", async () => {
    await loadBackground();
    expect(mocks.connect).toHaveBeenCalledExactlyOnceWith("li.gloss.desktop");
    latest().appRuns();
    const status = send({ type: "status" });
    await settle();
    latest().say({ type: "engine", ready: true, ...ENGINE });
    await settle();
    expect(status.answer).toMatchObject({ ok: true, origin: ENGINE.origin });
    const [, init] = requested("/api/me")[0] as [string, RequestInit];
    expect(new Headers(init.headers).get("X-Gloss-Session")).toBe(ENGINE.sessionToken);
    expect(asked47931()).toEqual([]);
  });

  it("is nobody at once when the app is closed: nothing goes to gloss.li", async () => {
    await loadBackground();
    latest().say({ type: "app", running: false });
    const status = send({ type: "status" });
    await settle();
    expectNothingSent(status.answer);
  });

  it("changes as soon as the app starts or quits", async () => {
    await loadBackground();
    for (const running of [false, true, false]) {
      latest().say({ type: "app", running });
      const status = send({ type: "status" });
      await settle();
      if (running) latest().say({ type: "engine", ready: true, ...ENGINE });
      await settle();
      if (running) expect(status.answer).toMatchObject({ ok: true, origin: ENGINE.origin });
      else expect(status.answer).toMatchObject({ ok: false });
    }
    expect(FakePort.opened).toHaveLength(1);
  });

  it("is not waited for longer than a moment, and an app that hangs keeps its last address", async () => {
    await loadBackground();
    const first = send({ type: "status" });
    await settle(ENGINE_WAIT_MS);
    expectNothingSent(first.answer);
    latest().appRuns();
    await settle(6_000);
    const second = send({ type: "status" });
    await settle(ENGINE_WAIT_MS);
    expect(second.answer).toMatchObject({ ok: true, origin: ENGINE.origin });
  });

  it("says that the app is closed instead of asking for a sign-in elsewhere", async () => {
    mocks.fetch.mockImplementation(async () => new Response(JSON.stringify({ error: { code: "unauthorized" } }), { status: 401 }));
    await loadBackground();
    latest().say({ type: "app", running: false });
    const status = send({ type: "status" });
    await settle();
    expect(status.answer).toMatchObject({ ok: false, error: "app_closed" });
  });

  it("says that a word was not saved while the app is closed or still starting", async () => {
    mocks.fetch.mockImplementation(async () => new Response(JSON.stringify({ error: { code: "unauthorized" } }), { status: 401 }));
    await loadBackground();
    const chromeApi = (globalThis as unknown as { chrome: { contextMenus: { onClicked: { addListener: ReturnType<typeof vi.fn> } }; tabs: { sendMessage: ReturnType<typeof vi.fn> } } }).chrome;
    const clicked = chromeApi.contextMenus.onClicked.addListener.mock.calls[0][0] as (info: unknown, tab: unknown) => void;
    for (const running of [false, true]) {
      chromeApi.tabs.sendMessage.mockClear();
      latest().say({ type: "app", running });
      clicked({ menuItemId: "gloss-add-word", selectionText: "word" }, { id: 7, url: "https://mail.example/" });
      await settle(ENGINE_WAIT_MS);
      expect(chromeApi.tabs.sendMessage.mock.calls.at(-1)?.[1]).toEqual({
        type: "toast", toast: { tone: "error", text: "The word was not saved. Open gloss for Mac, then add it again." },
      });
    }
  });

  it("never replaces a server of one's own", async () => {
    mocks.storage.appOrigin = "https://gloss.example";
    await loadBackground();
    latest().appRuns();
    const status = send({ type: "status" });
    await settle();
    expect(status.answer).toMatchObject({ ok: true, origin: "https://gloss.example" });
    const [, init] = requested("/api/me")[0] as [string, RequestInit];
    expect(new Headers(init.headers).has("X-Gloss-Session")).toBe(false);
  });

  it("also replaces a saved server on this computer, and an operation stays with its engine", async () => {
    mocks.storage.appOrigin = "http://localhost:3000";
    await loadBackground();
    latest().appRuns();
    const words = send({ type: "words", expectedIdentity: { learnerId: "learner-a", origin: ENGINE.origin } });
    await settle();
    latest().say({ type: "engine", ready: true, ...ENGINE });
    await settle();
    expect(words.answer).toMatchObject({ ok: true });
    expect(requested("/api/expressions")[0][0]).toBe(`${ENGINE.origin}/api/expressions`);
    const calls = mocks.fetch.mock.calls.length;
    const elsewhere = send({ type: "words", expectedIdentity: { learnerId: "learner-a", origin: HOSTED } });
    await settle();
    expect(elsewhere.answer).toMatchObject({ ok: false, error: "settings" });
    expect(mocks.fetch.mock.calls).toHaveLength(calls);
  });

  it("is not needed for a check on this device", async () => {
    await loadBackground();
    // The app says nothing at all, and the check does not wait for it.
    const check = send({ type: "local-check", fieldId: "field-1", text: "Local text." });
    await settle();
    expect(check.answer).toMatchObject({ ok: true });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe("when the app and the extension do not fit", () => {
  it.each([
    ["an app from before the link", "old", "update_app"],
    ["an app that cannot reach this browser", "current", "mac_unlinked"],
  ] as const)("%s is named, and no text goes to another server", async (_label, app, error) => {
    port47931(app);
    await loadBackground();
    latest().drop();
    await settle();
    const status = send({ type: "status" });
    await settle();
    expect(status.answer).toMatchObject({ ok: false, error });
    expect(requested("/api/me")).toEqual([]);
    const check = send({ type: "local-check", fieldId: "field-1", text: "Local text." });
    await settle();
    expect(check.answer).toMatchObject({ ok: true });
  });

  it.each([["app", "update_app"], ["extension", "update_extension"]])("the app says the %s is too old", async (side, error) => {
    await loadBackground();
    latest().appRuns();
    latest().say({ type: "update", side });
    const status = send({ type: "status" });
    await settle();
    expect(status.answer).toMatchObject({ ok: false, error });
  });

  it("a missing app is simply closed", async () => {
    await loadBackground();
    latest().drop();
    const status = send({ type: "status" });
    await settle();
    expectNothingSent(status.answer);
  });
});

describe("whose text fields these are", () => {
  it("is told to the app at once and then every 10 seconds", async () => {
    await loadBackground();
    expect(latest().sent).toEqual([]);
    latest().appRuns();
    expect(latest().sent).toEqual([{ type: "extension", link: LINK_VERSION }, { type: "own", on: true }, { type: "engine" }]);
    await settle(HEARTBEAT_MS - 1);
    expect(latest().count("own")).toBe(1);
    await settle(1);
    expect(latest().count("own")).toBe(2);
  });

  it("changes at once with the browser switch, and an unused link closes", async () => {
    await loadBackground();
    latest().appRuns();
    change({ checksEnabled: { newValue: false } });
    expect(latest().sent.at(-1)).toEqual({ type: "own", on: false });
    const told = latest().sent.length;
    await settle(IDLE_MS - 1);
    expect(latest().closed).toBe(false);
    await settle(1);
    expect(latest().closed).toBe(true);
    expect(latest().sent).toHaveLength(told);
    await settle(HEARTBEAT_MS * 6);
    expect(FakePort.opened).toHaveLength(1);

    change({ checksEnabled: { newValue: true } });
    await settle();
    expect(FakePort.opened).toHaveLength(2);
    latest().appRuns();
    expect(latest().count("own")).toBe(1);
  });

  it("does not depend on a site, a pause or the server address", async () => {
    await loadBackground();
    latest().appRuns();
    change({ checksOffSites: { newValue: ["news.example"] } });
    change({ checksPausedSites: { newValue: { "news.example": 1 } } });
    change({ appOrigin: { newValue: "http://127.0.0.1:43180" } });
    await settle(HEARTBEAT_MS);
    expect(FakePort.opened).toHaveLength(1);
    expect(latest().sent.filter((message) => message.type === "own")).toEqual([{ type: "own", on: true }, { type: "own", on: true }]);
  });

  it("with the switch off the link opens only when something needs it", async () => {
    mocks.storage.checksEnabled = false;
    await loadBackground();
    await settle(60_000);
    expect(FakePort.opened).toHaveLength(0);
    send({ type: "status" });
    await settle();
    latest().appRuns();
    expect(latest().count("own")).toBe(0);
    await settle(IDLE_MS);
    expect(latest().closed).toBe(true);
  });

  it("is not claimed while the saved switch cannot be read, or from an answer older than a change", async () => {
    mocks.storage.checksEnabled = false;
    mocks.get.mockRejectedValueOnce(new Error("storage is unavailable"));
    await loadBackground();
    await settle(RETRY_MS);
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(FakePort.opened).toHaveLength(0);

    let answer: (value: Message) => void = () => undefined;
    mocks.changed = [];
    mocks.get.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    await loadBackground();
    change({ checksEnabled: { newValue: false } });
    answer({ checksEnabled: true });
    await settle();
    expect(FakePort.opened).toHaveLength(0);
  });
});

describe("connecting again", () => {
  it("waits longer each time while the app is not installed, and starts over after success", async () => {
    await loadBackground();
    for (const wait of [RETRY_MS, RETRY_MS * 2, RETRY_MS * 4, RETRY_MS * 8, RETRY_MAX_MS, RETRY_MAX_MS]) {
      const opened = FakePort.opened.length;
      latest().drop();
      await settle(Math.min(wait, RETRY_MAX_MS) - 1);
      expect(FakePort.opened).toHaveLength(opened);
      await settle(1);
      expect(FakePort.opened).toHaveLength(opened + 1);
    }
    latest().appRuns();
    const opened = FakePort.opened.length;
    latest().drop();
    await settle(RETRY_MS);
    expect(FakePort.opened).toHaveLength(opened + 1);
  });

  it("leaves the old heartbeat behind and stops with the switch", async () => {
    await loadBackground();
    const [old] = FakePort.opened;
    old.appRuns();
    old.drop();
    await settle(HEARTBEAT_MS);
    expect(old.count("own")).toBe(1);
    latest().drop();
    change({ checksEnabled: { newValue: false } });
    const opened = FakePort.opened.length;
    await settle(RETRY_MAX_MS * 3);
    expect(FakePort.opened).toHaveLength(opened);
  });

  it.each(["win", "linux"])("never happens on %s", async (os) => {
    mocks.platform.mockResolvedValue({ os });
    await loadBackground();
    const status = send({ type: "status" });
    await settle(60_000);
    expectNothingSent(status.answer);
    expect(FakePort.opened).toHaveLength(0);
    expect(asked47931()).toEqual([]);
    expect(status.answer).toMatchObject({ error: "signed_out", macOnly: true });
    const popup = send({ type: "status" }, { id: "gloss-extension", url: "chrome-extension://gloss-extension/popup.html" });
    await settle();
    expect(popup.answer).toMatchObject({ error: "mac_only" });
  });

  it("a browser that refuses the call leaves the extension usable", async () => {
    mocks.connect.mockImplementation(() => { throw new Error("not allowed"); });
    await loadBackground();
    const status = send({ type: "status" });
    await settle();
    expectNothingSent(status.answer);
  });
});

describe("the names shared with the Mac app", () => {
  const rust = (file: string) => readFileSync(`desktop/src-tauri/src/browser_link/${file}.rs`, "utf8");

  it("are the same on both sides", () => {
    expect(rust("hosts")).toContain(`HOST_NAME: &str = "${HOST_NAME}"`);
    expect(rust("wire")).toContain(`LINK_VERSION: u64 = ${LINK_VERSION};`);
    const manifest = JSON.parse(readFileSync("extension/manifest.json", "utf8"));
    expect(manifest.permissions).toContain("nativeMessaging");
    expect(rust("hosts")).toContain(`FIREFOX_ID: &str = "${manifest.browser_specific_settings.gecko.id}"`);
  });

  it("the app stays the bundle's main program beside its helper", () => {
    expect(readFileSync("desktop/src-tauri/Cargo.toml", "utf8")).toMatch(/^default-run = "gloss-desktop"$/mu);
  });

  it("no page address, field or text is part of any message to the app", () => {
    const code = readFileSync("extension/lib/native-link.mjs", "utf8");
    expect([...code.matchAll(/post\((\{[^}]*\})\)/gu)].map(([, message]) => message).sort()).toEqual([
      "{ type: \"engine\" }", "{ type: \"engine\" }",
      "{ type: \"extension\", link: LINK_VERSION }",
      "{ type: \"own\", on: false }", "{ type: \"own\", on: true }",
    ]);
  });
});
