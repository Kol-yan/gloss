// The AI pages of the settings window as HTML text. Everything here is a pure
// function of the data it is given, so tests can render each state. The page
// styles live in styles.css; nothing here sets a style or runs a script.
import type {
  AiChoice, AiProviderView, AiSettingsView, AiTask, AiUsageOperationRow, AiUsageRow, AiUsageView,
} from "../../src/shared/ai-settings";
import { BUILTIN_PROVIDER, isPresetModel, LOCAL_PROVIDER, ownServerRetention, providerKinds } from "../../src/shared/ai-settings";
import type { BuiltinModelsView, DictationEditingResponse } from "../../src/shared/contracts";
import { PROBLEM_DOT_HTML, statusLineFor, statusRowHtml, type StatusProblem } from "../../src/shared/suggestions/ui/status-line";
import {
  humanModelName, modelLive, modelText, modelTitle, pickerKey, renderModelPicker,
  type PickerModel, type PickerProviderState, type PresetField,
} from "./model-picker";
import {
  macChoices, macModelOrder, macModelReady, macModelsHaveProblem, macModelTaken, macPickerModels, renderMacCard, renderMacSetup,
  type MacModelsUi,
} from "./mac-models";
import { providersToLoad } from "./provider-load";
import {
  CUSTOM_PROVIDER, esc, legendTip, logo, MIC, modelBlock, providerRank, RECOMMENDED, renderProviderLists, SEARCH, tip,
  type ProvidersState,
} from "./provider-rows";

// Every task is explained behind the one "?" beside the page title.
export const TASKS: ReadonlyArray<{ id: AiTask; label: string; about: string }> = [
  { id: "dictation", label: "Dictation", about: "Dictation turns your voice into text. Live models type as you speak." },
  { id: "writing", label: "Writing", about: "Writing checks what you write and tidies up dictation." },
  { id: "practice", label: "Practice", about: "Practice makes your lessons." },
  { id: "answers", label: "Answers", about: "Answers checks what you write in Practice. It uses your Practice model until you choose another." },
];

// What the provider keeps, with the link to its own page. The page opens in
// the browser through the app, which knows the allowed hosts.
function dataLine(data: NonNullable<AiProviderView["data"]>): string {
  return esc(data.text) + (data.page
    ? ` <button type="button" class="link" data-action="open-page" data-page="${esc(data.page)}">Data policy ↗</button>` : "");
}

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
// A model on this Mac has no limits, and its other faults never send text away.
const MAC_FALLBACK_ABOUT = "Used only while gloss cannot open the folder with your model. Your text then goes to this provider.";
const MAC_ABOUT = "A model on this Mac only checks writing.";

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

const SELECT_CHEVRON = `<svg class="select-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 6 4.5 4.5L12.5 6"/></svg>`;

// A row of the page: the radio and name of a picker row, with its marks.
function modelRow(task: AiTask, model: PickerModel, selected: boolean, problem: string, tabStop: boolean): string {
  const live = modelLive(model, task === "dictation");
  // A row says one thing at a time: a problem replaces its marks.
  const phrase = model.phrase && !live ? `<span class="note">${esc(model.phrase)}</span>` : "";
  const marks = problem || `${phrase}${live}`;
  const test = task === "dictation" && selected && !problem && model.checked !== false
    ? `<button type="button" class="test" data-action="test-model" data-provider="${esc(model.provider)}" data-model="${esc(model.model)}">${MIC}Test</button>`
    : "";
  return `<div class="m mrow${selected ? " sel" : ""}" role="radio" aria-checked="${selected}" tabindex="${tabStop ? "0" : "-1"}" ` +
    `data-action="choose" data-choice="${esc(pickerKey(model))}" title="${esc(modelTitle(model))}">` +
    `<span class="radio" aria-hidden="true"></span>${modelText(model)}<span class="mt">${marks}${test}</span></div>`;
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

function tabs(view: AiSettingsView, task: AiTask, results: TestResults, canAdd: boolean, mac: MacModelsPage | null): string {
  const shown = TASKS.filter((item) => view.tasks[item.id]);
  const add = canAdd ? `<button type="button" class="btn" data-action="add-provider" aria-haspopup="dialog">Add provider</button>` : "";
  return `<div class="top"><h2 class="title">Models${tip([...shown.map((item) => item.about), ...(mac ? [MAC_ABOUT] : [])].join("\n"), true)}</h2>${add}</div>` +
    `<div class="head models-head"><div class="htabs" role="tablist">${shown.map((item) =>
    `<button type="button" role="tab" class="htab${item.id === task ? " on" : ""}" aria-selected="${item.id === task}" tabindex="${item.id === task ? "0" : "-1"}" data-action="task" data-task="${item.id}">${item.label}${hasFailure(view, item.id, results) || (item.id === "writing" && macModelsHaveProblem(mac?.view)) ? PROBLEM_DOT_HTML : ""}</button>`).join("")}</div></div>`;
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
export function modelsHaveProblem(view: AiSettingsView, results: TestResults = NO_RESULTS, mac: BuiltinModelsView | null | undefined = null): boolean {
  return macModelsHaveProblem(mac) || TASKS.some((item) => hasFailure(view, item.id, results));
}

const SAME_AS_WRITING = "Same as Writing";

// What a closed picker says: the model, then who runs it.
function chosenModel(model: PickerModel): string {
  return `${logo(model.provider)}${modelText(model)}<span class="note by">${esc(model.providerName || model.provider)}</span>`;
}

export function renderDictationModel(
  view: AiSettingsView, choice: AiChoice | null, status: ModelStatus | null, saving: boolean,
  open: boolean, query: string, preset: PresetField, providerStates: PickerProviderState[], results: TestResults,
  savedCheck?: DictationEditingResponse["modelCheck"],
): string {
  const writing = view.tasks.writing;
  // A model on this Mac does not edit dictation, so Writing gives none here.
  const onMac = !choice && writing.selected?.provider === BUILTIN_PROVIDER;
  const selected = choice ?? (onMac ? null : writing.selected);
  const key = selected ? pickerKey(selected) : "";
  const models = fullList(writing);
  const row = selected &&
    ([...models, ...writing.models].find((model) => pickerKey(model) === key) ??
      selectedBeyondList(writing, selected, (id) => view.providers.find((provider) => provider.id === id)?.name ?? id));
  const inherited = choice === null;
  const summary = row
    ? `${chosenModel(row)}${inherited ? `<span class="note inherited">${SAME_AS_WRITING}</span>` : ""}`
    : `<span class="model-text"><span class="mname-text">${SAME_AS_WRITING}</span></span>`;
  const tested = results.get(testResultKey("writing", key)) ??
    (savedCheck && pickerKey(savedCheck.choice) === key
      ? { ok: savedCheck.result.ok, reason: savedCheck.result.message } : undefined);
  const failure = tested ? (!tested.ok ? tested.reason : null)
    : row && row.checkResult?.ok === false ? row.checkResult.message : null;
  // The app needs a key for the model it would use, its own or the Writing one.
  const missing = !selected || !view.providers.some((provider) => provider.id === selected.provider && provider.keyAdded);
  const problem = status?.kind === "unsaved" ? modelProblem(status.key, "main", status, null)
    : missing ? rowProblem({ kind: "no_text_model", canChoose: models.length > 0, ...(onMac ? { onMac } : {}) },
      { action: models.length ? "toggle-models" : "add-provider" })
      : modelProblem(key, "main", status, failure);
  const pickable = choice && row && !models.some((model) => pickerKey(model) === key) ? [...models, row] : models;
  const presetField = view.providers.some((provider) => provider.id === "openrouter" && provider.keyAdded) ? preset : null;
  return `<section class="fallback-section dictation-editing-model" id="ai-model-card" aria-labelledby="dictation-model-title">
    <h3 class="fallback-title models-head" id="dictation-model-title">Model for editing${tip("Uses the Writing model unless you choose another. The Writing fallback also applies.")}</h3>
    <div class="fallback-picker${saving || problem ? " has-problem" : ""}">
      <button type="button" class="fallback-trigger" data-action="toggle-models" aria-haspopup="listbox" aria-expanded="${open}"
        aria-labelledby="dictation-model-title dictation-model-value" ${saving ? 'aria-disabled="true"' : ""}>
        <span id="dictation-model-value" class="dictation-model-value">${summary}</span>${SELECT_CHEVRON}</button>
      ${saving ? '<span class="st-line is-row" role="status">Saving…</span>' : problem}
      ${open ? `<div class="model-picker-wrap">${renderModelPicker(
    pickable, inherited ? "" : key, query, "pick-model", "ai-model-picker", SAME_AS_WRITING, presetField, providerStates)}</div>` : ""}
    </div></section>`;
}

// What the page remembers while it stays open, so a choice never moves the
// rows under the pointer: which provider stands first, and every model chosen
// since, which keeps its row.
export interface ModelsVisit {
  lead: string | null;
  chosen: readonly string[];
  /** The rows of the models on this Mac, from the first look at them. */
  mac?: readonly string[];
}

/** The models on this Mac, when it can run them. */
export interface MacModelsPage {
  view: BuiltinModelsView;
  ui: MacModelsUi;
}

export interface ModelsPage {
  visit?: ModelsVisit;
  // The provider whose full list is open; null is the list of all of them.
  only?: string | null;
  mac?: MacModelsPage | null;
  /** The engine has not answered yet about the models on this Mac. */
  macPending?: boolean;
  menu?: string | null;
}

const SHOWN_MODELS = 2;

// The one or two models of a provider the page shows. A server the person
// named has no suggestions, so it shows the newest versions of the first family it lists.
function suggested(models: PickerModel[]): PickerModel[] {
  const placed = models.filter((model) => model.recommendedPlace !== undefined)
    .sort((left, right) => left.recommendedPlace! - right.recommendedPlace!);
  const marked = placed.length ? placed : models.filter((model) => model.recommended);
  return (marked.length ? marked : newestFirst(models)).slice(0, SHOWN_MODELS);
}

// "mercury-2, mercury-2.5, mercury-3" reads mercury-3 first; other families keep their order.
function newestFirst(models: PickerModel[]): PickerModel[] {
  const parts = (model: PickerModel) => /^(.*?)[-\s]?v?(\d+(?:\.\d+)*)$/i.exec(model.name);
  const family = models[0] && parts(models[0])?.[1];
  if (!family) return models;
  const same = models.filter((model) => parts(model)?.[1] === family)
    .sort((left, right) => parts(right)![2]!.localeCompare(parts(left)![2]!, "en", { numeric: true }));
  return [...same, ...models.filter((model) => !same.includes(model))];
}

// Under the provider's name: the way to its whole list, or why there is none.
function listLine(id: string, name: string, count: number, shown: number, state: PickerProviderState["state"] | undefined, open: boolean): string {
  if (state === "loading") return `<span class="all wait"><span class="spin" aria-hidden="true"></span>Loading models\u2026</span>`;
  if (state === "failed") {
    return `<span class="all bad" role="status">List unavailable</span>` +
      `<button type="button" class="all" data-action="retry-provider" data-provider="${esc(id)}" aria-label="Try again: ${esc(name)}">Try again</button>`;
  }
  return count > shown
    ? `<button type="button" class="all" data-action="provider-models" data-provider="${esc(id)}" aria-haspopup="listbox" aria-expanded="${open}" ` +
      `aria-label="All ${count.toLocaleString("en-US")} models of ${esc(name)}">All ${count.toLocaleString("en-US")} models</button>` : "";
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
  page: ModelsPage = {},
): string {
  // A server from before the Answers choice has no such list.
  if (!view.tasks[task]) task = "practice";
  const current = TASKS.find((item) => item.id === task)!;
  const data = view.tasks[task]!;
  const dictation = task === "dictation";
  // They check writing and do nothing else, so the other tabs do not name them.
  const mac = task === "writing" && page.mac?.view.supported ? page.mac : null;
  const allMac = page.mac?.view.supported ? page.mac : null;
  const providerName = (id: string) => view.providers.find((provider) => provider.id === id)?.name ?? id;
  const canAdd = view.providers.some((provider) => !provider.keyAdded);
  const full = fullList(data);
  const selectedKey = data.selected ? pickerKey(data.selected) : "";
  const lead = page.visit ? page.visit.lead : data.selected?.provider ?? null;
  const ids = [...new Set([...providersToLoad(view.providers, task).map((provider) => provider.id),
    ...full.map((model) => model.provider), ...(data.selected ? [data.selected.provider] : [])])].filter((id) => id !== BUILTIN_PROVIDER)
    .sort((left, right) => Number(right === lead) - Number(left === lead) || providerRank(left) - providerRank(right));
  if (!ids.length && mac) {
    const order = page.visit?.mac ?? macModelOrder(mac.view);
    return `${tabs(view, task, results, canAdd, allMac)}<div class="sh"><h3 class="sec">Recommended models</h3></div>` +
      `<div class="model-cards" id="ai-model-card" role="radiogroup" aria-label="${current.label} model">` +
      `${renderMacCard(mac.view, mac.ui, { order, tabStop: macTabStop(mac.view, order, selectedKey), menu: page.menu ?? null, hasOther: false })}</div>`;
  }
  if (!ids.length && task === "writing" && page.macPending) return tabs(view, task, results, canAdd, null);
  if (!ids.length) {
    const title = view.providers.some((provider) => provider.keyAdded) ? `No ${current.label} models yet` : "No models yet";
    return `${tabs(view, task, results, false, allMac)}<div class="card model-card" id="ai-model-card"><div class="empty"><b>${title}</b>` +
      `<button type="button" class="btn pri" data-action="add-provider" aria-haspopup="dialog">Add provider</button></div></div>`;
  }
  // Presets belong to OpenRouter: the row only exists while that key is added.
  const openRouterConnected = view.providers.some((provider) => provider.id === "openrouter" && provider.keyAdded);
  const presetField = !dictation && openRouterConnected && (!page.only || page.only === "openrouter") ? preset : null;
  const failures = taskFailures(view, task, results);
  // A choice that was not saved has no row of its own yet; it gets one, so the
  // message stands beside the model it is about.
  const unsaved = status?.kind === "unsaved" && status.place === "main" ? status.key : null;
  const rowOf = (key: string): PickerModel => {
    const choice = choiceOf(key);
    return selectedBeyondList(data, choice, providerName) ?? (data.models as PickerModel[]).find((model) => pickerKey(model) === key)!;
  };
  const macRows = mac ? page.visit?.mac ?? macModelOrder(mac.view) : [];
  const macFirst = lead === BUILTIN_PROVIDER;
  const wanted = [...(page.visit?.chosen ?? []), ...(selectedKey ? [selectedKey] : []), ...(unsaved ? [unsaved] : [])];
  const groups = ids.map((id) => {
    const models = full.filter((model) => model.provider === id);
    const rows = suggested(models);
    const suggestions = rows.length;
    for (const key of wanted) {
      if (choiceOf(key).provider === id && !rows.some((model) => pickerKey(model) === key)) rows.push(rowOf(key));
    }
    return { id, name: providerName(id), rows, count: models.length, suggestions,
      state: providerStates.find((item) => item.provider === id)?.state };
  });
  const macKeys = mac ? macChoices(mac.view, macRows) : [];
  const cloudKeys = groups.flatMap((group) => group.rows.map(pickerKey));
  const shown = macFirst ? [...macKeys, ...cloudKeys] : [...cloudKeys, ...macKeys];
  const tabStop = selectedKey && shown.includes(selectedKey) ? selectedKey : shown[0];
  const card = groups.map((group) => modelBlock({
    id: group.id, name: group.name, tall: group.state === "failed",
    link: listLine(group.id, group.name, group.count, group.suggestions, group.state, modelsOpen && page.only === group.id),
    rows: group.rows.length ? group.rows.map((model) => {
      const key = pickerKey(model);
      return modelRow(task, model, key === selectedKey, modelProblem(key, "main", status, key === selectedKey ? failures.main : null), key === tabStop);
    }) : group.state ? [] : [`<div class="m none"><span class="note">No models yet</span></div>`],
  })).join("");
  // The number comes once every list is in, so it never counts up.
  const total = providerStates.some((item) => item.state === "loading") ? "" : ` ${(full.length + macPickerModels(mac?.view).length).toLocaleString("en-US")}`;
  const browse = `<button type="button" class="find" data-action="toggle-models" aria-haspopup="listbox" aria-expanded="${modelsOpen && !page.only}">${SEARCH}Browse all${total}</button>`;
  const listed = page.only ? full.filter((model) => model.provider === page.only) : [...macPickerModels(mac?.view), ...full];
  const cloudCard = `<div class="card model-card">${card}</div>`;
  const macCard = mac ? renderMacCard(mac.view, mac.ui, { order: macRows, tabStop, menu: page.menu ?? null,
    hasOther: Boolean(data.selected && data.selected.provider !== BUILTIN_PROVIDER) }) : "";
  const mainPicker = modelsOpen
    ? `<div class="model-picker-wrap">${renderModelPicker(listed, selectedKey, query, "pick-model", "ai-model-picker", false,
      presetField, providerStates.filter((item) => !page.only || item.provider === page.only), dictation, page.only ? providerName(page.only) : "")}</div>`
    : "";
  return `${tabs(view, task, results, canAdd, allMac)}
    <div class="sh"><h3 class="sec">Recommended models</h3>${browse}</div>
    <div class="model-cards" id="ai-model-card" role="radiogroup" aria-label="${current.label} model">${macFirst ? macCard + cloudCard : cloudCard + macCard}</div>${mainPicker}
    ${fallbackField(view, task, status, fallbackOpen, query, presetField, providerStates, failures.fallback, canAdd)}`;
}

function macTabStop(view: BuiltinModelsView, order: readonly string[], selectedKey: string): string | undefined {
  const keys = macChoices(view, order);
  return keys.includes(selectedKey) ? selectedKey : keys[0];
}

function fallbackField(view: AiSettingsView, task: AiTask, status: ModelStatus | null, open: boolean, query: string,
  presetField: PresetField | null, providerStates: PickerProviderState[], failure: string | null, canAdd: boolean): string {
  const data = view.tasks[task]!;
  const selectedKey = data.selected ? pickerKey(data.selected) : "";
  // The fallback may be any model except the main one itself.
  // The server's compatible list wins while it has entries. An empty list
  // usually means discovery has not loaded yet, so the task-filtered full
  // list (minus the main model) stands in until it arrives.
  const models = data.fallbackModels && data.fallbackModels.length
    ? (data.fallbackModels as PickerModel[])
    : fullList(data).filter((model) => pickerKey(model) !== selectedKey);
  const key = data.backup ? pickerKey(data.backup) : "";
  const chosen: PickerModel | undefined = models.find((model) => pickerKey(model) === key) ??
    (data.backup ? {
      provider: data.backup.provider, providerName: view.providers.find((provider) => provider.id === data.backup!.provider)?.name ?? data.backup.provider,
      model: data.backup.model, name: humanModelName(data.backup.model), recommended: false, phrase: "", tooltip: "", preview: false, mode: null, checked: false,
    } : undefined);
  // An unsaved fallback is not the saved one, so its message names no key.
  const problem = status?.kind === "unsaved" && status.place === "fallback"
    ? modelProblem(status.key, "fallback", status, null)
    : key ? modelProblem(key, "fallback", status, failure) : "";
  const ready = Boolean(data.selected) && (Boolean(data.backup) || models.length > 0);
  const value = chosen ? chosenModel(chosen) : `<span class="model-text"><span class="mname-text">No fallback</span></span>`;
  const title = `<h3 class="fallback-title" id="ai-fallback-title">Fallback${tip(data.selected?.provider === BUILTIN_PROVIDER ? MAC_FALLBACK_ABOUT : FALLBACK_ABOUT)}</h3>`;
  const field = (disabled: boolean, body: string) => `<section class="fallback-section${disabled ? " is-disabled" : ""}" id="ai-fallback-field" ` +
    `tabindex="-1" aria-labelledby="ai-fallback-title">${title}${body}</section>`;
  if (!data.selected) return field(true, `<button type="button" class="fallback-trigger" disabled>${value}${SELECT_CHEVRON}</button>`);
  if (!ready) {
    return field(true, `<p class="fallback-empty">Needs a second model.${canAdd
      ? ` <button type="button" class="link" data-action="add-provider" aria-haspopup="dialog">Add provider</button>` : ""}</p>`);
  }
  return field(false, `<div class="fallback-picker${problem ? " has-problem" : ""}">` +
    `<button type="button" id="ai-fallback" class="fallback-trigger" data-action="toggle-fallback"` +
      ` aria-haspopup="listbox" aria-expanded="${open}" title="${chosen ? esc(modelTitle(chosen)) : "No fallback"}">${value}${SELECT_CHEVRON}</button>` +
    (open ? `<div class="model-picker-wrap">${renderModelPicker(
      models, key, query, "set-fallback", "ai-fallback-picker", true, presetField, providerStates, task === "dictation")}</div>` : "") +
    `${problem}</div>`);
}

// ------------------------------------------------------------- Providers

export function renderProviders(view: AiSettingsView, state: ProvidersState): string {
  return `<h2 class="title">Providers${legendTip()}</h2>${renderProviderLists(view.providers, state, "Add a key to start")}`;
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
  // The name given to an own server.
  name?: string;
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

// What the provider is stands behind the "?" beside its name.
function windowHead(provider: AiProviderView): string {
  return `<div class="pophead">${logo(provider.id)}<h3><span id="pop-title">${esc(provider.name)}</span>${provider.tooltip ? tip(provider.tooltip, true) : ""}` +
    `${provider.recommended ? RECOMMENDED : ""}</h3><button type="button" class="x" aria-label="Close" data-action="close">\u2715</button></div>`;
}

// A key that no longer works has no menu in its row, so it is removed here.
const removeKey = (provider: AiProviderView, label: string) => provider.keyAdded
  ? `<button type="button" class="link remove" data-action="remove-key" data-provider="${esc(provider.id)}">${label}</button>` : "";

export function renderAddKey(provider: AiProviderView, state: AddKeyState, preset = false): string {
  if (provider.id === LOCAL_PROVIDER) return renderLocalModel(provider, state);
  const custom = provider.id === "custom";
  // The same window later: the key stays unless a new one is pasted.
  const edit = provider.keyAdded && Boolean(provider.options?.length);
  const placeholder = edit ? "Key added. Paste a new one to replace it" : PLACEHOLDERS[provider.id] ?? "Paste the key";
  const field = (id: string, label: string, value: string, extra: string) =>
    `<label class="f" for="${id}">${label}</label><input id="${id}" type="text" value="${esc(value)}" ${extra} autocomplete="off" spellcheck="false" />`;
  const getKey = provider.keyPage
    ? `<button type="button" class="link" data-action="open-key-page" data-page="${esc(provider.keyPage)}">Get a key on ${esc(provider.keyPage.split("/")[0]!)} ↗</button>` : "";
  return `<div class="scrim"><div class="pop" role="dialog" aria-modal="true" aria-labelledby="pop-title">
    ${windowHead(provider)}
    <form id="ai-key-form" class="stack-form">
      ${custom ? `${field("ai-name", "Name", state.name ?? (provider.keyAdded ? provider.name : ""), 'name="name" maxlength="40"')}${field("ai-address", "Address", state.address ?? provider.address ?? "", 'name="address" inputmode="url" placeholder="https://"')}` : ""}
      <div class="f-line"><label class="f" for="ai-key">API key</label>${provider.keyAdded ? getKey : ""}</div>
      <input id="ai-key" class="mono" type="password" name="key" autocomplete="off" spellcheck="false" value="${esc(state.key ?? "")}" placeholder="${esc(placeholder)}" />
      <p class="error" role="alert" id="ai-key-error">${state.error ? esc(state.error) : ""}</p>
      ${provider.data ? `<p class="keeps">${dataLine(provider.data)}</p>` : ""}
      ${optionRows(provider, state, preset)}
      <div class="popfoot"><span>${provider.keyAdded ? removeKey(provider, "Remove key") : getKey}</span>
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
    ${windowHead(provider)}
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
      <div class="popfoot"><span>${removeKey(provider, "Remove")}</span>
        <span class="popbtns"><button type="button" class="btn ghost" data-action="close">Cancel</button>
        <button type="submit" class="btn pri"${state.busy ? " disabled" : ""}>Connect</button></span></div>
    </form></div></div>`;
}

// The AI step of the first launch: the model for this Mac when it can run one,
// then the lists of the Providers page.
export function renderOnboarding(view: AiSettingsView, state: ProvidersState, page: MacModelsPage | null = null): string {
  const mac = page?.view.supported ? page : null;
  const kinds = new Set(view.providers.filter((provider) => provider.keyAdded).flatMap(providerKinds));
  const ready = macModelReady(mac?.view);
  const done = kinds.size > 0 || macModelTaken(mac?.view);
  // What still does not work with what there is. With both kinds of key nothing.
  const note = kinds.has("Text") ? kinds.has("Dictation") ? "" : "Dictation needs a speech model."
    : kinds.has("Dictation") ? ready ? "Style and practice need a key for text." : "Style and practice need a text model."
      : ready ? "Style, dictation and practice need a key."
        : mac ? "Spelling and basic grammar checks work without AI." : "Spelling and basic grammar checks work without a key.";
  const [title, sub] = mac ? ["Choose how gloss uses AI", "Use a model on this Mac, a key, or both. You can change this later in Settings."]
    : ["Add your API keys", "Keys stay on this Mac. You can change them later in Settings."];
  return `<div class="onb">
    <h2 class="title">${title}${legendTip()}</h2><p class="sub">${sub}</p>
    ${mac ? renderMacSetup(mac.view, mac.ui) : ""}${renderProviderLists(view.providers, state, null)}
    <div class="onb-foot"><p class="sub">${note}</p>
      <button type="button" class="btn ${done ? "pri" : "ghost"}" data-action="onb-done">${done ? "Done" : "Not now"}</button></div></div>`;
}

// ------------------------------------------------------------------- Usage

const dollars = (cents: number) =>
  `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function count(value: number): string {
  return value.toLocaleString("en-US");
}

function times(value: number, one: string, many: string): string {
  return `${count(value)} ${value === 1 ? one : many}`;
}

// "2026-12" reads as "December 2026".
export function usageMonth(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return "This month";
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
  return date.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

type Priced = Pick<AiUsageRow, "costMicros" | "requests" | "priceUnknown" | "unpricedRequests">;

const hasUnpriced = (row: Priced) => row.costMicros === null || (row.priceUnknown && row.unpricedRequests !== 0);
// How many requests had no price; null when an old row did not count them.
const unpricedCount = (row: Priced) => !hasUnpriced(row) ? 0 : row.costMicros === null ? null : row.unpricedRequests;

// A missing price is never shown as zero, and a cost below a cent is not zero either.
function costText(knownMicros: number, cents: number, unpriced: boolean): string {
  if (knownMicros === 0) return unpriced ? "Unknown" : dollars(0);
  return cents === 0 ? "<$0.01" : dollars(cents);
}

// Splits the known cost of the rows into whole cents that add up to the total
// to the cent: the cents lost in rounding go to the rows that lost most. A
// total that misses some prices is a lower bound, so it is never rounded up.
function splitCents(rows: Priced[]): { known: number; total: number; parts: number[] } {
  const micros = rows.map((row) => row.costMicros ?? 0);
  const known = micros.reduce((sum, cost) => sum + cost, 0);
  const total = rows.some(hasUnpriced) ? Math.floor(known / 10_000) : Math.round(known / 10_000);
  const parts = micros.map((cost) => Math.floor(cost / 10_000));
  let left = total - parts.reduce((sum, part) => sum + part, 0);
  const lost = micros.map((cost, index) => ({ index, part: cost % 10_000 })).sort((a, b) => b.part - a.part);
  for (const { index } of lost) if (left-- > 0) parts[index]! += 1;
  return { known, total, parts };
}

// Also the order in which a provider names its tasks.
const USAGE_TASKS = [["writing", "Writing"], ["practice", "Practice"], ["dictation", "Dictation"]] as const;
const NO_PROVIDER = "unknown";

export interface UsageLine {
  id: string;
  name: string;
  cost: string;
  // Of the known cost, 0 to 1; null when this line has no price at all.
  share: number | null;
  requests: number;
  unpriced: number | null;
}

export interface UsageSummary {
  total: string;
  // The one place that says the figure is incomplete; null when every price is known.
  missing: string | null;
  tasks: UsageLine[];
  // "doing" names the tasks of the provider; empty from an older engine.
  providers: Array<UsageLine & { doing: string }>;
}

function costLines<Row extends Priced>(rows: Row[], name: (row: Row) => { id: string; name: string }): Array<UsageLine & { row: Row }> {
  const { known, parts } = splitCents(rows);
  return rows.map((row, index) => {
    const micros = row.costMicros ?? 0;
    const unpriced = hasUnpriced(row);
    return { ...name(row), row, cost: costText(micros, parts[index]!, unpriced), requests: row.requests, unpriced: unpricedCount(row),
      share: micros === 0 && unpriced ? null : known > 0 ? micros / known : 0 };
  }).sort((a, b) => (b.row.costMicros ?? 0) - (a.row.costMicros ?? 0) || Number(a.share === null) - Number(b.share === null));
}

export function usageSummary(view: AiUsageView): UsageSummary {
  // An older engine sends no tasks: the providers give the figure alone.
  const rows: Priced[] = view.tasks ?? view.rows;
  const { known, total } = splitCents(rows);
  const incomplete = rows.some(hasUnpriced);
  const requests = rows.reduce((sum, row) => sum + row.requests, 0);
  const counts = rows.map(unpricedCount);
  const unpriced = counts.includes(null) ? null : counts.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const sentence = unpriced === null ? "Some requests came without a price."
    : `${count(unpriced)} of ${times(requests, "request", "requests")} came without a price.`;
  const taskRows = USAGE_TASKS.flatMap(([task]) => view.tasks?.filter((row) => row.task === task && row.requests > 0) ?? []);
  return {
    total: costText(known, total, incomplete),
    missing: !incomplete ? null : total > 0 ? `At least. ${sentence}` : sentence,
    tasks: costLines(taskRows, (row) => ({ id: row.task, name: USAGE_TASKS.find(([task]) => task === row.task)![1] })),
    providers: costLines(view.rows, (row) => ({ id: row.provider, name: row.providerName })).map((line) => ({ ...line,
      doing: USAGE_TASKS.filter(([task]) => line.row.tasks?.includes(task)).map(([, name]) => name).join(", ") })),
  };
}

const requestsOf = (line: UsageLine) => line.id === "dictation"
  ? times(line.requests, "dictation", "dictations") : times(line.requests, "request", "requests");

// The price stands beside the bar, so the bar is decoration for a screen
// reader. A round cap keeps the smallest share visible as a dot.
function shareBar(share: number | null): string {
  if (share === null) return "";
  const fill = share > 0 ? `<line class="fill" x1="0" y1="2" x2="${(share * 100).toFixed(2)}%" y2="2" />` : "";
  return `<svg class="usage-bar" height="4" aria-hidden="true"><line x1="0" y1="2" x2="100%" y2="2" />${fill}</svg>`;
}

const COPY_DETAILS = '<div class="usage-copy"><button type="button" class="link" data-action="copy-usage">Copy details</button>' +
  '<span class="usage-copied" role="status"></span></div>';

export function renderUsage(view: AiUsageView): string {
  const title = '<h2 class="title">Usage</h2>';
  if (view.rows.length === 0) {
    return `${title}<div class="card usage-card"><div class="empty"><b>No usage this month yet</b></div></div>${view.answeredFromMemory ? COPY_DETAILS : ""}`;
  }
  const summary = usageSummary(view);
  const bars = summary.tasks.some((line) => line.share);
  const tasks = summary.tasks.map((line) =>
    `<li class="usage-task"><div class="usage-line"><span class="usage-name">${line.name}</span><span class="usage-count">${requestsOf(line)}</span>` +
    `<span class="usage-cost">${esc(line.cost)}</span></div>${bars ? shareBar(line.share) : ""}</li>`).join("");
  // Requests without a known provider are already in the line about missing prices.
  const providers = summary.providers.filter((line) => line.id !== NO_PROVIDER).map((line) =>
    `<li class="usage-provider">${logo(line.id)}<div class="usage-who"><span class="usage-name">${esc(line.name)}</span>` +
    `${line.doing ? `<span class="usage-doing">${line.doing}</span>` : ""}</div><span class="usage-cost">${esc(line.cost)}</span></li>`).join("");
  return `${title}<div class="card usage-card"><div class="usage-total"><div class="usage-month">${esc(usageMonth(view.month))}</div>` +
    `<div class="usage-sum">${esc(summary.total)}</div>${summary.missing ? `<div class="usage-missing">${summary.missing}</div>` : ""}</div>` +
    `${tasks ? `<ul class="usage-tasks" aria-label="By task">${tasks}</ul>` : ""}</div>` +
    `${providers ? `<h3 class="usage-head" id="usage-providers">Who you pay</h3><ul class="card usage-card" aria-labelledby="usage-providers">${providers}</ul>` : ""}${COPY_DETAILS}`;
}

// ------------------------------------------------- Usage: Copy details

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

// The name a person gave their own server stays on this Mac.
const copiedName = (provider: string, name: string) => provider === CUSTOM_PROVIDER ? "OpenAI Compatible" : name;

function copiedCost(line: UsageLine): string {
  const missing = line.unpriced === 0 ? "" : line.unpriced === null ? ", some without a price" : `, ${count(line.unpriced)} without a price`;
  return `${line.cost}, ${requestsOf(line)}${missing}`;
}

// The tokens of one kind of call on one provider. A provider that sent no
// token counts gives "unknown", never zero.
function copiedOperation(row: AiUsageOperationRow): string {
  const uncounted = row.requests - row.measuredResponses;
  const tokens = row.measuredResponses === 0 ? "tokens unknown"
    : `tokens: ${count(row.inputTokens)} input, ${count(row.cacheReadTokens)} cached, ${count(row.outputTokens)} output` +
      (row.reasoningTokens > 0 ? ` (${count(row.reasoningTokens)} of them reasoning)` : "") +
      (row.averageTokens === null ? "" : `, ${count(Math.round(row.averageTokens))} on average`) +
      (uncounted > 0 ? `, not counted for ${times(uncounted, "request", "requests")}` : "");
  return `${row.roleName}, ${copiedName(row.provider, row.providerName)}: ` + [
    times(row.requests, "request", "requests"),
    ...(row.answers < row.requests ? [times(row.answers, "answer", "answers")] : []),
    ...(row.fallbackSwitches > 0 ? [`${count(row.fallbackSwitches)} as fallback`] : []),
    ...(speechLength(row) ? [speechLength(row)] : []),
    tokens,
  ].join("; ");
}

// Every figure behind the page as plain text, for a bug report or a closer
// look. It holds counts and names of tasks and providers, no keys and no text.
export function usageDetails(view: AiUsageView, version: string | null): string {
  const summary = usageSummary(view);
  const block = (title: string, lines: string[]) => lines.length ? [[title, ...lines].join("\n")] : [];
  return [
    [`gloss usage, ${usageMonth(view.month)}`, ...(version ? [version] : [])].join("\n"),
    ...(view.rows.length ? [[`Estimated cost: ${summary.total}`, ...(summary.missing ? [summary.missing] : []),
      "Counted from published prices. Your provider's bill is the real charge."].join("\n")] : []),
    ...block("Tasks", summary.tasks.map((line) => `${line.name}: ${copiedCost(line)}`)),
    ...block("Providers (a request that moved to the fallback counts once for each)", summary.providers.map((line) =>
      `${copiedName(line.id, line.name)}: ${copiedCost(line)}${line.doing ? ` (${line.doing})` : ""}`)),
    ...block("Requests (average tokens are input plus output for one answer)", (view.operations ?? []).map(copiedOperation)),
    ...(view.answeredFromMemory === undefined ? []
      : [`Answered from memory: ${times(view.answeredFromMemory, "sentence", "sentences")}`]),
  ].join("\n\n");
}
