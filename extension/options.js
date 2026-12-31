import { DEFAULT_ORIGIN, originPermission, parseAppOrigin } from "./capture.mjs";
import { DEFAULT_SETTINGS, MAX_OFF_SITES, displaySite, readSettings, siteFromInput } from "./lib/settings.mjs";
import { MAX_DICTIONARY_WORDS, normalizeDictionaryWord } from "./lib/dictionary.mjs";
import { brandFragment } from "./lib/brand.mjs";
import { displayVersion } from "./lib/compat.mjs";
import { runsOnMac } from "./lib/platform.mjs";
import { MAC_ONLY, connectionProblem } from "./lib/status.mjs";
import { extensionApi } from "./lib/extension-api.mjs";
import { followAppearance } from "./lib/theme.mjs";
// The package build writes this file from the shared status line.
import { STATUS_LINE_CSS, renderStatusLine, statusLineFor } from "./lib/status-line.mjs";

const ext = extensionApi.api;
followAppearance();
const $ = (selector) => document.querySelector(selector);
const controls = $("#controls");
const originInput = $("#app-origin");
const status = $("#status");
const checksEnabled = $("#checks-enabled");
const offSites = $("#off-sites");
const newSite = $("#new-site");
const dictionaryWords = $("#dictionary-words");
const newWord = $("#new-word");
const checkLanguages = $("#check-languages");
const languagesStatus = $("#languages-status");

const style = document.createElement("style");
style.textContent = STATUS_LINE_CSS;
document.head.append(style);

async function send(message) {
  try {
    return (await ext.runtime.sendMessage(message)) ?? { ok: false, error: "unavailable" };
  } catch {
    return { ok: false, error: "unavailable" };
  }
}

// One place for a problem beside the thing it is about.
function say(place, problem, onAction) {
  const line = problem ? statusLineFor(problem) : null;
  place.replaceChildren(...(line ? [renderStatusLine(line, { bare: true, onAction })] : []));
}

function notSaved(place, error, limit, again) {
  say(place, {
    kind: "not_saved",
    reason: error === "limit" ? limit : "The browser did not save the change.",
  }, again);
}

function help(place, text) {
  const words = document.createElement("span");
  words.className = "tb";
  words.setAttribute("role", "tooltip");
  words.textContent = text;
  place.setAttribute("aria-label", text);
  place.replaceChildren("?", words);
}

async function currentSettings() {
  return readSettings(await ext.storage.local.get({ ...DEFAULT_SETTINGS, checksOffSites: [], checksPausedSites: {} }));
}

function row(text, action, label, run) {
  const item = document.createElement("li");
  const name = document.createElement("span");
  name.textContent = text;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary small";
  button.textContent = action;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await run();
    } finally {
      button.disabled = false;
    }
  });
  item.append(name, button);
  return item;
}

function showOffSites({ checksOffSites: sites, checksPausedSites: paused = {} }) {
  const pausedOnly = Object.keys(paused).filter((site) => !sites.includes(site));
  offSites.replaceChildren(
    ...sites.map((site) => row(displaySite(site), "Turn on", `Turn writing checks on for ${displaySite(site)}`,
      () => writeSite({ checksOffSite: { host: site, off: false } }))),
    ...pausedOnly.map((site) => row(`${displaySite(site)} (paused for a while)`, "Turn on", `Turn writing checks on for ${displaySite(site)}`,
      () => writeSite({ checksPauseSite: { host: site, hours: 0 } }))),
  );
}

async function writeSite(patch) {
  const place = $("#sites-problem");
  say(place, null);
  const answer = await send({ type: "settings.write", patch });
  if (!answer?.ok) {
    notSaved(place, answer?.error, `Checks can be off on up to ${MAX_OFF_SITES} sites. Turn them on for one first.`, () => void writeSite(patch));
    return false;
  }
  showOffSites(answer.settings);
  return true;
}

$("#add-site").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!newSite.value.trim()) return;
  const host = siteFromInput(newSite.value);
  if (!host) {
    say($("#sites-problem"), { kind: "not_a_site" });
    return;
  }
  if (await writeSite({ checksOffSite: { host, off: true } })) newSite.value = "";
});

function showDictionary(words) {
  dictionaryWords.replaceChildren(...words.map((word) => row(word, "Remove", `Remove ${word}`, () => changeWord("remove", word))));
  dictionaryWords.hidden = words.length === 0;
  $("#no-dictionary-words").hidden = words.length > 0;
}

async function changeWord(operation, word) {
  const place = $("#dictionary-problem");
  say(place, null);
  const answer = await send({ type: `dictionary.${operation}`, word });
  if (!answer?.ok || !Array.isArray(answer.words)) {
    notSaved(place, answer?.error, `The dictionary holds up to ${MAX_DICTIONARY_WORDS.toLocaleString("en-US")} words. Remove one first.`,
      () => void changeWord(operation, word));
    return false;
  }
  showDictionary(answer.words);
  return true;
}

$("#add-word").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!newWord.value.trim()) return;
  const word = normalizeDictionaryWord(newWord.value);
  if (!word) {
    say($("#dictionary-problem"), { kind: "not_one_word" });
    return;
  }
  if (await changeWord("add", word)) newWord.value = "";
});

async function loadDictionary() {
  const answer = await send({ type: "dictionary.list" });
  if (answer?.ok && Array.isArray(answer.words)) showDictionary(answer.words);
}

// The server keeps the languages, so the website and the Mac app show the
// same ones. Without an answer there is nothing to change here.
function showLanguages({ languages, available }, busy = false) {
  const label = (code) => available.find((language) => language.code === code)?.label ?? code;
  const change = async (next) => {
    showLanguages({ languages, available }, true);
    const answer = await send({ type: "check-languages", languages: next });
    showLanguages(answer?.ok ? answer : { languages, available });
    languagesStatus.textContent = answer?.ok ? "" : "The languages were not saved. Try again.";
  };
  const chips = languages.map((code) => {
    const chip = document.createElement("span");
    chip.className = "language-chip";
    chip.textContent = label(code);
    if (code !== "en") {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "\u00d7";
      remove.disabled = busy;
      remove.setAttribute("aria-label", `Remove ${label(code)}`);
      remove.addEventListener("click", () => void change(languages.filter((other) => other !== code)));
      chip.append(remove);
    }
    return chip;
  });
  const rest = available.filter(({ code }) => !languages.includes(code));
  const add = document.createElement("select");
  add.disabled = busy;
  add.setAttribute("aria-label", "Add a language to check");
  add.append(new Option("Add language", ""), ...rest.map(({ code, label: name }) => new Option(name, code)));
  add.addEventListener("change", () => { if (add.value) void change([...languages, add.value]); });
  checkLanguages.replaceChildren(...chips, ...(rest.length > 0 ? [add] : []));
}

async function loadLanguages() {
  // Only AI checks other languages, and here nothing can bring it.
  if (macOnly) return;
  const answer = await send({ type: "check-languages" });
  if (answer?.ok) {
    showLanguages(answer);
    languagesStatus.textContent = "";
  } else {
    checkLanguages.replaceChildren();
    languagesStatus.textContent = "Open gloss to choose languages.";
  }
}

// The line looks again by itself, so an app that starts or quits shows here.
const RECHECK_MS = 2_000;
const RECHECK_CONNECTED_MS = 15_000;
let shownConnection = "";
let connected = false;
let connectionTimer;
let macOnly = false;

function onConnectionAction(id, problem) {
  if (id === "open-gloss") void send({ type: "open", target: problem.kind === "signed_out" ? "app" : "mac" });
  else void loadConnection();
}

async function loadConnection() {
  clearTimeout(connectionTimer);
  const settings = await currentSettings().catch(() => ({ appOrigin: null }));
  // The default address and an address on this computer look for the app first.
  const mac = await runsOnMac(ext.runtime);
  const usesMac = mac && (settings.appOrigin === DEFAULT_ORIGIN || /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|$)/u.test(settings.appOrigin ?? ""));
  const answer = await send({ type: "status" });
  macOnly = answer?.error === "mac_only";
  const problem = connectionProblem(answer, usesMac);
  const next = JSON.stringify([problem, usesMac, macOnly]);
  // An unchanged line is left alone: focus and a screen reader stay put.
  if (next !== shownConnection) {
    shownConnection = next;
    if (macOnly) $("#connection").replaceChildren(brandFragment(MAC_ONLY));
    else say($("#connection"), problem, (id) => onConnectionAction(id, problem));
    $("#languages").hidden = macOnly;
    const toMac = problem.kind === "connected" ? problem.to === "mac" : usesMac;
    $("#get-mac").hidden = problem.kind !== "not_connected" || !problem.canOpen;
    help($("#checks-help"), macOnly
      ? "Your text is checked inside this browser and not sent anywhere. Password fields are never checked."
      : `When you pause typing, the sentences you changed go to ${toMac ? "gloss on this Mac" : "the address under Advanced"}. Password fields are never checked.`);
    help($("#dictionary-help"), toMac
      ? "gloss does not mark these words, on this Mac and in your browser."
      : "gloss does not mark these words in this browser.");
    const isConnected = problem.kind === "connected";
    // The app keeps the languages and the dictionary: read them once it answers.
    if (isConnected !== connected) void Promise.all([loadLanguages(), loadDictionary()]);
    connected = isConnected;
  }
  connectionTimer = setTimeout(() => void loadConnection(), connected || macOnly ? RECHECK_CONNECTED_MS : RECHECK_MS);
}

async function loadSettings() {
  try {
    const stored = await ext.storage.local.get({ appOrigin: DEFAULT_ORIGIN });
    originInput.value = typeof stored.appOrigin === "string" ? stored.appOrigin : DEFAULT_ORIGIN;
    const settings = await currentSettings();
    checksEnabled.checked = settings.checksEnabled;
    showOffSites(settings);
  } catch {
    $("#checks-problem").textContent = "The saved settings did not open. Reload this page.";
  } finally {
    controls.disabled = false;
    checksEnabled.disabled = false;
  }
}

$("#settings").addEventListener("submit", async (event) => {
  event.preventDefault();
  const origin = parseAppOrigin(originInput.value);
  if (!origin) {
    status.textContent = "Enter an HTTPS address, or HTTP on localhost or 127.0.0.1, without a path.";
    originInput.focus();
    return;
  }
  controls.disabled = true;
  try {
    if (!await ext.permissions.contains({ origins: [originPermission(origin)] })) {
      status.textContent = "Allow website access in your browser's extension settings, then try again.";
      return;
    }
    const answer = await send({ type: "settings.write", patch: { appOrigin: origin } });
    if (!answer?.ok) {
      status.textContent = "The address was not saved. Try again.";
      return;
    }
    originInput.value = answer.settings.appOrigin;
    status.textContent = "Server address saved.";
    void loadConnection();
  } catch {
    status.textContent = "The address was not saved. Try again.";
  } finally {
    controls.disabled = false;
  }
});

$("#use-default").addEventListener("click", () => {
  originInput.value = DEFAULT_ORIGIN;
  status.textContent = "Save to use the default address.";
  originInput.focus();
});

async function writeChecksEnabled(on) {
  const place = $("#checks-problem");
  say(place, null);
  checksEnabled.disabled = true;
  const answer = await send({ type: "settings.write", patch: { checksEnabled: on } });
  checksEnabled.checked = answer?.ok ? on : !on;
  if (!answer?.ok) notSaved(place, answer?.error, "", () => void writeChecksEnabled(on));
  checksEnabled.disabled = false;
}
checksEnabled.addEventListener("change", () => writeChecksEnabled(checksEnabled.checked));

// The popup and "Add to dictionary" on a page change these while this is open.
ext.storage.onChanged?.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.dictionaryWords) showDictionary(changes.dictionaryWords.newValue ?? []);
  if (changes.checksOffSites || changes.checksPausedSites || changes.checksEnabled) void loadSettings();
});

$("#version").textContent = displayVersion(ext.runtime.getManifest());
window.addEventListener("focus", () => {
  void loadConnection();
  if (connected) void Promise.all([loadLanguages(), loadDictionary()]);
});
void Promise.all([loadSettings(), loadDictionary(), loadLanguages(), loadConnection()]);
