import { DEFAULT_ORIGIN, originPermission, parseAppOrigin } from "./capture.mjs";
import { DEFAULT_SETTINGS, MAX_OFF_SITES, readSettings } from "./lib/settings.mjs";
import { displayVersion } from "./lib/compat.mjs";
import { accountLines } from "./lib/status.mjs";
import { extensionApi } from "./lib/extension-api.mjs";

const ext = extensionApi.api;
const form = document.querySelector("#settings");
const controls = document.querySelector("#controls");
const input = document.querySelector("#app-origin");
const status = document.querySelector("#status");
const useDefault = document.querySelector("#use-default");
const test = document.querySelector("#test");
const checksEnabled = document.querySelector("#checks-enabled");
const offSites = document.querySelector("#off-sites");
const noOffSites = document.querySelector("#no-off-sites");
const offSitesHelp = document.querySelector("#off-sites-help");
const dictionaryWords = document.querySelector("#dictionary-words");
const noDictionaryWords = document.querySelector("#no-dictionary-words");
const dictionaryStatus = document.querySelector("#dictionary-status");
const checkLanguages = document.querySelector("#check-languages");
const languagesStatus = document.querySelector("#languages-status");

async function send(message) {
  try {
    return (await ext.runtime.sendMessage(message)) ?? { ok: false, error: "unavailable" };
  } catch {
    return { ok: false, error: "unavailable" };
  }
}

function writeError(error) {
  if (error === "limit") {
    return `You can turn checks off on up to ${MAX_OFF_SITES} sites. Turn checks on for one site before adding another.`;
  }
  return "The setting could not be saved. Please try again.";
}

async function currentSettings() {
  return readSettings(await ext.storage.local.get({ ...DEFAULT_SETTINGS, checksOffSites: [], checksPausedSites: {} }));
}

function showOffSites(sites, paused = {}) {
  const pausedHosts = Object.keys(paused);
  const rows = [
    ...sites.map((site) => ({ site, paused: false })),
    ...pausedHosts.filter((site) => !sites.includes(site)).map((site) => ({ site, paused: true })),
  ];
  offSites.replaceChildren(...rows.map(({ site, paused: isPaused }) => {
    const item = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = isPaused ? `${site} (paused for a while)` : site;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary small";
    button.textContent = "Turn on";
    button.setAttribute("aria-label", `Turn writing checks on for ${site}`);
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        if (isPaused) {
          const answer = await send({ type: "settings.write", patch: { checksPauseSite: { host: site, hours: 0 } } });
          if (!answer?.ok) {
            status.textContent = writeError(answer?.error);
            return;
          }
          const settings = await currentSettings();
          showOffSites(settings.checksOffSites, settings.checksPausedSites);
        } else {
          const answer = await send({ type: "settings.write", patch: { checksOffSite: { host: site, off: false } } });
          if (!answer?.ok) {
            status.textContent = writeError(answer?.error);
            return;
          }
          showOffSites(answer.settings.checksOffSites, answer.settings.checksPausedSites ?? {});
        }
        status.textContent = `Writing checks are on for ${site}.`;
      } catch {
        status.textContent = writeError("unavailable");
      } finally {
        button.disabled = false;
      }
    });
    item.append(name, button);
    return item;
  }));
  noOffSites.hidden = rows.length > 0;
  offSitesHelp.textContent = rows.length >= MAX_OFF_SITES
    ? `All ${MAX_OFF_SITES} site exceptions are in use. Turn checks on for one before adding another.`
    : `Exact hostnames, up to ${MAX_OFF_SITES} sites.`;
}

function showDictionary(words) {
  const saved = [...new Set(words.filter((word) => typeof word === "string" && word.length > 0))];
  dictionaryWords.replaceChildren(...saved.map((word) => {
    const item = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = word;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary small";
    button.textContent = "Remove";
    button.setAttribute("aria-label", `Remove ${word} from your personal dictionary`);
    button.addEventListener("click", async () => {
      button.disabled = true;
      dictionaryStatus.textContent = "";
      try {
        const answer = await send({ type: "dictionary.remove", word });
        if (!answer?.ok || !Array.isArray(answer.words)) {
          dictionaryStatus.textContent = "The word could not be removed. Please try again.";
          return;
        }
        showDictionary(answer.words);
        dictionaryStatus.textContent = `Removed ${word} from your personal dictionary.`;
      } catch {
        dictionaryStatus.textContent = "The word could not be removed. Please try again.";
      } finally {
        button.disabled = false;
      }
    });
    item.append(name, button);
    return item;
  }));
  dictionaryWords.hidden = saved.length === 0;
  noDictionaryWords.hidden = saved.length > 0;
}

async function loadDictionary() {
  try {
    const answer = await send({ type: "dictionary.list" });
    if (!answer?.ok || !Array.isArray(answer.words)) {
      dictionaryStatus.textContent = "Saved words could not be loaded. Reload this page to try again.";
      return;
    }
    showDictionary(answer.words);
  } catch {
    dictionaryStatus.textContent = "Saved words could not be loaded. Reload this page to try again.";
  }
}

// The server keeps the languages, so the website and the Mac app show the
// same ones. Without an answer there is nothing to change here.
function showLanguages({ languages, available }, busy = false) {
  const label = (code) => available.find((language) => language.code === code)?.label ?? code;
  const change = async (next) => {
    showLanguages({ languages, available }, true);
    const answer = await send({ type: "check-languages", languages: next });
    showLanguages(answer?.ok ? answer : { languages, available });
    languagesStatus.textContent = answer?.ok ? "" : writeError("unavailable");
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
  const answer = await send({ type: "check-languages" });
  if (answer?.ok) {
    showLanguages(answer);
    languagesStatus.textContent = "";
  } else {
    checkLanguages.replaceChildren();
    languagesStatus.textContent = "Connect gloss to choose languages.";
  }
}

async function loadSettings() {
  try {
    const stored = await ext.storage.local.get({ appOrigin: DEFAULT_ORIGIN });
    input.value = typeof stored.appOrigin === "string" ? stored.appOrigin : DEFAULT_ORIGIN;
    const settings = await currentSettings();
    status.textContent = settings.appOrigin ? "" : "Choose and save a valid server address.";
    checksEnabled.checked = settings.checksEnabled;
    showOffSites(settings.checksOffSites, settings.checksPausedSites);
  } catch {
    status.textContent = "Settings could not be loaded. Save the address you want to use.";
  } finally {
    controls.disabled = false;
    checksEnabled.disabled = false;
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const origin = parseAppOrigin(input.value);
  if (!origin) {
    status.textContent = "Enter an HTTPS origin, or HTTP localhost/127.0.0.1, without a path, query or sign-in details.";
    input.focus();
    return;
  }
  const permission = originPermission(origin);
  controls.disabled = true;
  try {
    const granted = await ext.permissions.contains({ origins: [permission] });
    if (!granted) {
      status.textContent = "Allow website access in your browser's extension settings, then try again.";
      return;
    }
    const answer = await send({ type: "settings.write", patch: { appOrigin: origin } });
    if (!answer?.ok) {
      status.textContent = writeError(answer?.error);
      return;
    }
    input.value = answer.settings.appOrigin;
    status.textContent = "Server address saved.";
  } catch {
    status.textContent = "The address could not be saved. Try again.";
  } finally {
    controls.disabled = false;
  }
});

useDefault.addEventListener("click", () => {
  input.value = DEFAULT_ORIGIN;
  status.textContent = "Default address selected. Save to use it.";
  input.focus();
});

test.addEventListener("click", async () => {
  status.textContent = "Checking…";
  const answer = await send({ type: "status" });
  const lines = accountLines(answer);
  status.textContent = [lines.text, lines.note].filter(Boolean).join(" ");
});

checksEnabled.addEventListener("change", async () => {
  const previous = !checksEnabled.checked;
  checksEnabled.disabled = true;
  try {
    const answer = await send({ type: "settings.write", patch: { checksEnabled: checksEnabled.checked } });
    if (!answer?.ok) {
      checksEnabled.checked = previous;
      status.textContent = writeError(answer?.error);
    }
  } catch {
    checksEnabled.checked = previous;
    status.textContent = writeError("unavailable");
  } finally {
    checksEnabled.disabled = false;
  }
});

document.querySelector("#version").textContent = displayVersion(ext.runtime.getManifest());
window.addEventListener("focus", () => void loadLanguages());
void Promise.all([loadSettings(), loadDictionary(), loadLanguages()]);
