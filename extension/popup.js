import { MAX_OFF_SITES, displaySite } from "./lib/settings.mjs";
import { REPLACED, accountLines, checksLine, extensionSwitchLine, highlightLine } from "./lib/status.mjs";
import { brandFragment } from "./lib/brand.mjs";
import { displayVersion } from "./lib/compat.mjs";
import { extensionApi } from "./lib/extension-api.mjs";
import { runsOnMac } from "./lib/platform.mjs";
import { followAppearance } from "./lib/theme.mjs";

const ext = extensionApi.api;
followAppearance();
const $ = (id) => document.getElementById(id);
const browserChecks = $("browser-checks");
const browserChecksStatus = $("browser-checks-status");

let tab = null;
let page = null;
let needsWorkspace = false;
let mac = true;

async function send(message) {
  try {
    return (await ext.runtime.sendMessage(message)) ?? { ok: false, error: "unavailable" };
  } catch {
    return { ok: false, error: "unavailable" };
  }
}

// The popup learns about the page from its content script, so it needs no
// permission to read tab addresses.
async function tabMessage(message) {
  if (!tab || tab.id === undefined) return null;
  try {
    return await ext.tabs.sendMessage(tab.id, message, { frameId: 0 });
  } catch {
    return null;
  }
}

function showHighlight(state) {
  $("highlight").checked = Boolean(state?.on);
  $("highlight-status").replaceChildren(brandFragment(highlightLine(state)));
}

function siteButton(label, run) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const answer = await run();
      if (answer && answer.ok === false) {
        $("checks-status").textContent = answer.error === "limit"
          ? `You have turned checks off on the maximum of ${MAX_OFF_SITES} sites. Turn checks on for one site in Settings before adding another.`
          : "The setting could not be saved. Please try again.";
        return;
      }
      await refreshSite();
    } catch {
      $("checks-status").textContent = "The setting could not be saved. Please try again.";
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

async function refreshSite() {
  page = await tabMessage({ type: "page-state" });
  if (!page?.ok) page = null;
  showChecks(page?.checks ?? null);
}

function withBrowserSwitch(checks) {
  if (!checks) return checks;
  // The content script applies storage changes asynchronously. Recompute the
  // browser-wide part from the switch we just confirmed, then derive `on` from
  // the page flags. This covers both stale on -> off and stale globalOff -> on.
  const globalOff = browserChecks.checked !== true;
  return {
    ...checks,
    globalOff,
    on: !globalOff && !checks.offHere && !checks.pausedHere && !checks.isApp,
  };
}

function showChecks(checks) {
  checks = withBrowserSwitch(checks);
  $("controls-section").hidden = !page?.ok;
  const host = page?.host ?? null;
  const site = displaySite(host);
  const buttons = $("site-buttons");
  buttons.replaceChildren();
  $("checks-status").replaceChildren(brandFragment(checksLine(checks, page?.editor ?? null, mac, page?.refused ?? null)));
  if (!checks || !host || !site || checks.isApp) return;
  if (checks.on) {
    buttons.append(
      siteButton(`Turn off on ${site}`, () => send({ type: "settings.write", patch: { checksOffSite: { host, off: true } } })),
      siteButton(`Turn off on ${site} for 1 hour`, () => send({ type: "settings.write", patch: { checksPauseSite: { host, hours: 1 } } })),
    );
  } else if (checks.offHere || checks.pausedHere) {
    buttons.append(
      siteButton(`Turn checks on for ${site}`, async () => {
        if (checks.offHere) {
          const cleared = await send({ type: "settings.write", patch: { checksOffSite: { host, off: false } } });
          if (!cleared?.ok) return cleared;
        }
        if (checks.pausedHere) {
          const resumed = await send({ type: "settings.write", patch: { checksPauseSite: { host, hours: 0 } } });
          if (!resumed?.ok) return resumed;
        }
        return { ok: true };
      }),
    );
  }
}

function showBrowserChecks(enabled) {
  browserChecks.checked = enabled;
  browserChecksStatus.textContent = extensionSwitchLine(enabled, mac);
}

// The browser-wide switch belongs to the browser profile, not to the page, so
// it stays available even when the current tab cannot run the content script.
// Without an answer to the first question (consent.html) there is no switch
// yet, only the button that turns checks on; then this returns false.
async function loadBrowserChecks() {
  browserChecks.disabled = true;
  let enabled = null;
  try {
    enabled = (await ext.storage.local.get({ checksEnabled: null }))?.checksEnabled ?? null;
  } catch {
    // Unknown is not "on".
  }
  const answered = typeof enabled === "boolean";
  $("checks-off").hidden = answered;
  $("main").hidden = !answered;
  if (!answered) return false;
  showBrowserChecks(enabled);
  browserChecks.disabled = false;
  return true;
}

// There is no sign-in screen anywhere: a browser without a gloss session gets
// one from the site itself, so the popup offers a single way forward.
// While there is no connection the line looks again, so an app that starts
// shows up in an open popup.
const RECHECK_MS = 2_000;
const CONNECTION_ERRORS = ["no_app", "app_closed", "unavailable", "unreachable"];

let account = null;

async function loadAccount() {
  account = await send({ type: "status" });
  showAccount();
  if (CONNECTION_ERRORS.includes(account?.error)) setTimeout(() => void loadAccount(), RECHECK_MS);
}

function showAccount() {
  if (!account) return;
  const lines = accountLines(account, browserChecks.checked);
  $("account").replaceChildren(brandFragment(lines.text));
  $("account-note").replaceChildren(brandFragment(lines.note));
  $("account-note").hidden = !lines.note;
  $("open-app-row").hidden = !lines.openApp && !lines.getMac;
  $("open-app").hidden = !lines.openApp;
  $("get-mac").hidden = !lines.getMac;
  needsWorkspace = Boolean(lines.openApp || lines.getMac || lines.macOnly);
  $("highlight-row").hidden = Boolean(lines.macOnly);
  $("highlight").disabled = needsWorkspace || !page?.ok;
  if (needsWorkspace) {
    $("highlight").checked = false;
    // Without the app the line above has said it already.
    $("highlight-status").textContent = lines.getMac || lines.macOnly ? "" : "Open gloss in this browser to use My words.";
  }
}

async function init() {
  mac = await runsOnMac(ext.runtime);
  if (!await loadBrowserChecks()) return;
  void loadAccount();
  try {
    [tab] = await ext.tabs.query({ active: true, currentWindow: true });
    tab ??= null;
  } catch {
    tab = null;
  }
  page = await tabMessage({ type: "page-state" });
  if (!page?.ok) {
    page = null;
    $("highlight-status").replaceChildren(brandFragment("gloss cannot run on this page. If the page was open before gloss was installed or updated, reload it."));
    showChecks(null);
    return;
  }
  $("highlight").disabled = needsWorkspace;
  showHighlight(page.highlight);
  showAccount();
  showChecks(page.checks);
}

$("turn-on").addEventListener("click", async () => {
  $("turn-on").disabled = true;
  const answer = await send({ type: "settings.write", patch: { checksEnabled: true } });
  $("turn-on").disabled = false;
  if (answer?.ok) await init();
  else $("checks-off-note").textContent = answer?.error === "replaced" ? REPLACED : "The setting could not be saved. Please try again.";
});

browserChecks.addEventListener("change", async () => {
  const on = browserChecks.checked;
  const previous = !on;
  browserChecks.disabled = true;
  try {
    const answer = await send({ type: "settings.write", patch: { checksEnabled: on } });
    if (!answer?.ok) {
      browserChecks.checked = previous;
      browserChecksStatus.textContent = answer?.error === "replaced" ? REPLACED : "The setting could not be saved. Please try again.";
      return;
    }
    showBrowserChecks(on);
    showAccount();
    if (page?.checks) showChecks(page.checks);
    await refreshSite();
  } catch {
    browserChecks.checked = previous;
    browserChecksStatus.textContent = "The setting could not be saved. Please try again.";
  } finally {
    browserChecks.disabled = false;
  }
});

$("highlight").addEventListener("change", async () => {
  const on = $("highlight").checked;
  $("highlight").disabled = true;
  $("highlight-status").textContent = on ? "Looking for My words…" : "";
  const answer = await tabMessage({ type: "highlight", on });
  showHighlight(answer?.ok ? answer.highlight : { on: false, error: "unavailable" });
  $("highlight").disabled = false;
});

$("settings").addEventListener("click", async () => {
  try {
    await ext.runtime.openOptionsPage();
  } finally {
    window.close();
  }
});

$("open-app").addEventListener("click", async () => {
  await send({ type: "open", target: "app" });
  window.close();
});

$("get-mac").addEventListener("click", async () => {
  await send({ type: "open", target: "get-mac" });
  window.close();
});

$("version").textContent = displayVersion(ext.runtime.getManifest());
void init();
