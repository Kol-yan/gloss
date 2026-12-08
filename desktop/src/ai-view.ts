// The AI pages of the settings window as HTML text. Everything here is a pure
// function of the data it is given, so tests can render each state. The page
// styles live in styles.css; nothing here sets a style or runs a script.
import {
  sameModelId, type AiModelView, type AiProviderView, type AiSettingsView, type AiTask, type AiUsageView,
} from "../../src/shared/ai-settings";
import { providerIcon } from "./ai-icons";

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

function modelRow(task: AiTask, model: AiModelView, selected: boolean): string {
  const dictation = task === "dictation";
  const key = `${model.provider}|${model.model}`;
  const test = dictation && selected
    ? `<button type="button" class="test" data-action="test-model" data-provider="${esc(model.provider)}" data-model="${esc(model.model)}">` +
      `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>Test it</button>`
    : "";
  const mode = dictation
    ? `<div class="feat"><i class="${model.mode === "Live" ? "" : "g"}"></i>${esc(model.mode ?? "After you stop")}</div>`
    : "";
  return `<div class="row mrow${dictation ? " with-mode" : ""}${selected ? " sel" : ""}" role="radio" aria-checked="${selected}" tabindex="0" data-action="choose" data-choice="${esc(key)}">
    <div class="radio"></div>
    <div class="mi">${logo(model.provider)}<div>
      <div class="mname">${esc(model.name)}${model.recommended ? recommended(model.phrase) : ""}${model.preview ? `<span class="chip">Preview</span>` : ""}</div>
      <div class="mid">${esc(model.providerName)} · <span class="mono">${esc(model.model)}</span></div>
      ${test}
    </div></div>${mode}</div>`;
}

export function renderModels(
  view: AiSettingsView,
  task: AiTask,
  testNote: string | null = null,
  fallbackOpen = false,
): string {
  const current = TASKS.find((item) => item.id === task)!;
  const data = view.tasks[task];
  const dictation = task === "dictation";
  if (data.models.length === 0) {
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
  const rows = data.models.map((model) =>
    modelRow(task, model, `${model.provider}|${model.model}` === selectedKey)).join("");
  const fallbackModels = data.fallbackModels ?? data.models
    .filter((model) => model.provider !== data.selected?.provider)
    .map((model) => ({ ...model, sameModel: data.selected ? sameModelId(model, data.selected) : false }))
    .sort((left, right) => Number(right.sameModel) - Number(left.sameModel));
  const backupKey = data.backup ? `${data.backup.provider}|${data.backup.model}` : "";
  const selectedFallback = fallbackModels.find((model) =>
    `${model.provider}|${model.model}` === backupKey);
  const fallbackLabel = selectedFallback
    ? `${selectedFallback.providerName} · ${selectedFallback.name}`
    : "None";
  const sameModelBadge = `<span class="rec">Same model</span>`;
  const fallbackField = !data.selected
    ? `<div class="backup" id="ai-fallback-field"><label class="muted" for="ai-fallback">Fallback</label>
        <button type="button" id="ai-fallback" class="select fallback-trigger" disabled><span>None</span><span class="chev" aria-hidden="true">⌄</span></button>
        ${tip("Used when the main model hits a limit or is unavailable.")}</div>`
    : fallbackModels.length === 0
    ? `<div class="backup-empty" id="ai-fallback-field" tabindex="-1"><span class="muted">Fallback</span><span>Connect another provider to add a fallback</span>
        <button type="button" class="link" data-action="go" data-page="providers">Providers <span class="chev">›</span></button>
        ${tip("Used when the main model hits a limit or is unavailable.")}</div>`
    : `<div class="backup" id="ai-fallback-field"><label class="muted" for="ai-fallback">Fallback</label>
        <div class="fallback-picker">
          <button type="button" id="ai-fallback" class="select fallback-trigger" data-action="toggle-fallback"
            aria-haspopup="listbox" aria-expanded="${fallbackOpen}"${data.selected ? "" : " disabled"}>
            <span>${esc(fallbackLabel)}</span>
            <span class="chev" aria-hidden="true">⌄</span>
          </button>
          ${fallbackOpen ? `<div class="fallback-options" role="listbox" aria-label="Fallback model">
            <button type="button" role="option" aria-selected="${!selectedFallback}" class="fallback-option" data-action="set-fallback" data-choice="">None</button>
            ${fallbackModels.map((model) => {
              const value = `${model.provider}|${model.model}`;
              const selected = value === backupKey;
              return `<button type="button" role="option" aria-selected="${selected}" class="fallback-option" data-action="set-fallback" data-choice="${esc(value)}">
                <span class="fallback-option-label">${esc(model.providerName)} · ${esc(model.name)}</span>${model.sameModel ? sameModelBadge : ""}
              </button>`;
            }).join("")}
          </div>` : ""}
        </div>${tip("Used when the main model hits a limit or is unavailable.")}</div>`;
  return `<div class="head"><div class="htabs" role="tablist">${TASKS.map((item) =>
    `<button type="button" role="tab" class="htab${item.id === task ? " on" : ""}" aria-selected="${item.id === task}" data-action="task" data-task="${item.id}">${item.label}</button>`).join("")}</div>
    <div class="seg"><span class="on">API keys</span><span class="off" title="Later" aria-disabled="true">Local models</span></div></div>
    <p class="sub">${current.sub}</p>
    <div class="card" role="radiogroup" aria-label="${current.label} model">
      <div class="thead mrow${dictation ? " with-mode" : ""}"><span></span><span>Model</span>${dictation ? "<span>Mode</span>" : ""}</div>${rows}
      <div class="foot"><button type="button" class="link" data-action="go" data-page="providers">+ Add provider</button>
        ${fallbackField}</div></div>
    <p class="ai-note" role="status">${testNote ? esc(testNote) : ""}</p>`;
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
