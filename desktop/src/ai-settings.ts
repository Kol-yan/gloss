// The settings sidebar, AI pages, and model pickers.
import { providersToLoad } from "./provider-load";
import { aiApi, type AiProviderModelsView } from "./ai-api";
import {
  TASKS, failedAddKeyState, modelsHaveProblem, renderAddKey, renderDictationModel, renderModels, renderOnboarding, renderProviders, renderUsage,
  testResultKey, usageDetails, usesPreset, type AddKeyState, type ModelPlace, type ModelStatus, type ModelsVisit,
} from "./ai-view";
import { CUSTOM_PROVIDER, esc, providerProblem, renderProviderWindow, windowProviders, type ProviderProblem, type ProviderWindow } from "./provider-rows";
import { errorMessage, invoke, listen } from "./bridge";
import { createDictationSettings } from "./dictation-settings";
import { isDownloading, liveMacLines, macModelOrder, macModelTaken, renderStorage, type StorageWindow } from "./mac-models";
import { createMacModels } from "./mac-models-control";
import { focusFallbackField } from "./fallback-field";
import { versionDetails } from "./general-view";
import { markSection } from "./section-dots";
import type { Overview } from "./types";
import { dedupeModels, handlePickerKey, isPresetValue, nextBackupForPrimary, orderedChoiceKeys, pickerKey, planProbe, positionPicker,
  type PickerModel, type PickerPlacement, type PickerProviderState } from "./model-picker";
import { fallbackTaskFromSettingsPage } from "../../src/shared/suggestions/ui/fallback-link";
import { STATUS_GOOD_NEWS_MS } from "../../src/shared/suggestions/ui/status-line";
import { BUILTIN_PROVIDER, isPresetModel, LOCAL_NO_KEY, LOCAL_PROVIDER, ownServerRetention, sameModelId, type AiChoice, type AiSettingsView, type AiTask, type AiUsageView } from "../../src/shared/ai-settings";
import type { DictationEditingResponse } from "../../src/shared/contracts";

type Page = "general" | "shortcuts" | "dictation" | "dictionary" | "blocklist" | "models" | "providers" | "usage";
const PAGES: readonly Page[] = ["general", "shortcuts", "dictation", "dictionary", "blocklist", "models", "providers", "usage"];
const TEST_NOT_RUN = "The test could not run right now";
const LOAD_FAILED = "Could not load your settings. Check that the server is running.";

const aiRoot = document.getElementById("ai-root");
const dictationModels = document.getElementById("dictation-models");
let root = aiRoot;
const navButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-nav]"));
const plainPages = Array.from(document.querySelectorAll<HTMLElement>("[data-page]"));

let page: Page = "general";
let task: AiTask = "dictation";
let view: AiSettingsView | null = null;
let modelBaseView: AiSettingsView | null = null;
const providerModelsByTask = new Map<AiTask, Map<string, AiProviderModelsView>>();
const providerStatesByTask = new Map<AiTask, PickerProviderState[]>();
let usage: AiUsageView | null = null;
// The versions for the copied usage details, as the app last reported them.
let latestOverview: Overview | null = null;
let usageCopiedTimer: ReturnType<typeof setTimeout> | undefined;
let menu: string | null = null;
const notes: Record<string, string> = {};
// What a running test, a passed test or a failed save says in the row of its
// model. A failed test lives in testResults, so it outlasts this page.
let modelStatus: ModelStatus | null = null;
const testResults = new Map<string, { ok: boolean; reason: string }>();
let worksTimer: ReturnType<typeof setTimeout> | undefined;
// Keys that failed a Test in this window, by provider id.
const providerProblems: Record<string, ProviderProblem> = {};
// The provider whose key a real check was refused with, by its shown name, as
// the app reports it. A key that passed a test here is not blamed again until
// the app reports something else.
let refusedProvider: string | null = null;
let refusalSettled = false;
// The choice that could not be saved, for its Try again.
let unsavedChoice: { primary: { provider: string; model: string }; backup: { provider: string; model: string } | null } | null = null;
let fallbackOpen = false;
let modelsOpen = false;
// The provider whose whole list is open, or null for the list of all of them.
let pickerOnly: string | null = null;
// What Models keeps in place until the page is opened again, by task.
const visits = new Map<AiTask, ModelsVisit>();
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
// A key window opened from a list of providers goes back to that list.
let dialog:
  { kind: "add"; state: AddKeyState; from?: ProviderWindow } | { kind: "list"; window: ProviderWindow } |
  { kind: "storage"; state: StorageWindow } | null = null;
let dialogReturn: { action: string; provider?: string; model?: string } | null = null;
let loadError: string | null = null;
let dictationEditing: Pick<DictationEditingResponse, "enabled" | "model" | "modelCheck"> | null = null;
let editingModelSaving = false;
let editingModelUnsaved: { choice: AiChoice | null } | null = null;
const dictationSettings = dictationModels ? createDictationSettings({
  onStateChange(state) {
    dictationEditing = state;
    if (page !== "dictation") return;
    if (!state.enabled) closePickers();
    render();
  },
}) : null;

// The choice the engine last named for Writing, so that one it made itself is
// read once and not in a circle.
let macChoiceRead: string | null = null;
const watchingMac = () => !document.hidden && (onboarding || (page === "models" && task === "writing") || dialog?.kind === "storage");
const mac = createMacModels({
  watching: watchingMac,
  changed(what) {
    markSections();
    const shown = onboarding || page === "models";
    if (!shown) return;
    if (what === "progress") { stepMacLines(); return; }
    render({ preserveDialogDraft: true });
    const chosen = mac.view()?.models.find((model) => model.selected)?.id ?? "";
    const writing = view?.tasks.writing.selected;
    const known = writing?.provider === BUILTIN_PROVIDER ? writing.model : "";
    if (!view || chosen === known) macChoiceRead = null;
    else if (macChoiceRead !== chosen) { macChoiceRead = chosen; void refresh(false); }
  },
});

// Numbers move once a second. Only their lines are drawn again, so nothing
// under the pointer or the keyboard changes.
function stepMacLines() {
  const state = mac.view();
  if (!state?.supported || !root) return;
  const lines = liveMacLines(state, mac.ui, onboarding);
  for (const element of root.querySelectorAll<HTMLElement>("[data-live]")) {
    const html = lines.get(element.dataset.live ?? "");
    if (html !== undefined && element.innerHTML !== html) element.innerHTML = html;
  }
}

const macPage = () => { const state = mac.view(); return state ? { view: state, ui: mac.ui } : null; };

async function chooseMacModel(id: string) {
  const model = mac.view()?.models.find((item) => item.id === id);
  if (!model || model.selected) return;
  const state = model.download.state;
  if (state !== "ready" && state !== "unverified") {
    if (!isDownloading(model) && state !== "unavailable") void mac.act({ action: "download", modelId: id }, "Starting\u2026");
    return;
  }
  ++chooseGeneration;
  modelStatus = null;
  unsavedChoice = null;
  const failure = await mac.act({ action: "select", modelId: id }, "Checking the file\u2026");
  if (!failure) await refresh(false);
}

async function changeModelFolder() {
  const direct = dialog?.kind !== "storage";
  if (dialog?.kind === "storage") { dialog.state.busy = true; dialog.state.error = null; render(); }
  const result = await mac.chooseFolder();
  if ("error" in result) dialog = { kind: "storage", state: { error: result.error } };
  // Models are there to move: the question comes at once.
  else if (direct && result.storage?.change?.state === "proposed") dialog = { kind: "storage", state: { direct } };
  else if (dialog?.kind === "storage") dialog.state.busy = false;
  render();
}

async function storageAction(action: Parameters<typeof mac.act>[0], after?: () => void) {
  if (dialog?.kind !== "storage") return;
  const state = dialog.state;
  state.busy = true;
  state.error = null;
  render();
  state.error = await mac.act(action);
  state.busy = false;
  if (!state.error) after?.();
  render();
}

function modelTask(): AiTask {
  return page === "dictation" ? "writing" : task;
}

// The first-launch keys screen. Its one button, or an existing key, records
// that it has been seen.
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

function rememberDialogReturn(target: HTMLElement) {
  const action = target.dataset.action ?? "";
  const { provider, model } = target.dataset;
  if ((action === "add-key" || action === "replace-key") && target.closest(".menu-wrap") && provider) {
    dialogReturn = { action: "menu", provider };
  } else {
    dialogReturn = action === "delete-model" && target.closest(".menu-wrap") ? { action: "menu", provider: `${BUILTIN_PROVIDER}:${model}` }
      : { action, ...(provider ? { provider } : {}), ...(model ? { model } : {}) };
  }
}

function restoreDialogReturn() {
  const saved = dialogReturn;
  dialogReturn = null;
  if (!saved || !root) return;
  const target = Array.from(root.querySelectorAll<HTMLElement>("[data-action]")).find((candidate) =>
    candidate.dataset.action === saved.action &&
    (saved.provider === undefined || candidate.dataset.provider === saved.provider) &&
    (saved.model === undefined || candidate.dataset.model === saved.model));
  (target ?? providerControl(saved.provider) ?? firstControl())?.focus();
}

// The button of a provider's row, wherever the row stands now: its menu, the
// button that adds its key, or the way to the window it moved into.
function providerControl(provider: string | undefined): HTMLElement | undefined {
  if (!provider || !root) return undefined;
  return Array.from(root.querySelectorAll<HTMLElement>('.pa [data-action]')).find((item) => item.dataset.provider === provider)
    ?? root.querySelector<HTMLElement>('[data-action="more"]') ?? undefined;
}

// The page changed so much that the button is gone: its first control.
function firstControl(): HTMLElement | null {
  return root?.querySelector<HTMLElement>('.htab.on, .pa [data-action]') ?? null;
}

// Closes the open window. A key window that came from a list returns to it.
function dismissDialog() {
  if (dialog?.kind === "storage") {
    const { state } = dialog;
    if (state.busy) return;
    const change = mac.view()?.storage?.change;
    // A question closes first; the folder stands behind it.
    if (state.confirm && !state.direct) { dialog.state = {}; render(); return; }
    if (!state.confirm && change?.state === "proposed") {
      void storageAction({ action: "cancel-move", changeId: change.id }, () => { if (state.direct) { closeDialog(); render(); restoreDialogReturn(); } });
      return;
    }
  }
  const back = dialog?.kind === "add" ? dialog.from : undefined;
  const provider = dialog?.kind === "add" ? dialog.state.provider : "";
  closeDialog();
  if (back) dialog = { kind: "list", window: back };
  render();
  if (!back) { restoreDialogReturn(); return; }
  Array.from(root?.querySelectorAll<HTMLElement>(".scrim [data-provider]") ?? [])
    .find((item) => item.dataset.provider === provider)?.focus();
}

function openProviderWindow(window: ProviderWindow, target: HTMLElement) {
  if (!view || !windowProviders(view.providers, window).length) return;
  rememberDialogReturn(target);
  menu = null;
  closePickers();
  dialog = { kind: "list", window };
  render();
}

function trapDialogTab(event: KeyboardEvent) {
  const modal = root?.querySelector<HTMLElement>('.scrim [role="dialog"]');
  if (!modal) return;
  const tabbable = Array.from(modal.querySelectorAll<HTMLElement>(
    'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
  )).filter((item) => !item.hidden && item.getClientRects().length > 0);
  if (tabbable.length === 0) {
    event.preventDefault();
    return;
  }
  const first = tabbable[0]!;
  const last = tabbable[tabbable.length - 1]!;
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !modal.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !modal.contains(active))) {
    event.preventDefault();
    first.focus();
  }
}

type FocusSnapshot = {
  id: string;
  action: string;
  data: Record<string, string | undefined>;
  scope: string;
  className: string;
  ariaLabel: string;
  tagName: string;
  inDialog: boolean;
  /** Escape put this help text away; a redraw must not bring it back. */
  tipHidden: boolean;
};

type DialogDraftField = {
  kind: "input" | "select" | "textarea";
  name: string;
  value: string;
  checked?: boolean;
  selected?: string[];
  selectionStart?: number | null;
  selectionEnd?: number | null;
  selectionDirection?: "forward" | "backward" | "none" | null;
};

function snapshotDialogDraft(): DialogDraftField[] | null {
  if (dialog?.kind !== "add") return null;
  const form = root?.querySelector<HTMLFormElement>("#ai-key-form");
  if (!form) return null;
  return Array.from(form.elements).flatMap((control): DialogDraftField[] => {
    if (control instanceof HTMLInputElement && control.name) {
      const field: DialogDraftField = {
        kind: "input",
        name: control.name,
        value: control.value,
        ...(control.type === "checkbox" || control.type === "radio" ? { checked: control.checked, selected: [control.value] } : {}),
      };
      try {
        field.selectionStart = control.selectionStart;
        field.selectionEnd = control.selectionEnd;
        field.selectionDirection = control.selectionDirection;
      } catch { /* password and unsupported input types may not expose a selection */ }
      return [field];
    }
    if (control instanceof HTMLSelectElement && control.name) {
      return [{ kind: "select", name: control.name, value: control.value,
        selected: Array.from(control.selectedOptions, (option) => option.value) }];
    }
    if (control instanceof HTMLTextAreaElement && control.name) {
      return [{ kind: "textarea", name: control.name, value: control.value,
        selectionStart: control.selectionStart, selectionEnd: control.selectionEnd,
        selectionDirection: control.selectionDirection }];
    }
    return [];
  });
}

function restoreDialogDraft(snapshot: DialogDraftField[] | null) {
  if (!snapshot || dialog?.kind !== "add") return;
  const form = root?.querySelector<HTMLFormElement>("#ai-key-form");
  if (!form) return;
  for (const field of snapshot) {
    const controls = Array.from(form.elements).filter((control): control is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement =>
      (control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement) && control.name === field.name);
    const target = controls.find((control) => {
      if (field.kind === "input") {
        return control instanceof HTMLInputElement &&
          ((control.type === "checkbox" || control.type === "radio") === (field.selected !== undefined)) &&
          (field.selected === undefined || field.selected.includes(control.value));
      }
      return field.kind === "select" ? control instanceof HTMLSelectElement : control instanceof HTMLTextAreaElement;
    });
    if (!target) continue;
    if (target instanceof HTMLInputElement) {
      target.value = field.value;
      if (field.checked !== undefined) target.checked = field.checked;
      if (field.selectionStart != null && field.selectionEnd != null) {
        try { target.setSelectionRange(field.selectionStart, field.selectionEnd, field.selectionDirection ?? "none"); }
        catch { /* password and unsupported input types may not expose a selection */ }
      }
    } else if (target instanceof HTMLSelectElement) {
      target.value = field.value;
      if (field.selected) Array.from(target.options).forEach((option) => { option.selected = field.selected!.includes(option.value); });
    } else {
      target.value = field.value;
      if (field.selectionStart != null && field.selectionEnd != null) {
        target.setSelectionRange(field.selectionStart, field.selectionEnd, field.selectionDirection ?? "none");
      }
    }
  }
}

function snapshotFocus(): FocusSnapshot | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !root?.contains(active)) return null;
  return {
    id: active.id,
    action: active.dataset.action ?? "",
    data: { ...active.dataset },
    scope: active.closest<HTMLElement>("#ai-model-picker, #ai-fallback-picker")?.id ?? "",
    className: active.classList.contains("model-search") ? "model-search" : "",
    ariaLabel: active.getAttribute("aria-label") ?? "",
    tagName: active.tagName,
    inDialog: active.closest('[role="dialog"]') !== null,
    tipHidden: active.querySelector<HTMLElement>(".tb")?.hidden === true,
  };
}

function restoreFocus(snapshot: FocusSnapshot | null): boolean {
  if (!snapshot || !root) return false;
  let target: HTMLElement | undefined;
  if (snapshot.id) {
    target = Array.from(root.querySelectorAll<HTMLElement>("[id]")).find((item) => item.id === snapshot.id);
  } else if (snapshot.action) {
    target = Array.from(root.querySelectorAll<HTMLElement>("[data-action]")).find((item) =>
      item.dataset.action === snapshot.action && Object.entries(snapshot.data).every(([key, value]) => item.dataset[key] === value));
  } else if (snapshot.scope && snapshot.className) {
    target = root.querySelector<HTMLElement>(`#${snapshot.scope} .${snapshot.className}`) ?? undefined;
  } else if (snapshot.ariaLabel) {
    target = Array.from(root.querySelectorAll<HTMLElement>("button, input, select, textarea, [tabindex]")).find((item) =>
      item.tagName === snapshot.tagName && item.getAttribute("aria-label") === snapshot.ariaLabel &&
      (item.closest('[role="dialog"]') !== null) === snapshot.inDialog);
  }
  // Adding or removing a key swaps the row's button for its menu, or back.
  if (!target && snapshot.data.provider && !snapshot.inDialog) {
    target = providerControl(snapshot.data.provider);
  }
  if (!target) return false;
  target.focus();
  const tip = snapshot.tipHidden ? target.querySelector<HTMLElement>(".tb") : null;
  if (tip) tip.hidden = true;
  return document.activeElement === target;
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
    await mac.load();
    if (view.providers.some((provider) => provider.keyAdded) || macModelTaken(mac.view())) { markStepSeen(); return; }
    // A link that named a page came first: that page stays.
    if (linked) { render(); return; }
    onboarding = true;
    root = aiRoot;
    document.body.classList.add("onboarding");
    for (const section of plainPages) section.hidden = true;
    render();
    void mac.load();
    return;
  }
}

function shownProviderProblems(): Record<string, ProviderProblem> {
  const refused = refusalSettled || !refusedProvider ? undefined
    : view?.providers.find((provider) => provider.keyAdded && provider.name === refusedProvider);
  return refused ? { [refused.id]: { kind: "key_rejected" }, ...providerProblems } : providerProblems;
}

function markSections() {
  markSection("models", view !== null && modelsHaveProblem(view, testResults, mac.view()));
  const problems = shownProviderProblems();
  markSection("providers", view !== null && view.providers.some((provider) =>
    provider.keyAdded && problems[provider.id]?.kind === "key_rejected"));
}

// A new, removed or working key starts with a clean slate.
function forgetProvider(provider: string) {
  delete providerProblems[provider];
  for (const results of providerModelsByTask.values()) results.delete(provider);
  if (view?.providers.find((item) => item.id === provider)?.name === refusedProvider) refusalSettled = true;
  for (const key of testResults.keys()) if (key.split("|")[1] === provider) testResults.delete(key);
}

function hearOverview(overview: Overview) {
  latestOverview = overview;
  const refused = overview.problem?.kind === "key_rejected" ? overview.problem.provider ?? null : null;
  if (refused === refusedProvider) return;
  refusedProvider = refused;
  refusalSettled = false;
  // A redraw would empty the form of an open dialog.
  if (page === "providers" && !dialog) render(); else markSections();
}

// Reads the choices for the dots in the sidebar while another page is open.
async function refreshSections() {
  if (page === "models" || page === "providers" || page === "dictation" || onboarding) return;
  const revision = ++settingsLoadRevision;
  try {
    const next = await aiApi.load();
    if (revision !== settingsLoadRevision) return;
    modelBaseView = next;
    view = withProviderModels(next);
    await mac.load();
  } catch { /* the page itself says why once it is opened */ }
  markSections();
}

function recordTest(taskId: AiTask, key: string, place: ModelPlace, result: { ok: boolean; reason: string }) {
  testResults.set(testResultKey(taskId, key), result);
  if (modelTask() !== taskId || modelStatus?.key !== key || modelStatus.kind !== "testing") return;
  modelStatus = result.ok ? { kind: "ok", key, place } : null;
  clearTimeout(worksTimer);
  if (result.ok) {
    worksTimer = setTimeout(() => {
      if (modelStatus?.kind === "ok") { modelStatus = null; render(); }
    }, STATUS_GOOD_NEWS_MS);
  }
}

// The same test again, from the row that said "Did not answer".
async function retryModel(choice: { provider: string; model: string }, place: ModelPlace) {
  const taskId = modelTask();
  const sourcePage = page;
  const key = pickerKey(choice);
  // A voice model gloss knows is tested through its key, like the Test button.
  const viaKey = taskId === "dictation" && view?.tasks.dictation.models
    .some((model) => pickerKey(model) === key && model.checked !== false);
  modelStatus = { kind: "testing", key, place };
  render();
  let result: { ok: boolean; reason: string };
  try {
    const answer = await (viaKey ? aiApi.testKey(choice.provider, choice.model)
      : aiApi.checkModel(taskId, choice.provider, choice.model, sourcePage === "dictation"));
    result = { ok: answer.ok, reason: answer.ok ? "" : answer.message };
  } catch {
    result = { ok: false, reason: TEST_NOT_RUN };
  }
  if (page === sourcePage) recordTest(taskId, key, place, result);
  else testResults.set(testResultKey(taskId, key), result);
  render();
}

function show(next: Page) {
  if (onboarding) return;
  if (next !== "models") ++settingsLoadRevision;
  if (next !== page) modelStatus = null;
  if (next === "dictation" && page !== next) {
    loadError = null;
    closeDialog();
    dialogReturn = null;
  }
  if (next === "models" || next === "dictation") {
    visits.clear();
    providerModelsByTask.clear();
    providerStatesByTask.clear();
  }
  page = next;
  root = next === "dictation" ? dictationModels : aiRoot;
  menu = null;
  closePickers();
  for (const button of navButtons) {
    const on = button.dataset.nav === next;
    button.classList.toggle("on", on);
    if (on) button.setAttribute("aria-current", "page"); else button.removeAttribute("aria-current");
  }
  for (const section of plainPages) section.hidden = section.dataset.page !== next;
  if (aiRoot) {
    aiRoot.hidden = plainPages.some((section) => section.dataset.page === next);
    if (next === "dictation") aiRoot.replaceChildren();
  }
  if (next !== "dictation") dictationModels?.replaceChildren();
  if (next === "usage") void refreshUsage();
  if (next === "models" || next === "providers" || next === "dictation") void refresh();
  if (next === "dictation" || next === "general") void dictationSettings?.load();
  render();
}

function closePickers() {
  fallbackOpen = false;
  modelsOpen = false;
  pickerOnly = null;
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

// The button that opened the main list; a closed picker gives the focus back.
function mainTrigger(): string {
  return pickerOnly ? `[data-action="provider-models"][data-provider="${CSS.escape(pickerOnly)}"]` : '[data-action="toggle-models"]';
}

function leavePicker() {
  focusTrigger = modelsOpen ? mainTrigger() : "#ai-fallback";
  closePickers();
  render();
}

function openMainPicker(only: string | null) {
  const open = !modelsOpen || pickerOnly !== only;
  closePickers();
  if (open) {
    modelsOpen = true;
    pickerOnly = only;
    revealSelected = true;
    focusSearch = "main";
    searchCaret = 0;
  }
  render();
}

// The provider of the chosen model leads its page, and a chosen model keeps
// its row, until the page is opened again: no row moves under the pointer.
function visitOf(taskId: AiTask): ModelsVisit | undefined {
  const selected = view?.tasks[taskId]?.selected ?? null;
  const key = selected ? pickerKey(selected) : null;
  const visit = visits.get(taskId) ?? { lead: selected?.provider ?? null, chosen: [] };
  const added = key && selected?.provider !== BUILTIN_PROVIDER && !visit.chosen.includes(key) ? { ...visit, chosen: [...visit.chosen, key] } : visit;
  const models = mac.view();
  const next = taskId === "writing" && !added.mac && models?.supported ? { ...added, mac: macModelOrder(models) } : added;
  visits.set(taskId, next);
  return next;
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

async function refresh(withMac = true) {
  // The first answers come together, so the page is not drawn twice.
  const macModels = withMac && (page === "models" || page === "dictation") ? mac.load() : null;
  const revision = ++settingsLoadRevision;
  const choiceRevision = chooseGeneration;
  let nextView: AiSettingsView | null = null;
  try {
    nextView = await aiApi.load();
    await macModels;
  } catch {
    const problem = await loadProblem();
    if (revision !== settingsLoadRevision || choiceRevision !== chooseGeneration) return;
    loadError = problem;
  }
  if (revision !== settingsLoadRevision || choiceRevision !== chooseGeneration) return;
  if (nextView) {
    modelBaseView = nextView;
    // Lists that arrived stay while the page is open, so no row changes its
    // height after a choice; the ones that failed are asked for again.
    for (const results of providerModelsByTask.values()) {
      for (const [provider, result] of results) if (result.status === "failed") results.delete(provider);
    }
    view = withProviderModels(nextView);
    loadError = null;
  }
  render({ preserveDialogDraft: true });
  if (focusFallback) focusFallback = false;
  if (nextView && (page === "models" || page === "dictation")) void loadProviderModelsForTask(nextView, modelTask(), revision);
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

async function loadProviderModelsForTask(base: AiSettingsView, taskId: AiTask, revision: number) {
  const connected = providersToLoad(base.providers, taskId);
  const results = providerModelsByTask.get(taskId) ?? new Map<string, AiProviderModelsView>();
  providerModelsByTask.set(taskId, results);
  const states = connected.flatMap<PickerProviderState>((provider) => {
    const result = results.get(provider.id);
    return result?.status === "failed"
      ? [{ provider: provider.id, providerName: provider.name, state: "failed" as const }]
      : result ? [] : [{ provider: provider.id, providerName: provider.name, state: "loading" as const }];
  });
  providerStatesByTask.set(taskId, states);
  if (taskId === modelTask()) render();
  await Promise.all(connected.filter((provider) => !results.has(provider.id)).map(async (provider) => {
    let result: AiProviderModelsView;
    try {
      result = await aiApi.loadProviderModels(provider.id, taskId);
    } catch {
      result = { status: "failed", models: [] };
    }
    if (revision !== settingsLoadRevision || (page !== "models" && page !== "dictation") || modelTask() !== taskId) return;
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

// The answer shows in place of the link for a moment. The button itself stays,
// so the keyboard focus does too; a screen reader hears the line beside it.
async function copyUsage(button: HTMLElement) {
  if (!usage) return;
  const text = usageDetails(usage, latestOverview ? versionDetails(latestOverview) : null);
  const label = await navigator.clipboard.writeText(text).then(() => "Copied", () => "Could not copy");
  const heard = button.nextElementSibling;
  button.textContent = label;
  if (heard) heard.textContent = label;
  clearTimeout(usageCopiedTimer);
  usageCopiedTimer = setTimeout(() => {
    button.textContent = "Copy details";
    if (heard) heard.textContent = "";
  }, 1500);
}

// Pins the open picker to the viewport: as wide as the model card, below or
// above its button, or over the page under the task title.
function placePicker() {
  if (!root || (!modelsOpen && !fallbackOpen)) return;
  const id = modelsOpen ? "ai-model-picker" : "ai-fallback-picker";
  const popover = root.querySelector<HTMLElement>(`#${id}`);
  const trigger = root.querySelector<HTMLElement>(modelsOpen ? mainTrigger() : "#ai-fallback");
  const card = root.querySelector<HTMLElement>("#ai-model-card");
  const head = root.querySelector<HTMLElement>(".models-head");
  if (!popover || !trigger || !card) return;
  if (pickerPlacement === null && head && head.getBoundingClientRect().top < 0) head.scrollIntoView?.({ block: "start" });
  const box = trigger.getBoundingClientRect();
  const column = card.getBoundingClientRect();
  // Measured at its real width: narrower rows wrap and look too tall to fit.
  popover.style.width = `${column.width}px`;
  const geometry = positionPicker(
    { top: box.top, bottom: box.bottom },
    { left: column.left, width: column.width },
    head ? head.getBoundingClientRect().bottom : 0,
    { width: window.innerWidth, height: window.innerHeight },
    popover.offsetHeight || 400,
    { placement: pickerPlacement, keepTrigger: fallbackOpen || pickerOnly !== null });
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

function render(options: { preserveDialogDraft?: boolean } = {}) {
  if (!root) return;
  const focusBefore = snapshotFocus();
  const dialogDraft = options.preserveDialogDraft ? snapshotDialogDraft() : null;
  markSections();
  // The page then holds the reason itself; the line at the bottom of the
  // window would only repeat it.
  const modelRowVisible = page !== "dictation" || dictationEditing?.enabled === true;
  document.body.classList.toggle("page-failed", loadError !== null && !root.hidden && modelRowVisible);
  if (onboarding) root.hidden = false;
  if (root.hidden) return;
  let html = "";
  if (onboarding && view) html = renderOnboarding(view, { menu, notes, problems: shownProviderProblems() }, macPage());
  else if (loadError) html = `<p class="error" role="alert">${esc(loadError)}</p>`;
  else if (page === "usage") html = usage ? renderUsage(usage) : "";
  else if (!view) html = "";
  else if (page === "dictation") {
    if (dictationEditing) {
      const status = editingModelUnsaved
        ? { kind: "unsaved", key: "", place: "main", reason: "The editing model did not change." } as const : modelStatus;
      html = renderDictationModel(view, dictationEditing.model, status, editingModelSaving, modelsOpen, pickerQuery,
        { open: presetOpen, value: presetValue, error: presetError }, providerStatesByTask.get("writing") ?? [], testResults,
        dictationEditing.modelCheck);
    }
  }
  else if (page === "models") {
    html = renderModels(view, task, modelStatus, fallbackOpen, modelsOpen, pickerQuery,
      presetOpen || presetValue || presetError ? { open: presetOpen, value: presetValue, error: presetError } : { open: false, value: "", error: null },
      providerStatesByTask.get(task) ?? [], testResults, { visit: visitOf(task), only: pickerOnly, mac: macPage(), macPending: mac.view() === undefined, menu });
  }
  else html = renderProviders(view, { menu, notes, problems: shownProviderProblems() });
  if (dialog && view) {
    const current = dialog;
    if (current.kind === "storage") {
      const state = mac.view();
      if (state?.supported) html += renderStorage(state, current.state);
    } else if (current.kind === "list") html += renderProviderWindow(view.providers, current.window);
    else {
      const provider = view.providers.find((item) => item.id === current.state.provider);
      if (provider) html += renderAddKey(provider, current.state, usesPreset(view, provider.id));
    }
  }
  root.innerHTML = html;
  restoreDialogDraft(dialogDraft);
  let focused = false;
  if (focusFallback) focused = focusFallbackField(root);
  placePicker();
  if (focusPreset) {
    const scope = focusPreset === "main" ? "ai-model-picker" : "ai-fallback-picker";
    const box = root.querySelector<HTMLInputElement>(`#${scope} .preset-input`);
    if (box) {
      box.focus();
      focused = true;
      try { box.setSelectionRange(presetCaret, presetCaret); } catch { /* keep focus without a caret */ }
    }
    focusPreset = null;
  }
  if (focusSearch) {
    const scope = focusSearch === "main" ? "ai-model-picker" : "ai-fallback-picker";
    const box = root.querySelector<HTMLInputElement>(`#${scope} .model-search`);
    if (box) {
      box.focus();
      focused = true;
      try { box.setSelectionRange(searchCaret, searchCaret); } catch { /* keep focus without a caret */ }
    }
    focusSearch = null;
  }
  if (focusTrigger) {
    const trigger = root.querySelector<HTMLElement>(focusTrigger);
    trigger?.focus();
    if (trigger) focused = true;
    focusTrigger = null;
  }
  const first = root.querySelector<HTMLElement>(dialog?.kind === "add" ? "#ai-name, #ai-address, #ai-key" : ".scrim button");
  if (!focused && dialog && focusBefore?.inDialog) focused = restoreFocus(focusBefore);
  if (!focused && dialog) first?.focus();
  else if (!focused && !dialog) restoreFocus(focusBefore);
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
    chooseMain(choice);
  } else {
    const primary = view?.tasks[task]?.selected;
    if (primary) void choose(primary, choice, "#ai-fallback");
  }
}

function chooseMain(choice: AiChoice | null) {
  if (page === "dictation") {
    void chooseEditingModel(choice);
  } else if (choice?.provider === BUILTIN_PROVIDER) {
    focusTrigger = mainTrigger();
    closePickers();
    render();
    void chooseMacModel(choice.model);
  } else if (choice) {
    const backup = nextBackupForPrimary(view?.tasks[task]?.backup ?? null, choice);
    void choose(choice, backup, mainTrigger());
  }
}

async function chooseEditingModel(choice: AiChoice | null) {
  if (!dictationSettings || !dictationEditing || editingModelSaving) return;
  const previous = dictationEditing.model;
  const changed = (previous ? pickerKey(previous) : "") !== (choice ? pickerKey(choice) : "");
  closePickers();
  editingModelSaving = changed;
  editingModelUnsaved = null;
  modelStatus = null;
  focusTrigger = '[data-action="toggle-models"]';
  render();
  if (!changed) return;

  const saved = await dictationSettings.saveModel(choice);
  editingModelSaving = false;
  if (!saved) editingModelUnsaved = { choice };
  if (page === "dictation") render();
  if (!saved || !choice || page !== "dictation" || !dictationEditing.enabled) return;
  const data = view?.tasks.writing;
  const chosen = (data?.allModels ?? data?.models)?.find((model) => pickerKey(model) === pickerKey(choice));
  if (!chosen || chosen.checked === false) void retryModel(choice, "main");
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
    const place: ModelPlace = before.primary && pickerKey(before.primary) === pickerKey(primary) ? "fallback" : "main";
    unsavedChoice = { primary, backup };
    modelStatus = { kind: "unsaved", key: place === "main" ? pickerKey(primary) : backup ? pickerKey(backup) : "", place, reason: errorMessage(failure) };
  }
  render();
  if (!saved) return;
  // One probe for the actually changed unchecked choice only: the new primary,
  // or the new fallback when the primary stayed. The choice is saved either
  // way; the arrived result attaches on the next load.
  const probe = planProbe(before, { primary, backup }, isUnchecked);
  if (!probe) return;
  const probed = pickerKey(probe);
  const place: ModelPlace = probed === pickerKey(primary) ? "main" : "fallback";
  modelStatus = { kind: "testing", key: probed, place };
  render();
  let result: { ok: boolean; reason: string };
  try {
    const answer = await aiApi.checkModel(taskId, probe.provider, probe.model);
    result = { ok: answer.ok, reason: answer.ok ? "" : answer.message };
  } catch {
    result = { ok: false, reason: TEST_NOT_RUN };
  }
  // The result is kept even when the person has moved on: the dot in the
  // sidebar and the row show it later.
  recordTest(taskId, probed, place, result);
  if (generation !== chooseGeneration || task !== taskId) { markSections(); return; }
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
  const custom = state.provider === CUSTOM_PROVIDER;
  const known = view.providers.find((provider) => provider.id === state.provider);
  const options = known?.options?.length
    ? Object.fromEntries(known.options.map(({ id }) => [id, data.getAll("option").includes(id)])) : undefined;
  const fields: Parameters<typeof aiApi.addKey>[1] = {
    ...(options ? { options } : {}),
    key: text("key"),
    ...(custom ? { name: text("name"), address: text("address") } : {}),
    ...(local ? { address: text("address"), ...(text("model").trim() ? { model: text("model").trim() } : {}) } : {}),
  };
  state.key = fields.key;
  state.options = options;
  // An empty key field in Edit keeps the key: only the switches are saved.
  const keepsKey = Boolean(options && known?.keyAdded && !fields.key.trim());
  if (local || custom) state.address = fields.address;
  if (custom) state.name = fields.name;
  if (local) state.model = fields.model;
  state.busy = true;
  state.error = null;
  render();
  let result: { ok: true } | { ok: false; message: string };
  try {
    if (keepsKey && options) {
      await aiApi.saveProviderOptions(state.provider, options);
      result = { ok: true };
    } else
    // The app keeps something for every connection, also for one without a key.
    result = await aiApi.addKey(state.provider, local && !fields.key.trim() ? { ...fields, key: LOCAL_NO_KEY } : fields);
  } catch (failure) {
    result = { ok: false as const, message: errorMessage(failure) };
  }
  if (result.ok) {
    const provider = state.provider;
    const stillOwnsDialog = dialog?.kind === "add" && dialog.state === state;
    forgetProvider(provider);
    if (!stillOwnsDialog) {
      await refresh();
      return;
    }
    closeDialog();
    notes[provider] = keepsKey ? "Saved" : works(provider);
    // The row moves to Connected at once, not when the page is read again. The
    // focus goes with it.
    if (known && !known.keyAdded && page !== "models") {
      view = { ...view, providers: view.providers.map((item) => item.id === provider ? { ...item, keyAdded: true } : item) };
      dialogReturn = { action: "menu", provider };
    }
    render();
    restoreDialogReturn();
    const reload = refresh();
    setTimeout(() => { delete notes[provider]; render({ preserveDialogDraft: true }); }, 4000);
    await reload;
    if (options?.zero_retention) await testChosenModels(provider);
    return;
  }
  if (dialog?.kind !== "add" || dialog.state !== state) return;
  // Keep the failed key only while this dialog stays open.
  Object.assign(state, failedAddKeyState(state, fields.key, result.message));
  render();
}

// Not every model has a service that keeps nothing. The chosen ones are tried
// at once, so a model that stopped working says so in its own row.
async function testChosenModels(provider: string) {
  // Practice and Answers often share one model; it is asked once.
  const tried = new Map<string, { ok: boolean; reason: string }>();
  for (const { id } of TASKS) {
    const data = view?.tasks[id];
    for (const [place, choice] of [["main", data?.selected], ["fallback", data?.backup]] as const) {
      // A preset sets its own rules, so the switch does not change it.
      if (choice?.provider !== provider || isPresetModel(choice.model)) continue;
      const key = `${id === "dictation"}|${choice.model}`;
      try {
        let result = tried.get(key);
        if (!result) {
          const answer = await aiApi.checkModel(id, provider, choice.model);
          result = { ok: answer.ok, reason: answer.ok ? "" : answer.message };
          tried.set(key, result);
        }
        recordTest(id, pickerKey(choice), place, result);
      } catch { /* Not tested says nothing about the model. */ }
    }
  }
  render();
}

async function testKey(provider: string) {
  notes[provider] = "Testing…";
  render();
  let failure: string | null = null;
  try {
    const result = await aiApi.testKey(provider);
    if (!result.ok) failure = result.message;
  } catch (error) {
    failure = errorMessage(error);
  }
  if (failure === null) {
    forgetProvider(provider);
    notes[provider] = works(provider);
    setTimeout(() => { delete notes[provider]; render({ preserveDialogDraft: true }); }, STATUS_GOOD_NEWS_MS);
  } else {
    // A failure stays in the row until a test passes or the key changes.
    delete notes[provider];
    providerProblems[provider] = providerProblem(failure);
  }
  render();
}

// Clicks the page itself already handled; the page redraws itself while handling
// them, so the event's target may no longer be inside it.
const handled = new WeakSet<Event>();

function selectTask(next: AiTask, keepFocus: boolean) {
  task = next;
  modelStatus = null;
  closePickers();
  const revision = ++settingsLoadRevision;
  if (modelBaseView) {
    view = withProviderModels(modelBaseView);
    void loadProviderModelsForTask(modelBaseView, task, revision);
  }
  render();
  if (keepFocus) root?.querySelector<HTMLElement>(`[data-action="task"][data-task="${next}"]`)?.focus();
  // This tab follows the models on this Mac while it is open.
  if (next === "writing") void mac.load();
}

function onClick(event: Event) {
  handled.add(event);
  const source = event.target as HTMLElement;
  // The "?" of a row only explains; it never chooses the row under it.
  if (source.closest?.(".q")) return;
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
      selectTask(target.dataset.task as AiTask, true);
      break;
    }
    case "toggle-fallback":
      modelsOpen = false;
      pickerOnly = null;
      fallbackOpen = !fallbackOpen;
      pickerQuery = "";
      pickerActive = 0;
      pickerPlacement = null;
      revealSelected = fallbackOpen;
      if (fallbackOpen) { focusSearch = "fallback"; searchCaret = 0; }
      render();
      break;
    case "toggle-models":
      if (page === "dictation" && editingModelSaving) break;
      openMainPicker(null);
      break;
    case "provider-models": openMainPicker(provider ?? null); break;
    case "pick-model": {
      chooseMain(choiceFrom(target.dataset.choice));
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
      const taskId = modelTask();
      const results = providerModelsByTask.get(taskId);
      if (provider) results?.delete(provider);
      if (modelBaseView) void loadProviderModelsForTask(modelBaseView, taskId, settingsLoadRevision);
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
    case "retry-model": {
      const choice = choiceFrom(target.dataset.choice);
      if (choice) void retryModel(choice, target.dataset.place === "fallback" ? "fallback" : "main");
      break;
    }
    case "retry-save":
      if (page === "dictation") {
        if (editingModelUnsaved) void chooseEditingModel(editingModelUnsaved.choice);
      } else if (unsavedChoice) void choose(unsavedChoice.primary, unsavedChoice.backup);
      break;
    case "copy-usage": void copyUsage(target); break;
    case "choose": {
      const primary = choiceFrom(target.dataset.choice);
      if (primary?.provider === BUILTIN_PROVIDER) { menu = null; void chooseMacModel(primary.model); break; }
      const backup = nextBackupForPrimary(view?.tasks[task]?.backup ?? null, primary ?? { provider: "", model: "" });
      if (primary) void choose(primary, backup, `[data-choice="${target.dataset.choice}"]`);
      break;
    }
    case "menu": menu = menu === provider ? null : provider ?? null; render(); break;
    case "add-key":
    case "replace-key":
      if (!dialog) rememberDialogReturn(target);
      menu = null;
      dialog = { kind: "add", state: { provider: provider ?? "", error: null, busy: false },
        ...(dialog?.kind === "list" ? { from: dialog.window } : {}) };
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
      if (dialog) { closeDialog(); render(); restoreDialogReturn(); }
      void aiApi.removeKey(provider ?? "").then((next) => { forgetProvider(provider ?? ""); view = next; render(); },
        (failure) => { loadError = errorMessage(failure); render(); });
      break;
    case "download-model": {
      const model = target.dataset.model ?? "";
      menu = null;
      void mac.act({ action: "download", modelId: model }, "Starting\u2026");
      break;
    }
    case "pause-model": void mac.act({ action: "pause", modelId: target.dataset.model ?? "" }, "Pausing\u2026"); break;
    case "retry-mac-model": void mac.act({ action: "retry", modelId: target.dataset.model ?? "" }, "Starting\u2026"); break;
    case "change-folder": if (dialog?.kind !== "storage") rememberDialogReturn(target); void changeModelFolder(); break;
    case "storage":
      rememberDialogReturn(target);
      menu = null;
      closePickers();
      dialog = { kind: "storage", state: {} };
      render();
      void mac.load();
      break;
    case "delete-model": {
      const direct = dialog?.kind !== "storage";
      if (direct) rememberDialogReturn(target);
      menu = null;
      dialog = { kind: "storage", state: { confirm: target.dataset.model, direct } };
      render();
      break;
    }
    case "confirm-delete": {
      if (dialog?.kind !== "storage") break;
      const { direct } = dialog.state;
      void storageAction({ action: "delete", modelId: target.dataset.model ?? "", confirm: true }, () => {
        if (direct) { closeDialog(); render(); restoreDialogReturn(); } else dialog = { kind: "storage", state: {} };
        if (!onboarding) void refresh(false);
      });
      break;
    }
    case "move-models":
    case "cancel-move": {
      const change = mac.view()?.storage?.change;
      if (change) void storageAction({ action, changeId: change.id });
      break;
    }
    case "default-folder": void storageAction({ action: "use-default-folder" }); break;
    case "more": openProviderWindow({ from: "providers" }, target); break;
    case "add-provider": openProviderWindow({ from: "models", kind: modelTask() === "dictation" ? "Dictation" : "Text" }, target); break;
    case "onb-done": leaveStep(); break;
    case "close": dismissDialog(); break;
    case "open-page": {
      const page = pageAttr ?? "";
      const owner = dialog?.kind === "add" ? dialog.state : null;
      const failed = () => {
        const text = `Could not open this page. Copy https://${page} into your browser.`;
        if (owner) owner.linkError = text; else loadError = text;
        render();
      };
      void aiApi.openKeyPage(page).then((opened) => { if (!opened) failed(); }, failed);
      break;
    }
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
      const taskId = task;
      const key = pickerKey({ provider: owner, model });
      modelStatus = { kind: "testing", key, place: "main" };
      render();
      void aiApi.testKey(owner, model).then((result) => ({ ok: result.ok, reason: result.ok ? "" : result.message }),
        (failure) => ({ ok: false, reason: errorMessage(failure) })).then((result) => {
        recordTest(taskId, key, "main", result);
        render();
      });
      break;
    }
    default: break;
  }
}

for (const host of [aiRoot, dictationModels]) {
  if (!host) continue;
  host.addEventListener("click", onClick);
  host.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitKey(event.target as HTMLFormElement);
  });
  host.addEventListener("input", (event) => {
    const presetBox = (event.target as HTMLElement).closest<HTMLInputElement>(".preset-input");
    if (presetBox) {
      presetValue = presetBox.value;
      presetCaret = presetBox.selectionStart ?? presetBox.value.length;
      if (presetError && isPresetValue(presetBox.value)) presetError = null;
      focusPreset = presetBox.closest("#ai-fallback-picker") ? "fallback" : "main";
      render();
      return;
    }
    if ((event.target as HTMLElement).id === "ai-address") {
      const keeps = host.querySelector("#ai-keeps");
      if (keeps) keeps.textContent = ownServerRetention((event.target as HTMLInputElement).value);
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
  host.addEventListener("keydown", (event) => {
    if (dialog && event.key === "Escape") {
      const visibleTip = document.querySelector<HTMLElement>(".q:hover .tb:not([hidden]), .q:focus .tb:not([hidden])");
      // Let the document tooltip handler hide its own content and preserve the
      // focused help mark. A second Escape closes the containing dialog.
      if (visibleTip) return;
      event.preventDefault();
      event.stopPropagation();
      dismissDialog();
      return;
    }
    if (dialog && event.key === "Tab") {
      trapDialogTab(event);
      return;
    }
    const taskTab = (event.target as HTMLElement).closest<HTMLButtonElement>('[role="tab"][data-action="task"]');
    if (taskTab && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      const taskTabs = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"][data-action="task"]'));
      const index = taskTabs.indexOf(taskTab);
      const next = event.key === "Home" ? 0 : event.key === "End" ? taskTabs.length - 1
        : (index + (event.key === "ArrowRight" ? 1 : taskTabs.length - 1)) % taskTabs.length;
      const nextTask = taskTabs[next]?.dataset.task as AiTask | undefined;
      if (nextTask) {
        event.preventDefault();
        selectTask(nextTask, true);
      }
      return;
    }
    if (event.key === "Escape" && presetOpen && (event.target as HTMLElement).closest(".model-picker")) {
      event.preventDefault();
      presetOpen = false;
      presetError = null;
      render();
      host.querySelector<HTMLElement>('[data-action="toggle-preset"]')?.focus();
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
          chooseMain(picked);
        } else {
          const primary = view?.tasks[task]?.selected;
          if (primary) void choose(primary, picked, "#ai-fallback");
        }
        return;
      }
      if (action.kind === "close") {
        event.preventDefault();
        leavePicker();
        return;
      }
      if (event.key === "Enter") event.preventDefault();
      return;
    }
    const pickerOption = (event.target as HTMLElement)
      .closest<HTMLElement>('[data-action="pick-model"], [data-action="set-fallback"]');
    if (pickerOption && event.key === "Escape") {
      event.preventDefault();
      leavePicker();
      return;
    }
    if (pickerOption && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const choices = Array.from(host.querySelectorAll<HTMLElement>('[data-action="pick-model"], [data-action="set-fallback"]'));
      const index = choices.indexOf(pickerOption);
      choices[(index + (event.key === "ArrowDown" ? 1 : choices.length - 1)) % choices.length]?.focus();
      return;
    }
    if (event.key === "Escape" && (fallbackOpen || modelsOpen)) {
      leavePicker();
      return;
    }
    if (event.key === "Escape" && (event.target as HTMLElement).closest(".model-picker")) {
      event.preventDefault();
      leavePicker();
      return;
    }
    const menuWrap = menu ? (event.target as HTMLElement).closest<HTMLElement>(".menu-wrap") : null;
    if (menuWrap && event.key === "Escape") {
      event.preventDefault();
      const provider = menu;
      menu = null;
      render();
      Array.from(host.querySelectorAll<HTMLElement>('[data-action="menu"]'))
        .find((item) => item.dataset.provider === provider)?.focus();
      return;
    }
    if (menuWrap && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const items = Array.from(menuWrap.querySelectorAll<HTMLElement>('[role="menuitem"]'));
      const index = items.indexOf(event.target as HTMLElement);
      event.preventDefault();
      if (event.key === "ArrowDown") items[(index + 1) % items.length]?.focus();
      else items[index <= 0 ? items.length - 1 : index - 1]?.focus();
      return;
    }
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-action=choose]");
    // The models are one Tab stop. Arrows only move focus: choosing one saves it.
    if (row && row === event.target && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const rows = Array.from(host.querySelectorAll<HTMLElement>("#ai-model-card [data-action=choose]"));
      const next = rows[(rows.indexOf(row) + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length];
      event.preventDefault();
      for (const item of rows) item.tabIndex = item === next ? 0 : -1;
      next?.focus();
      return;
    }
    // Buttons inside the row act for themselves.
    if (row && row === event.target && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); row.click(); }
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
void refreshSections();
void invoke<Overview>("get_overview").then(hearOverview).catch(() => {});
void listen<Overview>("overview", hearOverview).catch(() => {});
// Coming back to the window shows what changed while it was behind.
window.addEventListener("focus", () => {
  if (page === "dictation" || page === "general") void dictationSettings?.load();
  if (page === "dictation") void refresh();
  else if (page === "models" || onboarding) void mac.load();
  else void refreshSections();
  void invoke<Overview>("get_overview").then(hearOverview).catch(() => {});
});

// A window that was fully covered can be uncovered without becoming active, and
// asking about the disk stops while nobody sees it.
document.addEventListener("visibilitychange", () => {
  if (watchingMac()) void mac.load();
});

// A `gloss://settings/<page>` link, for example the extension's Open Settings,
// opens this window on that page. Asked once at start for a link that came
// before the window had loaded, and heard for the ones that come later.
function openLinkedPage(name: string | null) {
  const fallbackTask = fallbackTaskFromSettingsPage(name);
  if (fallbackTask) {
    task = fallbackTask;
    name = "models";
  }
  // The model on this Mac says what it needs on the Writing tab.
  if (name === "models-writing") {
    task = "writing";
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
  if (page === "dictation" || page === "general") void dictationSettings?.load();
  if (page === "models" || page === "providers" || page === "dictation") void refresh();
  else {
    if (page === "usage") void refreshUsage();
    void refreshSections();
  }
}).catch(() => {});
void listen<string>("settings-page", (name) => {
  openLinkedPage(name);
  void invoke("take_pending_settings_page").catch(() => {});
}).catch(() => {});
