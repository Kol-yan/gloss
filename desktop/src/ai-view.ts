// The AI pages of the settings window as HTML text. Everything here is a pure
// function of the data it is given, so tests can render each state. The page
// styles live in styles.css; nothing here sets a style or runs a script.
import {
  sameModelId, type AiModelView, type AiProviderView, type AiSettingsView, type AiTask, type AiUsageView,
} from "../../src/shared/ai-settings";
import { providerIcon } from "./ai-icons";
import { renderModelPicker, type PickerModel, type PickerProviderState, type PresetField } from "./model-picker";

export const TASKS: ReadonlyArray<{ id: AiTask; label: string; sub: string }> = [
  { id: "dictation", label: "Dictation", sub: "Turns your voice into text." },
  { id: "writing", label: "Writing", sub: "Checks what you write and tidies up dictation." },
  { id: "practice", label: "Practice", sub: "Makes your lessons and checks your answers." },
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
// place where longer explanations live.
export function tip(text: string): string {
  return `<span class="q" tabindex="0" role="note" aria-label="${esc(text)}">?<span class="tb" role="tooltip">${esc(text)}</span></span>`;
}

const recommended = (phrase: string) =>
  `<span class="rec">Recommended</span>${phrase ? `<span class="tag">${esc(phrase)}</span>` : ""}`;

// ---------------------------------------------------------------- Models

function statusBadge(model: AiModelView & Partial<Pick<PickerModel, "checked" | "checkResult">>): string {
  // Not checked stays a quiet caption on its own; the short-test result is a
  // separate line under the model name (see checkResultLine).
  return model.checked === false ? `<span class="tag">Not checked</span>` : "";
}

function checkResultLine(model: AiModelView & Partial<Pick<PickerModel, "checkResult">>): string {
  const proof = model.checkResult;
  if (!proof) return "";
  const text = proof.ok ? `<span class="rec">Works</span>` : esc(proof.message);
  return `<div class="check-result">${text}</div>`;
}

function modelRow(task: AiTask, model: AiModelView, selected: boolean): string {
  const dictation = task === "dictation";
  const key = `${model.provider}|${model.model}`;
  const test = dictation && selected && model.checked !== false
    ? `<button type="button" class="test" data-action="test-model" data-provider="${esc(model.provider)}" data-model="${esc(model.model)}">` +
      `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>Test it</button>`
    : "";
  const mode = dictation
    ? `<div class="feat"><i class="${model.mode === "Live" ? "" : "g"}"></i>${esc(model.mode ?? "After you stop")}</div>`
    : "";
  return `<div class="row mrow${dictation ? " with-mode" : ""}${selected ? " sel" : ""}" role="radio" aria-checked="${selected}" tabindex="0" data-action="choose" data-choice="${esc(key)}">
    <div class="radio"></div>
    <div class="mi">${logo(model.provider)}<div class="model-text">
      <div class="mname"><span class="mname-text">${esc(model.name)}</span>${model.recommended ? recommended(model.phrase) : ""}${model.preview ? `<span class="chip">Preview</span>` : ""}${statusBadge(model)}</div>
      ${checkResultLine(model)}
      <div class="mid">${esc(model.providerName)} · <span class="mono">${esc(model.model)}</span></div>
      ${test}
    </div></div>${mode}</div>`;
}

// The full eligible list the server sends; older views carry only the short
// catalog list, which then doubles as the whole list.
function fullList(data: AiTaskViewOf): PickerModel[] {
  const full = (data as { allModels?: PickerModel[] }).allModels;
  if (full && full.length) return full;
  return (data.models as PickerModel[]).map((model) => ({ ...model }));
}

type AiTaskViewOf = AiSettingsView["tasks"][AiTask];

function selectedBeyondList(data: AiTaskViewOf): PickerModel | null {
  const selected = data.selected;
  if (!selected) return null;
  const key = `${selected.provider}|${selected.model}`;
  if (data.models.some((model) => `${model.provider}|${model.model}` === key)) return null;
  const known = fullList(data).find((model) => `${model.provider}|${model.model}` === key);
  if (known) return known;
  return {
    provider: selected.provider, providerName: selected.provider, model: selected.model,
    name: selected.model, recommended: false, phrase: "", tooltip: "", preview: false,
    mode: null, checked: false,
  };
}

export function renderModels(
  view: AiSettingsView,
  task: AiTask,
  testNote: string | null = null,
  fallbackOpen = false,
  modelsOpen = false,
  query = "",
  preset: PresetField | null = null,
  providerStates: PickerProviderState[] = [],
): string {
  const current = TASKS.find((item) => item.id === task)!;
  const data = view.tasks[task];
  const dictation = task === "dictation";
  const openRouterConnected = view.providers.some((provider) => provider.id === "openrouter" && provider.keyAdded);
  if (data.models.length === 0 && fullList(data).length === 0 && !modelsOpen &&
    !(task !== "dictation" && openRouterConnected)) {
    const hasProviderKey = view.providers.some((provider) => provider.keyAdded);
    const emptyMessage = hasProviderKey
      ? "No models are available for this task with your current keys."
      : "Add a provider key to see models.";
    return `<div class="head"><div class="htabs" role="tablist">${TASKS.map((item) =>
      `<button type="button" role="tab" class="htab${item.id === task ? " on" : ""}" aria-selected="${item.id === task}" data-action="task" data-task="${item.id}">${item.label}</button>`).join("")}</div>
      <div class="seg"><span class="on">API keys</span><span class="off" title="Later" aria-disabled="true">Local models</span></div></div>
      <div class="card"><p class="sub">${emptyMessage}</p></div>`;
  }
  const selectedKey = data.selected ? `${data.selected.provider}|${data.selected.model}` : "";
  // Presets belong to OpenRouter: the row only exists while that key is added.
  const presetField = task !== "dictation" && openRouterConnected ? preset : null;
  const rows = data.models.filter((model) => model.checked !== false ||
    `${model.provider}|${model.model}` === selectedKey).map((model) =>
    modelRow(task, model, `${model.provider}|${model.model}` === selectedKey)).join("");
  const extra = selectedBeyondList(data);
  const extraRow = extra ? modelRow(task, extra, true) : "";
  const chooseRow = `<button type="button" class="row mrow choose-row${dictation ? " with-mode" : ""}" data-action="toggle-models" aria-haspopup="listbox" aria-expanded="${modelsOpen}">` +
    `<span class="radio" aria-hidden="true"></span><span class="choose-label">Choose another model…</span></button>`;
  const mainPicker = modelsOpen
    ? `<div class="model-picker-wrap">${renderModelPicker(fullList(data), selectedKey, query, "pick-model", "ai-model-picker", false,
      presetField, providerStates)}</div>`
    : "";
  // The fallback may be any model except the main one itself; the same model
  // through another provider sorts first in both branches.
  const fallbackBase = (data.fallbackModels && data.fallbackModels.length
    ? (data.fallbackModels as PickerModel[])
    : fullList(data)
      .filter((model) => data.selected
        ? `${model.provider}|${model.model}` !== `${data.selected.provider}|${data.selected.model}`
        : true)
      .map((model) => ({ ...model, sameModel: data.selected ? sameModelId(model, data.selected) : false }))
  ).slice().sort((left, right) => Number(right.sameModel ?? false) - Number(left.sameModel ?? false));
  const backupKey = data.backup ? `${data.backup.provider}|${data.backup.model}` : "";
  const selectedFallback: PickerModel | undefined = fallbackBase.find((model) =>
    `${model.provider}|${model.model}` === backupKey) ?? (data.backup ? {
      provider: data.backup.provider,
      providerName: view.providers.find((provider) => provider.id === data.backup!.provider)?.name ?? data.backup.provider,
      model: data.backup.model,
      name: data.backup.model,
      recommended: false,
      phrase: "",
      tooltip: "",
      preview: false,
      mode: null,
      checked: false,
    } : undefined);
  const fallbackLabel = selectedFallback
    ? `${selectedFallback.providerName} · ${selectedFallback.name}`
    : "None";
  const resultNote = testNote ?? (selectedFallback?.checkResult
    ? selectedFallback.checkResult.ok ? "Works" : selectedFallback.checkResult.message
    : null);
  const fallbackCount = data.selected ? fullList(data).length : 0;
  const fallbackReady = Boolean(data.backup) || fallbackCount > 1;
  const fallbackSection = !data.selected
    ? `<section class="fallback-section is-disabled" id="ai-fallback-field" tabindex="-1" aria-label="Fallback"><h3 class="fallback-title">Fallback</h3>` +
      `<p class="sub">If the main model hits a limit or stops answering, gloss sends that request to this model.</p>` +
      `<button type="button" class="select fallback-trigger" disabled><span>None</span><span class="chev" aria-hidden="true">⌄</span></button></section>`
    : !fallbackReady
    ? `<section class="fallback-section is-disabled" id="ai-fallback-field" tabindex="-1" aria-label="Fallback"><h3 class="fallback-title">Fallback</h3>` +
      `<p class="sub">Add another model or provider to use a fallback</p>` +
      `<button type="button" class="link" data-action="go" data-page="providers">Providers <span class="chev">›</span></button></section>`
    : `<section class="fallback-section" aria-label="Fallback"><h3 class="fallback-title">Fallback</h3>` +
      `<p class="sub">If the main model hits a limit or stops answering, gloss sends that request to this model.</p>` +
      `<div class="fallback-picker" id="ai-fallback-field">` +
        `<button type="button" id="ai-fallback" class="select fallback-trigger" data-action="toggle-fallback"` +
          ` aria-haspopup="listbox" aria-expanded="${fallbackOpen}">` +
          `<span>${esc(fallbackLabel)}</span><span class="chev" aria-hidden="true">⌄</span></button>` +
        (fallbackOpen
          ? `<div class="model-picker-wrap">${renderModelPicker(
              fallbackBase, backupKey, query, "set-fallback", "ai-fallback-picker", true, presetField, providerStates)}</div>`
          : "") +
      `</div></section>`;
  return `<div class="head"><div class="htabs" role="tablist">${TASKS.map((item) =>
    `<button type="button" role="tab" class="htab${item.id === task ? " on" : ""}" aria-selected="${item.id === task}" data-action="task" data-task="${item.id}">${item.label}</button>`).join("")}</div>
    <div class="seg"><span class="on">API keys</span><span class="off" title="Later" aria-disabled="true">Local models</span></div></div>
    <p class="sub">${current.sub}</p>
    <div class="card" role="radiogroup" aria-label="${current.label} model">
      <div class="thead mrow${dictation ? " with-mode" : ""}"><span></span><span>Model</span>${dictation ? "<span>Mode</span>" : ""}</div>${rows}${extraRow}${chooseRow}${mainPicker}
      <div class="foot"><button type="button" class="link" data-action="go" data-page="providers">+ Add provider</button></div></div>
    ${fallbackSection}
    <p class="ai-note" role="status">${resultNote ? esc(resultNote) : ""}</p>`;
}

// ------------------------------------------------------------- Providers

export function providerRow(provider: AiProviderView, menuOpen: boolean, note: string | null): string {
  const label = provider.recommended ? recommended(provider.phrase) : `<span class="tag">${esc(provider.phrase)}</span>`;
  const right = provider.keyAdded
    ? `<div class="ok">${note ? esc(note) : "<i></i>Key added"}</div>
       <div class="menu-wrap"><button type="button" class="dots" aria-label="${esc(provider.name)} key options" aria-haspopup="menu" aria-expanded="${menuOpen}" data-action="menu" data-provider="${esc(provider.id)}">···</button>${menuOpen
      ? `<div class="menu" role="menu">
          <button type="button" role="menuitem" data-action="test-key" data-provider="${esc(provider.id)}">Test</button>
          <button type="button" role="menuitem" data-action="replace-key" data-provider="${esc(provider.id)}">Replace key</button>
          <button type="button" role="menuitem" data-action="remove-key" data-provider="${esc(provider.id)}">Remove</button></div>` : ""}</div>`
    : `<div class="act"><button type="button" class="btn" data-action="add-key" data-provider="${esc(provider.id)}">Add key</button></div><div></div>`;
  return `<div class="row prow"><div class="mi">${logo(provider.id)}<div class="mname">${esc(provider.name)}${label}${tip(provider.tooltip)}</div></div>${right}</div>`;
}

export interface ProvidersState {
  menu: string | null;
  notes: Record<string, string>;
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
      providerRow(provider, state.menu === provider.id, state.notes[provider.id] ?? null)).join("")}${more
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
}

export function failedAddKeyState(state: AddKeyState, key: string, error: string): AddKeyState {
  return { ...state, key, error, busy: false };
}

const PLACEHOLDERS: Record<string, string> = { groq: "gsk_…", openrouter: "sk-or-…" };

export function renderAddKey(provider: AiProviderView, state: AddKeyState): string {
  const custom = provider.id === "custom";
  const field = (id: string, label: string, extra: string) =>
    `<label class="f" for="${id}">${label}</label><input id="${id}" type="text" ${extra} autocomplete="off" spellcheck="false" />`;
  return `<div class="scrim"><div class="pop" role="dialog" aria-modal="true" aria-labelledby="pop-title">
    <div class="pophead">${logo(provider.id)}<h3 id="pop-title">${esc(provider.name)}</h3>
      <button type="button" class="x" aria-label="Close" data-action="close">✕</button></div>
    <form id="ai-key-form" class="stack-form">
      ${custom ? `${field("ai-name", "Name", 'name="name"')}${field("ai-address", "Address", 'name="address" inputmode="url" placeholder="https://"')}` : ""}
      <label class="f" for="ai-key">API key</label>
      <input id="ai-key" class="mono" type="password" name="key" autocomplete="off" spellcheck="false" value="${esc(state.key ?? "")}" placeholder="${esc(PLACEHOLDERS[provider.id] ?? "Paste the key")}" />
      <p class="error" role="alert" id="ai-key-error">${state.error ? esc(state.error) : ""}</p>
      <div class="popfoot">${provider.keyPage
      ? `<button type="button" class="link" data-action="open-key-page" data-page="${esc(provider.keyPage)}">Get a key on ${esc(provider.keyPage.split("/")[0]!)} ↗</button>` : "<span></span>"}
        <span class="popbtns"><button type="button" class="btn ghost" data-action="close">Cancel</button>
        <button type="submit" class="btn pri"${state.busy ? " disabled" : ""}>Add</button></span></div>
      ${state.linkError ? `<p class="error" role="status">${esc(state.linkError)}</p>` : ""}
    </form></div></div>`;
}

export function renderMore(view: AiSettingsView, group: "Dictation" | "Text"): string {
  const rows = moreProviders(view, group);
  const li = (provider: AiProviderView) =>
    `<button type="button" class="li" data-action="add-key" data-provider="${esc(provider.id)}">${logo(provider.id)}<span class="mname">${esc(provider.name)}</span><span class="d">${esc(provider.phrase)}</span><span class="chev">›</span></button>`;
  const plain = rows.filter((provider) => provider.id !== "custom");
  const custom = rows.filter((provider) => provider.id === "custom");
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
  const plain = rows.filter((provider) => provider.id !== "custom");
  const custom = rows.filter((provider) => provider.id === "custom");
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

export function renderUsage(view: AiUsageView): string {
  if (view.rows.length === 0) {
    return `<h2 class="title">Usage</h2><p class="sub">No provider spending yet.</p>`;
  }
  const rows = view.rows.map((row) => {
    const knownSpend = row.costMicros === null ? "known total incomplete" : formatSpent(row.costMicros);
    const unpriced = row.unpricedRequests === null
      ? "Unpriced count unavailable"
      : row.unpricedRequests > 0 ? `${row.unpricedRequests.toLocaleString("en-US")} unpriced` : "";
    return `<div class="row urow"><div class="mi">${logo(row.provider)}<span class="mname">${esc(row.providerName)}</span></div>
      <span class="amount">${knownSpend}${unpriced ? `<small class="usage-unpriced">${unpriced}</small>` : ""}</span>
      <span class="amount muted">${row.requests.toLocaleString("en-US")}</span></div>`;
  }).join("");
  return `<h2 class="title">Usage</h2><p class="sub">This month, counted from each provider’s prices.</p>
    <div class="card"><div class="thead urow"><span>Provider</span><span class="amount">Spent</span><span class="amount">Requests</span></div>${rows}</div>`;
}
