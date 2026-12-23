// Where "Open Settings" in the AI tab leads. The extension tries the Mac app
// link even when its process is stopped, then checks the local listener before
// falling back to its own settings page. No install flag is stored.
import { isLoopbackOrigin } from "./api.mjs";
import { parseAppOrigin } from "../capture.mjs";

export const MAC_APP_PROVIDERS_URL = "gloss://settings/providers";
// The "Set a fallback" pause action lands on the task's Fallback field, not on
// Providers. The extension only pauses writing checks, so it always targets
// the Writing tab; other tasks keep their own surfaces.
export const MAC_APP_WRITING_FALLBACK_URL = "gloss://settings/models-writing-fallback";
export const MAC_APP_PRESENCE_URL = "http://127.0.0.1:47931/";
// The app's engine bridge. It answers this extension in a browser, and nothing
// else on the Mac, with the address of the engine it started and a session
// token. The token is kept in memory only and is never written to storage.
export const MAC_APP_CONNECTION_URL = "http://127.0.0.1:47931/connection";
// Public page behind the "Get it" link shown when the Mac app is missing.
// The repository has no dedicated Mac download URL; this reuses the existing
// public homepage so the link is never invented. Confirm the final address.
export const MAC_APP_DOWNLOAD_URL = "https://gloss.li";

const MAC_APP_PRESENCE_TIMEOUT_MS = 800;
// The app first asks the kernel which program is calling, and on a busy Mac that
// lookup takes longer than a plain answer. A stopped app still fails at once.
const MAC_APP_CONNECTION_TIMEOUT_MS = 2_500;
const STARTUP_PROBE_TIMEOUT_MS = 250;
const STARTUP_POLL_INTERVAL_MS = 250;
const STARTUP_POLL_ATTEMPTS = 20;
// A bridge token is opaque; it only has to be a printable, bounded header
// value. Anything longer or with spaces could not be a real token.
const SESSION_TOKEN = /^[\x21-\x7e]{16,512}$/;

async function macAppPresence(fetchImpl, timeoutMs) {
  try {
    const response = await fetchImpl(MAC_APP_PRESENCE_URL, { signal: AbortSignal.timeout(timeoutMs), cache: "no-store" });
    return response.ok && (await response.text()) === "gloss";
  } catch {
    return false;
  }
}

export function macAppResponding(fetchImpl = globalThis.fetch) {
  return macAppPresence(fetchImpl, MAC_APP_PRESENCE_TIMEOUT_MS);
}

// Reads the app's bridge answer. Only a loopback engine is accepted: a local
// listener must never be able to point the extension at another machine.
export function parseEngineConnection(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const origin = parseAppOrigin(value.origin);
  if (!origin || !isLoopbackOrigin(origin)) return null;
  const sessionToken = value.sessionToken;
  if (typeof sessionToken !== "string" || !SESSION_TOKEN.test(sessionToken)) return null;
  return { origin, sessionToken };
}

// The app starts its engine and publishes its address here. Any failure -
// app absent, bridge stopped, malformed or hosted answer - means "no engine"
// so the caller falls back to the configured server.
export async function discoverLocalEngine(fetchImpl = globalThis.fetch, {
  timeoutMs = MAC_APP_CONNECTION_TIMEOUT_MS,
} = {}) {
  try {
    const response = await fetchImpl(MAC_APP_CONNECTION_URL, {
      // The browser names the calling extension in Origin, but only on a request
      // that is not a GET. In "cors" mode it does so whatever the referrer
      // policy is. A web page cannot send the marker
      // header without a preflight, which the bridge refuses.
      method: "POST",
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      headers: { Accept: "application/json", "X-Gloss-Extension-Client": "gloss" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response?.ok) return null;
    return parseEngineConnection(await response.json());
  } catch {
    return null;
  }
}

// Where "Open Settings" should land. Returns "mac-app" only when the Mac app
// answered its local listener; otherwise the caller must show the extension
// settings page (which carries the one-line "gloss for Mac" note) and must
// not leave the gloss:// handoff tab behind.
export function resolveSettingsTarget({ appWasRunning, appStarted }) {
  return appWasRunning || appStarted ? "mac-app" : "extension-page";
}

export async function waitForMacApp(fetchImpl = globalThis.fetch, {
  attempts = STARTUP_POLL_ATTEMPTS,
  intervalMs = STARTUP_POLL_INTERVAL_MS,
  probeTimeoutMs = STARTUP_PROBE_TIMEOUT_MS,
  sleep = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
} = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await macAppPresence(fetchImpl, probeTimeoutMs)) return true;
    if (attempt + 1 < attempts) await sleep(intervalMs);
  }
  return false;
}
