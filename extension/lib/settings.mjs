import { DEFAULT_ORIGIN, parseAppOrigin } from "../capture.mjs";
import { extensionApi } from "./extension-api.mjs";
import { queueStorageWrite } from "./storage-queue.mjs";

// Everything the extension stores, all in storage.local on this device:
// - appOrigin: the learner's gloss server.
// - checksEnabled: the one switch for writing checks. Absent until the person
//   answers the first question (consent.html) with "Turn on checks"; an absent
//   value is off everywhere, and nothing is read or sent. "Not now" stores no
//   answer. Later it is true or false, as the person leaves the switch.
// - consentAsked: the first question has been shown, so it never opens again.
// - checksOffSites: host names where the learner turned writing checks off.
// - checksPausedSites: host names paused for a while, { host: resumeAtMs }.
// - appearance: "light" or "dark" when gloss for Mac is set to one of them.
// - dictionaryWords, dictionarySync, dictionaryBackup: the learner's dictionary,
//   see dictionary.mjs.
// - dismissedFindings: keyed hashes of dismissed on-device findings, see
//   dismissals.mjs.
// No page text, page address or credential is ever stored.
export const DEFAULT_SETTINGS = Object.freeze({
  appOrigin: DEFAULT_ORIGIN,
  checksEnabled: false,
  checksOffSites: Object.freeze([]),
  checksPausedSites: Object.freeze({}),
});

export const MAX_OFF_SITES = 500;
const WRITABLE_SETTINGS = new Set(["appOrigin", "checksEnabled", "checksOffSite", "checksOffSites", "checksPauseSite"]);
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
// Pauses whose resume time has passed read as absent; the stale entry is
// dropped on the next write.
export function readPausedSites(raw, now = Date.now()) {
  const stored = raw && typeof raw === "object" && raw.checksPausedSites !== null
    && typeof raw.checksPausedSites === "object" && !Array.isArray(raw.checksPausedSites)
    ? raw.checksPausedSites : {};
  const out = {};
  for (const [host, resumeAt] of Object.entries(stored)) {
    const name = normalizeSite(host);
    if (!name || !Number.isFinite(resumeAt) || resumeAt <= now) continue;
    out[name] = resumeAt;
  }
  return out;
}

export function readSettings(stored) {
  const raw = stored && typeof stored === "object" ? stored : {};
  const sites = Array.isArray(raw.checksOffSites) ? raw.checksOffSites : [];
  return {
    appOrigin: raw.appOrigin === undefined ? DEFAULT_ORIGIN : parseAppOrigin(raw.appOrigin),
    checksEnabled: raw.checksEnabled === true,
    checksOffSites: [...new Set(sites.map(normalizeSite).filter(Boolean))].slice(0, MAX_OFF_SITES),
    checksPausedSites: readPausedSites(raw),
  };
}

/** Whether the person has ever turned checks on. Before that nothing about a page is read or sent. */
export async function consentGiven(storage = extensionApi.api?.storage?.local) {
  return typeof (await storage.get({ checksEnabled: null })).checksEnabled === "boolean";
}

export function withSiteChecks(settings, site, off) {
  const host = normalizeSite(site);
  if (!host || typeof off !== "boolean") return { ok: false, error: "invalid" };
  const storedSites = Array.isArray(settings?.checksOffSites) ? settings.checksOffSites : [];
  const current = [...new Set(storedSites.map(normalizeSite).filter(Boolean))]
    .slice(0, MAX_OFF_SITES);
  // example.com and www.example.com are one site to the person.
  const rest = current.filter((entry) => displaySite(entry) !== displaySite(host));
  if (off && rest.length >= MAX_OFF_SITES) {
    return { ok: false, error: "limit" };
  }
  return { ok: true, checksOffSites: off ? [...rest, host].sort() : rest };
}

// A pause hides checks on one site until `hours` pass; `hours: 0` clears it.
// Expired entries never block and are dropped on write.
export function withSitePause(settings, site, hours, now = Date.now()) {
  const host = normalizeSite(site);
  if (!host || !Number.isFinite(hours) || hours < 0 || hours > 24) return { ok: false, error: "invalid" };
  const stored = settings?.checksPausedSites && typeof settings.checksPausedSites === "object"
    ? settings.checksPausedSites : {};
  const paused = readPausedSites({ checksPausedSites: stored }, now);
  if (hours === 0) {
    delete paused[host];
  } else {
    if (!paused[host] && Object.keys(paused).length >= MAX_OFF_SITES) return { ok: false, error: "limit" };
    paused[host] = now + Math.round(hours * 3600_000);
  }
  return { ok: true, checksPausedSites: paused };
}

// The site name shown in UI: the host without a leading `www.`, as the
// reference product shortens it.
export function displaySite(site) {
  const host = normalizeSite(site);
  if (!host) return "";
  return host.startsWith("www.") ? host.slice(4) : host;
}

/** The site in what the person typed or pasted: a host name or a page address. */
export function siteFromInput(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || /\s/u.test(text)) return null;
  try {
    const url = new URL(/^https?:\/\//iu.test(text) ? text : `https://${text}`);
    const host = normalizeSite(url.hostname);
    return host && (host.includes(".") || host === "localhost" || host.startsWith("[")) ? host : null;
  } catch {
    return null;
  }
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
  if (Object.hasOwn(patch, "checksPauseSite")) {
    const operation = patch.checksPauseSite;
    const host = normalizeSite(operation?.host);
    if (!host || !Number.isFinite(operation?.hours) || keys.length !== 1) {
      return { ok: false, error: "invalid" };
    }
    normalized.checksPauseSite = { host, hours: operation.hours };
  }
  return { ok: true, patch: normalized };
}

// Popup and options pages ask the background to call this operation so
// concurrent settings mutations cannot overwrite one another.
export function writeSettingsOperation(
  patch,
  storage = extensionApi.api?.storage?.local,
) {
  const checked = validateSettingsPatch(patch);
  if (!checked.ok) return Promise.resolve(checked);
  if (!storage || typeof storage.get !== "function" || typeof storage.set !== "function") {
    return Promise.resolve({ ok: false, error: "unavailable" });
  }

  return queueStorageWrite(async () => {
    try {
      const stored = await storage.get({ ...DEFAULT_SETTINGS, checksOffSites: [] });
      const current = readSettings(stored);
      // Only what changes is written: a switch nobody has answered stays so.
      let change;
      if (Object.hasOwn(checked.patch, "checksOffSite")) {
        const update = withSiteChecks(current, checked.patch.checksOffSite.host, checked.patch.checksOffSite.off);
        if (!update.ok) return update;
        change = { checksOffSites: update.checksOffSites };
      } else if (Object.hasOwn(checked.patch, "checksPauseSite")) {
        const update = withSitePause(current, checked.patch.checksPauseSite.host, checked.patch.checksPauseSite.hours);
        if (!update.ok) return update;
        change = { checksPausedSites: update.checksPausedSites };
      } else {
        change = checked.patch;
      }
      await storage.set(change);
      return { ok: true, settings: { ...current, ...change } };
    } catch {
      return { ok: false, error: "unavailable" };
    }
  });
}

// Whether writing checks run on a page. The gloss editor has its own checks,
// so the extension stays out of the configured server's own pages.
export function pageChecks(settings, page, now = Date.now()) {
  const host = normalizeSite(page?.host);
  const offHere = host !== null && settings.checksOffSites.some((site) => displaySite(site) === displaySite(host));
  const pausedUntil = host !== null ? readPausedSites({ checksPausedSites: settings.checksPausedSites }, now)[host] ?? null : null;
  const isApp = settings.appOrigin !== null && page?.origin === settings.appOrigin;
  return {
    on: settings.checksEnabled && host !== null && !offHere && pausedUntil === null && !isApp,
    offHere,
    pausedHere: pausedUntil !== null,
    pausedUntil,
    globalOff: !settings.checksEnabled,
    isApp,
  };
}
