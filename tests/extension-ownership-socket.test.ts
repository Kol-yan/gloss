import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

// The background's Mac socket, driven through the real background.js wiring
// with a fake WebSocket and fake timers. No connection leaves the test.
const SOCKET_URL = "ws://127.0.0.1:47931/browser-ownership";
const SOCKET_PROTOCOL = "gloss.browser-ownership.v1";
const HEARTBEAT_MS = 10_000;
const RETRY_MS = 3_000;
const CONNECT_MS = 5_000;
const HOUR = 3_600_000;

type Changes = Record<string, { newValue?: unknown; oldValue?: unknown }>;

const mocks: {
  storage: Record<string, unknown>;
  storageListeners: Array<(changes: Changes, area: string) => void>;
  get: Mock;
  set: Mock;
  platform: Mock;
  fetch: Mock;
  runtime: Record<string, unknown>;
} = {
  storage: {},
  storageListeners: [],
  get: vi.fn(),
  set: vi.fn(),
  platform: vi.fn(),
  fetch: vi.fn(),
  runtime: {},
};

vi.mock("../extension/writing-local-checker.js", () => ({
  getHarperInitializationCount: () => 1,
  handleLocalCheck: vi.fn(),
}));

class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closeCount = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(readonly url: string, readonly protocol: string) {
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("socket is not open");
    this.sent.push(data);
  }

  close(): void {
    this.closeCount += 1;
    this.readyState = 3;
  }

  // The Mac app accepts the connection, or the connection is dropped.
  accept(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  drop(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// Advances the fake clock and lets the awaited startup and platform answers settle.
async function settle(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 3; i += 1) await Promise.resolve();
}

async function loadBackground(): Promise<void> {
  vi.resetModules();
  await import("../extension/background.js");
  await settle();
}

function storageChanged(changes: Changes, area = "local"): void {
  for (const listener of mocks.storageListeners) listener(changes, area);
}

describe("browser ownership socket wiring", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    mocks.storage = { checksEnabled: true };
    mocks.storageListeners = [];
    mocks.get = vi.fn(async (defaults: Record<string, unknown>) => ({ ...defaults, ...mocks.storage }));
    mocks.set = vi.fn(async () => undefined);
    mocks.platform = vi.fn(async () => ({ os: "mac" }));
    mocks.runtime = {
      id: "gloss-extension",
      getURL: (path: string) => `chrome-extension://gloss-extension/${path}`,
      getPlatformInfo: mocks.platform,
      openOptionsPage: vi.fn(),
      onInstalled: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onMessage: { addListener: vi.fn() },
    };
    mocks.fetch = vi.fn(async () => ({ ok: true, text: async () => "gloss" }));
    vi.stubGlobal("fetch", mocks.fetch);
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("chrome", {
      runtime: mocks.runtime,
      contextMenus: { removeAll: vi.fn(), create: vi.fn(), onClicked: { addListener: vi.fn() } },
      storage: {
        local: { get: mocks.get, set: mocks.set },
        onChanged: { addListener: (listener: (changes: Changes, area: string) => void) => { mocks.storageListeners.push(listener); } },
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

  it("keeps the Mac socket closed at startup when the browser switch is off", async () => {
    mocks.storage.checksEnabled = false;
    await loadBackground();

    expect(FakeSocket.instances).toHaveLength(0);
    expect(mocks.platform).not.toHaveBeenCalled();
  });

  it("does not report an enabled browser when the saved off switch is temporarily unreadable", async () => {
    mocks.storage.checksEnabled = false;
    mocks.get.mockRejectedValueOnce(new Error("storage is unavailable"));
    await loadBackground();
    expect(FakeSocket.instances).toHaveLength(0);

    await settle(RETRY_MS);
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it("opens one socket at startup on Mac, announces it, and repeats the announcement every 10 seconds", async () => {
    await loadBackground();

    expect(mocks.platform).toHaveBeenCalledTimes(1);
    expect(FakeSocket.instances).toHaveLength(1);
    const [socket] = FakeSocket.instances;
    expect(socket.url).toBe(SOCKET_URL);
    expect(socket.protocol).toBe(SOCKET_PROTOCOL);
    expect(socket.sent).toEqual([]);

    socket.accept();
    expect(socket.sent).toEqual(["enabled"]);
    await settle(HEARTBEAT_MS - 1);
    expect(socket.sent).toEqual(["enabled"]);
    await settle(1);
    expect(socket.sent).toEqual(["enabled", "enabled"]);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it.each([
    { label: "Windows", platform: { os: "win" } },
    { label: "Linux", platform: { os: "linux" } },
  ])("never opens the socket or retries on $label", async ({ platform }) => {
    mocks.platform.mockResolvedValue(platform);
    await loadBackground();
    await settle(60_000);

    expect(FakeSocket.instances).toHaveLength(0);
    expect(mocks.platform).toHaveBeenCalledTimes(1);
  });

  it("never opens the socket when the platform API is missing", async () => {
    delete mocks.runtime.getPlatformInfo;
    await loadBackground();
    await settle(60_000);

    expect(FakeSocket.instances).toHaveLength(0);
    expect(mocks.platform).not.toHaveBeenCalled();
  });

  it("opens no socket while the Mac app is absent, backing off between probes", async () => {
    mocks.fetch.mockRejectedValue(new Error("connection refused"));
    await loadBackground();

    expect(FakeSocket.instances).toHaveLength(0);
    await settle(RETRY_MS - 1);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    await settle(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(FakeSocket.instances).toHaveLength(0);
    // Second miss waits twice as long.
    await settle(RETRY_MS - 1);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    await settle(RETRY_MS + 1);
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it("opens the socket once a restarting app starts answering", async () => {
    mocks.fetch
      .mockRejectedValueOnce(new Error("connection refused"))
      .mockResolvedValue({ ok: true, text: async () => "gloss" });
    await loadBackground();
    expect(FakeSocket.instances).toHaveLength(0);

    await settle(RETRY_MS);
    expect(FakeSocket.instances).toHaveLength(1);
    FakeSocket.instances[0].accept();
    expect(FakeSocket.instances[0].sent).toEqual(["enabled"]);
  });

  it("cancels pending probes when the switch goes off while the app is absent", async () => {
    mocks.fetch.mockRejectedValue(new Error("connection refused"));
    await loadBackground();
    storageChanged({ checksEnabled: { newValue: false } });
    const probes = mocks.fetch.mock.calls.length;

    await settle(120_000);
    expect(mocks.fetch).toHaveBeenCalledTimes(probes);
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it("closes the socket at once when the browser switch goes off, and sends nothing more", async () => {
    await loadBackground();
    const [socket] = FakeSocket.instances;
    socket.accept();

    storageChanged({ checksEnabled: { newValue: false, oldValue: true } });

    expect(socket.closeCount).toBe(1);
    await settle(HEARTBEAT_MS * 3);
    expect(socket.sent).toEqual(["enabled"]);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it("cancels a pending retry when the switch goes off while the Mac app is absent", async () => {
    await loadBackground();
    const [first] = FakeSocket.instances;
    first.drop();
    storageChanged({ checksEnabled: { newValue: false } });
    const platformCalls = mocks.platform.mock.calls.length;

    await settle(RETRY_MS * 5);

    expect(FakeSocket.instances).toHaveLength(1);
    expect(mocks.platform).toHaveBeenCalledTimes(platformCalls);
  });

  it("opens a fresh socket when the switch goes back on", async () => {
    await loadBackground();
    FakeSocket.instances[0].accept();
    storageChanged({ checksEnabled: { newValue: false } });
    storageChanged({ checksEnabled: { newValue: true } });
    await settle();

    expect(FakeSocket.instances).toHaveLength(2);
    const fresh = FakeSocket.instances[1];
    expect(fresh.sent).toEqual([]);
    fresh.accept();
    expect(fresh.sent).toEqual(["enabled"]);
  });

  it("leaves the socket alone when a site is turned off, paused, or the server changes", async () => {
    await loadBackground();
    const [socket] = FakeSocket.instances;
    socket.accept();

    storageChanged({ checksOffSites: { newValue: ["news.example"] } });
    storageChanged({ checksPausedSites: { newValue: { "news.example": Date.now() + HOUR } } });
    storageChanged({ appOrigin: { newValue: "http://127.0.0.1:43180" } });
    await settle(HEARTBEAT_MS);

    expect(socket.closeCount).toBe(0);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(mocks.platform).toHaveBeenCalledTimes(1);
    expect(socket.sent).toEqual(["enabled", "enabled"]);
  });

  it("abandons a socket that stays connecting for 5 seconds and retries on the normal schedule", async () => {
    await loadBackground();
    const [stalled] = FakeSocket.instances;
    const lateOpen = stalled.onopen;
    // The bridge accepts the TCP connection but the handshake never finishes.
    await settle(CONNECT_MS - 1);
    expect(stalled.closeCount).toBe(0);
    await settle(1);
    expect(stalled.closeCount).toBe(1);
    expect(FakeSocket.instances).toHaveLength(1);

    await settle(RETRY_MS - 1);
    expect(FakeSocket.instances).toHaveLength(1);
    await settle(1);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(mocks.platform).toHaveBeenCalledTimes(2);

    // A late open from the abandoned socket announces nothing.
    stalled.readyState = 1;
    lateOpen?.();
    expect(stalled.sent).toEqual([]);
    expect(FakeSocket.instances[1].sent).toEqual([]);
  });

  it("keeps a socket that opens before the connect deadline", async () => {
    await loadBackground();
    const [socket] = FakeSocket.instances;
    await settle(CONNECT_MS - 1000);
    socket.accept();

    await settle(CONNECT_MS * 2);

    expect(socket.closeCount).toBe(0);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(socket.sent).toEqual(["enabled", "enabled"]);
  });

  it("reconnects about 3 seconds after the Mac app drops the socket, asking the platform API on each try", async () => {
    await loadBackground();
    const [first] = FakeSocket.instances;
    first.accept();
    first.drop();

    await settle(RETRY_MS - 1);
    expect(FakeSocket.instances).toHaveLength(1);
    await settle(1);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(mocks.platform).toHaveBeenCalledTimes(2);

    FakeSocket.instances[1].drop();
    await settle(RETRY_MS);
    expect(FakeSocket.instances).toHaveLength(3);
    expect(mocks.platform).toHaveBeenCalledTimes(3);
    // The dropped socket's heartbeat was cleared with it.
    expect(first.sent).toEqual(["enabled"]);
  });

  it("ignores late callbacks from a socket that a quick off and on has replaced", async () => {
    await loadBackground();
    const [old] = FakeSocket.instances;
    old.accept();
    // Handlers captured before the switch moved; the old socket still answers.
    const late = { onopen: old.onopen, onclose: old.onclose };
    storageChanged({ checksEnabled: { newValue: false } });
    storageChanged({ checksEnabled: { newValue: true } });
    await settle();
    const fresh = FakeSocket.instances[1];
    expect(fresh).toBeDefined();

    old.readyState = 1;
    late.onclose?.();
    late.onopen?.();
    await settle(RETRY_MS * 2);

    expect(FakeSocket.instances).toHaveLength(2);
    expect(old.sent).toEqual(["enabled"]);
    expect(fresh.sent).toEqual([]);
    expect(mocks.platform).toHaveBeenCalledTimes(2);
  });

  it("does not open a socket from a platform answer that arrives after the switch changed", async () => {
    const stale = deferred<{ os: string }>();
    const current = deferred<{ os: string }>();
    mocks.platform.mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise);
    await loadBackground();
    storageChanged({ checksEnabled: { newValue: false } });
    storageChanged({ checksEnabled: { newValue: true } });

    current.resolve({ os: "mac" });
    await settle();
    stale.resolve({ os: "mac" });
    await settle();

    expect(FakeSocket.instances).toHaveLength(1);
  });

  it("drops a startup read that finishes after a newer switch change", async () => {
    const read = deferred<Record<string, unknown>>();
    mocks.get.mockReturnValueOnce(read.promise);
    await loadBackground();
    storageChanged({ checksEnabled: { newValue: false } });
    read.resolve({ checksEnabled: true });
    await settle();

    expect(FakeSocket.instances).toHaveLength(0);
    expect(mocks.platform).not.toHaveBeenCalled();
  });
});
