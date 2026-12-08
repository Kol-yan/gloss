// Searchable model picker shared by the main model list and the Fallback
// section. Rendering stays a pure function of the data; keyboard and geometry
// are small pure helpers so the wired controller in ai-settings.ts and the
// tests use the same code path.
import { esc } from "./ai-view";
import type { AiModelView } from "../../src/shared/ai-settings";

// The server may add these fields; the UI treats every one as optional so an
// older cached view still renders.
export interface PickerModel extends AiModelView {
  checked?: boolean;
  checkResult?: { ok: boolean; message: string };
  sameModel?: boolean;
}

export interface PickerGroup {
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

// Order: identical models on another provider first (stable), then
// Recommended, then Checked by gloss, then one group per connected provider
// in first-seen order. Checked means an explicit false only; a missing flag
// is a legacy checked entry.
export function groupModels(models: PickerModel[]): PickerGroup[] {
  const unique = [...dedupeModels(models)].sort(
    (left, right) => Number(right.sameModel ?? false) - Number(left.sameModel ?? false));
  const recommended = unique.filter((model) => model.recommended);
  const checked = unique.filter((model) => !model.recommended && model.checked !== false);
  const rest = unique.filter((model) => !model.recommended && model.checked === false);
  const byProvider = new Map<string, PickerModel[]>();
  for (const model of rest) {
    const bucket = byProvider.get(model.providerName) ?? [];
    bucket.push(model);
    byProvider.set(model.providerName, bucket);
  }
  const groups: PickerGroup[] = [];
  if (recommended.length) groups.push({ title: "Recommended", models: recommended });
  if (checked.length) groups.push({ title: "Checked by gloss", models: checked });
  for (const [title, items] of byProvider) groups.push({ title, models: items });
  // Groups holding the identical model on another provider lead, so the eye
  // and the keyboard meet Same model first.
  const leads = (group: PickerGroup) => group.models.some((model) => model.sameModel);
  return [...groups].sort((left, right) => Number(leads(right)) - Number(leads(left)));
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

// Where the fixed popover goes so it stays inside the viewport. Opens upward
// when there is no room below the trigger.
export interface PickerGeometry {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  up: boolean;
}

export function positionPicker(trigger: { top: number; bottom: number; left: number; width: number },
  viewport: { width: number; height: number }, popoverHeight: number, margin = 8): PickerGeometry {
  // The popover never grows past about 320 px: the search stays visible on
  // top and the list scrolls inside itself.
  const wanted = Math.min(popoverHeight, 320, viewport.height - margin * 2);
  const below = viewport.height - trigger.bottom - margin;
  const above = trigger.top - margin;
  const up = below < wanted && above > below;
  const maxHeight = Math.max(96, Math.min(wanted, up ? above : below));
  const width = Math.min(Math.max(trigger.width, 280), viewport.width - margin * 2);
  const left = Math.max(margin, Math.min(trigger.left, viewport.width - width - margin));
  const top = up ? Math.max(margin, trigger.top - maxHeight - 4) : trigger.bottom + 4;
  return { top, left, width, maxHeight, up };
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

function statusBadge(model: PickerModel): string {
  // Not checked stays a quiet caption. A probe result lives on its own line
  // (see optionResult) so the two messages never read as one sentence.
  const unchecked = model.checked === false ? `<span class="tag">Not checked</span>` : "";
  if (model.sameModel) return `${unchecked}<span class="rec">Same model</span>`;
  return unchecked;
}

function optionResult(model: PickerModel): string {
  if (!model.checkResult) return "";
  const text = model.checkResult.ok ? "Works" : model.checkResult.message;
  return `<span class="model-option-result${model.checkResult.ok ? " ok" : ""}">${esc(text)}</span>`;
}

function noneRow(selectedKey: string, action: string): string {
  const selected = selectedKey === "";
  return `<button type="button" role="option" aria-selected="${selected}" class="model-option" data-action="${action}" data-choice="">` +
    `<span class="tick" aria-hidden="true">${selected ? "✓" : ""}</span><span class="model-option-label">None</span></button>`;
}

function pickerRow(model: PickerModel, selectedKey: string, action: string): string {
  const key = pickerKey(model);
  const selected = key === selectedKey;
  return `<button type="button" role="option" aria-selected="${selected}" class="model-option" data-action="${action}" data-choice="${esc(key)}">` +
    `<span class="tick" aria-hidden="true">${selected ? "✓" : ""}</span>` +
    `<span class="model-option-body"><span class="model-option-line">` +
      `<span class="model-option-label">${esc(model.providerName)} · ${esc(model.name)}</span>${statusBadge(model)}</span>` +
      optionResult(model) + `</span></button>`;
}

export const PRESET_HELP_PAGE = "openrouter.ai/settings/presets";
export const PRESET_HELP_LINK = `https://${PRESET_HELP_PAGE}`;

// The field replaces the whole list inside the same popover: the input, one
// line of help with the system-browser link, and a way back to the list.
function presetField(preset: PresetField): string {
  return `<div class="preset-field" role="group" aria-label="OpenRouter preset">` +
    `<label class="preset-label" for="preset-input">Preset</label>` +
    `<input class="preset-input" id="preset-input" type="text" value="${esc(preset.value)}" ` +
      `placeholder="@preset/slug" autocomplete="off" spellcheck="false" aria-describedby="preset-help" />` +
    `<p class="preset-help" id="preset-help">Paste a preset from OpenRouter. ` +
      `<button type="button" class="link preset-link" data-action="open-preset-page" data-page="${PRESET_HELP_PAGE}">OpenRouter presets</button></p>` +
    `<div class="preset-actions">` +
      `<button type="button" class="preset-apply" data-action="apply-preset">Use preset</button>` +
      `<button type="button" class="preset-back" data-action="toggle-preset">Back</button>` +
    `</div>` +
    (preset.error ? `<p class="preset-error" role="alert">${esc(preset.error)}</p>` : "") +
    `</div>`;
}

function presetRow(): string {
  // No data-choice: the row opens the field and stays out of the arrow-key list.
  return `<button type="button" class="model-option preset-row" data-action="toggle-preset">` +
    `<span class="tick" aria-hidden="true"></span><span class="model-option-label">Use a preset…</span></button>`;
}

export function renderModelPicker(models: PickerModel[], selectedKey: string, query: string,
  action: string, id: string, noneFirst = false, preset: PresetField | null = null,
  providerStates: PickerProviderState[] = []): string {
  if (preset?.open) {
    return `<div class="model-picker" id="${esc(id)}" data-up="false">${presetField(preset)}</div>`;
  }
  const filtered = filterModels(models, query);
  const groups = groupModels(filtered);
  const openRouterTitle = providerStates.find((item) => item.provider === "openrouter")?.providerName
    ?? models.find((model) => model.provider === "openrouter")?.providerName
    ?? "OpenRouter";
  const stateForGroup = (title: string) => providerStates.filter((item) => item.providerName === title)
    .map((item) => `<div class="model-provider-status" role="status" data-provider="${esc(item.provider)}">` +
      (item.state === "loading"
        ? `Loading ${esc(item.providerName)} models…`
        : `Could not load more models from ${esc(item.providerName)}.`) + `</div>`).join("");
  const titles = new Set(groups.map((group) => group.title));
  const needsOpenRouterGroup = !titles.has(openRouterTitle) &&
    (Boolean(preset) || providerStates.some((item) => item.provider === "openrouter"));
  // The None row lives inside the scrolling popover and the same keyboard
  // list, ahead of every group.
  const none = noneFirst ? noneRow(selectedKey, action) : "";
  const empty = filtered.length === 0 && (query.trim() || (!providerStates.length && !preset))
    ? `<p class="model-empty" role="status">${query.trim() ? "No models match this search." : "No models are available for this task."}</p>`
    : "";
  const renderedGroups = groups.map((group) =>
      `<div class="model-group" role="group" aria-label="${esc(group.title)}">` +
      `<div class="model-group-title">${esc(group.title)}</div>` +
      group.models.map((model) => pickerRow(model, selectedKey, action)).join("") +
      stateForGroup(group.title) +
      (preset && group.title === openRouterTitle ? presetRow() : "") + `</div>`).join("");
  const extraProviderGroups = providerStates
    .filter((item) => !titles.has(item.providerName) && item.provider !== "openrouter")
    .map((item) => `<div class="model-group" role="group" aria-label="${esc(item.providerName)}">` +
      `<div class="model-group-title">${esc(item.providerName)}</div>${stateForGroup(item.providerName)}</div>`)
    .join("");
  const presetGroup = needsOpenRouterGroup
    ? `<div class="model-group" role="group" aria-label="${esc(openRouterTitle)}">` +
      `<div class="model-group-title">${esc(openRouterTitle)}</div>` + stateForGroup(openRouterTitle) +
      (preset ? presetRow() : "") + `</div>`
    : "";
  const body = empty + none + renderedGroups + extraProviderGroups + presetGroup;
  return `<div class="model-picker" id="${esc(id)}" data-up="false">` +
    `<input class="model-search" type="search" placeholder="Search models" value="${esc(query)}" aria-label="Search models" />` +
    `<div class="model-list" role="listbox" aria-label="Models">${body}</div></div>`;
}
