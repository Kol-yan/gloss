// The models that run on this Mac, as HTML text: their card on Models, their
// card of the first launch, and the windows about their folder. Everything is a
// pure function of what the engine reports, so tests can render each state.
import { BUILTIN_PROVIDER } from "../../src/shared/ai-settings";
import type { BuiltinModelsView, BuiltinModelView, ModelFolderChange, ModelStorage } from "../../src/shared/contracts";
import type { PickerModel } from "./model-picker";
import { esc, logo, modelBlock, RECOMMENDED } from "./provider-rows";

/** What this window knows besides the engine's answer. */
export interface MacModelsUi {
  /** A step under way by model: checking the file, or starting the model. */
  busy: ReadonlyMap<string, string>;
  /** Why the last click on a model did nothing. */
  errors: ReadonlyMap<string, string>;
  /** Seconds until the running download ends, once its speed is known. */
  secondsLeft: number | null;
}

export type StorageWindow = {
  /** Asks about this model instead of showing the folder. */
  confirm?: string;
  /** Closing the question closes the window, not only the question. */
  direct?: boolean;
  error?: string | null;
  busy?: boolean;
};

export const NO_UI: MacModelsUi = { busy: new Map(), errors: new Map(), secondsLeft: null };
export const MAC_NAME = "On this Mac";
const NO_KEY = "No key, works offline";

/** As Finder writes it: 48 MB, 3 GB, 3.3 GB, 412 GB. */
export function fileSize(bytes: number): string {
  if (bytes < 1e9) return megabytes(bytes);
  const value = bytes / 1e9;
  return `${value >= 100 ? Math.round(value).toLocaleString("en-US") : Number(value.toFixed(1))} GB`;
}

// Rounded down, so that no size is ever called 1000 MB.
const megabytes = (bytes: number) => `${Math.floor(bytes / 1e6)} MB`;

// A number that grows keeps its unit and its decimal, "2.0 GB", so the words
// after it stand still.
const soFar = (bytes: number) => bytes < 1e9 || bytes >= 1e11 ? fileSize(bytes) : `${(bytes / 1e9).toFixed(1)} GB`;
const ofTotal = (bytes: number, total: number) => `${soFar(bytes)} of ${fileSize(total)}`;

// The same words before a time: they keep the room of their widest number, so
// the time does not move while the number grows.
function ofTotalSteady(bytes: number, total: number): string {
  const widest = total < 1e10 ? "888 MB" : "888.8 GB";
  return `<span class="so-far" data-widest="${widest} of ${fileSize(total)}">${ofTotal(bytes, total)}</span>`;
}

export function timeLeft(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  return minutes < 60 ? `${minutes} min left` : `${Math.round(minutes / 60)} h left`;
}

const isInstalled = (model: BuiltinModelView) => model.download.state === "ready" || model.download.state === "unverified";
export const isDownloading = (model: BuiltinModelView) => model.download.state === "downloading" || model.download.state === "checking";
const isMoving = (change: ModelFolderChange | null | undefined) =>
  change?.state === "copying" || change?.state === "checking" || change?.state === "finishing";

/** Whether the engine is at work, so its answer changes by itself. */
export function macModelsAtWork(view: BuiltinModelsView): boolean {
  return view.models.some(isDownloading) || isMoving(view.storage?.change);
}

/** Whether the chosen model cannot answer now, for the dots beside Models. */
export function macModelsHaveProblem(view: BuiltinModelsView | null | undefined): boolean {
  const chosen = view?.models.find((model) => model.selected);
  return Boolean(chosen && (chosen.stopped || chosen.download.state === "error" || chosen.download.state === "unavailable"));
}

/** The order of the rows: the chosen model, then the one for this Mac. */
export function macModelOrder(view: BuiltinModelsView): string[] {
  const rank = (model: BuiltinModelView) => model.selected ? 0 : model.id === view.recommendedId ? 1 : 2;
  return [...view.models].sort((left, right) => rank(left) - rank(right)).map((model) => model.id);
}

// ---------------------------------------------------------------- One model

const button = (action: string, model: string, label: string, name: string, main = false, disabled = false) =>
  `<button type="button" class="btn${main ? " pri" : ""}" data-action="${action}" data-model="${esc(model)}" aria-label="${label}: ${esc(name)}"${disabled ? " disabled" : ""}>${label}</button>`;
const changeFolder = `<button type="button" class="btn" data-action="change-folder">Change folder</button>`;
// One short sentence in a row stands without its full stop.
const problem = (text: string, title = text) => `<span class="bad" role="status" title="${esc(title)}"><i class="st-dot is-error" aria-hidden="true"></i><span>${esc(text.replace(/^([^.]*)\.$/, "$1"))}</span></span>`;
const waiting = (text: string) => `<span class="wait" role="status"><span class="spin" aria-hidden="true"></span>${esc(text)}</span>`;

// The words beside it say the same, so the bar is decoration for a screen reader.
function bar(share: number, paused = false): string {
  const part = Math.min(1, Math.max(0, share));
  return `<svg class="load-bar${paused ? " paused" : ""}" height="3" aria-hidden="true"><line x1="0" y1="1.5" x2="100%" y2="1.5" />` +
    `${part > 0 ? `<line class="fill" x1="0" y1="1.5" x2="${(part * 100).toFixed(1)}%" y2="1.5" />` : ""}</svg>`;
}

interface ModelState {
  /** Under the name, as HTML: always one line, so no state changes the height. */
  line: string;
  /** The line is a problem and needs no name of the model before it. */
  bad?: boolean;
  share?: number;
  paused?: boolean;
  action: string;
  /** Downloaded and reachable, so it can be chosen. */
  usable: boolean;
}

// One line has room for a few words. The engine's own sentence stays as a title.
const DOWNLOAD_PROBLEMS: Record<string, string> = { integrity: "The file is damaged", storage: "Could not save the file" };

function modelState(view: BuiltinModelsView, model: BuiltinModelView, ui: MacModelsUi, main: boolean, about: string): ModelState {
  const { download, id, name } = model;
  const size = fileSize(model.bytes);
  const error = ui.errors.get(id);
  const busy = ui.busy.get(id);
  // One download at a time, and none while the models move.
  const taken = view.models.some((item) => item !== model && isDownloading(item)) || isMoving(view.storage?.change);
  const get = (label: string) => button("download-model", id, label, name, main && !taken && label !== "Try again", taken || Boolean(busy));
  const state = (line: string, action: string, more: Partial<ModelState> = {}): ModelState =>
    ({ line: busy ? waiting(busy) : error ? problem(error) : line, bad: Boolean(error) && !busy, action, usable: false, ...more });
  if (download.state === "unavailable") {
    // One reason for the whole folder: it stands in the row of the chosen model.
    const away = view.models.find((item) => item.selected) ?? view.models.find((item) => item.id === macModelOrder(view)[0]);
    return away?.id === id
      ? { line: problem(error ?? view.storage?.folder.message ?? "gloss cannot open the folder"), bad: true, action: changeFolder, usable: false }
      : state(`${esc(about)} \u00b7 ${size}`, button("download-model", id, "Download", name, false, true));
  }
  if (download.state === "downloading" || download.state === "checking") {
    const checking = download.state === "checking";
    return state(checking ? waiting("Checking the file\u2026")
      : ui.secondsLeft === null ? ofTotal(download.bytes, model.bytes)
        : `${ofTotalSteady(download.bytes, model.bytes)} \u00b7 ${timeLeft(ui.secondsLeft)}`,
    button("pause-model", id, "Pause", name, false, checking || Boolean(busy)), { share: checking ? 1 : download.bytes / model.bytes });
  }
  if (isInstalled(model)) {
    if (model.selected && model.stopped) {
      return { ...state(problem("Stopped working"), button("retry-mac-model", id, "Try again", name, false, Boolean(busy))), bad: !busy, usable: true };
    }
    return state(model.slowHere ? "<em>Slow on this Mac</em>" : esc(about), "", { usable: !busy });
  }
  const stored = download.bytes;
  const rest = stored > 0 ? { share: stored / model.bytes, paused: true } : {};
  if (!model.canDownload || (download.state === "error" && download.error === "not-enough-space")) {
    return state(problem(`Needs ${fileSize(model.requiredDiskBytes)} of free space`), get("Try again"), { bad: !busy, ...rest });
  }
  const failure = download.state === "error" ? DOWNLOAD_PROBLEMS[download.error] : undefined;
  if (failure) return state(problem(failure, download.message), get("Try again"), { bad: !busy, ...rest });
  if (download.state === "error") {
    return state(problem(stored > 0 ? `Stopped at ${ofTotal(stored, model.bytes)}` : "The download stopped", download.message),
      get(stored > 0 ? "Resume" : "Try again"), { bad: !busy, ...rest });
  }
  if (stored > 0) return state(`Paused at ${ofTotal(stored, model.bytes)}`, get("Resume"), rest);
  const first = model.warning ? `<em>${esc(model.warning)}</em>` : model.selected ? "Not downloaded" : esc(about);
  return state(`${first} \u00b7 ${size}`, get("Download"));
}

// The main button of the page, only while nothing better is at work.
function wantsMainButton(view: BuiltinModelsView, model: BuiltinModelView, hasOther: boolean): boolean {
  const chosen = view.models.find((item) => item.selected);
  if (view.models.some(isDownloading)) return false;
  if (chosen) return chosen.id === model.id ? !isInstalled(chosen) : Boolean(chosen.slowHere) && view.recommendedId === model.id;
  return !hasOther && view.recommendedId === model.id && !view.models.some(isInstalled);
}

const live = (id: string, html: string, on = true) => `<span class="lo-line"${on ? ` data-live="${esc(id)}"` : ""}>${html}</span>`;

function modelMenu(model: BuiltinModelView, open: boolean): string {
  const menu = open ? `<div class="menu" role="menu"><button type="button" role="menuitem" data-action="delete-model" data-model="${esc(model.id)}">Delete</button></div>` : "";
  return `<div class="menu-wrap"><button type="button" class="dots" aria-label="${esc(model.name)} options" aria-haspopup="menu" aria-expanded="${open}" ` +
    `data-action="menu" data-provider="${macMenuKey(model.id)}">\u00b7\u00b7\u00b7</button>${menu}</div>`;
}

export const macMenuKey = (id: string) => `${BUILTIN_PROVIDER}:${id}`;
export const macKey = (id: string) => `${BUILTIN_PROVIDER}|${id}`;

export interface MacCardOptions {
  order: readonly string[];
  /** The choice that has the one Tab stop of the models. */
  tabStop: string | undefined;
  menu: string | null;
  /** A model of a provider is chosen. */
  hasOther: boolean;
}

function modelRow(view: BuiltinModelsView, model: BuiltinModelView, ui: MacModelsUi, options: MacCardOptions): string {
  const state = modelState(view, model, ui, wantsMainButton(view, model, options.hasOther), model.label);
  const key = macKey(model.id);
  const radio = state.usable || model.selected;
  const tag = model.id === view.recommendedId ? RECOMMENDED : "";
  const role = radio ? ` role="radio" aria-checked="${model.selected}" tabindex="${options.tabStop === key ? "0" : "-1"}" data-action="choose" data-choice="${esc(key)}"` : "";
  const right = state.action || (isInstalled(model) && state.usable ? modelMenu(model, options.menu === macMenuKey(model.id)) : "");
  return `<div class="m lo${radio ? " mrow" : ""}${model.selected ? " sel" : ""}" data-mac-model="${esc(model.id)}"${role}>` +
    `<span class="${radio ? "radio" : "no-radio"}" aria-hidden="true"></span>` +
    `<div class="lo-text"><div class="lo-name"><span class="mname-text">${esc(model.name)}</span>${tag}</div>${live(model.id, lineOf(state))}</div>` +
    `<div class="lo-act">${right}</div></div>`;
}

const lineOf = (state: ModelState) => `<span class="note">${state.line}</span>${state.share === undefined ? "" : bar(state.share, state.paused)}`;

/** The lines that change while the engine works, by the same ids as in the
 * card, so a step forward redraws nothing else. */
export function liveMacLines(view: BuiltinModelsView, ui: MacModelsUi, setup: boolean): Map<string, string> {
  const lines = new Map(view.models.map((model) => [model.id, lineOf(setup
    ? setupState(view, model, ui) : modelState(view, model, ui, false, model.label))]));
  const change = view.storage?.change;
  if (change && isMoving(change)) {
    lines.set("move", moveLine(change));
    lines.set("storage", movingLabel(change));
  }
  return lines;
}

// ---------------------------------------------------------------- The cards

const movingLabel = (change: ModelFolderChange) => change.state === "copying"
  ? `Moving\u2026 ${Math.floor(100 * change.bytes / Math.max(1, change.totalBytes))}%` : "Moving\u2026";

// The one way to the folder. It also says that models are on their way there.
function storageLink(storage: ModelStorage | undefined): string {
  const change = storage?.change;
  const label = change && isMoving(change) ? `<span data-live="storage">${movingLabel(change)}</span>`
    : change?.state === "failed" ? "Move stopped" : "Storage\u2026";
  return `<button type="button" class="all stor${change?.state === "failed" ? " bad" : ""}" data-action="storage" aria-haspopup="dialog">${label}</button>`;
}

export function renderMacCard(view: BuiltinModelsView, ui: MacModelsUi, options: MacCardOptions): string {
  const rows = [...view.models].sort((left, right) => options.order.indexOf(left.id) - options.order.indexOf(right.id));
  return `<div class="card model-card">${modelBlock({
    id: BUILTIN_PROVIDER, name: MAC_NAME, about: `<span class="all quiet">${NO_KEY}</span>`, link: storageLink(view.storage),
    rows: rows.map((model) => modelRow(view, model, ui, options)),
  })}</div>`;
}

/** The choices of this card that can hold the Tab stop, in order. */
export function macChoices(view: BuiltinModelsView, order: readonly string[]): string[] {
  return order.filter((id) => view.models.some((model) => model.id === id &&
    (model.selected || (isInstalled(model) && model.download.state !== "unavailable")))).map(macKey);
}

/** The same models in the list of all models of Writing. */
export function macPickerModels(view: BuiltinModelsView | null | undefined): PickerModel[] {
  if (!view?.supported) return [];
  return macModelOrder(view).map((id) => view.models.find((model) => model.id === id)!).map((model) => {
    const { state } = model.download;
    const phrase = isInstalled(model) ? model.label : isDownloading(model) ? "Downloading"
      : state === "unavailable" ? "Not available" : `Download \u00b7 ${fileSize(model.bytes)}`;
    return { provider: BUILTIN_PROVIDER, providerName: MAC_NAME, model: model.id, name: model.name, recommended: model.id === view.recommendedId,
      phrase, tooltip: "", preview: false, mode: null };
  });
}

// ------------------------------------------------------------- First launch

/** The one model the first launch offers: the one already on its way or there,
 * else the one for this Mac. */
export function setupModel(view: BuiltinModelsView): BuiltinModelView | undefined {
  return view.models.find((model) => model.selected) ?? view.models.find(isDownloading) ?? view.models.find(isInstalled) ??
    view.models.find((model) => model.download.bytes > 0) ??
    view.models.find((model) => model.id === view.recommendedId) ?? view.models[0];
}

/** Whether the person has taken a model on this Mac, so the step is done. */
export function macModelTaken(view: BuiltinModelsView | null | undefined): boolean {
  return Boolean(view?.supported && view.models.some((model) => isDownloading(model) || isInstalled(model)));
}

export function macModelReady(view: BuiltinModelsView | null | undefined): boolean {
  return Boolean(view?.supported && view.models.some((model) => model.selected && isInstalled(model)));
}

function setupState(view: BuiltinModelsView, model: BuiltinModelView, ui: MacModelsUi): ModelState {
  const about = `${fileSize(model.bytes)} \u00b7 ${model.warning && !isInstalled(model) ? `<em>${esc(model.warning)}</em>` : NO_KEY}`;
  const state = modelState(view, model, ui, false, "");
  const calm = !state.bad && !ui.busy.has(model.id);
  const plain = calm && (state.usable ? !model.slowHere : model.download.state === "missing");
  return { ...state, line: state.bad ? state.line : `${esc(model.name)} \u00b7 ${plain ? about : state.line}`,
    action: state.action || (state.usable ? `<span class="ready" role="status">Ready</span>` : "") };
}

/** The same places in every state: the words, the link to the folder, the button. */
export function renderMacSetup(view: BuiltinModelsView, ui: MacModelsUi): string {
  const model = setupModel(view);
  if (!model) return "";
  const state = setupState(view, model, ui);
  return `<div class="card setup-mac"><div class="pr" data-mac-model="${esc(model.id)}">${logo(BUILTIN_PROVIDER)}<div class="lo-text"><b>${MAC_NAME}</b>` +
    `${live(model.id, lineOf(state))}</div>${storageLink(view.storage)}<div class="lo-act">${state.action}</div></div></div>`;
}

// ------------------------------------------------------------ Model storage

const place = (storage: ModelStorage) => `${storage.folder.volumeName} \u203a ${storage.folder.name}`;

function moveLine(change: ModelFolderChange): string {
  const text = change.state === "copying" ? `Moving to ${esc(change.volumeName)} \u00b7 ${ofTotal(change.bytes, change.totalBytes)}`
    : change.state === "checking" ? "Checking the copy\u2026" : "Removing the old files\u2026";
  return `<span class="note">${text}</span>${bar(change.state === "copying" ? change.bytes / Math.max(1, change.totalBytes) : 1)}`;
}

function storageRow(name: string, note: string, right: string, title = ""): string {
  return `<div class="pr st"><div class="lo-text"><b${title ? ` title="${esc(title)}"` : ""}>${esc(name)}</b>${note}</div><div class="pa">${right}</div></div>`;
}

function folderRow(storage: ModelStorage, state: StorageWindow): string {
  const { folder, change } = storage;
  const off = state.busy ? " disabled" : "";
  const note = (html: string) => `<span class="lo-line"><span class="note">${html}</span></span>`;
  if (change && isMoving(change)) {
    return storageRow(place(storage), live("move", moveLine(change)), change.state === "finishing" ? ""
      : `<button type="button" class="btn" data-action="cancel-move"${off}>Cancel</button>`, folder.path);
  }
  if (change?.state === "failed") {
    return storageRow(place(storage), note(problem(change.message ?? "The move did not finish.")),
      `<button type="button" class="btn" data-action="cancel-move"${off}>Cancel</button><button type="button" class="btn" data-action="move-models"${off}>Try again</button>`, folder.path);
  }
  const about = folder.message ? problem(folder.message) : folder.freeBytes === null ? "" : `${fileSize(folder.freeBytes)} free`;
  return storageRow(place(storage), note(about), `<button type="button" class="btn" data-action="change-folder"${off}>Change</button>`, folder.path);
}

const windowOf = (title: string, body: string) => `<div class="scrim"><div class="pop morep storage" role="dialog" aria-modal="true" aria-labelledby="pop-title">` +
  `<div class="pophead"><h3><span id="pop-title">${title}</span></h3><button type="button" class="x" aria-label="Close" data-action="close">\u2715</button></div>${body}</div></div>`;

const question = (title: string, text: string, state: StorageWindow, action: string, label: string, data = "") => windowOf(title,
  `<p class="say">${text}</p>${state.error ? `<p class="error" role="alert">${esc(state.error)}</p>` : ""}` +
  `<div class="popfoot"><span></span><span class="popbtns"><button type="button" class="btn" data-action="close"${state.busy ? " disabled" : ""}>Cancel</button>` +
  `<button type="button" class="btn pri" data-action="${action}"${data}${state.busy ? " disabled" : ""}>${label}</button></span></div>`);

export function renderStorage(view: BuiltinModelsView, state: StorageWindow): string {
  const storage = view.storage;
  if (!storage) return "";
  const { change, folder } = storage;
  const doomed = state.confirm ? view.models.find((model) => model.id === state.confirm) : undefined;
  if (doomed) {
    return question(`Delete ${esc(doomed.name)}?`, esc(doomed.afterDelete ?? "You can download it again."), state, "confirm-delete", "Delete",
      ` data-model="${esc(doomed.id)}"`);
  }
  if (change?.state === "proposed") {
    // On the same disk its name would not say what changes.
    const to = change.volumeName === folder.volumeName ? change.name : change.volumeName;
    const many = change.models !== 1;
    return question(`Move models to ${esc(to)}?`, `${change.models} ${many ? "models" : "model"}, ${fileSize(change.totalBytes)}. ` +
      `${many ? "They keep" : "It keeps"} working while gloss moves ${many ? "them" : "it"}.`, state, "move-models", "Move");
  }
  const moving = isMoving(change);
  const kept = view.models.filter((model) => isInstalled(model) || (model.download.state !== "unavailable" && model.download.bytes > 0));
  const rows = kept.map((model) => storageRow(model.name,
    `<span class="lo-line"><span class="note">Writing \u00b7 ${isInstalled(model) ? fileSize(model.bytes) : ofTotal(model.download.bytes, model.bytes)}</span></span>`,
    `<button type="button" class="btn" data-action="delete-model" data-model="${esc(model.id)}" aria-label="Delete ${esc(model.name)}"${moving || state.busy ? " disabled" : ""}>Delete</button>`)).join("");
  return windowOf("Model storage", `<h3 class="sec">Folder</h3><div class="card">${folderRow(storage, state)}</div>` +
    `${!folder.isDefault && !change ? `<button type="button" class="all default-folder" data-action="default-folder"${state.busy ? " disabled" : ""}>Use the default folder</button>` : ""}` +
    `${state.error ? `<p class="error" role="alert">${esc(state.error)}</p>` : ""}` +
    `${rows ? `<h3 class="sec">Downloaded<span class="note">${fileSize(storage.usedBytes)}</span></h3><div class="card">${rows}</div>` : ""}`);
}
