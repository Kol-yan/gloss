// The AI pages of the settings window as HTML text. Everything here is a pure
// function of the data it is given, so tests can render each state. The page
// styles live in styles.css; nothing here sets a style or runs a script.
import type {
  AiProviderView, AiSettingsView, AiTask, AiUsageOperationRow, AiUsageRow, AiUsageView,
} from "../../src/shared/ai-settings";
import { isPresetModel, LOCAL_PROVIDER, ownServerRetention } from "../../src/shared/ai-settings";
import { PROBLEM_DOT_HTML, statusLineFor, statusRowHtml, type StatusProblem } from "../../src/shared/suggestions/ui/status-line";
import { providerIcon } from "./ai-icons";
import {
  groupHead, groupModels, humanModelName, modelTags, modelText, modelTitle, pickerKey, renderModelPicker,
  type PickerModel, type PickerProviderState, type PresetField,
} from "./model-picker";

// Listed under "Custom" in More: servers the person names themselves.
const OWN_SERVER: ReadonlySet<string> = new Set([LOCAL_PROVIDER, "custom"]);

// Every task is explained behind the one "?" beside the page title.
export const TASKS: ReadonlyArray<{ id: AiTask; label: string; about: string }> = [
  { id: "dictation", label: "Dictation", about: "Dictation turns your voice into text. Live models type as you speak." },
  { id: "writing", label: "Writing", about: "Writing checks what you write and tidies up dictation." },
  { id: "practice", label: "Practice", about: "Practice makes your lessons." },
  { id: "answers", label: "Answers", about: "Answers checks what you write in Practice. It uses your Practice model until you choose another." },
];

export function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function logo(provider: string): string {
  const icon = providerIcon(provider);
  if (icon.kind === "logo") {
    const variant = icon.variant === "color" ? "lobe-color" : "lobe-mono";
    const content = icon.variant === "color"
      ? `<img class="logo-image" src="/provider-logos/lobe-icons/${esc(icon.file)}" alt="" />`
      : "";
    const iconName = icon.variant === "monochrome" ? ` data-icon="${esc(provider)}"` : "";
    return `<span class="logo p-${esc(provider)} ${variant}"${iconName} aria-hidden="true">${content}</span>`;
  }
  return `<span class="logo p-${esc(provider)}${icon.small ? " sm" : ""}" aria-hidden="true">${esc(icon.glyph)}</span>`;
}

// A small "?" whose text appears on hover or focus. Tooltips are the only
// place where longer explanations live; one near the top of the page opens
// its text downward.
export function tip(text: string, below = false): string {
  return `<span class="q${below ? " below" : ""}" tabindex="0" role="note" aria-label="${esc(text)}">?<span class="tb" role="tooltip">${esc(text)}</span></span>`;
}

// What the provider keeps, with the link to its own page. The page opens in
// the browser through the app, which knows the allowed hosts.
function dataLine(data: NonNullable<AiProviderView["data"]>): string {
  return esc(data.text) + (data.page
    ? ` <button type="button" class="link" data-action="open-page" data-page="${esc(data.page)}">Data policy ↗</button>` : "");
}

// The "?" of a provider with a key: what it is, then what it keeps. It holds a
// link, so the text stays open while the pointer or the focus is inside.
function providerTip(provider: AiProviderView): string {
  if (!provider.keyAdded || !provider.data) return tip(provider.tooltip);
  const on = (provider.options ?? []).filter((option) => option.on).map((option) => `${option.label} is on.`);
  const about = [provider.tooltip, ...on].join(" ");
  return `<span class="q linked" tabindex="0" role="group" aria-label="About ${esc(provider.name)}">?<span class="tb">` +
    `${esc(about)} ${dataLine(provider.data)}</span></span>`;
}

const recommended = (phrase: string) =>
  `<span class="rec">Recommended</span>${phrase ? `<span class="tag">${esc(phrase)}</span>` : ""}`;

// ---------------------------------------------------------------- Models

// What the last test or save did, shown in the row of its own model.
// "place" tells the main list from the Fallback field: the same model may
// stand in both.
export type ModelPlace = "main" | "fallback";
export type ModelStatus =
  | { kind: "testing" | "ok"; key: string; place: ModelPlace }
  | { kind: "unsaved"; key: string; place: ModelPlace; reason: string };

// Test results of this session by task and model. They stay after the person
// leaves the page, so a model that did not answer stays marked until it does.
export type TestResults = ReadonlyMap<string, { ok: boolean; reason: string }>;
const NO_RESULTS: TestResults = new Map();

export function testResultKey(task: AiTask, modelKey: string): string {
  return `${task}|${modelKey}`;
}

const FALLBACK_ABOUT = "Used when the main model hits a limit or stops answering.";

function rowProblem(problem: StatusProblem, actionData: Record<string, string>): string {
  const line = statusLineFor(problem);
  return line ? statusRowHtml(line, actionData) : "";
}

function modelProblem(key: string, place: ModelPlace, status: ModelStatus | null, failure: string | null): string {
  const mine = status?.key === key && status.place === place ? status : null;
  if (mine?.kind === "testing") {
    return `<span class="st-line is-row" role="status"><span class="spin" aria-hidden="true"></span><span class="st-text">Testing\u2026</span></span>`;
  }
  if (mine?.kind === "ok") {
    return `<span class="st-line is-row" role="status" data-severity="good"><i class="st-dot" aria-hidden="true"></i><span class="st-text">Works</span></span>`;
  }
  if (mine?.kind === "unsaved") {
    return rowProblem({ kind: "not_saved", reason: mine.reason }, { action: "retry-save", choice: key, place });
  }
  return failure === null ? "" : rowProblem({ kind: "model_silent", reason: failure }, { action: "retry-model", choice: key, place });
}

const MIC = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>`;
const SEARCH = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>`;

// A row of the short list: the same grid, type and spacing as a picker row,
// with a radio instead of the check mark.
function modelRow(task: AiTask, model: PickerModel, selected: boolean, problem: string): string {
  const dictation = task === "dictation";
  // A row says one thing at a time: a problem replaces its marks.
  const marks = problem ? "" : modelTags(model, dictation);
  const test = dictation && selected && !problem && model.checked !== false
    ? `<button type="button" class="test" data-action="test-model" data-provider="${esc(model.provider)}" data-model="${esc(model.model)}">${MIC}Test</button>`
    : "";
  return `<div class="row mrow${selected ? " sel" : ""}" role="radio" aria-checked="${selected}" tabindex="0" ` +
    `data-action="choose" data-choice="${esc(pickerKey(model))}" title="${esc(modelTitle(model))}">` +
    `<span class="radio" aria-hidden="true"></span>${modelText(model)}<span class="tags">${marks}${problem}${test}</span></div>`;
}

// The full eligible list the server sends; older views carry only the short
// catalog list, which then doubles as the whole list.
function fullList(data: AiTaskViewOf): PickerModel[] {
  const full = (data as { allModels?: PickerModel[] }).allModels;
  if (full && full.length) return full;
  return (data.models as PickerModel[]).map((model) => ({ ...model }));
}

type AiTaskViewOf = NonNullable<AiSettingsView["tasks"][AiTask]>;

function choiceOf(key: string): { provider: string; model: string } {
  const at = key.indexOf("|");
  return { provider: key.slice(0, at), model: key.slice(at + 1) };
}

function selectedBeyondList(data: AiTaskViewOf, selected: { provider: string; model: string } | null,
  providerName: (id: string) => string): PickerModel | null {
  if (!selected) return null;
  const key = pickerKey(selected);
  if (data.models.some((model) => pickerKey(model) === key)) return null;
  const known = fullList(data).find((model) => pickerKey(model) === key);
  if (known) return known;
  return {
    provider: selected.provider, providerName: providerName(selected.provider), model: selected.model,
    name: humanModelName(selected.model), recommended: false, phrase: "", tooltip: "", preview: false,
    mode: null, checked: false,
  };
}

function tabs(view: AiSettingsView, task: AiTask, results: TestResults): string {
  const shown = TASKS.filter((item) => view.tasks[item.id]);
  return `<h2 class="title">Models${tip(shown.map((item) => item.about).join("\n"), true)}</h2>` +
    `<div class="head models-head"><div class="htabs" role="tablist">${shown.map((item) =>
    `<button type="button" role="tab" class="htab${item.id === task ? " on" : ""}" aria-selected="${item.id === task}" data-action="task" data-task="${item.id}">${item.label}${hasFailure(view, item.id, results) ? PROBLEM_DOT_HTML : ""}</button>`).join("")}</div></div>`;
}

// Why the chosen main model and fallback did not answer, or null. A test of
// this session is newer than the result the server remembers.
export function taskFailures(view: AiSettingsView, task: AiTask, results: TestResults = NO_RESULTS): Record<ModelPlace, string | null> {
  const data = view.tasks[task];
  const reason = (choice: { provider: string; model: string } | null | undefined): string | null => {
    if (!data || !choice) return null;
    const key = pickerKey(choice);
    const tested = results.get(testResultKey(task, key));
    if (tested) return tested.ok ? null : tested.reason;
    const saved = [...fullList(data), ...data.models as PickerModel[], ...(data.fallbackModels ?? []) as PickerModel[]]
      .find((model) => pickerKey(model) === key && model.checkResult)?.checkResult;
    return saved && !saved.ok ? saved.message : null;
  };
  return { main: reason(data?.selected), fallback: reason(data?.backup) };
}

function hasFailure(view: AiSettingsView, task: AiTask, results: TestResults): boolean {
  const failures = taskFailures(view, task, results);
  return failures.main !== null || failures.fallback !== null;
}

/** Whether Models gets the dot in the sidebar: a chosen model of any task did
 * not answer. */
export function modelsHaveProblem(view: AiSettingsView, results: TestResults = NO_RESULTS): boolean {
  return TASKS.some((item) => hasFailure(view, item.id, results));
}

export function renderModels(
  view: AiSettingsView,
  task: AiTask,
  status: ModelStatus | null = null,
  fallbackOpen = false,
  modelsOpen = false,
  query = "",
  preset: PresetField | null = null,
  providerStates: PickerProviderState[] = [],
  results: TestResults = NO_RESULTS,
): string {
  // A server from before the Answers choice has no such list.
  if (!view.tasks[task]) task = "practice";
  const current = TASKS.find((item) => item.id === task)!;
  const data = view.tasks[task]!;
  const dictation = task === "dictation";
  const providerName = (id: string) => view.providers.find((provider) => provider.id === id)?.name ?? id;
  const openRouterConnected = view.providers.some((provider) => provider.id === "openrouter" && provider.keyAdded);
  if (data.models.length === 0 && fullList(data).length === 0 && !data.selected && !modelsOpen &&
    !(task !== "dictation" && openRouterConnected)) {
    const hasProviderKey = view.providers.some((provider) => provider.keyAdded);
    const title = hasProviderKey ? `No ${current.label} models yet` : "No models yet";
    return `${tabs(view, task, results)}<div class="card model-card" id="ai-model-card"><div class="empty"><b>${title}</b>` +
      `<button type="button" class="btn pri" data-action="go" data-page="providers">Add provider</button></div></div>`;
  }
  const selectedKey = data.selected ? pickerKey(data.selected) : "";
  // Presets belong to OpenRouter: the row only exists while that key is added.
  const presetField = task !== "dictation" && openRouterConnected ? preset : null;
  const shortList = (data.models as PickerModel[]).filter((model) => model.checked !== false || model.provider === LOCAL_PROVIDER ||
    pickerKey(model) === selectedKey);
  const failures = taskFailures(view, task, results);
  const extra = selectedBeyondList(data, data.selected, providerName);
  // A choice from the full list that was not saved has no row of its own yet;
  // it gets one, so the message stands beside the model it is about.
  const unsaved = status?.kind === "unsaved" && status.place === "main" ? status.key : null;
  const tried = unsaved && unsaved !== selectedKey && !shortList.some((model) => pickerKey(model) === unsaved)
    ? selectedBeyondList(data, choiceOf(unsaved), providerName) ?? undefined : undefined;
  const groups = groupModels([...shortList, ...(extra ? [extra] : []), ...(tried ? [tried] : [])]);
  const rows = groups.map((group) => groupHead(group.provider, group.title) +
    group.models.map((model) => {
      const key = pickerKey(model);
      return modelRow(task, model, key === selectedKey, modelProblem(key, "main", status, key === selectedKey ? failures.main : null));
    }).join("")).join("");
  const total = fullList(data).length;
  const browse = `<button type="button" class="browse-row" data-action="toggle-models" aria-haspopup="listbox" aria-expanded="${modelsOpen}">` +
    `<span class="browse-icon">${SEARCH}</span><span>Browse all models <span class="count">(${total.toLocaleString("en-US")})</span></span></button>`;
  const mainPicker = modelsOpen
    ? `<div class="model-picker-wrap">${renderModelPicker(fullList(data), selectedKey, query, "pick-model", "ai-model-picker", false,
      presetField, providerStates, dictation)}</div>`
    : "";
  // The fallback may be any model except the main one itself.
  // The server's compatible list wins while it has entries. An empty list
  // usually means discovery has not loaded yet, so the task-filtered full
  // list (minus the main model) stands in until it arrives.
  const fallbackBase = data.fallbackModels && data.fallbackModels.length
    ? (data.fallbackModels as PickerModel[])
    : fullList(data).filter((model) => pickerKey(model) !== selectedKey);
  const backupKey = data.backup ? pickerKey(data.backup) : "";
  const selectedFallback: PickerModel | undefined = fallbackBase.find((model) => pickerKey(model) === backupKey) ??
    (data.backup ? {
      provider: data.backup.provider, providerName: providerName(data.backup.provider), model: data.backup.model,
      name: humanModelName(data.backup.model), recommended: false, phrase: "", tooltip: "", preview: false, mode: null, checked: false,
    } : undefined);
  const fallbackReady = Boolean(data.backup) || fallbackBase.length > 0;
  const fallbackEmptyNote = data.selected && !data.backup && fallbackBase.length === 0
    ? `<p class="fallback-empty">No other model with your connected providers can do “${esc(current.label)}” yet. ` +
      `A fallback must serve the same task and be a different model — add a provider, or choose a different main model.</p>` +
      `<p class="fallback-empty"><button type="button" class="link" data-action="go" data-page="providers">Add provider</button></p>`
    : "";
  // An unsaved fallback is not the saved one, so its message names no key.
  const fallbackProblem = status?.kind === "unsaved" && status.place === "fallback"
    ? modelProblem(status.key, "fallback", status, null)
    : backupKey ? modelProblem(backupKey, "fallback", status, failures.fallback) : "";
  const title = `<h3 class="fallback-title" id="ai-fallback-title">Fallback${tip(FALLBACK_ABOUT)}</h3>`;
  const triggerBody = selectedFallback
    ? `${logo(selectedFallback.provider)}${modelText(selectedFallback)}`
    : `<span class="model-text"><span class="mname-text">No fallback</span></span>`;
  const fallbackSection = !data.selected
    ? `<section class="fallback-section is-disabled" id="ai-fallback-field" tabindex="-1" aria-labelledby="ai-fallback-title">${title}` +
      `<button type="button" class="fallback-trigger" disabled>${triggerBody}<span class="chev" aria-hidden="true">⌄</span></button></section>`
    : !fallbackReady
    ? `<section class="fallback-section is-disabled" id="ai-fallback-field" tabindex="-1" aria-labelledby="ai-fallback-title">${title}` +
      fallbackEmptyNote +
      `<p class="fallback-empty">Needs a second model. <button type="button" class="link" data-action="go" data-page="providers">Add provider</button></p></section>`
    : `<section class="fallback-section" id="ai-fallback-field" tabindex="-1" aria-labelledby="ai-fallback-title">${title}` +
      `<div class="fallback-picker${fallbackProblem ? " has-problem" : ""}">` +
        `<button type="button" id="ai-fallback" class="fallback-trigger" data-action="toggle-fallback"` +
          ` aria-haspopup="listbox" aria-expanded="${fallbackOpen}" title="${selectedFallback ? esc(modelTitle(selectedFallback)) : "No fallback"}">` +
          `${triggerBody}<span class="chev" aria-hidden="true">⌄</span></button>` +
        (fallbackOpen
          ? `<div class="model-picker-wrap">${renderModelPicker(
              fallbackBase, backupKey, query, "set-fallback", "ai-fallback-picker", true, presetField, providerStates, dictation)}</div>`
          : "") + fallbackProblem +
      `</div></section>`;
  return `${tabs(view, task, results)}
    <div class="card model-card" id="ai-model-card" role="radiogroup" aria-label="${current.label} model">${rows}${browse}${mainPicker}
      <div class="foot"><button type="button" class="link" data-action="go" data-page="providers">+ Add provider</button></div></div>
    ${fallbackSection}`;
}

// ------------------------------------------------------------- Providers

/** What a provider row says about its key until the cause is gone. */
export type ProviderProblem = Extract<StatusProblem, { kind: "key_rejected" | "test_unfinished" }>;

const KEY_REFUSED: ReadonlySet<string> = new Set([
  "That key did not work.",
  "The local server asks for a key, or did not accept this one.",
]);

/** The row problem for a failed Test. Only a refused key is the key's fault;
 * anything else asks to try again. */
export function providerProblem(message: string): ProviderProblem {
  if (KEY_REFUSED.has(message.trim())) return { kind: "key_rejected" };
  return { kind: "test_unfinished", reason: message };
}

export function providerRow(provider: AiProviderView, menuOpen: boolean, note: string | null, problem: ProviderProblem | null = null): string {
  const label = provider.recommended ? recommended(provider.phrase) : `<span class="tag">${esc(provider.phrase)}</span>`;
  const local = provider.id === LOCAL_PROVIDER;
  const failing = provider.keyAdded && !note && problem ? rowProblem(problem,
    { action: problem.kind === "key_rejected" ? "replace-key" : "test-key", provider: provider.id }) : "";
  const right = provider.keyAdded
    ? `${failing || `<div class="ok">${note ? esc(note) : `<i></i>${local ? "Connected" : "Key added"}`}</div>`}
       <div class="menu-wrap"><button type="button" class="dots" aria-label="${esc(provider.name)} ${local ? "options" : "key options"}" aria-haspopup="menu" aria-expanded="${menuOpen}" data-action="menu" data-provider="${esc(provider.id)}">···</button>${menuOpen
      ? `<div class="menu" role="menu">
          <button type="button" role="menuitem" data-action="test-key" data-provider="${esc(provider.id)}">Test</button>
          <button type="button" role="menuitem" data-action="replace-key" data-provider="${esc(provider.id)}">${local || provider.options?.length ? "Edit" : "Replace key"}</button>
          <button type="button" role="menuitem" data-action="remove-key" data-provider="${esc(provider.id)}">Remove</button></div>` : ""}</div>`
    : `<div class="act"><button type="button" class="btn" data-action="add-key" data-provider="${esc(provider.id)}">${local ? "Set up" : "Add key"}</button></div><div></div>`;
  const serves = provider.serves ? `<span class="d">${esc(provider.serves)}</span>` : "";
  return `<div class="row prow${failing ? " has-problem" : ""}"><div class="mi">${logo(provider.id)}<div class="mname"><span class="pname">${esc(provider.name)}${label}${failing ? "" : providerTip(provider)}</span>${serves}</div></div>${right}</div>`;
}

export interface ProvidersState {
  menu: string | null;
  notes: Record<string, string>;
  problems?: Record<string, ProviderProblem>;
}

// A provider that is listed under "More" still appears on the page once its
// key is added, so that its key can be tested, replaced or removed.
export function pageProviders(view: AiSettingsView, group: "Dictation" | "Text"): AiProviderView[] {
  return view.providers.filter((provider) => provider.group === group && (!provider.more || provider.keyAdded));
}

export function moreProviders(view: AiSettingsView, group: "Dictation" | "Text"): AiProviderView[] {
  return view.providers.filter((provider) => provider.group === group && provider.more && !provider.keyAdded);
}

export function renderProviders(view: AiSettingsView, state: ProvidersState): string {
  const groups = (["Dictation", "Text"] as const).map((group) => {
    const rows = pageProviders(view, group);
    if (!rows.length) return "";
    const more = moreProviders(view, group).length > 0;
    return `<div class="eyebrow">${group}</div><div class="card">${rows.map((provider) =>
      providerRow(provider, state.menu === provider.id, state.notes[provider.id] ?? null, state.problems?.[provider.id] ?? null)).join("")}${more
      ? `<div class="foot"><button type="button" class="link" data-action="more" data-group="${group}">More ${group.toLowerCase()} providers <span class="chev">›</span></button></div>` : ""}</div>`;
  }).join("");
  return `<h2 class="title">Providers</h2><p class="sub">Add your API keys. Their models appear in Models.</p>${groups}`;
}

// ----------------------------------------------------------------- Dialogs

export interface AddKeyState {
  provider: string;
  error: string | null;
  busy: boolean;
  key?: string;
  linkError?: string;
  // The local model form keeps what was typed while it is redrawn.
  address?: string;
  model?: string;
  // The provider's switches as they stand in the form.
  options?: Record<string, boolean>;
}

export function failedAddKeyState(state: AddKeyState, key: string, error: string): AddKeyState {
  return { ...state, key, error, busy: false };
}

const PLACEHOLDERS: Record<string, string> = { groq: "gsk_…", openrouter: "sk-or-…" };

/** Whether a task runs on a preset, which brings its own rules. */
export function usesPreset(view: AiSettingsView, provider: string): boolean {
  return TASKS.some(({ id }) => [view.tasks[id]?.selected, view.tasks[id]?.backup]
    .some((choice) => choice?.provider === provider && isPresetModel(choice.model)));
}

// The switches of this provider alone, from the catalog. Another provider gets
// its own by naming them there.
function optionRows(provider: AiProviderView, state: AddKeyState, preset: boolean): string {
  return (provider.options ?? []).map((option) => {
    const on = state.options?.[option.id] ?? option.on;
    return `<div class="opt-row"><span class="opt-name">${esc(option.label)}${tip(option.about)}</span><label class="switch">` +
      `<input type="checkbox" role="switch" name="option" value="${esc(option.id)}" aria-label="${esc(option.label)}"${on ? " checked" : ""} />` +
      `<span class="track" aria-hidden="true"></span></label></div>` +
      (preset && option.presetNote ? `<p class="keeps">${esc(option.presetNote)}</p>` : "");
  }).join("");
}

export function renderAddKey(provider: AiProviderView, state: AddKeyState, preset = false): string {
  if (provider.id === LOCAL_PROVIDER) return renderLocalModel(provider, state);
  const custom = provider.id === "custom";
  // The same window later: the key stays unless a new one is pasted.
  const edit = provider.keyAdded && Boolean(provider.options?.length);
  const placeholder = edit ? "Key added. Paste a new one to replace it" : PLACEHOLDERS[provider.id] ?? "Paste the key";
  const field = (id: string, label: string, extra: string) =>
    `<label class="f" for="${id}">${label}</label><input id="${id}" type="text" ${extra} autocomplete="off" spellcheck="false" />`;
  return `<div class="scrim"><div class="pop" role="dialog" aria-modal="true" aria-labelledby="pop-title">
    <div class="pophead">${logo(provider.id)}<h3 id="pop-title">${esc(provider.name)}</h3>
      <button type="button" class="x" aria-label="Close" data-action="close">✕</button></div>
    <form id="ai-key-form" class="stack-form">
      ${custom ? `${field("ai-name", "Name", 'name="name"')}${field("ai-address", "Address", 'name="address" inputmode="url" placeholder="https://"')}` : ""}
      <label class="f" for="ai-key">API key</label>
      <input id="ai-key" class="mono" type="password" name="key" autocomplete="off" spellcheck="false" value="${esc(state.key ?? "")}" placeholder="${esc(placeholder)}" />
      <p class="error" role="alert" id="ai-key-error">${state.error ? esc(state.error) : ""}</p>
      ${provider.data ? `<p class="keeps">${dataLine(provider.data)}</p>` : ""}
      ${optionRows(provider, state, preset)}
      <div class="popfoot">${provider.keyPage && !edit
      ? `<button type="button" class="link" data-action="open-key-page" data-page="${esc(provider.keyPage)}">Get a key on ${esc(provider.keyPage.split("/")[0]!)} ↗</button>` : "<span></span>"}
        <span class="popbtns"><button type="button" class="btn ghost" data-action="close">Cancel</button>
        <button type="submit" class="btn pri"${state.busy ? " disabled" : ""}>${edit ? "Save" : "Add"}</button></span></div>
      ${state.linkError ? `<p class="error" role="status">${esc(state.linkError)}</p>` : ""}
    </form></div></div>`;
}

const LOCAL_KEY_ABOUT = "Only if you turned on a key in your server's settings.";
const LOCAL_MODEL_ABOUT = "Leave it empty to choose from the models your server lists.";

// The form of a model on the person's own computer: where it is, and two
// fields most people leave empty.
function renderLocalModel(provider: AiProviderView, state: AddKeyState): string {
  const addresses = provider.addresses ?? [];
  const address = state.address ?? provider.address ?? addresses[0]?.address ?? "";
  const presets = addresses.length > 1
    ? `<div class="presets" role="group" aria-label="Program">${addresses.map((item) =>
      `<button type="button" class="btn" data-action="local-address" data-address="${esc(item.address)}" aria-pressed="${item.address === address}">${esc(item.name)}</button>`).join("")}</div>`
    : "";
  return `<div class="scrim"><div class="pop" role="dialog" aria-modal="true" aria-labelledby="pop-title">
    <div class="pophead">${logo(provider.id)}<h3 id="pop-title">${esc(provider.name)}</h3>
      <button type="button" class="x" aria-label="Close" data-action="close">✕</button></div>
    <form id="ai-key-form" class="stack-form">
      ${presets}
      <label class="f" for="ai-address">Address</label>
      <input id="ai-address" type="text" name="address" inputmode="url" value="${esc(address)}" autocomplete="off" spellcheck="false" />
      <p class="keeps" id="ai-keeps">${esc(ownServerRetention(address))}</p>
      <div class="f-line"><label class="f" for="ai-model">Model name, optional</label>${tip(LOCAL_MODEL_ABOUT)}</div>
      <input id="ai-model" type="text" name="model" value="${esc(state.model ?? "")}" autocomplete="off" spellcheck="false" />
      <div class="f-line"><label class="f" for="ai-key">Key, optional</label>${tip(LOCAL_KEY_ABOUT)}</div>
      <input id="ai-key" class="mono" type="password" name="key" autocomplete="off" spellcheck="false" value="${esc(state.key ?? "")}" />
      <p class="error" role="alert" id="ai-key-error">${state.error ? esc(state.error) : ""}</p>
      <div class="popfoot"><span></span>
        <span class="popbtns"><button type="button" class="btn ghost" data-action="close">Cancel</button>
        <button type="submit" class="btn pri"${state.busy ? " disabled" : ""}>Connect</button></span></div>
    </form></div></div>`;
}

export function renderMore(view: AiSettingsView, group: "Dictation" | "Text"): string {
  const rows = moreProviders(view, group);
  const li = (provider: AiProviderView) =>
    `<button type="button" class="li" data-action="add-key" data-provider="${esc(provider.id)}">${logo(provider.id)}<span class="mname">${esc(provider.name)}</span><span class="d">${esc(provider.phrase)}</span><span class="chev">›</span></button>`;
  const plain = rows.filter((provider) => !OWN_SERVER.has(provider.id));
  const custom = rows.filter((provider) => OWN_SERVER.has(provider.id));
  return `<div class="scrim"><div class="pop wide" role="dialog" aria-modal="true" aria-labelledby="pop-title">
    <div class="pophead pad"><h3 id="pop-title">More ${group.toLowerCase()} providers</h3>
      <button type="button" class="x" aria-label="Close" data-action="close">✕</button></div>
    <div class="list">${plain.map(li).join("")}${custom.length ? `<div class="grp">Custom</div>${custom.map(li).join("")}` : ""}</div></div></div>`;
}

// A provider row of the first-launch step: the recommended providers of a
// group, plus any provider whose key is already added.
export function onboardingProviders(view: AiSettingsView, group: "Dictation" | "Text"): AiProviderView[] {
  return view.providers.filter((provider) => provider.group === group && (provider.recommended || provider.keyAdded));
}

// Every provider the first-launch step does not list, for its More link.
export function onboardingMore(view: AiSettingsView): AiProviderView[] {
  const listed = new Set((["Text", "Dictation"] as const).flatMap((group) => onboardingProviders(view, group).map((p) => p.id)));
  return view.providers.filter((provider) => !listed.has(provider.id) && !provider.keyAdded);
}

export function renderOnboardingMore(view: AiSettingsView): string {
  const rows = onboardingMore(view);
  const li = (provider: AiProviderView) =>
    `<button type="button" class="li" data-action="add-key" data-provider="${esc(provider.id)}">${logo(provider.id)}<span class="mname">${esc(provider.name)}</span><span class="d">${esc(provider.phrase)}</span><span class="chev">›</span></button>`;
  const plain = rows.filter((provider) => !OWN_SERVER.has(provider.id));
  const custom = rows.filter((provider) => OWN_SERVER.has(provider.id));
  return `<div class="scrim"><div class="pop wide" role="dialog" aria-modal="true" aria-labelledby="pop-title">
    <div class="pophead pad"><h3 id="pop-title">More providers</h3>
      <button type="button" class="x" aria-label="Close" data-action="close">✕</button></div>
    <div class="list">${plain.map(li).join("")}${custom.length ? `<div class="grp">Custom</div>${custom.map(li).join("")}` : ""}</div></div></div>`;
}

// The "Add your API keys" step of the first launch. It is the same provider
// rows as the Providers page, limited to the recommended ones.
export function renderOnboarding(view: AiSettingsView, state: ProvidersState): string {
  const groups = (["Text", "Dictation"] as const).map((group) => {
    const rows = onboardingProviders(view, group);
    if (!rows.length) return "";
    return `<div class="eyebrow">${group}</div><div class="card">${rows.map((provider) =>
      providerRow(provider, state.menu === provider.id, state.notes[provider.id] ?? null)).join("")}</div>`;
  }).join("");
  const more = onboardingMore(view).length > 0;
  return `<div class="onb"><div class="steps" aria-hidden="true"><i class="on"></i><i></i><i></i></div>
    <h2 class="title">Add your API keys</h2><p class="sub">Keys stay on this Mac. You can change them later in Settings.</p>
    ${groups}
    <p class="sub">Dictation: tap your shortcut to start or stop, or hold it while speaking and release to finish.</p>
    <div class="popfoot onb-foot">${more
      ? `<button type="button" class="link" data-action="more-all">More providers <span class="chev">›</span></button>` : "<span></span>"}
      <span class="popbtns"><button type="button" class="btn ghost" disabled>Back</button>
      <button type="button" class="btn pri" data-action="onb-continue">Continue</button></span></div></div>`;
}

// ------------------------------------------------------------------- Usage

export function formatSpent(costMicros: number): string {
  if (costMicros > 0 && costMicros < 10_000) return "<$0.01";
  return `$${(Math.round(costMicros / 10_000) / 100).toFixed(2)}`;
}

// A lower bound never rounds up: $0.035 known reads "at least $0.03".
function formatAtLeast(costMicros: number): string {
  return `$${(Math.floor(costMicros / 10_000) / 100).toFixed(2)}`;
}

// "2026-12" reads as "December 2026".
export function usageMonth(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return "This month";
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
  return date.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

const cents = (costMicros: number) => Math.floor(costMicros / 10_000);

function notCounted(unpriced: number | null): string {
  if (unpriced === null) return "Some requests had no price and are not counted.";
  return `${times(unpriced, "request", "requests")} had no price and ${unpriced === 1 ? "is" : "are"} not counted.`;
}

type Priced = Pick<AiUsageRow, "costMicros" | "priceUnknown" | "unpricedRequests">;

const hasUnpriced = (row: Priced) => row.costMicros === null || (row.priceUnknown && row.unpricedRequests !== 0);

// The estimated cost of one provider: the sum when every request had a price,
// "at least" that sum when some had none, and "Unknown" when the known part
// says nothing. A missing price is never shown as zero.
export function usageCost(row: Priced): string {
  if (row.costMicros === null) return "Unknown";
  if (!hasUnpriced(row)) return formatSpent(row.costMicros);
  return cents(row.costMicros) === 0 ? "Unknown" : `at least ${formatAtLeast(row.costMicros)}`;
}

const TASK_ROWS = [["dictation", "Dictation"], ["writing", "Writing"], ["practice", "Practice"]] as const;

// The month in one figure and one line per task. The lines add up to the
// figure to the cent. When every price is known, the cents lost in rounding go
// to the lines that lost most. When some are not, every line is cut to whole
// cents, so "at least" stays true everywhere.
export function usageSummary(view: AiUsageView): { total: string; unpriced: string | null; tasks: Array<{ name: string; cost: string }> } {
  // An older engine sends no tasks: the providers give the figure alone.
  const rows: Priced[] = view.tasks ?? view.rows;
  const known = rows.reduce((sum, row) => sum + (row.costMicros ?? 0), 0);
  const missing = rows.filter(hasUnpriced);
  const shares = rows.map((row) => cents(row.costMicros ?? 0));
  const sum = () => shares.reduce((all, share) => all + share, 0);
  if (missing.length === 0) {
    const lost = rows.map((row, index) => ({ index, part: (row.costMicros ?? 0) % 10_000 })).sort((a, b) => b.part - a.part);
    const target = Math.round(known / 10_000);
    for (const { index } of lost) if (sum() < target) shares[index]! += 1;
  }
  const dollars = (amount: number) => `$${(amount / 100).toFixed(2)}`;
  const share = (row: Priced, amount: number): string => {
    if (hasUnpriced(row)) return amount === 0 ? "Unknown" : `at least ${dollars(amount)}`;
    return amount === 0 && row.costMicros ? "<$0.01" : dollars(amount);
  };
  const counts = missing.map((row) => row.unpricedRequests);
  return {
    total: missing.length === 0 ? (sum() === 0 && known > 0 ? "<$0.01" : dollars(sum()))
      : cents(known) === 0 ? "Unknown" : `At least ${dollars(sum() || cents(known))}`,
    unpriced: missing.length === 0 ? null
      : notCounted(counts.includes(null) ? null : counts.reduce<number>((all, count) => all + (count ?? 0), 0)),
    tasks: view.tasks ? TASK_ROWS.map(([task, name]) => {
      const index = view.tasks!.findIndex((row) => row.task === task);
      return { name, cost: index < 0 ? "Not used" : share(view.tasks![index]!, shares[index]!) };
    }) : [],
  };
}

const ESTIMATE_ABOUT = "Counted from published prices. Your provider's bill is the real charge.";

function memoryLine(view: AiUsageView): string {
  if (view.answeredFromMemory === undefined) return "";
  return `<p class="usage-memory">Answered from memory: ${times(view.answeredFromMemory, "sentence", "sentences")}</p>`;
}

export function renderUsage(view: AiUsageView, detailsOpen = false): string {
  const memory = memoryLine(view);
  if (view.rows.length === 0) {
    return `<h2 class="title">Usage</h2><div class="card usage-card">${memory
      ? `<div class="ghead">${esc(usageMonth(view.month))}</div>${memory}`
      : '<div class="empty"><b>No usage this month yet</b></div>'}</div>`;
  }
  const summary = usageSummary(view);
  const about = summary.unpriced ? `${ESTIMATE_ABOUT} ${summary.unpriced}` : ESTIMATE_ABOUT;
  const lines = summary.tasks.map((task) =>
    `<div class="usage-task"><span>${task.name}</span><span>${esc(task.cost)}</span></div>`).join("");
  return `<h2 class="title">Usage</h2>
    <div class="card usage-card"><div class="usage-total"><div>Estimated cost, ${esc(usageMonth(view.month))}</div>` +
    `<div class="usage-sum">${esc(summary.total)}${tip(about, true)}</div></div>${lines}` +
    `<details class="usage-more"${detailsOpen ? " open" : ""}><summary>Details</summary><div class="usage-details">` +
    `${providerTable(view.rows)}${view.operations?.length ? operationTable(view.operations) : ""}${memory}</div></details></div>`;
}

// ------------------------------------------------- Usage: details

function count(value: number): string {
  return value.toLocaleString("en-US");
}

function times(value: number, one: string, many: string): string {
  return `${count(value)} ${value === 1 ? one : many}`;
}

// One figure. In a narrow window the row folds and the figure names itself.
function cell(label: string, html: string): string {
  return `<td data-label="${label}">${html}</td>`;
}

const heads = (first: string, rest: string[]) =>
  `<thead><tr><th scope="col">${first}</th>${rest.map((head) => `<th scope="col">${head}</th>`).join("")}</tr></thead>`;

function providerTable(rows: AiUsageRow[]): string {
  const about = tip("A request that moved to the fallback counts once for each provider.");
  return `<table>${heads(`Provider${about}`, ["Cost", "Requests"])}<tbody>${rows.map((row) =>
    `<tr><td>${esc(row.providerName)}</td>${cell("Cost", esc(usageCost(row)))}${cell("Requests", count(row.requests))}</tr>`).join("")}</tbody></table>`;
}

// How long the speech was: "3 min 12 s of speech". Nothing when no length is known.
export function speechLength(row: AiUsageOperationRow): string {
  const total = Math.round(row.audioSeconds ?? 0);
  if (total < 1) return "";
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  const parts = [hours && `${count(hours)} h`, minutes && `${minutes} min`, !hours && seconds && `${seconds} s`].filter(Boolean);
  return `${row.audioUnknownRequests ? "at least " : ""}${parts.join(" ")} of speech`;
}

// The tokens of each kind of call on each provider. A provider that sent no
// token counts gives "Unknown", never zero; answers are named only when some
// calls got none.
function operationTable(operations: AiUsageOperationRow[]): string {
  const rows = operations.map((row) => {
    const measured = row.measuredResponses > 0;
    const figure = (value: number) => measured ? count(value) : "Unknown";
    const fallback = row.fallbackSwitches === 0 ? "" : row.fallbackSwitches >= row.requests ? ", as fallback" : `, ${count(row.fallbackSwitches)} as fallback`;
    const answers = row.answers < row.requests ? `<small>${times(row.answers, "answer", "answers")}</small>` : "";
    const missing = row.requests - row.measuredResponses;
    const speech = speechLength(row);
    return `<tr><td>${esc(row.roleName)}<small>${esc(row.providerName)}${fallback}</small>${speech ? `<small>${speech}</small>` : ""}</td>` +
      cell("Requests", count(row.requests) + answers) +
      cell("Input", figure(row.inputTokens)) +
      cell("Cached", figure(row.cacheReadTokens)) +
      cell("Output", figure(row.outputTokens) + (row.reasoningTokens > 0 ? tip(`Includes ${count(row.reasoningTokens)} reasoning tokens.`) : "")) +
      cell("Average", (row.averageTokens === null ? "Unknown" : count(Math.round(row.averageTokens))) +
        (missing > 0 ? tip(`The provider sent no token counts for ${count(missing)} of ${times(row.requests, "request", "requests")}.`) : "")) + "</tr>";
  }).join("");
  return `<table class="usage-tokens">${heads(`Tokens${tip("Average is input plus output for one answer.")}`,
    ["Requests", "Input", "Cached", "Output", "Average"])}<tbody>${rows}</tbody></table>`;
}
