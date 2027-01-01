// The link to gloss for Mac. The browser starts the app's small helper (native
// messaging) for this extension only: it checks the extension's ID against the
// file the app installed, so no web page and no other extension can use it.
//
// Over the link the extension asks where the app's engine is, and says that it
// looks after the text fields of this browser, so the app stays out of them.
// That is all: nothing about pages, fields or text is sent here. The engine's
// address and session stay in this worker's memory.

import { parseAppOrigin } from "../capture.mjs";
import { isLoopbackOrigin } from "./api.mjs";

// The names are shared with desktop/src-tauri/src/browser_link/.
export const HOST_NAME = "li.gloss.desktop";
export const LINK_VERSION = 1;
// Keeps "this browser is looked after" fresh in the app.
export const HEARTBEAT_MS = 10_000;
// First wait before connecting again. It doubles up to the maximum while the
// app is not installed.
export const RETRY_MS = 3_000;
export const RETRY_MAX_MS = 30_000;
// How long an operation waits for the app. A closed app answers at once.
export const ENGINE_WAIT_MS = 2_500;
// With the browser switch off the link closes when nothing used it this long.
export const IDLE_MS = 20_000;

// A session token is opaque; it only has to be a printable, bounded header
// value. Anything longer or with spaces could not be a real one.
const SESSION_TOKEN = /^[\x21-\x7e]{16,512}$/;

// Only an engine on this computer is accepted.
export function parseEngineConnection(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const origin = parseAppOrigin(value.origin);
  if (!origin || !isLoopbackOrigin(origin)) return null;
  const sessionToken = value.sessionToken;
  if (typeof sessionToken !== "string" || !SESSION_TOKEN.test(sessionToken)) return null;
  return { origin, sessionToken };
}

// `appWithoutLink` answers what runs when the helper could not be started:
// "current" (an app that knows the link), "old" (one from before it) or null.
// `onChange` runs when the app starts, quits or can no longer be used.
export function createNativeLink({
  runtime,
  storage,
  appWithoutLink = async () => null,
  onChange = () => undefined,
  setTimer = (callback, ms) => setTimeout(callback, ms),
  clearTimer = (id) => clearTimeout(id),
}) {
  let port = null;
  // null until the helper says whether the app runs.
  let running = null;
  let engine = null;
  // "update_app", "update_extension", "mac_unlinked" or null.
  let problem = null;
  let connecting = null;
  let failures = 0;
  // While this is set the last failure is fresh and nothing connects again.
  let retry = null;
  let heartbeat = null;
  let idle = null;
  let switchOn = false;
  // Counts switch changes, so a slow storage read cannot undo a newer one.
  let switchVersion = 0;
  let waiting = [];

  function post(message) {
    try {
      port?.postMessage(message);
    } catch {
      // Already closed: the disconnect handler connects again.
    }
  }

  // Everything an operation may wait for is known now.
  function settle() {
    const done = waiting;
    waiting = [];
    for (const resolve of done) resolve();
  }

  function setState(next) {
    // The first answer after opening is no change: nothing was decided before it.
    const changed = running !== null && (next.running !== running || next.problem !== problem);
    running = next.running;
    problem = next.problem;
    if (running !== true) engine = null;
    if (changed) onChange({ running: running === true, problem });
  }

  function beat() {
    clearTimer(heartbeat);
    heartbeat = null;
    if (!switchOn || !port || running !== true) return;
    post({ type: "own", on: true });
    heartbeat = setTimer(beat, HEARTBEAT_MS);
  }

  function restIfUnused() {
    clearTimer(idle);
    idle = null;
    if (switchOn || !port) return;
    idle = setTimer(() => {
      idle = null;
      if (!switchOn) close();
    }, IDLE_MS);
  }

  function close() {
    const old = port;
    port = null;
    clearTimer(heartbeat);
    clearTimer(idle);
    heartbeat = idle = null;
    running = null;
    engine = null;
    settle();
    try {
      old?.disconnect();
    } catch {
      // Already closed.
    }
  }

  function connectLater() {
    clearTimer(retry);
    retry = setTimer(() => {
      retry = null;
      if (switchOn) void connect();
    }, Math.min(RETRY_MS * 2 ** failures, RETRY_MAX_MS));
    failures += 1;
  }

  function receive(message) {
    failures = 0;
    if (message?.type === "app") {
      if (message.running !== true) {
        setState({ running: false, problem: null });
        beat();
        settle();
        return;
      }
      setState({ running: true, problem: null });
      post({ type: "extension", link: LINK_VERSION });
      beat();
      post({ type: "engine" });
    } else if (message?.type === "engine") {
      engine = message.ready === true ? parseEngineConnection(message) : null;
      settle();
    } else if (message?.type === "update") {
      setState({ running, problem: message.side === "extension" ? "update_extension" : "update_app" });
      settle();
    }
  }

  async function open() {
    let platform = null;
    try {
      // Asking also keeps the worker awake between two attempts.
      platform = await runtime.getPlatformInfo();
    } catch {
      platform = null;
    }
    // gloss for Mac is the only app there is.
    if (platform?.os !== "mac" || typeof runtime.connectNative !== "function") return;
    let opened;
    try {
      opened = runtime.connectNative(HOST_NAME);
    } catch {
      connectLater();
      setState({ running: false, problem: null });
      return;
    }
    port = opened;
    let heard = false;
    opened.onMessage.addListener((message) => {
      if (port !== opened) return;
      heard = true;
      receive(message);
    });
    opened.onDisconnect.addListener(() => {
      // Chrome reports an unread reason as an error of this extension.
      void runtime.lastError;
      if (port !== opened) return;
      port = null;
      clearTimer(heartbeat);
      clearTimer(idle);
      heartbeat = idle = null;
      connectLater();
      if (heard) {
        // The app was moved, replaced or removed.
        setState({ running: false, problem: null });
        settle();
        return;
      }
      void explainFailure();
    });
    restIfUnused();
  }

  // The helper did not start: the app is not installed, is older than the
  // link, or cannot connect to this browser.
  async function explainFailure() {
    let app = null;
    try {
      app = await appWithoutLink();
    } catch {
      app = null;
    }
    if (!port) {
      setState({ running: false, problem: app === "old" ? "update_app" : app === "current" ? "mac_unlinked" : null });
    }
    settle();
  }

  function connect() {
    if (port || retry) return Promise.resolve();
    connecting ??= open().finally(() => { connecting = null; });
    return connecting;
  }

  // What is known now, without waiting for the app.
  function known() {
    return { origin: engine?.origin ?? null, sessionToken: engine?.sessionToken ?? null, problem };
  }

  // The engine for one operation.
  async function current() {
    if (retry && !port) {
      // A failure is being explained, or was a moment ago.
      if (running !== null) return known();
    } else {
      await connect();
      if (!port && !retry) return known();
      restIfUnused();
      if (port && running === false) return known();
      if (port && problem) return known();
      if (port && running === true) post({ type: "engine" });
    }
    await new Promise((resolve) => {
      const timer = setTimer(resolve, ENGINE_WAIT_MS);
      waiting.push(() => {
        clearTimer(timer);
        resolve();
      });
    });
    return known();
  }

  function applySwitch(enabled) {
    if (enabled === switchOn) return;
    switchOn = enabled;
    if (enabled) {
      clearTimer(idle);
      idle = null;
      if (port) beat();
      else void connect();
      return;
    }
    clearTimer(heartbeat);
    heartbeat = null;
    if (running === true) post({ type: "own", on: false });
    restIfUnused();
  }

  return {
    current,
    known,
    // The app is installed here but has no engine to answer: it is closed or
    // still starting.
    waitingForApp: () => Boolean(port) && !engine && !problem,
    // The app runs again and its engine is about to answer.
    starting: () => Boolean(port) && running === true && !engine && !problem,
    // From storage.onChanged; a missing value is an unanswered question, off.
    setSwitch(value) {
      switchVersion += 1;
      applySwitch(value === true);
    },
    async loadSwitch() {
      if (typeof runtime?.getPlatformInfo !== "function") return;
      const version = switchVersion;
      let stored;
      try {
        stored = await storage.get({ checksEnabled: false });
      } catch {
        // Unknown is not "on": ask again.
        setTimer(() => { if (version === switchVersion) void this.loadSwitch(); }, RETRY_MS);
        return;
      }
      if (version === switchVersion) applySwitch(stored?.checksEnabled === true);
    },
  };
}
