// Where "Open Settings" in the AI tab leads. The extension tries the Mac app
// link even when its process is stopped, then checks the local listener before
// falling back to its own settings page. No install flag is stored.

export const MAC_APP_PROVIDERS_URL = "gloss://settings/providers";
// The "Set a fallback" pause action lands on the task's Fallback field, not on
// Providers. The extension only pauses writing checks, so it always targets
// the Writing tab; other tasks keep their own surfaces.
export const MAC_APP_WRITING_FALLBACK_URL = "gloss://settings/models-writing-fallback";
// "Open gloss" on the extension settings page only starts the app.
export const MAC_APP_GENERAL_URL = "gloss://settings/general";
export const MAC_APP_PRESENCE_URL = "http://127.0.0.1:47931/";
// Answers only in an app that has the link in lib/native-link.mjs.
const MAC_APP_LINK_URL = "http://127.0.0.1:47931/browser-link";
// Public page behind the "Get it" link shown when the Mac app is missing.
// The repository has no dedicated Mac download URL; this reuses the existing
// public homepage so the link is never invented. Confirm the final address.
export const MAC_APP_DOWNLOAD_URL = "https://gloss.li";

const MAC_APP_PRESENCE_TIMEOUT_MS = 800;
const STARTUP_PROBE_TIMEOUT_MS = 250;
const STARTUP_POLL_INTERVAL_MS = 250;
const STARTUP_POLL_ATTEMPTS = 20;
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

// Which Mac app runs when the link to it could not be opened: "current" knows
// the link, "old" is from before it, null is none. No answer gives access.
export async function macAppWithoutLink(fetchImpl = globalThis.fetch) {
  if (!await macAppResponding(fetchImpl)) return null;
  try {
    const signal = AbortSignal.timeout(MAC_APP_PRESENCE_TIMEOUT_MS);
    const response = await fetchImpl(MAC_APP_LINK_URL, { signal, cache: "no-store" });
    return response.ok ? "current" : "old";
  } catch {
    // It quit in between.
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
