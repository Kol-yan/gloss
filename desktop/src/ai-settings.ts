// The sidebar and the AI pages (Models, Providers, Usage) of the settings
// window. General, Shortcuts and Block list are plain sections handled by
// settings.ts.
import { providersToLoad } from "./provider-load";
import { aiApi, type AiProviderModelsView } from "./ai-api";
import {
  failedAddKeyState, moreProviders, renderAddKey, renderModels, renderMore, renderOnboarding, renderOnboardingMore, renderProviders, renderUsage,
  type AddKeyState, type ModelStatus,
} from "./ai-view";
import { errorMessage, invoke, listen } from "./bridge";
import { focusFallbackField } from "./fallback-field";
import type { Overview } from "./types";
import { dedupeModels, handlePickerKey, isPresetValue, nextBackupForPrimary, orderedChoiceKeys, pickerKey, planProbe, positionPicker,
  humanModelName, type PickerModel, type PickerPlacement, type PickerProviderState } from "./model-picker";
import { fallbackTaskFromSettingsPage } from "../../src/shared/suggestions/ui/fallback-link";
import { LOCAL_NO_KEY, LOCAL_PROVIDER, sameModelId, type AiSettingsView, type AiTask, type AiUsageView } from "../../src/shared/ai-settings";

type Page = "general" | "shortcuts" | "blocklist" | "models" | "providers" | "usage";
const PAGES: readonly Page[] = ["general", "shortcuts", "blocklist", "models", "providers", "usage"];
const LOAD_FAILED = "Could not load your settings. Check that the server is running.";

const root = document.getElementById("ai-root") as HTMLElement | null;
const navButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-nav]"));
const plainPages = Array.from(document.querySelectorAll<HTMLElement>("[data-page]"));

let page: Page = "general";
let task: AiTask = "dictation";
let view: AiSettingsView | null = null;
let modelBaseView: AiSettingsView | null = null;
const providerModelsByTask = new Map<AiTask, Map<string, AiProviderModelsView>>();
const providerStatesByTask = new Map<AiTask, PickerProviderState[]>();
let usage: AiUsageView | null = null;
let menu: string | null = null;
const notes: Record<string, string> = {};
// The one status line under the model card: a test that runs or just ended,
// or a save that failed.
let modelStatus: ModelStatus | null = null;
let fallbackOpen = false;
let modelsOpen = false;
let pickerQuery = "";
let pickerActive = 0;
// Where the open picker sits stays fixed while it is open, so typing a search
// never makes it jump; it opens with the chosen model in view.
let pickerPlacement: PickerPlacement | null = null;
let revealSelected = false;
let focusSearch: "main" | "fallback" | null = null;
let searchCaret = 0;
// The preset paste field inside the OpenRouter group. The value stays while
// the picker is open; an invalid value stays with its reason.
let presetOpen = false;
let presetValue = "";
let presetError: string | null = null;
let presetCaret = 0;
let focusPreset: "main" | "fallback" | null = null;
// After a choice is saved the focus returns to the button that opened the picker.
let focusTrigger: string | null = null;
// Guards late saves and probes: only the latest choice for the current task
// may render or probe.
let chooseGeneration = 0;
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
let stepAsking = false;
async function startStep() {
  if (stepSeen() || stepAsking) return;
  stepAsking = true;
  try {
    await askForStep();
  } finally {
    stepAsking = false;
  }
}

async function askForStep() {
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
  if (next !== "models") ++settingsLoadRevision;
  if (next !== page) modelStatus = null;
  page = next;
  menu = null;
  closePickers();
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

function closePickers() {
  fallbackOpen = false;
  modelsOpen = false;
  pickerQuery = "";
  pickerActive = 0;
  pickerPlacement = null;
  revealSelected = false;
  focusSearch = null;
  presetOpen = false;
  presetValue = "";
  presetError = null;
  focusPreset = null;
}

// The visible picker choices in actual rendered DOM order, so keyboard
// navigation always matches what the person sees (Same model first). The
// preset row carries no data-choice and stays out of the arrow-key list.
function domPickerChoices(kind: "main" | "fallback"): string[] {
  if (!root) return [];
  const scope = kind === "main" ? "ai-model-picker" : "ai-fallback-picker";
  return orderedChoiceKeys(Array.from(root.querySelectorAll<HTMLElement>(`#${scope} .model-option[data-choice]`)));
}

// When the engine cannot open the saved data, that is the reason to show here
// too, not a hint about the server.
async function loadProblem(): Promise<string> {
  try {
    return (await invoke<Overview>("get_overview")).engineProblem ?? LOAD_FAILED;
  } catch {
    return LOAD_FAILED;
  }
}

async function refresh() {
  const revision = ++settingsLoadRevision;
  const choiceRevision = chooseGeneration;
  let nextView: AiSettingsView | null = null;
  try {
    nextView = await aiApi.load();
  } catch {
    const problem = await loadProblem();
    if (revision !== settingsLoadRevision || choiceRevision !== chooseGeneration) return;
    loadError = problem;
  }
  if (revision !== settingsLoadRevision || choiceRevision !== chooseGeneration) return;
  if (nextView) {
    modelBaseView = nextView;
    providerModelsByTask.clear();
    providerStatesByTask.clear();
    view = withProviderModels(nextView);
    loadError = null;
  }
  render();
  if (focusFallback) focusFallback = false;
  if (nextView && page === "models") void loadProviderModelsForTask(nextView, task, revision);
}

function withProviderModels(base: AiSettingsView): AiSettingsView {
  const tasks = { ...base.tasks };
  for (const taskId of ["dictation", "writing", "practice", "answers"] as const) {
    const data = base.tasks[taskId];
    if (!data) continue;
    const providerResults = providerModelsByTask.get(taskId);
    const models = dedupeModels([
      ...data.models as PickerModel[],
      ...((data as { allModels?: PickerModel[] }).allModels ?? []),
      ...Array.from(providerResults?.values() ?? []).flatMap((result) => result.models as PickerModel[]),
    ]);
    const primary = data.selected;
    const fallbackModels = primary
      ? models.filter((model) => model.provider !== primary.provider || !sameModelId(model, primary))
        .map((model) => ({ ...model, sameModel: sameModelId(model, primary) }))
        .sort((left, right) => Number(right.sameModel) - Number(left.sameModel))
      : [];
    tasks[taskId] = { ...data, allModels: models, fallbackModels };
  }
  return { ...base, tasks };
}

function providerGroupForTask(taskId: AiTask): "Dictation" | "Text" {
  return taskId === "dictation" ? "Dictation" : "Text";
}

async function loadProviderModelsForTask(base: AiSettingsView, taskId: AiTask, revision: number) {
  const group = providerGroupForTask(taskId);
  const connected = providersToLoad(base.providers, group, taskId);
  const results = providerModelsByTask.get(taskId) ?? new Map<string, AiProviderModelsView>();
  providerModelsByTask.set(taskId, results);
  const states = connected.flatMap<PickerProviderState>((provider) => {
    const result = results.get(provider.id);
    return result?.status === "failed"
      ? [{ provider: provider.id, providerName: provider.name, state: "failed" as const }]
      : result ? [] : [{ provider: provider.id, providerName: provider.name, state: "loading" as const }];
  });
  providerStatesByTask.set(taskId, states);
  if (taskId === task) render();
  await Promise.all(connected.filter((provider) => !results.has(provider.id)).map(async (provider) => {
    let result: AiProviderModelsView;
    try {
      result = await aiApi.loadProviderModels(provider.id, taskId);
    } catch {
      result = { status: "failed", models: [] };
    }
    if (revision !== settingsLoadRevision || page !== "models" || task !== taskId) return;
    results.set(provider.id, result);
    const remaining = connected.flatMap<PickerProviderState>((item) => {
      const current = results.get(item.id);
      return current?.status === "failed"
        ? [{ provider: item.id, providerName: item.name, state: "failed" as const }]
        : current ? [] : [{ provider: item.id, providerName: item.name, state: "loading" as const }];
    });
    providerStatesByTask.set(taskId, remaining);
    if (modelBaseView) view = withProviderModels(modelBaseView);
    render();
  }));
}

async function refreshUsage() {
  try {
    usage = await aiApi.usage();
    loadError = null;
  } catch {
    loadError = await loadProblem();
  }
  render();
}

// Pins the open picker to the viewport: as wide as the model card, below or
// above its button, or over the page under the task title.
function placePicker() {
  if (!root || (!modelsOpen && !fallbackOpen)) return;
  const id = modelsOpen ? "ai-model-picker" : "ai-fallback-picker";
  const popover = root.querySelector<HTMLElement>(`#${id}`);
  const trigger = root.querySelector<HTMLElement>(modelsOpen ? '[data-action="toggle-models"]' : "#ai-fallback");
  const card = root.querySelector<HTMLElement>("#ai-model-card");
  const head = root.querySelector<HTMLElement>(".models-head");
  if (!popover || !trigger || !card) return;
  if (pickerPlacement === null && head && head.getBoundingClientRect().top < 0) head.scrollIntoView?.({ block: "start" });
  const box = trigger.getBoundingClientRect();
  const column = card.getBoundingClientRect();
  const geometry = positionPicker(
    { top: box.top, bottom: box.bottom },
    { left: column.left, width: column.width },
    head ? head.getBoundingClientRect().bottom : 0,
    { width: window.innerWidth, height: window.innerHeight },
    popover.offsetHeight || 400,
    { placement: pickerPlacement, keepTrigger: fallbackOpen });
  pickerPlacement = geometry.placement;
  popover.style.top = geometry.top === null ? "auto" : `${geometry.top}px`;
  popover.style.bottom = geometry.bottom === null ? "auto" : `${geometry.bottom}px`;
  popover.style.left = `${geometry.left}px`;
  popover.style.width = `${geometry.width}px`;
  popover.style.maxHeight = `${geometry.maxHeight}px`;
  popover.dataset.placement = geometry.placement;
  if (revealSelected) {
    revealSelected = false;
    const list = popover.querySelector<HTMLElement>(".model-list");
    const chosen = popover.querySelector<HTMLElement>('.model-option[aria-selected="true"]');
    if (list && chosen) list.scrollTop = Math.max(0, chosen.offsetTop - list.clientHeight / 2 + chosen.offsetHeight / 2);
  }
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
  else if (page === "models") {
    html = renderModels(view, task, modelStatus, fallbackOpen, modelsOpen, pickerQuery,
      presetOpen || presetValue || presetError ? { open: presetOpen, value: presetValue, error: presetError } : { open: false, value: "", error: null },
      providerStatesByTask.get(task) ?? []);
  }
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
  placePicker();
  if (focusPreset) {
    const scope = focusPreset === "main" ? "ai-model-picker" : "ai-fallback-picker";
    const box = root.querySelector<HTMLInputElement>(`#${scope} .preset-input`);
    if (box) {
      box.focus();
      try { box.setSelectionRange(presetCaret, presetCaret); } catch { /* keep focus without a caret */ }
    }
    focusPreset = null;
  }
  if (focusSearch) {
    const scope = focusSearch === "main" ? "ai-model-picker" : "ai-fallback-picker";
    const box = root.querySelector<HTMLInputElement>(`#${scope} .model-search`);
    if (box) {
      box.focus();
      try { box.setSelectionRange(searchCaret, searchCaret); } catch { /* keep focus without a caret */ }
    }
    focusSearch = null;
  }
  if (focusTrigger) {
    root.querySelector<HTMLElement>(focusTrigger)?.focus();
    focusTrigger = null;
  }
  const first = root.querySelector<HTMLElement>(dialog?.kind === "add" ? "#ai-name, #ai-address, #ai-key" : ".scrim button");
  if (dialog) first?.focus();
}

function choiceFrom(value: string | undefined): { provider: string; model: string } | null {
  if (!value) return null;
  const [provider, model] = value.split("|");
  return provider && model ? { provider, model } : null;
}

function submitPreset(kind: "main" | "fallback") {
  const value = presetValue.trim();
  if (!isPresetValue(value)) {
    presetError = "Use the format @preset/name.";
    presetOpen = true;
    focusPreset = kind;
    presetCaret = presetValue.length;
    render();
    return;
  }
  presetError = null;
  const choice = { provider: "openrouter", model: value };
  if (kind === "main") {
    const backup = nextBackupForPrimary(view?.tasks[task]?.backup ?? null, choice);
    void choose(choice, backup, '[data-action="toggle-models"]');
  } else {
    const primary = view?.tasks[task]?.selected;
    if (primary) void choose(primary, choice, "#ai-fallback");
  }
}

async function choose(primary: { provider: string; model: string },
  backup: { provider: string; model: string } | null, focusSelector: string | null = null) {
  if (!view) return;
  const generation = ++chooseGeneration;
  const taskId = task;
  const data = view.tasks[taskId];
  if (!data) return;
  const before = { primary: data.selected, backup: data.backup };
  const full = [...data.models, ...((data as { allModels?: typeof data.models }).allModels ?? [])];
  const isUnchecked = (choice: { provider: string; model: string } | null) => {
    if (!choice) return false;
    const key = `${choice.provider}|${choice.model}`;
    const known = full.find((model) => `${model.provider}|${model.model}` === key);
    // A choice the lists do not know, like a pasted preset, is unchecked.
    if (!known) return true;
    return (known as { checked?: boolean }).checked === false;
  };
  closePickers();
  modelStatus = null;
  if (focusSelector) focusTrigger = focusSelector;
  let saved = false;
  try {
    const next = await aiApi.choose(taskId, primary, backup);
    saved = true;
    if (generation !== chooseGeneration) return;
    modelBaseView = next;
    view = withProviderModels(next);
  } catch (failure) {
    if (generation !== chooseGeneration) return;
    modelStatus = { kind: "error", text: errorMessage(failure) };
  }
  render();
  if (!saved) return;
  // One probe for the actually changed unchecked choice only: the new primary,
  // or the new fallback when the primary stayed. The choice is saved either
  // way; the arrived result attaches on the next load.
  const probe = planProbe(before, { primary, backup }, isUnchecked);
  if (!probe) return;
  const name = full.find((model) => pickerKey(model) === pickerKey(probe))?.name ?? humanModelName(probe.model);
  modelStatus = { kind: "testing", name };
  render();
  let result: ModelStatus;
  try {
    const answer = await aiApi.checkModel(taskId, probe.provider, probe.model);
    result = answer.ok ? { kind: "ok", name } : { kind: "failed", name, reason: answer.message };
  } catch {
    result = { kind: "failed", name, reason: "The test could not run right now" };
  }
  if (generation !== chooseGeneration || task !== taskId) return;
  modelStatus = result;
  const current = view?.tasks[taskId];
  const key = (choice: { provider: string; model: string } | null) =>
    choice ? `${choice.provider}|${choice.model}` : "";
  if (current && key(current.selected) === key(primary) && key(current.backup) === key(backup)) {
    // The probe refresh replaces the DOM again, so focus returns once more.
    if (focusSelector) focusTrigger = focusSelector;
    await refresh();
  } else {
    render();
  }
}

const works = (provider: string) => provider === LOCAL_PROVIDER ? "Works" : "Key works";

async function submitKey(form: HTMLFormElement) {
  if (dialog?.kind !== "add" || !view) return;
  const state = dialog.state;
  const data = new FormData(form);
  const text = (name: string) => String(data.get(name) ?? "");
  const local = state.provider === LOCAL_PROVIDER;
  const fields: { key: string; name?: string; address?: string; model?: string } = {
    key: text("key"),
    ...(state.provider === "custom" ? { name: text("name"), address: text("address") } : {}),
    ...(local ? { address: text("address"), ...(text("model").trim() ? { model: text("model").trim() } : {}) } : {}),
  };
  state.key = fields.key;
  if (local) {
    state.address = fields.address;
    state.model = fields.model;
  }
  state.busy = true;
  state.error = null;
  render();
  let result;
  try {
    // The app keeps something for every connection, also for one without a key.
    result = await aiApi.addKey(state.provider, local && !fields.key.trim() ? { ...fields, key: LOCAL_NO_KEY } : fields);
  } catch (failure) {
    result = { ok: false as const, message: errorMessage(failure) };
  }
  if (result.ok) {
    const provider = state.provider;
    closeDialog();
    await refresh();
    notes[provider] = works(provider);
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
    notes[provider] = result.ok ? works(provider) : result.message;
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
  const source = event.target as HTMLElement;
  const target = source.closest<HTMLElement>("[data-action]");
  if (!target) {
    // Clicks on the search field, group titles or empty picker space keep the
    // picker open with its focus untouched.
    if (source.closest?.(".model-picker")) return;
    if (menu || fallbackOpen || modelsOpen) { menu = null; closePickers(); render(); }
    return;
  }
  const { action, provider, page: pageAttr } = target.dataset;
  switch (action) {
    case "task": {
      task = target.dataset.task as AiTask;
      modelStatus = null;
      closePickers();
      const revision = ++settingsLoadRevision;
      if (modelBaseView) {
        view = withProviderModels(modelBaseView);
        void loadProviderModelsForTask(modelBaseView, task, revision);
      }
      render();
      break;
    }
    case "toggle-fallback":
      modelsOpen = false;
      fallbackOpen = !fallbackOpen;
      pickerQuery = "";
      pickerActive = 0;
      pickerPlacement = null;
      revealSelected = fallbackOpen;
      if (fallbackOpen) { focusSearch = "fallback"; searchCaret = 0; }
      render();
      break;
    case "toggle-models":
      fallbackOpen = false;
      modelsOpen = !modelsOpen;
      pickerQuery = "";
      pickerActive = 0;
      pickerPlacement = null;
      revealSelected = modelsOpen;
      if (modelsOpen) { focusSearch = "main"; searchCaret = 0; }
      render();
      break;
    case "pick-model": {
      const primary = choiceFrom(target.dataset.choice);
      const backup = nextBackupForPrimary(view?.tasks[task]?.backup ?? null, primary ?? { provider: "", model: "" });
      if (primary) void choose(primary, backup, '[data-action="toggle-models"]');
      break;
    }
    case "set-fallback": {
      const primary = view?.tasks[task]?.selected;
      if (primary) void choose(primary, choiceFrom(target.dataset.choice), "#ai-fallback");
      break;
    }
    case "clear-search":
      pickerQuery = "";
      pickerActive = 0;
      searchCaret = 0;
      focusSearch = target.closest("#ai-fallback-picker") ? "fallback" : "main";
      render();
      break;
    case "retry-provider": {
      const results = providerModelsByTask.get(task);
      if (provider) results?.delete(provider);
      if (modelBaseView) void loadProviderModelsForTask(modelBaseView, task, settingsLoadRevision);
      break;
    }
    case "toggle-preset": {
      presetOpen = !presetOpen;
      presetError = null;
      if (presetOpen) {
        focusPreset = target.closest("#ai-fallback-picker") ? "fallback" : "main";
        presetCaret = presetValue.length;
      } else {
        // Back closes the field and returns focus to the row that opened it.
        focusTrigger = '[data-action="toggle-preset"]';
      }
      render();
      break;
    }
    case "open-preset-page": {
      const page = pageAttr ?? "";
      void aiApi.openKeyPage(page).then((opened) => {
        if (!opened) {
          presetError = `Could not open it. Copy https://${page}`;
          render();
        }
      }, () => {
        presetError = `Could not open it. Copy https://${page}`;
        render();
      });
      break;
    }
    case "apply-preset":
      submitPreset(target.closest("#ai-fallback-picker") ? "fallback" : "main");
      break;
    case "go": show(pageAttr as Page); break;
    case "choose": {
      const primary = choiceFrom(target.dataset.choice);
      const backup = nextBackupForPrimary(view?.tasks[task]?.backup ?? null, primary ?? { provider: "", model: "" });
      if (primary) void choose(primary, backup, `[data-choice="${target.dataset.choice}"]`);
      break;
    }
    case "menu": menu = menu === provider ? null : provider ?? null; render(); break;
    case "add-key":
    case "replace-key":
      menu = null;
      dialog = { kind: "add", state: { provider: provider ?? "", error: null, busy: false } };
      render();
      break;
    case "local-address": {
      if (dialog?.kind !== "add") break;
      const form = root?.querySelector<HTMLFormElement>("#ai-key-form");
      const value = (name: string) => form?.querySelector<HTMLInputElement>(`[name="${name}"]`)?.value ?? "";
      Object.assign(dialog.state, { address: target.dataset.address, model: value("model"), key: value("key"), error: null });
      render();
      break;
    }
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
      const name = view?.tasks[task]?.models.find((item) => item.provider === owner && item.model === model)?.name ?? humanModelName(model);
      modelStatus = { kind: "testing", name };
      render();
      void aiApi.testKey(owner, model).then((result) => {
        modelStatus = result.ok ? { kind: "ok", name } : { kind: "failed", name, reason: result.message };
        render();
      }, (failure) => { modelStatus = { kind: "failed", name, reason: errorMessage(failure) }; render(); });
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
  root.addEventListener("input", (event) => {
    const presetBox = (event.target as HTMLElement).closest<HTMLInputElement>(".preset-input");
    if (presetBox) {
      presetValue = presetBox.value;
      presetCaret = presetBox.selectionStart ?? presetBox.value.length;
      if (presetError && isPresetValue(presetBox.value)) presetError = null;
      focusPreset = presetBox.closest("#ai-fallback-picker") ? "fallback" : "main";
      render();
      return;
    }
    const box = (event.target as HTMLElement).closest<HTMLInputElement>(".model-search");
    if (!box) return;
    pickerQuery = box.value;
    pickerActive = 0;
    searchCaret = box.selectionStart ?? box.value.length;
    focusSearch = box.closest("#ai-fallback-picker") ? "fallback" : "main";
    render();
  });
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && dialog) { closeDialog(); render(); return; }
    if (event.key === "Escape" && presetOpen && (event.target as HTMLElement).closest(".model-picker")) {
      event.preventDefault();
      presetOpen = false;
      presetError = null;
      render();
      root.querySelector<HTMLElement>('[data-action="toggle-preset"]')?.focus();
      return;
    }
    // The pasted preset saves on Enter and closes on Escape; an invalid
    // value stays in the field with its reason.
    const presetBox = (event.target as HTMLElement).closest<HTMLInputElement>(".preset-input");
    if (presetBox) {
      const kind = presetBox.closest("#ai-fallback-picker") ? "fallback" : "main";
      if (event.key === "Enter") {
        event.preventDefault();
        submitPreset(kind);
      }
      return;
    }
    // Picker keys are handled first so Enter never bubbles into a radio row.
    const search = (event.target as HTMLElement).closest<HTMLInputElement>(".model-search");
    if (search) {
      const kind = search.closest("#ai-fallback-picker") ? "fallback" : "main";
      // Keyboard order is the rendered DOM order, including the None row.
      const options = domPickerChoices(kind);
      const action = handlePickerKey({ query: pickerQuery, active: pickerActive }, event.key, options.length);
      if (action.kind === "move") {
        event.preventDefault();
        pickerActive = action.active;
        highlightPickerOption(kind, pickerActive);
        return;
      }
      if (action.kind === "select") {
        event.preventDefault();
        const picked = choiceFrom(options[action.active]);
        if (kind === "main") {
          const backup = nextBackupForPrimary(view?.tasks[task]?.backup ?? null, picked ?? { provider: "", model: "" });
          if (picked) void choose(picked, backup, '[data-action="toggle-models"]');
        } else {
          const primary = view?.tasks[task]?.selected;
          if (primary) void choose(primary, picked, "#ai-fallback");
        }
        return;
      }
      if (action.kind === "close") {
        event.preventDefault();
        const wasMain = modelsOpen;
        closePickers();
        render();
        root.querySelector<HTMLElement>(wasMain ? '[data-action="toggle-models"]' : "#ai-fallback")?.focus();
        return;
      }
      if (event.key === "Enter") event.preventDefault();
      return;
    }
    const pickerOption = (event.target as HTMLElement)
      .closest<HTMLElement>('[data-action="pick-model"], [data-action="set-fallback"]');
    if (pickerOption && event.key === "Escape") {
      event.preventDefault();
      const wasMain = pickerOption.dataset.action === "pick-model";
      closePickers();
      render();
      root.querySelector<HTMLElement>(wasMain ? '[data-action="toggle-models"]' : "#ai-fallback")?.focus();
      return;
    }
    if (pickerOption && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const choices = Array.from(root.querySelectorAll<HTMLElement>('[data-action="pick-model"], [data-action="set-fallback"]'));
      const index = choices.indexOf(pickerOption);
      choices[(index + (event.key === "ArrowDown" ? 1 : choices.length - 1)) % choices.length]?.focus();
      return;
    }
    if (event.key === "Escape" && (fallbackOpen || modelsOpen)) {
      const wasMain = modelsOpen;
      closePickers();
      render();
      root.querySelector<HTMLElement>(wasMain ? '[data-action="toggle-models"]' : "#ai-fallback")?.focus();
      return;
    }
    if (event.key === "Escape" && (event.target as HTMLElement).closest(".model-picker")) {
      event.preventDefault();
      const wasMain = modelsOpen;
      closePickers();
      render();
      root.querySelector<HTMLElement>(wasMain ? '[data-action="toggle-models"]' : "#ai-fallback")?.focus();
      return;
    }
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-action=choose]");
    if (row && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); row.click(); }
  });
}

function highlightPickerOption(kind: "main" | "fallback", active: number) {
  if (!root) return;
  const scope = kind === "main" ? "ai-model-picker" : "ai-fallback-picker";
  const options = Array.from(root.querySelectorAll<HTMLElement>(`#${scope} .model-option[data-choice]`));
  options.forEach((option, index) => {
    option.classList.toggle("is-active", index === active);
    if (index === active) option.scrollIntoView?.({ block: "nearest" });
  });
}

window.addEventListener("resize", placePicker);
document.addEventListener("scroll", placePicker, true);

// A click anywhere outside the page closes an open key menu or picker.
document.addEventListener("click", (event) => {
  if ((menu || fallbackOpen || modelsOpen) && !handled.has(event)) {
    menu = null; closePickers(); render();
  }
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
    name = "models";
  }
  if (!name || !PAGES.includes(name as Page)) return;
  linked = true;
  markStepSeen();
  if (onboarding) leaveStep();
  show(name as Page);
  // show() closes pickers; the linked Fallback stays open on purpose.
  if (fallbackTask) {
    fallbackOpen = true;
    focusFallback = true;
    render();
  }
}
void invoke<string | null>("take_pending_settings_page").then(openLinkedPage).catch(() => {});
// The window can be open before the server answers: load what is on screen.
void listen<null>("engine-ready", () => {
  void startStep();
  if (page === "models" || page === "providers") void refresh();
  else if (page === "usage") void refreshUsage();
}).catch(() => {});
void listen<string>("settings-page", (name) => {
  openLinkedPage(name);
  void invoke("take_pending_settings_page").catch(() => {});
}).catch(() => {});
