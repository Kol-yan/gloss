// The one provider row of the settings window, and the lists it stands in: the
// Providers page, the first-launch step, and the window of more providers.
// Every list is worked out from the same view, so a provider is always in
// exactly one of them.
import { BUILTIN_PROVIDER, LOCAL_PROVIDER, providerKinds, type AiProviderKind, type AiProviderView } from "../../src/shared/ai-settings";
import { statusLineFor, statusRowHtml, type StatusProblem } from "../../src/shared/suggestions/ui/status-line";
import { providerIcon } from "./ai-icons";

export function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const icon = (paths: string) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
const TEXT = icon('<path d="M5 7V5h14v2M12 5v14M9.5 19h5"/>');
export const MIC = icon('<rect x="9" y="3.5" width="6" height="10.5" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5"/>');
export const SEARCH = icon('<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>');
const PLUS = icon('<path d="M12 6v12M6 12h12"/>');
const NEXT = icon('<path d="m10 7 5 5-5 5"/>');
const LINES = {
  computer: icon('<rect x="4" y="5" width="16" height="11" rx="2"/><path d="M2.5 19.5h19"/>'),
  link: icon('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1"/>'),
  chip: icon('<rect x="6" y="6" width="12" height="12" rx="2.5"/><path d="M9.5 3v3M14.5 3v3M9.5 18v3M14.5 18v3M3 9.5h3M3 14.5h3M18 9.5h3M18 14.5h3"/>'),
} as const;

export interface ModelBlock {
  id: string;
  name: string;
  /** A quiet line under the name. */
  about?: string;
  /** The link of the block: its other models, or their folder. */
  link: string;
  rows: string[];
  /** The link has more than one line and always follows the name. */
  tall?: boolean;
}

/** A provider, or this Mac, beside its models. The link stands on the last line
 * of the models, or right under the name when there is only one. */
export function modelBlock({ id, name, about = "", link, rows, tall = false }: ModelBlock): string {
  return `<div class="mb${rows.length < 2 || tall ? " one" : ""}" role="group" aria-label="${esc(name)}"><div class="mp">${logo(id)}<div class="mw"><b title="${esc(name)}">${esc(name)}</b>${about}</div></div>` +
    `${link ? `<div class="ml">${link}</div>` : ""}<div class="ms">${rows.join("")}</div></div>`;
}

export function logo(provider: string): string {
  const mark = providerIcon(provider);
  const name = `logo p-${esc(provider)}`;
  if (mark.kind === "line") return `<span class="${name} own" aria-hidden="true">${LINES[mark.icon]}</span>`;
  if (mark.kind === "tile") return `<span class="${name}" aria-hidden="true">${esc(mark.glyph)}</span>`;
  return mark.variant === "color"
    ? `<span class="${name} lobe-color" aria-hidden="true"><img class="logo-image" src="/provider-logos/lobe-icons/${esc(mark.file)}" alt="" /></span>`
    : `<span class="${name} lobe-mono" data-icon="${esc(provider)}" aria-hidden="true"></span>`;
}

// A small "?" whose text appears on hover or focus. Tooltips are the only
// place where longer explanations live; one near the top of the page opens
// its text downward.
export function tip(text: string, below = false): string {
  return `<span class="q${below ? " below" : ""}" tabindex="0" role="note" aria-label="${esc(text)}">?<span class="tb" role="tooltip">${esc(text)}</span></span>`;
}

const KINDS: ReadonlyArray<{ kind: AiProviderKind; svg: string; label: string }> = [
  { kind: "Text", svg: TEXT, label: "Text models" },
  { kind: "Dictation", svg: MIC, label: "Dictation models" },
];

/** The "?" beside a list title: what the two icons of a row mean. */
export function legendTip(): string {
  return `<span class="q below" tabindex="0" role="note" aria-label="Icons: text models, dictation models">?<span class="tb" role="tooltip">` +
    `${KINDS.map(({ svg, label }) => `<span class="lg">${svg}${label}</span>`).join("")}</span></span>`;
}

// Two fixed columns: a provider without one kind leaves its column empty.
function kindIcons(provider: AiProviderView): string {
  const kinds = providerKinds(provider);
  return `<span class="ks">${KINDS.map(({ kind, svg, label }) =>
    kinds.includes(kind) ? `<span role="img" aria-label="${label}">${svg}</span>` : "<i></i>").join("")}</span>`;
}

// ------------------------------------------------------------------- Lists

export const CUSTOM_PROVIDER = "custom";
const OWN_SERVER: ReadonlySet<string> = new Set([LOCAL_PROVIDER, CUSTOM_PROVIDER]);

// The order of providers on every settings screen. One that is not named here
// follows in the order the server sends. The models on this Mac are few, so the
// long list of all models starts with them.
const ORDER = [BUILTIN_PROVIDER, "openrouter", "groq", "soniox", "meta", "vercel", "elevenlabs",
  "openai", "gemini-compatible", "cerebras", "mistral", "deepseek", LOCAL_PROVIDER, CUSTOM_PROVIDER];

export function providerRank(id: string): number {
  const at = ORDER.indexOf(id);
  return at < 0 ? ORDER.length : at;
}

export interface ProviderLists {
  connected: AiProviderView[];
  // On the page, without a key.
  available: AiProviderView[];
  // Behind "More providers".
  more: AiProviderView[];
}

export function providerLists(providers: readonly AiProviderView[]): ProviderLists {
  const ordered = [...providers].sort((left, right) => providerRank(left.id) - providerRank(right.id));
  const open = ordered.filter((provider) => !provider.keyAdded);
  return {
    connected: ordered.filter((provider) => provider.keyAdded),
    available: open.filter((provider) => !provider.more),
    more: open.filter((provider) => provider.more),
  };
}

/** Which list a provider window shows: the rest of the Providers page, or for
 * Models every provider without a key, those that serve the open tab first. */
export type ProviderWindow = { from: "providers" } | { from: "models"; kind: AiProviderKind };

export function windowProviders(providers: readonly AiProviderView[], window: ProviderWindow): AiProviderView[] {
  const { available, more } = providerLists(providers);
  if (window.from === "providers") return more;
  const serves = (provider: AiProviderView) => providerKinds(provider).includes(window.kind);
  const all = [...available, ...more];
  return [...all.filter(serves), ...all.filter((provider) => !serves(provider))];
}

// --------------------------------------------------------------------- Rows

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

export const RECOMMENDED = '<span class="rec">Recommended</span>';

// Beside the name: the button in the same row already says what to do about a
// refused key, so the line holds the words alone.
function problemLine(provider: AiProviderView, problem: ProviderProblem): string {
  const line = statusLineFor(problem)!;
  return problem.kind === "key_rejected"
    ? statusRowHtml({ ...line, text: "Key not accepted", action: null, reason: "" })
    : statusRowHtml(line, { action: "test-key", provider: provider.id });
}

function row(provider: AiProviderView, beside: string, action: string): string {
  return `<div class="pr" data-row="${esc(provider.id)}">${logo(provider.id)}<div class="pn"><b title="${esc(provider.name)}">${esc(provider.name)}</b>${beside}</div>` +
    `${kindIcons(provider)}<div class="pa">${action}</div></div>`;
}

export function providerRow(provider: AiProviderView, menuOpen: boolean, note: string | null, problem: ProviderProblem | null = null): string {
  const id = esc(provider.id);
  const local = provider.id === LOCAL_PROVIDER;
  if (!provider.keyAdded) {
    return row(provider, provider.recommended ? RECOMMENDED : "",
      `<button type="button" class="btn" data-action="add-key" data-provider="${id}" aria-label="${local ? "Set up" : "Add key"}: ${esc(provider.name)}">${local ? "Set up" : "Add key"}</button>`);
  }
  if (!note && problem?.kind === "key_rejected") {
    return row(provider, problemLine(provider, problem),
      `<button type="button" class="btn" data-action="replace-key" data-provider="${id}" aria-label="Replace the ${esc(provider.name)} key">Replace</button>`);
  }
  const beside = note ? `<span class="note" role="status">${esc(note)}</span>` : problem ? problemLine(provider, problem) : "";
  const menu = menuOpen
    ? `<div class="menu" role="menu">` +
      `<button type="button" role="menuitem" data-action="test-key" data-provider="${id}">Test</button>` +
      `<button type="button" role="menuitem" data-action="replace-key" data-provider="${id}">${local || provider.options?.length ? "Edit" : "Replace key"}</button>` +
      `<button type="button" role="menuitem" data-action="remove-key" data-provider="${id}">Remove</button></div>` : "";
  return row(provider, beside, `<div class="menu-wrap"><button type="button" class="dots" aria-label="${esc(provider.name)} ${local ? "options" : "key options"}" ` +
    `aria-haspopup="menu" aria-expanded="${menuOpen}" data-action="menu" data-provider="${id}">\u00b7\u00b7\u00b7</button>${menu}</div>`);
}

const STACK_SIZE = 4;

function moreRow(more: AiProviderView[]): string {
  if (!more.length) return "";
  return `<button type="button" class="pr go" data-action="more" aria-haspopup="dialog"><span class="plus">${PLUS}</span><span class="pn"><b>More providers</b></span>` +
    `<span class="minis">${more.slice(0, STACK_SIZE).map((provider) => logo(provider.id)).join("")}</span><span class="pa">${NEXT}</span></button>`;
}

export interface ProvidersState {
  menu: string | null;
  notes: Record<string, string>;
  problems?: Record<string, ProviderProblem>;
}

/** Connected, then Available with the way to the rest. Nothing connected is
 * one list under `startTitle`; the first-launch step has its own title. */
export function renderProviderLists(providers: readonly AiProviderView[], state: ProvidersState, startTitle: string | null): string {
  const { connected, available, more } = providerLists(providers);
  const section = (title: string | null, rows: AiProviderView[], after = "") => rows.length || after
    ? `${title ? `<h3 class="sec">${title}</h3>` : ""}<div class="card">${rows.map((provider) => providerRow(provider, state.menu === provider.id,
      state.notes[provider.id] ?? null, state.problems?.[provider.id] ?? null)).join("")}${after}</div>` : "";
  return connected.length
    ? section("Connected", connected) + section("Available", available, moreRow(more))
    : section(startTitle, available, moreRow(more));
}

export function renderProviderWindow(providers: readonly AiProviderView[], window: ProviderWindow): string {
  const rows = windowProviders(providers, window);
  const list = (items: AiProviderView[]) => `<div class="card">${items.map((provider) =>
    `<button type="button" class="pr li2" data-action="add-key" data-provider="${esc(provider.id)}">${logo(provider.id)}` +
    `<span class="pn"><b>${esc(provider.name)}</b>${OWN_SERVER.has(provider.id) && provider.phrase ? `<span class="note">${esc(provider.phrase)}</span>` : ""}` +
    `${provider.recommended ? RECOMMENDED : ""}</span>${kindIcons(provider)}<span class="pa">${NEXT}</span></button>`).join("")}</div>`;
  const known = rows.filter((provider) => !OWN_SERVER.has(provider.id));
  const own = rows.filter((provider) => OWN_SERVER.has(provider.id));
  return `<div class="scrim"><div class="pop morep" role="dialog" aria-modal="true" aria-labelledby="pop-title">` +
    `<div class="pophead"><h3><span id="pop-title">${window.from === "models" ? "Add provider" : "More providers"}</span>${legendTip()}</h3>` +
    `<button type="button" class="x" aria-label="Close" data-action="close">\u2715</button></div>` +
    `${known.length ? list(known) : ""}${own.length ? `<h3 class="sec">Your own server</h3>${list(own)}` : ""}</div></div>`;
}
