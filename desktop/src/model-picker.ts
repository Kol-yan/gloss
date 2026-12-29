// Searchable model picker shared by the main model list and the Fallback
// section. Rendering stays a pure function of the data; keyboard and geometry
// are small pure helpers so the wired controller in ai-settings.ts and the
// tests use the same code path. The short list on the Models page and both
// pickers name a model the same way.
import { esc, logo, providerRank, RECOMMENDED, SEARCH } from "./provider-rows";
import type { AiModelView } from "../../src/shared/ai-settings";

// The server may add these fields; the UI treats every one as optional so an
// older cached view still renders.
export interface PickerModel extends AiModelView {
  checked?: boolean;
  checkResult?: { ok: boolean; message: string };
  sameModel?: boolean;
}

export interface PickerGroup {
  provider: string;
  title: string;
  models: PickerModel[];
}

export function pickerKey(model: { provider: string; model: string }): string {
  return `${model.provider}|${model.model}`;
}

export function dedupeModels(models: PickerModel[]): PickerModel[] {
  const seen = new Set<string>();
  return models.filter((model) => {
    const key = pickerKey(model);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// A model gloss suggests for its provider and the open task. A server from
// before the suggestions marks its few models as recommended.
export function isSuggested(model: PickerModel): boolean {
  return model.recommendedPlace !== undefined || model.recommended;
}

// One group per provider, in the order of every settings screen, so groups
// never move between openings. Inside a group the suggested models lead and
// the provider's own order stays.
export function groupModels(models: PickerModel[]): PickerGroup[] {
  const byProvider = new Map<string, PickerGroup>();
  for (const model of dedupeModels(models)) {
    const group = byProvider.get(model.provider)
      ?? { provider: model.provider, title: model.providerName || model.provider, models: [] };
    group.models.push(model);
    byProvider.set(model.provider, group);
  }
  const groups = [...byProvider.values()].map((group) => ({
    ...group,
    models: [...group.models.filter(isSuggested).sort((left, right) => (left.recommendedPlace ?? 9) - (right.recommendedPlace ?? 9)),
      ...group.models.filter((model) => !isSuggested(model))],
  }));
  return groups.sort((left, right) => providerRank(left.provider) - providerRank(right.provider) ||
    left.title.localeCompare(right.title, "en", { sensitivity: "base" }));
}

export function filterModels(models: PickerModel[], query: string): PickerModel[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return models;
  return models.filter((model) =>
    [model.name, model.model, model.providerName, model.provider].some((field) =>
      field.toLowerCase().includes(needle)));
}

export function flattenGroups(groups: PickerGroup[]): PickerModel[] {
  return groups.flatMap((group) => group.models);
}

// The picker is as wide as the model card and starts at its left edge, so the
// main picker and the Fallback picker always have the same width. It opens
// below the button when there is room, else above it, else over the page
// from just under the task title, which therefore always stays visible. The
// Fallback picker keeps its own button in view (the button says what is being
// chosen) whenever one side still has room for a useful list.
export const PICKER_MAX_HEIGHT = 400;
export const PICKER_COVER_MAX_HEIGHT = 520;
export const PICKER_KEEP_TRIGGER_MIN_HEIGHT = 240;
export type PickerPlacement = "below" | "above" | "cover";

export interface PickerPlacementOptions {
  // A placement chosen when the picker opened; kept so typing never moves it.
  placement?: PickerPlacement | null;
  keepTrigger?: boolean;
  margin?: number;
}

export interface PickerGeometry {
  top: number | null;
  bottom: number | null;
  left: number;
  width: number;
  maxHeight: number;
  placement: PickerPlacement;
  up: boolean;
}

export function positionPicker(trigger: { top: number; bottom: number },
  column: { left: number; width: number }, floor: number,
  viewport: { width: number; height: number }, popoverHeight: number,
  options: PickerPlacementOptions = {}): PickerGeometry {
  const margin = options.margin ?? 8;
  const width = Math.max(0, Math.min(column.width, viewport.width - margin * 2));
  const left = Math.max(margin, Math.min(column.left, viewport.width - width - margin));
  const ceiling = Math.max(0, floor) + margin;
  const wanted = Math.min(Math.max(popoverHeight, 96), PICKER_MAX_HEIGHT);
  const below = viewport.height - margin - (trigger.bottom + 4);
  const above = trigger.top - 4 - ceiling;
  const roomy = Math.max(below, above) >= PICKER_KEEP_TRIGGER_MIN_HEIGHT;
  const chosen = options.placement ?? (below >= wanted ? "below" : above >= wanted ? "above"
    : options.keepTrigger && roomy ? (below >= above ? "below" : "above") : "cover");
  if (chosen === "below") {
    return { top: trigger.bottom + 4, bottom: null, left, width, placement: chosen, up: false,
      maxHeight: Math.max(96, Math.min(PICKER_MAX_HEIGHT, below)) };
  }
  if (chosen === "above") {
    // Anchored by its bottom edge, so a shorter result list never moves it.
    return { top: null, bottom: viewport.height - (trigger.top - 4), left, width, placement: chosen, up: true,
      maxHeight: Math.max(96, Math.min(PICKER_MAX_HEIGHT, above)) };
  }
  return { top: ceiling, bottom: null, left, width, placement: chosen, up: false,
    maxHeight: Math.max(96, Math.min(PICKER_COVER_MAX_HEIGHT, viewport.height - margin - ceiling)) };
}

// The visible picker choices in actual rendered DOM order (the None row
// included), so keyboard navigation always matches what the person sees.
export function orderedChoiceKeys(
  options: Array<{ dataset?: { choice?: string } }>,
): string[] {
  return options.map((option) => option.dataset?.choice ?? "");
}
// A backup stays across a main-model change unless it is exactly the new
// main model; same-provider models remain valid fallbacks.
export function nextBackupForPrimary(
  backup: { provider: string; model: string } | null,
  primary: { provider: string; model: string },
): { provider: string; model: string } | null {
  if (!backup) return null;
  if (backup.provider === primary.provider && backup.model === primary.model) return null;
  return backup;
}

export interface ChoiceChange {
  primaryChanged: boolean;
  backupChanged: boolean;
}

// Which choice actually changed, so the probe runs once for the changed
// unchecked model only — never for an untouched primary.
export function changedChoice(
  before: { primary: { provider: string; model: string } | null; backup: { provider: string; model: string } | null },
  after: { primary: { provider: string; model: string }; backup: { provider: string; model: string } | null },
): ChoiceChange {
  const key = (choice: { provider: string; model: string } | null) =>
    choice ? `${choice.provider}|${choice.model}` : "";
  return {
    primaryChanged: key(before.primary) !== key(after.primary),
    backupChanged: key(before.backup) !== key(after.backup),
  };
}

// One probe for the actually changed unchecked choice only: the new primary,
// or the new fallback when the primary stayed. Null means no probe.
export function planProbe(
  before: { primary: { provider: string; model: string } | null; backup: { provider: string; model: string } | null },
  after: { primary: { provider: string; model: string }; backup: { provider: string; model: string } | null },
  isUnchecked: (choice: { provider: string; model: string } | null) => boolean,
): { provider: string; model: string } | null {
  const change = changedChoice(before, after);
  if (change.primaryChanged) return isUnchecked(after.primary) ? after.primary : null;
  if (change.backupChanged) return isUnchecked(after.backup) ? after.backup : null;
  return null;
}

// OpenRouter presets are pasted, never listed: listing them needs a
// management key, and the inference key gloss holds gets a 403 there.
export const PRESET_PATTERN = /^@preset\/[A-Za-z0-9._-]+$/;
export const PRESET_MAX_LENGTH = 160;
const PRESET_QUERY = /preset|^\s*@/i;

export function isPresetValue(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= PRESET_MAX_LENGTH && PRESET_PATTERN.test(trimmed);
}

export interface PresetField {
  open: boolean;
  value: string;
  error: string | null;
}

export interface PickerProviderState {
  provider: string;
  providerName: string;
  state: "loading" | "failed";
}

// Keyboard state for one open picker. The controller owns focus; this keeps
// the arrow/enter/escape transitions in one tested place.
export interface PickerState {
  query: string;
  active: number;
}

export type PickerKeyAction =
  | { kind: "move"; active: number }
  | { kind: "select"; active: number }
  | { kind: "close"; refocus: boolean }
  | { kind: "none" };

export function handlePickerKey(state: PickerState, key: string, count: number): PickerKeyAction {
  if (key === "Escape") return { kind: "close", refocus: true };
  if (count <= 0) return { kind: "none" };
  if (key === "ArrowDown") return { kind: "move", active: (state.active + 1) % count };
  if (key === "ArrowUp") return { kind: "move", active: (state.active + count - 1) % count };
  if (key === "Home") return { kind: "move", active: 0 };
  if (key === "End") return { kind: "move", active: count - 1 };
  if (key === "Enter") return state.active >= 0 && state.active < count
    ? { kind: "select", active: state.active } : { kind: "none" };
  return { kind: "none" };
}

// ------------------------------------------------------------ Shared row parts

// The first match of the search is underlined in the name or the id.
function highlight(text: string, query: string): string {
  const needle = query.trim().toLowerCase();
  const at = needle ? text.toLowerCase().indexOf(needle) : -1;
  if (at < 0) return esc(text);
  return `${esc(text.slice(0, at))}<mark>${esc(text.slice(at, at + needle.length))}</mark>${esc(text.slice(at + needle.length))}`;
}

// The model name, with "Preview" as quiet grey words inside the name and the
// model id on a second line only when the name alone cannot tell it apart. A
// language the maker does not list is said in the same grey words; the sentence
// behind them shows on hover, because a row of the picker is a button itself.
export function modelText(model: PickerModel, query = "", showId = false): string {
  const preview = model.preview ? ` <span class="preview">Preview</span>` : "";
  const languages = model.languageNote
    ? `&nbsp; <span class="languages" title="${esc(model.languageNote.about)}">${esc(model.languageNote.label)}</span>` : "";
  const id = showId ? `<span class="mid mono">${highlight(model.model, query)}</span>` : "";
  return `<span class="model-text"><span class="mname-text">${highlight(model.name, query)}${preview}${languages}</span>${id}</span>`;
}

/** The mark of a live model, on Dictation only. Other models carry none. */
export function modelLive(model: PickerModel, dictation: boolean): string {
  return dictation && model.mode === "Live" ? `<span class="live">Live</span>` : "";
}

// In a long list the suggested models say so, with their short phrase.
function modelTags(model: PickerModel, dictation: boolean): string {
  const live = modelLive(model, dictation);
  const phrase = model.phrase && !live ? `<span class="note">${esc(model.phrase)}</span>` : "";
  return `${isSuggested(model) ? RECOMMENDED : ""}${phrase}${live}`;
}

// A display name for a model gloss has no catalog name for: the id's last
// segment with separators spaced and words capitalized ("llama-3.3-70b" ->
// "Llama 3.3 70b"). The raw id stays available in tooltips and search.
export function humanModelName(id: string): string {
  const last = id.replace(/^models\//, "").split("/").pop() ?? id;
  const spaced = last.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  if (!spaced) return id;
  return spaced.split(" ").map((word) =>
    /[a-z]/.test(word) && word === word.toLowerCase() && !/^\d/.test(word)
      ? word[0].toUpperCase() + word.slice(1) : word).join(" ");
}

export function modelTitle(model: PickerModel): string {
  // When the name is just the id in words, the title adds the provider
  // instead of repeating the raw id after it.
  return model.name === model.model
    ? `${model.providerName || model.provider} · ${model.name}`
    : `${model.name} · ${model.model}`;
}

// A group header: the provider's logo and name, and in the picker the number
// of models right after the name.
function groupHead(provider: string, title: string, count: number | null = null): string {
  return `<div class="ghead">${logo(provider)}<span class="gname">${esc(title)}</span>` +
    `${count === null ? "" : `<span class="count">${count.toLocaleString("en-US")}</span>`}</div>`;
}

// ------------------------------------------------------------------ Picker rows

function noneRow(selectedKey: string, action: string, label: string): string {
  const selected = selectedKey === "";
  return `<button type="button" role="option" aria-selected="${selected}" class="model-option" data-action="${action}" data-choice="">` +
    `<span class="radio" aria-hidden="true"></span>` +
    `<span class="model-text"><span class="mname-text">${esc(label)}</span></span><span class="mt"></span></button>`;
}

function pickerRow(model: PickerModel, selectedKey: string, action: string, query: string, showId: boolean,
  dictation: boolean): string {
  const key = pickerKey(model);
  const selected = key === selectedKey;
  return `<button type="button" role="option" aria-selected="${selected}" class="model-option" data-action="${action}" ` +
    `data-choice="${esc(key)}" title="${esc(modelTitle(model))}">` +
    `<span class="radio" aria-hidden="true"></span>` +
    modelText(model, query, showId) + `<span class="mt">${modelTags(model, dictation)}</span></button>`;
}

// The id shows under the name when two models of one group share a name, or
// when the search matched the id and not the name.
function needsId(model: PickerModel, group: PickerModel[], query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (group.filter((other) => other.name === model.name).length > 1) return true;
  return Boolean(needle) && model.model.toLowerCase().includes(needle) && !model.name.toLowerCase().includes(needle);
}

export const PRESET_HELP_PAGE = "openrouter.ai/settings/presets";
export const PRESET_HELP_LINK = `https://${PRESET_HELP_PAGE}`;

// The field replaces the whole list inside the same popover: the input, the
// two buttons, the link to the person's presets in the system browser, and a
// way back to the list.
function presetField(preset: PresetField): string {
  return `<div class="preset-field" role="group" aria-label="OpenRouter preset">` +
    `<label class="preset-label" for="preset-input">OpenRouter preset</label>` +
    `<input class="preset-input" id="preset-input" type="text" value="${esc(preset.value)}" ` +
      `placeholder="@preset/name" autocomplete="off" spellcheck="false"` +
      `${preset.error ? ` aria-invalid="true" aria-describedby="preset-error"` : ""} />` +
    (preset.error ? `<p class="preset-error" id="preset-error" role="alert">${esc(preset.error)}</p>` : "") +
    `<div class="preset-actions">` +
      `<button type="button" class="preset-apply" data-action="apply-preset">Use preset</button>` +
      `<button type="button" class="preset-back" data-action="toggle-preset">Back</button>` +
      `<button type="button" class="link preset-link" data-action="open-preset-page" data-page="${PRESET_HELP_PAGE}">Find your presets ↗</button>` +
    `</div></div>`;
}

function presetRow(): string {
  // No data-choice: the row opens the field and stays out of the arrow-key list.
  return `<button type="button" class="model-option preset-row" data-action="toggle-preset">` +
    `<span class="tick" aria-hidden="true">+</span><span class="model-text"><span class="mname-text">Use a preset…</span></span>` +
    `<span class="mt"></span></button>`;
}

function providerStateRow(item: PickerProviderState): string {
  return item.state === "loading"
    ? `<div class="model-provider-status" role="status" data-provider="${esc(item.provider)}">` +
      `<span class="spin" aria-hidden="true"></span>Loading more ${esc(item.providerName)} models…</div>`
    : `<div class="model-provider-status bad" role="status" data-provider="${esc(item.provider)}">` +
      `Could not load more ${esc(item.providerName)} models. ` +
      `<button type="button" class="link" data-action="retry-provider" data-provider="${esc(item.provider)}">Try again</button></div>`;
}

export function renderModelPicker(models: PickerModel[], selectedKey: string, query: string,
  action: string, id: string, noneFirst: boolean | string = false, preset: PresetField | null = null,
  providerStates: PickerProviderState[] = [], dictation = false, only = ""): string {
  if (preset?.open) {
    return `<div class="model-picker" id="${esc(id)}">${presetField(preset)}</div>`;
  }
  const searching = query.trim().length > 0;
  // The list of one provider says whose models it searches.
  const search = only ? `Search ${only} models` : "Search models";
  // While searching, the preset row stays only for a query that asks for it.
  const showPreset = preset !== null && (!searching || PRESET_QUERY.test(query));
  const filtered = filterModels(models, query);
  const groups = groupModels(filtered);
  // Providers that are still loading or failed get a group even before any of
  // their models arrive; OpenRouter gets one for the preset row.
  for (const item of providerStates) {
    if (!groups.some((group) => group.provider === item.provider)) {
      groups.push({ provider: item.provider, title: item.providerName, models: [] });
    }
  }
  if (showPreset && !groups.some((group) => group.provider === "openrouter")) {
    const title = models.find((model) => model.provider === "openrouter")?.providerName ?? "OpenRouter";
    groups.push({ provider: "openrouter", title, models: [] });
  }
  const none = noneFirst && (!searching || noneFirst === true || noneFirst.toLowerCase().includes(query.trim().toLowerCase()))
    ? noneRow(selectedKey, action, noneFirst === true ? "No fallback" : noneFirst) : "";
  const inheritedOptionFound = typeof noneFirst === "string" && none !== "";
  const empty = searching && filtered.length === 0 && !showPreset && !inheritedOptionFound
    ? `<div class="model-empty" role="status"><b>No models match “${esc(query.trim())}”</b>` +
      `<button type="button" class="link" data-action="clear-search">Clear search</button></div>`
    : !searching && groups.length === 0 && !inheritedOptionFound
      ? `<div class="model-empty" role="status"><b>No models yet</b></div>` : "";
  const body = groups.filter((group) => group.models.length || !searching ||
    (showPreset && group.provider === "openrouter") ||
    providerStates.some((item) => item.provider === group.provider)).map((group) =>
    `<div class="model-group" role="group" aria-label="${esc(group.title)}">` +
      groupHead(group.provider, group.title, group.models.length ? group.models.length : null) +
      group.models.map((model) => pickerRow(model, selectedKey, action, query, needsId(model, group.models, query), dictation)).join("") +
      providerStates.filter((item) => item.provider === group.provider).map(providerStateRow).join("") +
      (showPreset && group.provider === "openrouter" ? presetRow() : "") +
    `</div>`).join("");
  return `<div class="model-picker" id="${esc(id)}">` +
    `<div class="model-search-wrap">${SEARCH}` +
    `<input class="model-search" type="search" placeholder="${esc(search)}" value="${esc(query)}" aria-label="${esc(search)}" /></div>` +
    `<div class="model-list" role="listbox" aria-label="Models">${none}${empty}${body}</div></div>`;
}
