import { MAX_OFF_SITES } from "./lib/settings.mjs";
import { accountLines, checksLine, highlightLine } from "./lib/status.mjs";
import { brandFragment } from "./lib/brand.mjs";
import { extensionApi } from "./lib/extension-api.mjs";

const ext = extensionApi.api;
const $ = (id) => document.getElementById(id);

let tab = null;
let page = null;
let needsWorkspace = false;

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

function showChecks(checks) {
  $("controls-section").hidden = !page?.ok;
  const host = page?.host ?? null;
  $("site").textContent = host ?? "";
  $("site-off").checked = Boolean(host && checks && !checks.offHere);
  $("site-off").disabled = !checks || !host || Boolean(checks.isApp);
  $("checks-status").replaceChildren(brandFragment(checksLine(checks, page?.editor ?? null)));
}

// There is no sign-in screen anywhere: a browser without a gloss session gets
// one from the site itself, so the popup offers a single way forward.
async function loadAccount() {
  const status = await send({ type: "status" });
  const lines = accountLines(status);
  $("account").replaceChildren(brandFragment(lines.text));
  $("account-note").replaceChildren(brandFragment(lines.note));
  $("account-note").hidden = !lines.note;
  $("open-app-row").hidden = !lines.openApp;
  needsWorkspace = lines.openApp;
  $("highlight").disabled = needsWorkspace || !page?.ok;
  if (needsWorkspace) {
    $("highlight").checked = false;
    $("highlight-status").textContent = "Open gloss in this browser to use My words.";
  }
}

async function init() {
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
  showChecks(page.checks);
}

$("highlight").addEventListener("change", async () => {
  const on = $("highlight").checked;
  $("highlight").disabled = true;
  $("highlight-status").textContent = on ? "Looking for My words…" : "";
  const answer = await tabMessage({ type: "highlight", on });
  showHighlight(answer?.ok ? answer.highlight : { on: false, error: "unavailable" });
  $("highlight").disabled = false;
});

$("site-off").addEventListener("change", async () => {
  const siteToggle = $("site-off");
  const previousChecked = !siteToggle.checked;
  const off = !siteToggle.checked;
  const host = page?.host;
  if (!host) return;
  siteToggle.disabled = true;
  try {
    const answer = await send({ type: "settings.write", patch: { checksOffSite: { host, off } } });
    if (!answer?.ok) {
      siteToggle.checked = previousChecked;
      $("checks-status").textContent = answer?.error === "limit"
        ? `You have turned checks off on the maximum of ${MAX_OFF_SITES} sites. Turn checks on for one site in Settings before adding another.`
        : "The setting could not be saved. Please try again.";
      return;
    }
    if (page) page.checks = { ...page.checks, offHere: off, on: !off && !page.checks.globalOff && !page.checks.isApp };
    showChecks(page?.checks ?? null);
  } catch {
    siteToggle.checked = previousChecked;
    $("checks-status").textContent = "The setting could not be saved. Please try again.";
  } finally {
    siteToggle.disabled = !page?.checks || !host || Boolean(page.checks.isApp);
  }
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

void init();
