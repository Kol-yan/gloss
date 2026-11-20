import {
  ADD_MENU_ID,
  buildCaptureUrl,
  MENU_ID,
  normalizeSelection,
  originPermission,
  prepareCaptureSentence,
  parseAppOrigin,
  prepareWord,
} from "./capture.mjs";
import { createApi } from "./lib/api.mjs";
import { MAC_APP_PROVIDERS_URL, macAppResponding, resolveSettingsTarget, waitForMacApp } from "./lib/open-settings.mjs";
import { createRouter, saveToast, selectionToast } from "./lib/router.mjs";
import {
  DEFAULT_SETTINGS,
  normalizeSite,
  readDictionaryWords,
  readSettings,
  writeDictionaryWordOperation,
  writeSettingsOperation,
} from "./lib/settings.mjs";
import { getHarperInitializationCount, handleLocalCheck } from "./writing-local-checker.js";

// Firefox exposes promise-based APIs as `browser`; Chrome as `chrome`.
const ext = globalThis.browser ?? globalThis.chrome;
const TEST_RUNTIME = globalThis.__GLOSS_TEST_RUNTIME__ === true;
const TEST_BOOT_ID = TEST_RUNTIME ? crypto.randomUUID() : null;

async function getSettings() {
  return readSettings(await ext.storage.local.get({ ...DEFAULT_SETTINGS, checksOffSites: [] }));
}

async function resolveOrigin(expectedOrigin) {
  try {
    const { appOrigin } = await getSettings();
    if (!appOrigin) return { error: "settings" };
    // A request started for one server must never follow a settings change to
    // another server while retaining the identity context from the first.
    if (expectedOrigin && appOrigin !== expectedOrigin) return { error: "settings" };
    const granted = await ext.permissions.contains({ origins: [originPermission(appOrigin)] });
    return granted && (!expectedOrigin || appOrigin === expectedOrigin)
      ? { origin: appOrigin }
      : { error: granted ? "settings" : "not_allowed" };
  } catch {
    return { error: "settings" };
  }
}

const api = createApi({
  fetch: (...args) => globalThis.fetch(...args),
  resolveOrigin,
  randomId: () => crypto.randomUUID(),
});
const router = createRouter({ api, extensionId: ext.runtime.id, getSettings, randomToken: () => crypto.randomUUID() });

async function createMenus() {
  try {
    await ext.contextMenus.removeAll();
  } catch {
    return;
  }
  // Reading lastError consumes a platform error without logging selection data.
  const done = () => { void ext.runtime.lastError; };
  ext.contextMenus.create({ id: ADD_MENU_ID, title: "Add to My words", contexts: ["selection"] }, done);
  ext.contextMenus.create({ id: MENU_ID, title: "Check with gloss", contexts: ["selection"] }, done);
}

async function showOptions() {
  try {
    await ext.runtime.openOptionsPage();
  } catch {
    // No captured text or page details belong in extension logs.
  }
}

async function closeLaunchTab(tab) {
  if (!Number.isInteger(tab?.id)) return;
  try {
    await ext.tabs.remove(tab.id);
  } catch {
    // The browser may already have closed the handoff tab.
  }
}

async function openSettings() {
  const appWasRunning = await macAppResponding();
  let handoffTab;
  try {
    handoffTab = await ext.tabs.create({ url: MAC_APP_PROVIDERS_URL });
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
  const { appOrigin } = await getSettings();
  if (!appOrigin) return showOptions();
  await ext.tabs.create({ url: `${appOrigin}${path}` });
}

async function openSelection(info) {
  if (normalizeSelection(info.selectionText) === null) return;
  try {
    const settings = await ext.storage.local.get({ appOrigin: DEFAULT_SETTINGS.appOrigin });
    const origin = parseAppOrigin(settings.appOrigin);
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

// The toast appears in the page through the content script. Pages without
// it (browser pages, stores, PDF viewers, tabs open since before install) get
// a short badge on the toolbar button instead.
async function notify(tab, toast) {
  if (!tab || tab.id === undefined || tab.id < 0) return;
  try {
    await ext.tabs.sendMessage(tab.id, { type: "toast", toast }, { frameId: 0 });
  } catch {
    try {
      await ext.action.setBadgeBackgroundColor({ tabId: tab.id, color: toast.tone === "error" ? "#a03a26" : "#0a665f" });
      await ext.action.setBadgeText({ tabId: tab.id, text: toast.tone === "error" ? "!" : "✓" });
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
  await notify(tab, saveToast(result, prepared.text));
}

async function respond(message, sender) {
  if (message?.type === "local-check") {
    if (sender?.id !== ext.runtime.id) return { ok: false, error: "invalid" };
    const access = await router.authorizeLocal(sender);
    if (!access.ok) return { ok: false, error: access.error };
    try {
      const dictionaryWords = await readDictionaryWords(ext.storage.local);
      const result = await handleLocalCheck({ ...message, dictionaryWords });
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
    return { ok: true, words: await readDictionaryWords(ext.storage.local) };
  }

  if (message?.type === "dictionary.remove") {
    if (!optionsPage(sender)) return { ok: false, error: "invalid" };
    return writeDictionaryWordOperation(message.word, "remove");
  }

  if (message?.type === "dictionary.add") {
    if (!websiteFrame(sender)) return { ok: false, error: "invalid" };
    return writeDictionaryWordOperation(message.word, "add");
  }

  if (message?.type === "settings.write") return writeSettings(message, sender);

  // Opening a tab is the only action here that is not about the server.
  if (message?.type === "open" && sender?.id === ext.runtime.id) {
    if (message.target === "options") await showOptions();
    else if (message.target === "settings") await openSettings();
    else if (message.target === "app") await openApp("/");
    else if (message.target === "sign-in") await openApp("/onboarding");
    return { ok: true };
  }
  if (TEST_RUNTIME && message?.type === "test-add-selection") {
    if (sender?.id !== ext.runtime.id || !sender.tab) return { ok: false, error: "invalid" };
    await addSelection({ selectionText: message.selectionText, frameId: sender.frameId }, sender.tab);
    return { ok: true };
  }
  return router.handle(message, sender);
}

function extensionPage(sender) {
  if (sender?.id !== ext.runtime.id || typeof sender.url !== "string") return false;
  try {
    const url = new URL(sender.url);
    const popup = new URL(ext.runtime.getURL("popup.html"));
    const options = new URL(ext.runtime.getURL("options.html"));
    return url.origin === popup.origin && [popup.pathname, options.pathname].includes(url.pathname);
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

async function writeSettings(message, sender) {
  if (sender?.id !== ext.runtime.id || !message.patch || typeof message.patch !== "object" || Array.isArray(message.patch)) {
    return { ok: false, error: "invalid" };
  }
  const patch = message.patch;
  const privileged = Object.hasOwn(patch, "appOrigin") || Object.hasOwn(patch, "checksEnabled") || Object.hasOwn(patch, "checksOffSites");
  if (privileged && !extensionPage(sender)) return { ok: false, error: "invalid" };

  if (Object.hasOwn(patch, "checksOffSite") && !extensionPage(sender)) {
    if (Object.keys(patch).length !== 1 || sender?.frameId !== 0 || typeof sender.url !== "string") {
      return { ok: false, error: "invalid" };
    }
    try {
      const url = new URL(sender.url);
      if ((url.protocol !== "http:" && url.protocol !== "https:")
        || normalizeSite(patch.checksOffSite?.host) !== normalizeSite(url.hostname)) {
        return { ok: false, error: "invalid" };
      }
    } catch {
      return { ok: false, error: "invalid" };
    }
  } else if (!extensionPage(sender)) {
    return { ok: false, error: "invalid" };
  }

  const result = await writeSettingsOperation(patch);
  if (result.ok) router.reset();
  return result;
}

ext.runtime.onInstalled.addListener(createMenus);
ext.runtime.onStartup?.addListener(createMenus);
ext.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === ADD_MENU_ID) void addSelection(info, tab).catch(() => undefined);
  else if (info.menuItemId === MENU_ID) void openSelection(info);
});
// sendResponse with `return true` works in every browser; a returned
// promise is not honored everywhere.
ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  respond(message, sender).then(sendResponse, () => sendResponse({ ok: false, error: "unavailable" }));
  return true;
});
ext.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (["appOrigin", "checksEnabled", "checksOffSites"].some((key) => Object.hasOwn(changes ?? {}, key))) {
    router.reset();
  }
});
