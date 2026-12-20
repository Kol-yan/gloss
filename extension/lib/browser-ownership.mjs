// Tells the Mac app that the extension owns this browser. While the browser
// switch is on, the background keeps one local WebSocket to the Mac app. The
// socket being open is the signal; the Mac app stays out of the browser then.
// Only the browser switch moves the socket: site off, pauses, the gloss editor
// and the server choice do not. Nothing about pages, fields, profiles or text
// is ever sent: the socket carries only the words "enabled" (announce and
// heartbeat) and receives "ready" after the Mac app registers it.

export const BROWSER_OWNERSHIP_URL = "ws://127.0.0.1:47931/browser-ownership";
export const BROWSER_OWNERSHIP_PROTOCOL = "gloss.browser-ownership.v1";
// Keeps the Mac app's registration fresh while the switch stays on.
export const HEARTBEAT_MS = 10_000;
// Retry delay while the Mac app is absent or drops the socket.
export const RETRY_MS = 3_000;
// A connection that is still connecting after this long is abandoned and
// retried, so a bridge that accepts TCP but stalls cannot hold the socket.
export const CONNECT_TIMEOUT_MS = 5_000;
// Back-off cap while the Mac app does not answer the presence probe: the
// probe delay doubles each miss (retryMs, 2x, 4x, ...) up to this cap, so a
// long-closed app costs one quiet fetch instead of a WebSocket error every
// few seconds on chrome://extensions.
export const PRESENCE_RETRY_MAX_MS = 30_000;

const ENABLED_MESSAGE = "enabled";

// Builds the controller the background uses. Every collaborator is passed in
// so the wiring can be exercised with fakes; production passes the browser's
// own runtime, storage and WebSocket.
//
// Each switch-on starts a session. Stopping or restarting drops the session,
// so every late callback, retry, heartbeat or platform answer from an older
// session finds that it no longer owns the socket and does nothing.
export function createBrowserOwnership({
  runtime,
  storage,
  createSocket,
  // Answers true only when the Mac app's loopback listener replies with its
  // presence body. The socket opens only after a true answer, so an absent
  // or restarting app never produces a WebSocket error. Defaults to present
  // so direct unit wiring without a probe keeps the old behavior.
  probeMacApp = async () => true,
  setTimer = (callback, ms) => setTimeout(callback, ms),
  clearTimer = (id) => clearTimeout(id),
  url = BROWSER_OWNERSHIP_URL,
  protocol = BROWSER_OWNERSHIP_PROTOCOL,
  heartbeatMs = HEARTBEAT_MS,
  retryMs = RETRY_MS,
  presenceRetryMaxMs = PRESENCE_RETRY_MAX_MS,
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
}) {
  // The live session, or null while the switch is off or this is not a Mac.
  let session = null;
  // Bumped by every switch change, so a storage read that began before a
  // newer change cannot apply its older value.
  let switchVersion = 0;
  let switchReadRetry = null;

  function owns(current, socket) {
    return session === current && current.socket === socket;
  }

  function send(socket, text) {
    try {
      socket.send(text);
    } catch {
      // Not open yet or already closed: the close handler schedules a retry.
    }
  }

  function armHeartbeat(current, socket) {
    current.heartbeat = setTimer(() => {
      current.heartbeat = null;
      if (!owns(current, socket)) return;
      send(socket, ENABLED_MESSAGE);
      armHeartbeat(current, socket);
    }, heartbeatMs);
  }

  function scheduleRetry(current) {
    if (session !== current) return;
    current.retry = setTimer(() => {
      current.retry = null;
      void connect(current);
    }, retryMs);
  }

  // Quiet path while the app is absent or restarting: probe again after a
  // delay that doubles per miss, capped. No socket is opened on a miss.
  function scheduleProbeRetry(current) {
    if (session !== current) return;
    const delay = Math.min(retryMs * 2 ** current.probeMisses, presenceRetryMaxMs);
    current.probeMisses += 1;
    current.retry = setTimer(() => {
      current.retry = null;
      void connect(current);
    }, delay);
  }

  // Drops a socket that is still connecting past the deadline, without
  // waiting for its own close event, and retries on the normal schedule.
  function abandon(current, socket) {
    current.socket = null;
    socket.onopen = null;
    socket.onclose = null;
    try {
      socket.close(1000);
    } catch {
      // Already closing or closed.
    }
    scheduleRetry(current);
  }

  // Each attempt asks the platform first. That answer decides whether this
  // browser runs the bridge at all, and the call itself keeps the MV3 worker
  // alive between retries on Mac. No other API is used for that.
  async function connect(current) {
    let platform = null;
    try {
      platform = await runtime.getPlatformInfo();
    } catch {
      platform = null;
    }
    if (session !== current) return;
    if (platform?.os !== "mac") {
      // Only Mac runs the bridge. Other systems neither open nor retry.
      session = null;
      return;
    }
    let present = false;
    try {
      present = await probeMacApp();
    } catch {
      present = false;
    }
    if (session !== current) return;
    if (!present) {
      scheduleProbeRetry(current);
      return;
    }
    current.probeMisses = 0;

    let socket;
    try {
      socket = createSocket(url, protocol);
    } catch {
      scheduleRetry(current);
      return;
    }
    current.socket = socket;
    current.connect = setTimer(() => {
      current.connect = null;
      if (!owns(current, socket) || socket.readyState === 1) return;
      abandon(current, socket);
    }, connectTimeoutMs);
    socket.onopen = () => {
      if (!owns(current, socket)) return;
      clearTimer(current.connect);
      current.connect = null;
      send(socket, ENABLED_MESSAGE);
      armHeartbeat(current, socket);
    };
    socket.onclose = () => {
      if (!owns(current, socket)) return;
      clearTimer(current.connect);
      current.connect = null;
      current.socket = null;
      clearTimer(current.heartbeat);
      current.heartbeat = null;
      scheduleRetry(current);
    };
  }

  function start() {
    if (session) return;
    const current = { socket: null, heartbeat: null, retry: null, connect: null, probeMisses: 0 };
    session = current;
    void connect(current);
  }

  function stop() {
    const current = session;
    session = null;
    if (!current) return;
    clearTimer(current.heartbeat);
    clearTimer(current.retry);
    clearTimer(current.connect);
    const socket = current.socket;
    current.socket = null;
    if (!socket) return;
    // Detach before closing so nothing from this socket can reach the
    // background again, then close at once.
    socket.onopen = null;
    socket.onclose = null;
    try {
      socket.close(1000);
    } catch {
      // Already closing or closed.
    }
  }

  function applySwitch(enabled) {
    if (enabled) start();
    else stop();
  }

  // Called from storage.onChanged. Only the browser switch reaches here; a
  // missing value means the default, which is on.
  function setSwitch(newValue) {
    switchVersion += 1;
    clearTimer(switchReadRetry);
    switchReadRetry = null;
    applySwitch(newValue !== false);
  }

  // Startup read. A switch change that arrives while the read is pending
  // wins, so the older answer is dropped.
  async function loadSwitch() {
    if (typeof runtime?.getPlatformInfo !== "function") return;
    const version = switchVersion;
    let stored;
    try {
      stored = await storage.get({ checksEnabled: true });
    } catch {
      if (version === switchVersion) {
        switchReadRetry = setTimer(() => {
          switchReadRetry = null;
          void loadSwitch();
        }, retryMs);
      }
      return;
    }
    if (version !== switchVersion) return;
    applySwitch(stored?.checksEnabled !== false);
  }

  return { loadSwitch, setSwitch };
}
