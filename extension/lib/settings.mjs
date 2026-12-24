import { DEFAULT_ORIGIN, parseAppOrigin } from "../capture.mjs";
import { extensionApi } from "./extension-api.mjs";

// Everything the extension stores, all in storage.local on this device:
// - appOrigin: the learner's gloss server.
// - checksEnabled: writing checks in text fields, on unless switched off.
// - checksOffSites: host names where the learner turned writing checks off.
// - checksPausedSites: host names paused for a while, { host: resumeAtMs }.
// - dictionaryWords: the learner's device-local personal spelling dictionary.
// - dismissedFindings: keyed hashes of dismissed on-device findings, see
//   dismissals.mjs.
// No page text, page address or credential is ever stored.
export const DEFAULT_SETTINGS = Object.freeze({
  appOrigin: DEFAULT_ORIGIN,
  checksEnabled: true,
  checksOffSites: Object.freeze([]),
  checksPausedSites: Object.freeze({}),
});

export const MAX_OFF_SITES = 500;
export const MAX_DICTIONARY_WORDS = 5000;
const WRITABLE_SETTINGS = new Set(["appOrigin", "checksEnabled", "checksOffSite", "checksOffSites", "checksPauseSite"]);
let settingsWriteQueue = Promise.resolve();
// Host names as `location.hostname` reports them: lower-case ASCII (IDN in
// punycode), or a bracketed IPv6 address.
const HOST = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/;
const DICTIONARY_WORD = /^\p{L}+(?:['’\-]\p{L}+)*$/u;

export function normalizeDictionaryWord(value) {
  if (typeof value !== "string") return null;
  const word = value.trim().normalize("NFC");
  if (!word || word.length > 64 || !DICTIONARY_WORD.test(word)) return null;
  return word.toLocaleLowerCase("en");
}

export function normalizeDictionaryWords(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(normalizeDictionaryWord).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, "en"))
    .slice(0, MAX_DICTIONARY_WORDS);
}

export async function readDictionaryWords(storage = extensionApi.api?.storage?.local) {
  if (!storage || typeof storage.get !== "function") throw new Error("Storage is unavailable");
  const stored = await storage.get({ dictionaryWords: [] });
  return normalizeDictionaryWords(stored?.dictionaryWords);
}

export function writeDictionaryWordOperation(
  value,
  operation,
  storage = extensionApi.api?.storage?.local,
) {
  const word = normalizeDictionaryWord(value);
  if (!word || (operation !== "add" && operation !== "remove")) {
    return Promise.resolve({ ok: false, error: "invalid" });
  }
  if (!storage || typeof storage.get !== "function" || typeof storage.set !== "function") {
    return Promise.resolve({ ok: false, error: "unavailable" });
  }

  const task = settingsWriteQueue.then(async () => {
    try {
      const words = await readDictionaryWords(storage);
      if (operation === "add" && !words.includes(word) && words.length >= MAX_DICTIONARY_WORDS) {
        return { ok: false, error: "limit" };
      }
      const next = operation === "add"
        ? normalizeDictionaryWords([...words, word])
        : words.filter((entry) => entry !== word);
      await storage.set({ dictionaryWords: next });
      return { ok: true, words: next };
    } catch {
      return { ok: false, error: "unavailable" };
    }
  });
  settingsWriteQueue = task.then(() => undefined, () => undefined);
  return task;
}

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
    checksEnabled: raw.checksEnabled !== false,
    checksOffSites: [...new Set(sites.map(normalizeSite).filter(Boolean))].slice(0, MAX_OFF_SITES),
    checksPausedSites: readPausedSites(raw),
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

    const operation = settingsWriteQueue.then(async () => {
    try {
      const stored = await storage.get({ ...DEFAULT_SETTINGS, checksOffSites: [], dictionaryWords: null });
      const current = readSettings(stored);
      let settings;
      if (Object.hasOwn(checked.patch, "checksOffSite")) {
        const update = withSiteChecks(current, checked.patch.checksOffSite.host, checked.patch.checksOffSite.off);
        if (!update.ok) return update;
        settings = { ...current, checksOffSites: update.checksOffSites };
      } else if (Object.hasOwn(checked.patch, "checksPauseSite")) {
        const update = withSitePause(current, checked.patch.checksPauseSite.host, checked.patch.checksPauseSite.hours);
        if (!update.ok) return update;
        settings = { ...current, checksPausedSites: update.checksPausedSites };
      } else {
        settings = readSettings({ ...current, ...checked.patch });
      }
      const preserved = Array.isArray(stored.dictionaryWords)
        ? { ...settings, dictionaryWords: normalizeDictionaryWords(stored.dictionaryWords) }
        : settings;
      await storage.set(preserved);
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
export function pageChecks(settings, page, now = Date.now()) {
  const host = normalizeSite(page?.host);
  const offHere = host !== null && settings.checksOffSites.includes(host);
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
