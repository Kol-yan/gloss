// The sidebar and the AI pages (Models, Providers, Usage) of the settings
// window. General, Shortcuts and Block list are plain sections handled by
// settings.ts.
import { aiApi } from "./ai-api";
import {
  failedAddKeyState, moreProviders, renderAddKey, renderModels, renderMore, renderOnboarding, renderOnboardingMore, renderProviders, renderUsage,
  type AddKeyState,
} from "./ai-view";
import { errorMessage, invoke, listen } from "./bridge";
import { focusFallbackField } from "./fallback-field";
import { fallbackTaskFromSettingsPage } from "../../src/shared/suggestions/ui/fallback-link";
import type { AiSettingsView, AiTask, AiUsageView } from "../../src/shared/ai-settings";

type Page = "general" | "shortcuts" | "blocklist" | "models" | "providers" | "usage";
const PAGES: readonly Page[] = ["general", "shortcuts", "blocklist", "models", "providers", "usage"];
const LOAD_FAILED = "Could not load your settings. Check that the server is running.";

const root = document.getElementById("ai-root") as HTMLElement | null;
const navButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-nav]"));
const plainPages = Array.from(document.querySelectorAll<HTMLElement>("[data-page]"));

let page: Page = "general";
let task: AiTask = "dictation";
let view: AiSettingsView | null = null;
let usage: AiUsageView | null = null;
let menu: string | null = null;
const notes: Record<string, string> = {};
let modelNote: string | null = null;
let fallbackOpen = false;
let focusFallback = false;
let settingsLoadRevision = 0;
let dialog: { kind: "add"; state: AddKeyState } | { kind: "more"; group: "Dictation" | "Text" } | { kind: "more-all" } | null = null;
let loadError: string | null = null;

// The first-launch keys step. Continue or finding an existing key records that
// it has been seen; there is no previous desktop step to return to from here.
const STEP_SEEN = "gloss.keys-step-seen";
let onboarding = false;

function stepSeen(): boolean {
  try { return localStorage.getItem(STEP_SEEN) === "1"; } catch { return true; }
}

function markStepSeen() {
  try { localStorage.setItem(STEP_SEEN, "1"); } catch { /* the step may then show once more */ }
}

function leaveStep() {
  markStepSeen();
  onboarding = false;
  closeDialog();
  document.body.classList.remove("onboarding");
  show("general");
}

function closeDialog() {
  if (dialog?.kind === "add") dialog.state.key = "";
  dialog = null;
}

// The local learner session is created at the same moment as the first launch, so
// the first answers may fail; ask again a few times before giving up.
let linked = false;
async function startStep() {
  if (stepSeen()) return;
  for (let attempt = 0; attempt < 8 && !onboarding && !linked; attempt++) {
    try {
      view = await aiApi.load();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      continue;
    }
    if (view.providers.some((provider) => provider.keyAdded)) { markStepSeen(); return; }
    // A link that named a page came first: that page stays.
    if (linked) { render(); return; }
    onboarding = true;
    document.body.classList.add("onboarding");
    for (const section of plainPages) section.hidden = true;
    render();
    return;
  }
}

function show(next: Page) {
  if (onboarding) return;
  page = next;
  menu = null;
  for (const button of navButtons) {
    const on = button.dataset.nav === next;
    button.classList.toggle("on", on);
    if (on) button.setAttribute("aria-current", "page"); else button.removeAttribute("aria-current");
  }
  for (const section of plainPages) section.hidden = section.dataset.page !== next;
  if (root) root.hidden = next === "general" || next === "shortcuts" || next === "blocklist";
  if (next === "usage") void refreshUsage();
  if (next === "models" || next === "providers") void refresh();
  render();
}

async function refresh() {
  const revision = ++settingsLoadRevision;
  let nextView: AiSettingsView | null = null;
  try {
    nextView = await aiApi.load();
  } catch {
    if (revision !== settingsLoadRevision) return;
    loadError = LOAD_FAILED;
  }
  if (revision !== settingsLoadRevision) return;
  if (nextView) {
    view = nextView;
    loadError = null;
  }
  render();
  if (focusFallback) focusFallback = false;
}

async function refreshUsage() {
  try {
    usage = await aiApi.usage();
    loadError = null;
  } catch {
    loadError = LOAD_FAILED;
  }
  render();
}

function render() {
  if (!root) return;
  if (onboarding) root.hidden = false;
  if (root.hidden) return;
  let html = "";
  if (onboarding && view) html = renderOnboarding(view, { menu, notes });
  else if (loadError) html = `<p class="error" role="alert">${loadError}</p>`;
  else if (page === "usage") html = usage ? renderUsage(usage) : "";
  else if (!view) html = "";
  else if (page === "models") html = renderModels(view, task, modelNote, fallbackOpen);
  else html = renderProviders(view, { menu, notes });
  if (dialog && view) {
    const current = dialog;
    if (current.kind === "more") html += renderMore(view, current.group);
    else if (current.kind === "more-all") html += renderOnboardingMore(view);
    else {
      const provider = view.providers.find((item) => item.id === current.state.provider);
      if (provider) html += renderAddKey(provider, current.state);
    }
  }
  root.innerHTML = html;
  if (focusFallback) focusFallbackField(root);
  const first = root.querySelector<HTMLElement>(dialog?.kind === "add" ? "#ai-name, #ai-key" : ".scrim button");
  if (dialog) first?.focus();
}

function choiceFrom(value: string | undefined): { provider: string; model: string } | null {
  if (!value) return null;
  const [provider, model] = value.split("|");
  return provider && model ? { provider, model } : null;
}

async function choose(primary: { provider: string; model: string }, backup: { provider: string; model: string } | null) {
  if (!view) return;
  fallbackOpen = false;
  modelNote = null;
  try {
    view = await aiApi.choose(task, primary, backup);
  } catch (failure) {
    modelNote = errorMessage(failure);
  }
  render();
}

async function submitKey(form: HTMLFormElement) {
  if (dialog?.kind !== "add" || !view) return;
  const state = dialog.state;
  const data = new FormData(form);
  const fields = {
    key: String(data.get("key") ?? ""),
    ...(state.provider === "custom" ? { name: String(data.get("name") ?? ""), address: String(data.get("address") ?? "") } : {}),
  };
  state.key = fields.key;
  state.busy = true;
  state.error = null;
  render();
  let result;
  try {
    result = await aiApi.addKey(state.provider, fields);
  } catch (failure) {
    result = { ok: false as const, message: errorMessage(failure) };
  }
  if (result.ok) {
    const provider = state.provider;
    closeDialog();
    await refresh();
    notes[provider] = "Key works";
    render();
    setTimeout(() => { delete notes[provider]; render(); }, 4000);
    return;
  }
  Object.assign(state, failedAddKeyState(state, fields.key, result.message));
  render();
  // Keep the failed key only while this dialog stays open.
  const name = root?.querySelector<HTMLInputElement>("#ai-name");
  const address = root?.querySelector<HTMLInputElement>("#ai-address");
  if (name) name.value = String(fields.name ?? "");
  if (address) address.value = String(fields.address ?? "");
}

async function testKey(provider: string) {
  notes[provider] = "Testing…";
  render();
  try {
    const result = await aiApi.testKey(provider);
    notes[provider] = result.ok ? "Key works" : result.message;
  } catch (failure) {
    notes[provider] = errorMessage(failure);
  }
  render();
  setTimeout(() => { delete notes[provider]; render(); }, 4000);
}

// Clicks the page itself already handled; the page redraws itself while handling
// them, so the event's target may no longer be inside it.
const handled = new WeakSet<Event>();

function onClick(event: Event) {
  handled.add(event);
  const target = (event.target as HTMLElement).closest<HTMLElement>("[data-action]");
  if (!target) {
    if (menu || fallbackOpen) { menu = null; fallbackOpen = false; render(); }
    return;
  }
  const { action, provider, page: pageAttr } = target.dataset;
  switch (action) {
    case "task": task = target.dataset.task as AiTask; modelNote = null; fallbackOpen = false; render(); break;
    case "toggle-fallback": fallbackOpen = !fallbackOpen; render(); break;
    case "set-fallback": {
      const primary = view?.tasks[task].selected;
      if (primary) void choose(primary, choiceFrom(target.dataset.choice));
      break;
    }
    case "go": show(pageAttr as Page); break;
    case "choose": {
      const primary = choiceFrom(target.dataset.choice);
      const backup = view?.tasks[task].backup ?? null;
      if (primary) void choose(primary, backup && backup.provider === primary.provider ? null : backup);
      break;
    }
    case "menu": menu = menu === provider ? null : provider ?? null; render(); break;
    case "add-key":
    case "replace-key":
      menu = null;
      dialog = { kind: "add", state: { provider: provider ?? "", error: null, busy: false } };
      render();
      break;
    case "test-key": menu = null; void testKey(provider ?? ""); break;
    case "remove-key":
      menu = null;
      void aiApi.removeKey(provider ?? "").then((next) => { view = next; render(); },
        (failure) => { loadError = errorMessage(failure); render(); });
      break;
    case "more": {
      const group = target.dataset.group === "Dictation" ? "Dictation" : "Text";
      if (view && moreProviders(view, group).length) { dialog = { kind: "more", group }; render(); }
      break;
    }
    case "more-all": if (view) { dialog = { kind: "more-all" }; render(); } break;
    case "onb-continue": leaveStep(); break;
    case "close": closeDialog(); render(); break;
    case "open-key-page": {
      if (dialog?.kind !== "add") break;
      const state = dialog.state;
      const page = pageAttr ?? "";
      state.linkError = undefined;
      void aiApi.openKeyPage(page).then((opened) => {
        if (!opened) state.linkError = `Could not open this page. Copy https://${page} into your browser.`;
        render();
      }, () => {
        state.linkError = `Could not open this page. Copy https://${page} into your browser.`;
        render();
      });
      break;
    }
    case "test-model": {
      const owner = target.dataset.provider ?? "";
      const model = target.dataset.model ?? "";
      void aiApi.testKey(owner, model).then((result) => { modelNote = result.ok ? "Key works" : result.message; render(); },
        (failure) => { modelNote = errorMessage(failure); render(); });
      break;
    }
    default: break;
  }
}

if (root) {
  root.addEventListener("click", onClick);
  root.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitKey(event.target as HTMLFormElement);
  });
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && dialog) { closeDialog(); render(); return; }
    if (event.key === "Escape" && fallbackOpen) {
      fallbackOpen = false;
      render();
      root.querySelector<HTMLElement>("#ai-fallback")?.focus();
      return;
    }
    const option = (event.target as HTMLElement).closest<HTMLElement>("[data-action=set-fallback]");
    if (option && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const choices = Array.from(root.querySelectorAll<HTMLElement>("[data-action=set-fallback]"));
      const index = choices.indexOf(option);
      choices[(index + (event.key === "ArrowDown" ? 1 : choices.length - 1)) % choices.length]?.focus();
      return;
    }
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-action=choose]");
    if (row && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); row.click(); }
  });
}

// A click anywhere outside the page closes an open key menu.
document.addEventListener("click", (event) => {
  if ((menu || fallbackOpen) && !handled.has(event)) { menu = null; fallbackOpen = false; render(); }
});

for (const button of navButtons) {
  button.addEventListener("click", () => {
    const next = button.dataset.nav as Page;
    if (PAGES.includes(next)) show(next);
  });
}
show("general");
void startStep();

// A `gloss://settings/<page>` link, for example the extension's Open Settings,
// opens this window on that page. Asked once at start for a link that came
// before the window had loaded, and heard for the ones that come later.
function openLinkedPage(name: string | null) {
  const fallbackTask = fallbackTaskFromSettingsPage(name);
  if (fallbackTask) {
    task = fallbackTask;
    fallbackOpen = true;
    focusFallback = true;
    name = "models";
  }
  if (!name || !PAGES.includes(name as Page)) return;
  linked = true;
  markStepSeen();
  if (onboarding) leaveStep();
  show(name as Page);
}
void invoke<string | null>("take_pending_settings_page").then(openLinkedPage).catch(() => {});
void listen<string>("settings-page", (name) => {
  openLinkedPage(name);
  void invoke("take_pending_settings_page").catch(() => {});
}).catch(() => {});
