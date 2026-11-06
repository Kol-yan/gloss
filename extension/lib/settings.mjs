import { DEFAULT_ORIGIN, parseAppOrigin } from "../capture.mjs";

// Everything the extension stores, all in storage.local on this device:
// - appOrigin: the learner's gloss server.
// - checksEnabled: writing checks in text fields, on unless switched off.
// - checksOffSites: host names where the learner turned writing checks off.
// No text, word list, page address or credential is ever stored.
export const DEFAULT_SETTINGS = Object.freeze({
  appOrigin: DEFAULT_ORIGIN,
  checksEnabled: true,
  checksOffSites: Object.freeze([]),
});

export const MAX_OFF_SITES = 500;
const WRITABLE_SETTINGS = new Set(["appOrigin", "checksEnabled", "checksOffSite", "checksOffSites"]);
let settingsWriteQueue = Promise.resolve();
// Host names as `location.hostname` reports them: lower-case ASCII (IDN in
// punycode), or a bracketed IPv6 address.
const HOST = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/;

export function normalizeSite(value) {
  if (typeof value !== "string") return null;
  const host = value.trim().toLowerCase().replace(/\.$/, "");
  return host.length > 0 && host.length <= 253 && HOST.test(host) ? host : null;
}

// Stored values are checked again on every read: a broken or hand-edited
// value must fail closed (no server) rather than reach another address.
export function readSettings(stored) {
  const raw = stored && typeof stored === "object" ? stored : {};
  const sites = Array.isArray(raw.checksOffSites) ? raw.checksOffSites : [];
  return {
    appOrigin: raw.appOrigin === undefined ? DEFAULT_ORIGIN : parseAppOrigin(raw.appOrigin),
    checksEnabled: raw.checksEnabled !== false,
    checksOffSites: [...new Set(sites.map(normalizeSite).filter(Boolean))].slice(0, MAX_OFF_SITES),
  };
}

export function withSiteChecks(settings, site, off) {
  const host = normalizeSite(site);
  if (!host || typeof off !== "boolean") return { ok: false, error: "invalid" };
  const storedSites = Array.isArray(settings?.checksOffSites) ? settings.checksOffSites : [];
  const current = [...new Set(storedSites.map(normalizeSite).filter(Boolean))]
    .slice(0, MAX_OFF_SITES);
  const rest = current.filter((entry) => entry !== host);
  if (off && !current.includes(host) && rest.length >= MAX_OFF_SITES) {
    return { ok: false, error: "limit" };
  }
  return { ok: true, checksOffSites: off ? [...rest, host].sort() : rest };
}

function validateSettingsPatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "invalid" };
  }
  const keys = Object.keys(patch);
  if (!keys.length || keys.some((key) => !WRITABLE_SETTINGS.has(key))) {
    return { ok: false, error: "invalid" };
  }

  const normalized = {};
  if (Object.hasOwn(patch, "appOrigin")) {
    const origin = parseAppOrigin(patch.appOrigin);
    if (!origin) return { ok: false, error: "invalid" };
    normalized.appOrigin = origin;
  }
  if (Object.hasOwn(patch, "checksEnabled")) {
    if (typeof patch.checksEnabled !== "boolean") return { ok: false, error: "invalid" };
    normalized.checksEnabled = patch.checksEnabled;
  }
  if (Object.hasOwn(patch, "checksOffSites")) {
    if (!Array.isArray(patch.checksOffSites)) return { ok: false, error: "invalid" };
    if (patch.checksOffSites.length > 0) return { ok: false, error: "invalid" };
    normalized.checksOffSites = [];
  }
  if (Object.hasOwn(patch, "checksOffSite")) {
    const operation = patch.checksOffSite;
    const host = normalizeSite(operation?.host);
    if (!host || typeof operation?.off !== "boolean" || keys.length !== 1) {
      return { ok: false, error: "invalid" };
    }
    normalized.checksOffSite = { host, off: operation.off };
  }
  return { ok: true, patch: normalized };
}

// Popup and options pages ask the background to call this operation so
// concurrent settings mutations cannot overwrite one another.
export function writeSettingsOperation(
  patch,
  storage = globalThis.browser?.storage?.local ?? globalThis.chrome?.storage?.local,
) {
  const checked = validateSettingsPatch(patch);
  if (!checked.ok) return Promise.resolve(checked);
  if (!storage || typeof storage.get !== "function" || typeof storage.set !== "function") {
    return Promise.resolve({ ok: false, error: "unavailable" });
  }

  const operation = settingsWriteQueue.then(async () => {
    try {
      const current = readSettings(await storage.get({ ...DEFAULT_SETTINGS, checksOffSites: [] }));
      let settings;
      if (Object.hasOwn(checked.patch, "checksOffSite")) {
        const update = withSiteChecks(current, checked.patch.checksOffSite.host, checked.patch.checksOffSite.off);
        if (!update.ok) return update;
        settings = { ...current, checksOffSites: update.checksOffSites };
      } else {
        settings = readSettings({ ...current, ...checked.patch });
      }
      await storage.set(settings);
      return { ok: true, settings };
    } catch {
      return { ok: false, error: "unavailable" };
    }
  });
  settingsWriteQueue = operation.then(() => undefined, () => undefined);
  return operation;
}

// Whether writing checks run on a page. The gloss editor has its own checks,
// so the extension stays out of the configured server's own pages.
export function pageChecks(settings, page) {
  const host = normalizeSite(page?.host);
  const offHere = host !== null && settings.checksOffSites.includes(host);
  const isApp = settings.appOrigin !== null && page?.origin === settings.appOrigin;
  return {
    on: settings.checksEnabled && host !== null && !offHere && !isApp,
    offHere,
    globalOff: !settings.checksEnabled,
    isApp,
  };
}
