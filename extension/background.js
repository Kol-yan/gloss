import {
  ADD_MENU_ID,
  buildCaptureUrl,
  DEFAULT_ORIGIN,
  MENU_ID,
  normalizeSelection,
  originPermission,
  prepareCaptureSentence,
  parseAppOrigin,
  prepareWord,
} from "./capture.mjs";
import { createApi, isLoopbackOrigin } from "./lib/api.mjs";
import { extensionVersion } from "./lib/compat.mjs";
import {
  MAC_APP_DOWNLOAD_URL,
  MAC_APP_GENERAL_URL,
  MAC_APP_PROVIDERS_URL,
  MAC_APP_WRITING_FALLBACK_URL,
  MAC_APP_WRITING_MODELS_URL,
  macAppResponding,
  macAppWithoutLink,
  resolveSettingsTarget,
  waitForMacApp,
} from "./lib/open-settings.mjs";
import { LEAD_LENGTH, markDismissedFindings, writeDismissedFindings } from "./lib/dismissals.mjs";
import { readDictionaryWords, syncDictionary, writeDictionaryWordOperation } from "./lib/dictionary.mjs";
import { createHandover } from "./lib/handover.mjs";
import { createNativeLink } from "./lib/native-link.mjs";
import { runsOnMac } from "./lib/platform.mjs";
import { checkToast, createRouter, saveToast, selectionToast } from "./lib/router.mjs";
import {
  DEFAULT_SETTINGS,
  consentGiven,
  normalizeSite,
  readSettings,
  writeSettingsOperation,
} from "./lib/settings.mjs";
import { queueStorageWrite } from "./lib/storage-queue.mjs";
import { getHarperInitializationCount, handleLocalCheck } from "./writing-local-checker.js";
import { extensionApi } from "./lib/extension-api.mjs";

// Firefox exposes promise-based APIs as `browser`; Chrome as `chrome`.
const ext = extensionApi.api;
const TEST_RUNTIME = globalThis.__GLOSS_TEST_RUNTIME__ === true;
const TEST_BOOT_ID = TEST_RUNTIME ? crypto.randomUUID() : null;

// The app's engine lives on this computer and starts and stops with the app.
// Its address and session token stay in this service worker's memory only,
// never in storage. A short lifetime makes a stopped engine fall back to the
// configured server at the next operation.
const ENGINE_TTL_MS = 5_000;
// origin is null when no engine answered; problem then says why the app that
// runs cannot be used, if it does.
const NO_ENGINE = Object.freeze({ at: 0, origin: null, sessionToken: null, problem: null });
let engineCache = NO_ENGINE;
let engineProbe = null;
let engineGeneration = 0;

// The only way to the Mac app. It is open while the browser switch is on, which
// also tells the app to stay out of this browser (see lib/native-link.mjs).
const macLink = createNativeLink({
  runtime: ext.runtime,
  storage: ext.storage.local,
  appWithoutLink: () => macAppWithoutLink((...args) => globalThis.fetch(...args)),
  onChange: () => {
    // The app started, quit or needs an update: the next operation sees it,
    // and an error from before no longer holds checks back.
    forgetEngine();
    router.reset();
    void syncWithMac(true);
  },
});

// Only while this copy and one from another place are both installed; null
// otherwise. Tests build a pair of copies with an ID of their own.
const handover = createHandover({
  runtime: ext.runtime,
  management: ext.management,
  storage: ext.storage.local,
  storeId: globalThis.__GLOSS_TEST_STORE_ID__ || undefined,
});

async function readStoredSettings() {
  const settings = readSettings(await ext.storage.local.get({ ...DEFAULT_SETTINGS, checksOffSites: [], checksPausedSites: {} }));
  return handover?.silent() ? { ...settings, checksEnabled: false } : settings;
}

// Only the default hosted setting and an already-loopback choice look for the
// embedded engine. An explicit non-loopback custom server is left alone.
function engineDiscoveryAllowed(origin) {
  return origin === DEFAULT_ORIGIN || isLoopbackOrigin(origin);
}

async function currentEngine() {
  if (Date.now() - engineCache.at < ENGINE_TTL_MS) return engineCache;
  if (!engineProbe) {
    const generation = engineGeneration;
    const probe = macLink.current()
      .then((found) => {
        // A settings change while the probe was running wins: never publish
        // an address or token for a server the learner already replaced.
        if (generation === engineGeneration) {
          engineCache = { at: Date.now(), ...found };
        }
        return engineCache;
      })
      .finally(() => {
        if (engineProbe === probe) engineProbe = null;
      });
    engineProbe = probe;
  }
  return engineProbe;
}

function forgetEngine() {
  engineGeneration += 1;
  engineCache = NO_ENGINE;
  engineProbe = null;
}

// The router talks to `appOrigin`, so a discovered engine is presented as the
// effective server for this and later operations. The app is asked again on
// every call while a non-loopback server is configured: the in-memory engine
// answer expires after a few seconds, and a stale fallback would disagree with
// the freshly probed address that resolveOrigin hands to the next request.
// That disagreement used to fail every sentence check with "settings" a few
// seconds after typing started, leaving only the instant local underlines.
async function getSettings(stored) {
  const settings = stored ?? await readStoredSettings();
  // Before the first "Turn on checks" the app is not looked for either.
  if (!settings.checksEnabled && !await consentGiven()) return settings;
  if (settings.appOrigin && engineDiscoveryAllowed(settings.appOrigin)) {
    await currentEngine();
    const fresh = Date.now() - engineCache.at < ENGINE_TTL_MS ? engineCache.origin : null;
    if (fresh) return { ...settings, appOrigin: fresh };
  }
  return settings;
}

// For a check on this device: it needs no engine, so it never waits for one.
async function getKnownSettings() {
  const settings = await readStoredSettings();
  const { origin } = macLink.known();
  return origin && engineDiscoveryAllowed(settings.appOrigin) ? { ...settings, appOrigin: origin } : settings;
}

// A click that only opens a page still needs the current engine address;
// otherwise a stopped engine would be opened from the last known answer.
async function getSettingsWithDiscovery() {
  const stored = await readStoredSettings();
  if (engineDiscoveryAllowed(stored.appOrigin)) await currentEngine();
  return getSettings(stored);
}

async function resolveOrigin(expectedOrigin) {
  try {
    const settings = await readStoredSettings();
    const configured = settings.appOrigin;
    if (!configured) return { error: "settings" };

    let target = configured;
    let sessionToken = null;

    if (engineDiscoveryAllowed(configured)) {
      // Without access to the configured address there is nothing to try; do
      // not ask the app either.
      const configuredGranted = await ext.permissions.contains({ origins: [originPermission(configured)] });
      if (!configuredGranted) return { error: "not_allowed" };
      const engine = await currentEngine();
      // The Mac app runs but cannot be reached: say what to do about it rather
      // than send the text to another server.
      if (engine.problem) return { error: engine.problem };
      const effective = engine.origin ?? configured;
      // A request started for one server keeps that server for the operation.
      if (expectedOrigin && expectedOrigin !== effective) return { error: "settings" };
      // gloss.li has no accounts and no API. Without the app nothing is sent
      // there: no word, no sentence, not even the question who is signed in.
      if (effective === DEFAULT_ORIGIN) return { error: "signed_out" };
      target = effective;
      if (engine.origin && target === engine.origin) sessionToken = engine.sessionToken;
    } else if (expectedOrigin && expectedOrigin !== configured) {
      return { error: "settings" };
    }

    const granted = await ext.permissions.contains({ origins: [originPermission(target)] });
    return granted ? { origin: target, sessionToken } : { error: "not_allowed" };
  } catch {
    return { error: "settings" };
  }
}

// Without an account on the saved server, the next step is not to sign in there
// but to open the app that is installed here.
function appClosed(answer) {
  return !answer?.ok && ["signed_out", "unavailable"].includes(answer?.error) && macLink.waitingForApp()
    ? { ...answer, error: "app_closed" } : answer;
}

// Why the Mac app cannot do what was asked, or null when its engine answers. The
// default address has no editor and no accounts, so without the app there is
// nothing to open. A server the learner chose never needs the app.
async function macAppProblem() {
  const { appOrigin } = await readStoredSettings();
  if (appOrigin !== DEFAULT_ORIGIN) return null;
  const { origin, problem } = await currentEngine();
  if (origin) return null;
  if (!await runsOnMac(ext.runtime)) return "mac_only";
  return problem ?? (macLink.waitingForApp() ? "app_closed" : "no_app");
}

// "Sign in" and "not answering" mean one thing without the app: it is missing.
async function appMissing(answer) {
  if (answer?.ok || !["signed_out", "unavailable", "unreachable"].includes(answer?.error)) return answer;
  const problem = await macAppProblem().catch(() => null);
  return problem === "no_app" || problem === "mac_only" ? { ...answer, error: problem } : answer;
}

async function whoIsAsking(context) {
  return appClosed(await serverApi.me(context));
}

const IN_FIREFOX = ext.runtime.getURL?.("")?.startsWith("moz-extension:") === true;

// Firefox asks the person about technical data, and they can change the answer
// at any time. Chrome has no such question.
async function sharesVersion() {
  return !IN_FIREFOX || (await ext.permissions.getAll()).data_collection?.includes("technicalAndInteraction") === true;
}

const serverApi = createApi({
  fetch: (...args) => globalThis.fetch(...args),
  resolveOrigin,
  randomId: () => crypto.randomUUID(),
  version: extensionVersion(ext.runtime.getManifest?.()),
  platform: IN_FIREFOX ? "firefox" : "chrome",
  sharesVersion,
});
// The browser stops a worker that has nothing to do for 30 seconds, and with it
// a request to a slow model. Any call to the browser counts as work.
const KEEP_AWAKE_MS = 20_000;

async function checkAwake(...args) {
  const awake = setInterval(() => void ext.runtime.getPlatformInfo?.(), KEEP_AWAKE_MS);
  try {
    return await serverApi.check(...args);
  } finally {
    clearInterval(awake);
  }
}

const api = { ...serverApi, check: checkAwake, me: whoIsAsking };
// A one-shot alarm at the shortened pause end: it survives this service
// worker stopping (about 30 s idle) and wakes the worker to nudge open
// pages, whose own timers may be throttled. The page timer remains the
// primary driver; the alarm is only the backup wake-up.
const PAUSE_RECHECK_ALARM = "gloss-pause-recheck";
function armPauseRecheck(until) {
  try {
    ext.alarms?.create(PAUSE_RECHECK_ALARM, { when: until });
  } catch {
    // No alarms API (or a past time): the page timer still resumes the check.
  }
}
ext.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name !== PAUSE_RECHECK_ALARM) return;
  void ext.tabs.query({}).then((tabs) => {
    for (const tab of tabs ?? []) {
      if (Number.isInteger(tab?.id) && tab.id >= 0) {
        ext.tabs.sendMessage(tab.id, { type: "resume-check" }).catch(() => undefined);
      }
    }
  }).catch(() => undefined);
});

// The dictionary is one list with gloss for Mac, and the look is chosen there. This browser reads it again at
// most this often while the person writes.
const DICTIONARY_SYNC_MS = 5_000;
let dictionarySyncedAt = 0;
let dictionarySyncing = null;
let dictionarySyncAgain = false;

function syncWithMac(now = false) {
  if (dictionarySyncing) {
    // A change made during a sync goes out right after it.
    dictionarySyncAgain ||= now;
    return dictionarySyncing;
  }
  if (!now && Date.now() - dictionarySyncedAt < DICTIONARY_SYNC_MS) return Promise.resolve(false);
  dictionarySyncedAt = Date.now();
  const sync = async () => {
    if (!await consentGiven()) return false;
    const { appOrigin } = await readStoredSettings();
    if (!engineDiscoveryAllowed(appOrigin)) return false;
    const { origin } = await currentEngine();
    if (!origin) return false;
    // The look chosen in the app. Pages follow the stored value.
    const look = await serverApi.appearance({ origin });
    if (look.ok) {
      const { appearance } = await ext.storage.local.get({ appearance: "system" });
      if (appearance !== look.appearance) await ext.storage.local.set({ appearance: look.appearance });
    }
    return syncDictionary((change) => serverApi.dictionary(change, { origin }), ext.storage.local);
  };
  dictionarySyncing = sync().catch(() => false).finally(() => {
    dictionarySyncing = null;
    if (!dictionarySyncAgain) return;
    dictionarySyncAgain = false;
    void syncWithMac(true);
  });
  return dictionarySyncing;
}

async function changeDictionary(word, operation) {
  const answer = await writeDictionaryWordOperation(word, operation);
  if (answer.ok) void syncWithMac(true);
  return answer;
}

const router = createRouter({
  api, extensionId: ext.runtime.id, getSettings, getKnownSettings, randomToken: () => crypto.randomUUID(), epochStorage: ext.storage.local,
  sessionStorage: ext.storage.session,
  sendToTab: (tabId, frameId, message) => ext.tabs.sendMessage(tabId, message, { frameId }),
  onPauseUntil: armPauseRecheck,
});

void macLink.loadSwitch();

async function createMenus() {
  try {
    await ext.contextMenus.removeAll();
  } catch {
    return;
  }
  await extensionApi.createContextMenu({ id: ADD_MENU_ID, title: "Add to My words", contexts: ["selection"] });
  await extensionApi.createContextMenu({ id: MENU_ID, title: "Check with gloss", contexts: ["selection"] });
}

async function showOptions() {
  try {
    await ext.runtime.openOptionsPage();
  } catch {
    // No captured text or page details belong in extension logs.
  }
}

// The question of the first start. A tab that still asks it is shown again
// rather than opened twice.
async function showConsent() {
  const url = ext.runtime.getURL("consent.html");
  const [open] = await ext.runtime.getContexts?.({ contextTypes: ["TAB"], documentUrls: [url] }).catch(() => []) ?? [];
  if (Number.isInteger(open?.tabId) && open.tabId >= 0) {
    await ext.tabs.update(open.tabId, { active: true });
    await ext.windows?.update(open.windowId, { focused: true });
    return;
  }
  await ext.tabs.create({ url });
}

async function closeLaunchTab(tab) {
  if (!Number.isInteger(tab?.id)) return;
  try {
    await ext.tabs.remove(tab.id);
  } catch {
    // The browser may already have closed the handoff tab.
  }
}

async function openSettings(target = "settings") {
  if (!await runsOnMac(ext.runtime)) return showOptions();
  const appUrl = { fallback: MAC_APP_WRITING_FALLBACK_URL, "writing-models": MAC_APP_WRITING_MODELS_URL, mac: MAC_APP_GENERAL_URL }[target] ?? MAC_APP_PROVIDERS_URL;
  const appWasRunning = await macAppResponding();
  let handoffTab;
  try {
    handoffTab = await ext.tabs.create({ url: appUrl });
  } catch {
    // The browser could not open the app link; the extension page still works.
    await showOptions();
    return;
  }

  if (appWasRunning) return;

  let appStarted = false;
  try {
    appStarted = await waitForMacApp();
  } catch {
    // Treat an unexpected readiness error like an unavailable app.
  }
  await closeLaunchTab(handoffTab);
  if (resolveSettingsTarget({ appWasRunning, appStarted }) === "extension-page") await showOptions();
}

async function openApp(path) {
  const problem = await macAppProblem();
  if (problem === "mac_only") return showOptions();
  if (problem === "no_app") {
    await ext.tabs.create({ url: MAC_APP_DOWNLOAD_URL });
    return;
  }
  const { appOrigin } = await getSettingsWithDiscovery();
  if (!appOrigin) return showOptions();
  await ext.tabs.create({ url: `${appOrigin}${path}` });
}

async function openSelection(info, tab) {
  if (normalizeSelection(info.selectionText) === null) return;
  try {
    if (!await consentGiven()) return showConsent();
    const problem = await macAppProblem();
    if (problem) {
      await notify(tab, checkToast(problem));
      return;
    }
    const { appOrigin } = await getSettingsWithDiscovery();
    const origin = parseAppOrigin(appOrigin);
    if (!origin) {
      await showOptions();
      return;
    }
    const url = buildCaptureUrl(info.selectionText, origin);
    if (url) await ext.tabs.create({ url });
  } catch {
    // Fail closed: a storage error must not send a private test selection to
    // another editor address. The options page lets the learner check settings.
    await showOptions();
  }
}

const DEFAULT_ICONS = { 16: "icons/icon-16.png", 32: "icons/icon-32.png", 48: "icons/icon-48.png", 128: "icons/icon-128.png" };
const PROBLEM_ICONS = {
  16: "icons/icon-problem-16.png", 32: "icons/icon-problem-32.png",
  48: "icons/icon-problem-48.png", 128: "icons/icon-problem-128.png",
};

// The toast appears in the page through the content script. Pages without
// it (browser pages, stores, PDF viewers, tabs open since before install) get
// a short badge on the toolbar button instead.
async function notify(tab, toast) {
  if (!tab || tab.id === undefined || tab.id < 0) return;
  const done = toast.tone !== "error" && !toast.action;
  try {
    await ext.tabs.sendMessage(tab.id, { type: "toast", toast }, { frameId: 0 });
  } catch {
    try {
      await ext.action.setBadgeBackgroundColor({ tabId: tab.id, color: done ? "#0a665f" : "#a03a26" });
      await ext.action.setBadgeText({ tabId: tab.id, text: done ? "✓" : "!" });
      await ext.action.setTitle({ tabId: tab.id, title: toast.text });
      setTimeout(() => {
        ext.action.setBadgeText({ tabId: tab.id, text: "" }).catch(() => undefined);
        ext.action.setTitle({ tabId: tab.id, title: "gloss" }).catch(() => undefined);
      }, 6000);
    } catch {
      // The tab closed in the meantime.
    }
  }
}

async function addSelection(info, tab) {
  if (!await consentGiven()) return showConsent();
  const prepared = prepareWord(info.selectionText);
  if (!prepared.ok) {
    await notify(tab, selectionToast(prepared.reason));
    return;
  }
  const frameId = Number.isInteger(info.frameId) && info.frameId >= 0 ? info.frameId : 0;
  let sentence = null;
  if (tab && Number.isInteger(tab.id) && tab.id >= 0) {
    try {
      const answer = await ext.tabs.sendMessage(tab.id, {
        type: "capture-sentence",
        selectionText: info.selectionText,
      }, { frameId });
      sentence = prepareCaptureSentence(answer?.sentence);
    } catch {
      // Pages without a readable selection still save the explicitly selected word.
    }
  }
  const result = await api.saveWord(prepared.text, undefined, undefined, sentence);
  if (result.ok) router.forgetWords();
  await notify(tab, saveToast(await appMissing(appClosed(result)), prepared.text));
}

// What the extension's own pages need before the person turns checks on. Nothing
// here carries text from a page.
const BEFORE_CONSENT = new Set(["page", "status", "settings.write", "open", "problem-dot", "check-languages",
  "dictionary.list", "dictionary.add", "dictionary.remove"]);

async function respond(message, sender) {
  if (handover) {
    // Which copy has the fields is settled before a page hears anything.
    await handover.ready();
    if (message?.type === "page") handover.refresh();
  }
  if (!BEFORE_CONSENT.has(message?.type) && !await consentGiven()) {
    // Highlight My words and Add to My words, asked for by the person.
    if (sender?.id === ext.runtime.id && ["words", "save"].includes(message?.type)) await showConsent();
    return { ok: false, error: "checks_off" };
  }
  if (message?.type === "local-check") {
    if (sender?.id !== ext.runtime.id) return { ok: false, error: "invalid" };
    const access = await router.authorizeLocal(sender);
    if (!access.ok) return { ok: false, error: access.error };
    try {
      void syncWithMac();
      const dictionaryWords = await readDictionaryWords(ext.storage.local);
      const checked = await handleLocalCheck({ ...message, dictionaryWords });
      const result = checked.ok ? {
        ...checked,
        suggestions: await markDismissedFindings(checked.text, checked.suggestions, new URL(sender.url).origin, ext.storage.local,
          typeof message.lead === "string" ? message.lead.slice(-LEAD_LENGTH) : ""),
      } : checked;
      return TEST_RUNTIME
        ? { ...result, initializationCount: getHarperInitializationCount(), workerBootId: TEST_BOOT_ID }
        : result;
    } catch {
      // The on-device engine may be missing or fail to initialize; never send
      // local text to the cloud as a fallback.
      return TEST_RUNTIME
        ? { ok: false, error: "unavailable", initializationCount: getHarperInitializationCount(), workerBootId: TEST_BOOT_ID }
        : { ok: false, error: "unavailable" };
    }
  }

  if (message?.type === "dictionary.list") {
    if (!optionsPage(sender)) return { ok: false, error: "invalid" };
    await syncWithMac(true);
    return { ok: true, words: await readDictionaryWords(ext.storage.local) };
  }

  if (message?.type === "dictionary.remove") {
    if (!optionsPage(sender)) return { ok: false, error: "invalid" };
    return changeDictionary(message.word, "remove");
  }

  if (message?.type === "dictionary.add") {
    if (!websiteFrame(sender) && !optionsPage(sender)) return { ok: false, error: "invalid" };
    return changeDictionary(message.word, "add");
  }

  if (message?.type === "dismissed-findings") {
    if (!websiteFrame(sender)) return { ok: false, error: "invalid" };
    // A private window leaves nothing behind.
    if (sender.tab.incognito === true) return { ok: true };
    return writeDismissedFindings(message.operation, message.items, new URL(sender.url).origin, ext.storage.local);
  }

  if (message?.type === "check-languages" && !optionsPage(sender)) return { ok: false, error: "invalid" };

  if (message?.type === "settings.write") return writeSettings(message, sender);

  // The writing panel reports a lasting problem: the dot on the toolbar icon
  // stays for that tab while it lasts and goes when it is gone.
  if (message?.type === "problem-dot" && sender?.id === ext.runtime.id && sender.tab?.id !== undefined) {
    try {
      await ext.action.setIcon({ tabId: sender.tab.id, path: message.on === true ? PROBLEM_ICONS : DEFAULT_ICONS });
    } catch {
      // The tab closed in the meantime.
    }
    return { ok: true };
  }

  // Opening a tab is the only action here that is not about the server.
  if (message?.type === "open" && sender?.id === ext.runtime.id) {
    if (message.target === "options") await showOptions();
    else if (message.target === "settings") await openSettings();
    else if (message.target === "fallback") await openSettings("fallback");
    else if (message.target === "writing-models") await openSettings("writing-models");
    else if (message.target === "mac") await openSettings("mac");
    else if (message.target === "get-mac") await ext.tabs.create({ url: MAC_APP_DOWNLOAD_URL });
    else if (message.target === "app") await openApp("/");
    else if (message.target === "sign-in") await openApp("/onboarding");
    else if (message.target === "words") await openApp("/words");
    return { ok: true };
  }
  if (TEST_RUNTIME && message?.type === "test-add-selection") {
    if (sender?.id !== ext.runtime.id || !sender.tab) return { ok: false, error: "invalid" };
    await addSelection({ selectionText: message.selectionText, frameId: sender.frameId }, sender.tab);
    return { ok: true };
  }
  const answer = await router.handle(message, sender);
  // The panel in a page keeps the codes it knows; the popup and the settings
  // page say that the app is missing.
  if (message?.type !== "status") return answer;
  if (answer?.error === "app_closed" && macLink.starting()) return { ...answer, starting: true };
  if (extensionPage(sender)) return appMissing(answer);
  // The window in a page keeps "signed_out" and learns what is really missing.
  if (answer?.error !== "signed_out") return answer;
  const problem = await macAppProblem().catch(() => null);
  return { ...answer, ...(problem === "mac_only" ? { macOnly: true } : problem === "no_app" ? { noApp: true } : {}) };
}

function extensionPage(sender) {
  if (sender?.id !== ext.runtime.id || typeof sender.url !== "string") return false;
  try {
    const url = new URL(sender.url);
    const popup = new URL(ext.runtime.getURL("popup.html"));
    return url.origin === popup.origin && ["/popup.html", "/options.html", "/consent.html"].includes(url.pathname);
  } catch {
    return false;
  }
}

function optionsPage(sender) {
  if (!extensionPage(sender)) return false;
  try {
    return new URL(sender.url).pathname === new URL(ext.runtime.getURL("options.html")).pathname;
  } catch {
    return false;
  }
}

function websiteFrame(sender) {
  if (sender?.id !== ext.runtime.id || !Number.isSafeInteger(sender?.frameId) || sender.frameId < 0
    || !Number.isSafeInteger(sender?.tab?.id) || sender.tab.id < 0 || typeof sender.url !== "string") return false;
  try {
    const url = new URL(sender.url);
    return (url.protocol === "http:" || url.protocol === "https:") && normalizeSite(url.hostname) !== null;
  } catch {
    return false;
  }
}

const SITE_SETTINGS = ["checksOffSite", "checksOffSites", "checksPauseSite", "checksPausedSites"];

// Turning a site off is no reason to forget what other pages are doing.
function afterSettingsChange(keys) {
  if (keys.some((key) => ["appOrigin", "checksEnabled"].includes(key))) router.reset();
  else if (keys.some((key) => SITE_SETTINGS.includes(key))) router.sitesChanged();
}

async function writeSettings(message, sender) {
  if (sender?.id !== ext.runtime.id || !message.patch || typeof message.patch !== "object" || Array.isArray(message.patch)) {
    return { ok: false, error: "invalid" };
  }
  const patch = message.patch;
  if (handover?.replaced() && Object.hasOwn(patch, "checksEnabled")) return { ok: false, error: "replaced" };
  const privileged = Object.hasOwn(patch, "appOrigin") || Object.hasOwn(patch, "checksEnabled") || Object.hasOwn(patch, "checksOffSites");
  if (privileged && !extensionPage(sender)) return { ok: false, error: "invalid" };

  if ((Object.hasOwn(patch, "checksOffSite") || Object.hasOwn(patch, "checksPauseSite")) && !extensionPage(sender)) {
    if (Object.keys(patch).length !== 1 || sender?.frameId !== 0 || typeof sender.url !== "string") {
      return { ok: false, error: "invalid" };
    }
    const siteOp = patch.checksOffSite ?? patch.checksPauseSite;
    try {
      const url = new URL(sender.url);
      if ((url.protocol !== "http:" && url.protocol !== "https:")
        || normalizeSite(siteOp?.host) !== normalizeSite(url.hostname)) {
        return { ok: false, error: "invalid" };
      }
    } catch {
      return { ok: false, error: "invalid" };
    }
  } else if (!extensionPage(sender)) {
    return { ok: false, error: "invalid" };
  }

  const result = await writeSettingsOperation(patch);
  if (result.ok) afterSettingsChange(Object.keys(patch));
  return result;
}

// The browser adds content scripts only to pages opened after the
// installation. Once checks are on, tabs that are already open get the same
// packaged scripts here; without them nothing would check those pages until a
// reload, because the Mac app leaves this browser to the extension.
let startingInTabs = null;
function startInOpenTabs() {
  startingInTabs ??= addToOpenTabs().catch(() => undefined).finally(() => { startingInTabs = null; });
  return startingInTabs;
}

async function addToOpenTabs() {
  const files = ext.runtime.getManifest?.().content_scripts?.[0]?.js;
  if (!files || !ext.scripting) return;
  const tabs = await ext.tabs.query({ url: ["http://*/*", "https://*/*"] });
  await Promise.all(tabs.map(async (tab) => {
    if (!Number.isSafeInteger(tab.id) || tab.discarded) return;
    // A page that answers has the scripts (Firefox adds them by itself).
    const present = await ext.tabs.sendMessage(tab.id, { type: "page-state" }, { frameId: 0 }).then(Boolean, () => false);
    if (present) return;
    // Pages the browser protects, such as its store, refuse; they stay as they are.
    await ext.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files }).catch(() => undefined);
  }));
}

// Whether checks may run after an installation or an update. A new copy asks
// first, once. Firefox has asked already: its own installation window names the
// data, and gloss needs a version that shows it (strict_min_version).
function settleConsent(reason) {
  return queueStorageWrite(async () => {
    const stored = await ext.storage.local.get({ checksEnabled: null, consentAsked: false });
    if (typeof stored.checksEnabled === "boolean") return "answered";
    if (stored.consentAsked) return "open";
    // A copy from before the question worked with checks on and kept no value.
    if (reason === "update" || (IN_FIREFOX && reason === "install")) {
      await ext.storage.local.set({ checksEnabled: true });
      return "answered";
    }
    if (reason !== "install" || handover?.replaced()) return "open";
    await ext.storage.local.set({ consentAsked: true });
    return "ask";
  });
}

async function started(reason) {
  await handover?.ready();
  const consent = await settleConsent(reason);
  if (consent === "ask") await showConsent();
  if (consent === "answered") await startInOpenTabs();
}

ext.runtime.onInstalled.addListener(createMenus);
ext.runtime.onInstalled.addListener((details) => void started(details?.reason).catch(() => undefined));
ext.runtime.onStartup?.addListener(createMenus);
ext.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === ADD_MENU_ID) void addSelection(info, tab).catch(() => undefined);
  else if (info.menuItemId === MENU_ID) void openSelection(info, tab).catch(() => undefined);
});
// sendResponse with `return true` works in every browser; a returned
// promise is not honored everywhere.
ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  respond(message, sender).then(sendResponse, () => sendResponse({ ok: false, error: "unavailable" }));
  return true;
});
ext.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (Object.hasOwn(changes ?? {}, "appOrigin")) {
    // A new server choice must not keep a token or address from the old one.
    forgetEngine();
  }
  // Only the browser switch decides whose fields these are; site and pause changes do not.
  if (Object.hasOwn(changes ?? {}, "checksEnabled")) {
    macLink.setSwitch(changes.checksEnabled?.newValue);
    // The first "Turn on checks": tabs from before it have no scripts yet.
    if (changes.checksEnabled?.newValue === true && typeof changes.checksEnabled.oldValue !== "boolean") {
      void Promise.resolve(handover?.ready()).then(startInOpenTabs);
    }
  }
  afterSettingsChange(Object.keys(changes ?? {}));
});
