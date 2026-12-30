// The suggestion window opened from the field badge, the same in the browser
// extension and the Mac app. No title bar and no tabs: one suggestion at a
// time in text order with arrows, and under it a row of kind counters with
// numbers only (corrections, AI, words to learn). Show more expands the same
// window into the list with the selected suggestion open. After Accept or
// Dismiss one quiet line offers Undo. Hosts only place the window and keep
// the selected index; every rule of what is drawn lives here.

import {
  firstIndexOfKind,
  itemKind,
  kindCounterLabel,
  kindCounters,
  showKindCounters,
  type SuggestionKind,
} from "../kinds";
import { brandLogo, uiIcon, type IconName } from "./icons";
import {
  actionButton,
  appendChange,
  el,
  fixedText,
  offersChange,
  renderSuggestionBody,
  suggestionActionLabel,
  suggestionChange,
  suggestionSubject,
  viewKind,
  type SuggestionView,
} from "./suggestion-card";
import { rowChange } from "../sentence-change";
import { kindOf } from "./card";
import { focusedRow, listOf, nameRow, rememberPlace, returnToPlace, revealOpenRow } from "./keep-place";
import { HELD_BACK_MESSAGE } from "../../writing/secrets";
import { renderStatusLine as renderProblemLine, statusLineFor } from "./status-line";

export type WindowItem = SuggestionView & { id: string };

export type WindowStatus = {
  kind: "fixed" | "dismissed";
  count?: number;
  /** Quiet text after the line, for hosts without an Undo button of their own. */
  note?: string;
};

export type WindowModel = {
  items: WindowItem[];
  index: number;
  /** "one": one suggestion with arrows; "list": the expanded list. */
  view?: "one" | "list";
  /** The line after the last Accept or Dismiss, with Undo. */
  status?: WindowStatus | null;
  /** Something is still being checked: the window says so, and an empty one
   * does not claim that all is good. */
  checking?: boolean;
  /** The text was not fully checked: one sentence that says why. The empty
   * window shows it and never claims that all is good. */
  notChecked?: string;
  /** A sentence stayed out of AI because it has a key or a card number. One
   * quiet line says so, unless a problem already explains the window. */
  heldBack?: boolean;
  /** A large text that was not typed waits: the window offers "Check with AI". */
  aiWaits?: boolean;
  /** Replaces the note under "All good". */
  emptyText?: string;
  /** The host has list-only sections (statuses, sentences to check, words,
   * dismissed suggestions): Show more stays reachable for them. */
  hasExtras?: boolean;
  /** The selected suggestion could not be written into the field. */
  failedId?: string;
};

export type WindowHandlers = {
  onAccept?: (id: string, replacement?: string) => void;
  onDismiss?: (id: string) => void;
  onUndo?: () => void;
  /** The person asks for AI on a text that waits. */
  onCheckAi?: () => void;
  /** The selected index changed (arrows, counters, list rows). Without this
   * handler the window re-renders itself. */
  onIndex?: (index: number) => void;
  /** Show more / Show less. Without it the window toggles itself. */
  onToggleView?: (view: "one" | "list") => void;
  onClose?: () => void;
  onSettings?: () => void;
  settingsLabel?: string;
  closeLabel?: string;
  onAddToDictionary?: (id: string) => void;
  onOpenWords?: (id: string) => void;
  onListen?: (id: string, button: Element) => void;
  listenAvailable?: (item: WindowItem) => boolean;
  /** The host draws the current item's preview (e.g. the sentence highlight). */
  onPreview?: (id: string | null) => void;
  /** List view only: the host appends its own sections under the list. */
  renderExtras?: (host: Element) => void;
  onCopyFix?: (id: string) => void;
};

const KIND_ICONS: Record<SuggestionKind, IconName> = { correction: "shield", ai: "sparkle", learning: "book" };

function setClass(root: Element, view: "one" | "list"): void {
  const kept = (root.getAttribute("class") ?? "").split(/\s+/u)
    .filter((name) => name && name !== "gs-window" && name !== "is-list" && name !== "is-one");
  root.setAttribute("class", [...kept, "gs-window", view === "list" ? "is-list" : "is-one"].join(" "));
}

function iconButton(className: string, icon: IconName, label: string, onClick: () => void, focus: string): Element {
  const button = actionButton(className, "", onClick, { "aria-label": label, title: label, "data-focus": focus });
  button.append(uiIcon(icon, "gs-ic"));
  return button;
}

function header(handlers: WindowHandlers): Element {
  const head = el("div", "gs-head");
  head.append(brandLogo("gs-logo"));
  const buttons = el("div", "gs-headbtns");
  if (typeof handlers.onSettings === "function") {
    buttons.append(iconButton("gs-iconbtn", "gear", handlers.settingsLabel ?? "Open settings", () => handlers.onSettings?.(), "settings"));
  }
  if (typeof handlers.onClose === "function") {
    buttons.append(iconButton("gs-iconbtn", "close", handlers.closeLabel ?? "Close suggestions", () => handlers.onClose?.(), "close"));
  }
  head.append(buttons);
  return head;
}

/** "Fixed · Undo" or "Dismissed · Undo" after the last decision. */
export function renderStatusLine(status: WindowStatus, onUndo?: () => void): Element {
  const line = el("p", "gs-status");
  line.setAttribute("role", "status");
  const fixed = status.kind === "fixed";
  line.append(uiIcon(fixed ? "check" : "eyeOff", fixed ? "gs-ic gs-done" : "gs-ic"));
  const count = Number(status.count ?? 1);
  line.append(el("span", "", fixed ? (count > 1 ? `Fixed ${count}` : "Fixed") : (count > 1 ? `Dismissed ${count}` : "Dismissed")));
  if (status.note) line.append(el("span", "gs-status-note", `\u00b7 ${status.note}`));
  if (typeof onUndo === "function") {
    line.append(actionButton("gs-link", "Undo", () => onUndo(), {
      "data-focus": "undo", "aria-label": fixed ? "Undo the fix" : "Undo dismiss",
    }));
  }
  return line;
}

export function renderFixAllSection(count: number, onFixAll: () => void, disabled = false): Element {
  const section = el("section", "gs-section");
  const row = el("div", "gs-section-row");
  const button = actionButton("gs-link", `Fix all ${count}`, onFixAll, {
    "data-focus": "fixall", "aria-label": `Fix all ${count} device-local suggestions`,
  });
  if (disabled) button.setAttribute("disabled", "");
  row.append(el("span", "gs-section-text", "Simple fixes found on this device"), button);
  section.append(row);
  return section;
}

function itemActions(item: WindowItem, handlers: WindowHandlers) {
  return {
    accept: (replacement?: string) => handlers.onAccept?.(item.id, replacement),
    ...(typeof handlers.onListen === "function" ? {
      listen: (button: Element) => handlers.onListen?.(item.id, button),
      listenAvailable: handlers.listenAvailable?.(item) ?? true,
    } : {}),
  };
}

/** Accept and Dismiss for one item; a word to learn says Not now. One the
 * person already wrote offers Open in My words, as there is nothing to accept.
 * While the model answer is on its way Accept is natively disabled. */
function decisionButtons(item: WindowItem, handlers: WindowHandlers, position: string): Element[] {
  const learning = viewKind(item) === "learning";
  const buttons: Element[] = [];
  if (learning && !offersChange(item)) {
    if (typeof handlers.onOpenWords === "function") {
      // The short label keeps the pill on one line; the full name is announced.
      buttons.push(actionButton("gs-accept", "My words", () => handlers.onOpenWords?.(item.id), {
        "data-focus": "words", "aria-label": "Open in My words",
      }));
    }
    buttons.push(actionButton("gs-dismiss", "Not now", () => handlers.onDismiss?.(item.id), {
      "data-focus": "dismiss", "aria-label": `Not now, suggestion ${position}`,
    }));
    return buttons;
  }
  const checking = item.checking === true;
  const accept = el("button", "gs-accept", "Accept");
  accept.setAttribute("type", "button");
  accept.setAttribute("data-focus", "accept");
  accept.setAttribute("aria-label", checking ? `Accept suggestion ${position}, checking` : `Accept suggestion ${position}`);
  (accept as HTMLButtonElement).disabled = checking;
  if (checking) accept.setAttribute("aria-disabled", "true");
  else {
    accept.addEventListener("mousedown", (event: Event) => event.preventDefault());
    accept.addEventListener("click", () => handlers.onAccept?.(item.id));
  }
  buttons.push(accept);
  buttons.push(actionButton("gs-dismiss", learning ? "Not now" : "Dismiss", () => handlers.onDismiss?.(item.id), {
    "data-focus": "dismiss", "aria-label": learning ? `Not now, suggestion ${position}` : `Dismiss suggestion ${position}`,
  }));
  return buttons;
}

/** "Add to dictionary" on a line of its own: beside Accept, Dismiss and the
 * arrows it does not fit the width of the window. */
function dictionaryLink(item: WindowItem, handlers: WindowHandlers): Element[] {
  if (kindOf(item) !== "spelling" || typeof handlers.onAddToDictionary !== "function") return [];
  const row = el("div", "gs-links");
  row.append(actionButton("gs-link", "Add to dictionary", () => handlers.onAddToDictionary?.(item.id), {
    "data-focus": "add", "aria-label": `Add ${item.original ?? ""} to dictionary`,
  }));
  return [row];
}

/** The refused write of the shown suggestion, as the shared status line at the
 * bottom of the window. */
function appendRefusedWrite(root: Element, item: WindowItem | undefined, model: WindowModel, handlers: WindowHandlers): void {
  if (!item || model.failedId === undefined || item.id !== model.failedId) return;
  const problem = statusLineFor({ kind: "text_not_changed", canCopy: typeof handlers.onCopyFix === "function" });
  if (!problem) return;
  const line = renderProblemLine(problem, {
    onAction: () => {
      handlers.onCopyFix?.(item.id);
      if (!copy) return;
      copy.textContent = "Copied";
      copy.disabled = true;
    },
  });
  line.setAttribute("class", `${line.getAttribute("class")} is-last-click`);
  const copy = [...line.children].find((child) => child.getAttribute("class") === "st-action") as HTMLButtonElement | undefined;
  copy?.setAttribute("data-focus", "copy");
  copy?.setAttribute("aria-label", "Copy the corrected sentence");
  root.append(line);
}

/** AI still works on the text while the window shows what this device found.
 * A row that waits itself says so in its own place. */
function checkingLine(model: WindowModel, item: WindowItem | undefined): Element[] {
  if (!model.checking || item?.checking === true) return [];
  const line = el("p", "gs-status gs-checking-more");
  line.setAttribute("role", "status");
  line.append(uiIcon("ring", "gs-ic gs-spin"), el("span", "", "Checking\u2026"));
  return [line];
}

function heldBackLine(model: WindowModel): Element[] {
  return model.heldBack && !model.notChecked ? [el("p", "gs-status gs-held", HELD_BACK_MESSAGE)] : [];
}

/** A problem comes first: with one the button would only repeat it. */
function checkAiButton(model: WindowModel, handlers: WindowHandlers, look: "gs-pill" | "gs-link" = "gs-link"): Element[] {
  if (!model.aiWaits || model.notChecked || typeof handlers.onCheckAi !== "function") return [];
  const button = actionButton(look, "Check with AI", () => handlers.onCheckAi?.(), { "data-focus": "check-waiting" });
  if (look === "gs-pill") return [button];
  // Beside a suggestion it stays quiet: Accept is the main action there.
  const row = el("div", "gs-links");
  row.append(button);
  return [row];
}

/** The counter row: one button per present kind, the current kind marked,
 * a click jumps to the first suggestion of that kind. */
export function renderKindCounters(items: readonly WindowItem[], index: number, onJump: (index: number) => void): Element | null {
  const counters = kindCounters(items);
  if (!showKindCounters(counters)) return null;
  const current = itemKind(items[index]);
  const row = el("div", "gs-kinds");
  row.setAttribute("role", "group");
  row.setAttribute("aria-label", "Suggestion kinds");
  for (const { kind, count } of counters) {
    const label = kindCounterLabel(kind, count);
    const on = kind === current;
    const button = actionButton(on ? "gs-kind is-current" : "gs-kind", "", () => onJump(firstIndexOfKind(items, kind)), {
      title: label, "aria-label": label, "data-focus": `kind:${kind}`, "data-kind": kind,
    });
    if (on) button.setAttribute("aria-current", "true");
    button.append(uiIcon(KIND_ICONS[kind], `gs-ic gs-kind-${kind}`), el("span", "", String(count)));
    row.append(button);
  }
  return row;
}

function emptyState(model: WindowModel, handlers: WindowHandlers, toggle: () => void): Element {
  const checkAi = checkAiButton(model, handlers, "gs-pill");
  const box = el("div", "gs-empty");
  box.setAttribute("role", "status");
  if (model.checking) {
    box.append(uiIcon("ring", "gs-ic gs-spin"), el("p", "gs-empty-note", "Checking your text…"));
  } else if (model.notChecked || model.heldBack) {
    box.append(uiIcon("info", "gs-ic gs-notchecked-ic"), el("p", "gs-empty-note", model.notChecked || HELD_BACK_MESSAGE), ...checkAi);
  } else if (checkAi.length > 0) {
    box.append(uiIcon("sparkle", "gs-ic gs-notchecked-ic"), ...checkAi);
  } else {
    box.append(uiIcon("checkCircle", "gs-ic gs-allgood-ic"), el("p", "gs-allgood", "All good"));
    box.append(el("p", "gs-empty-note", model.emptyText || "No suggestions in this text."));
  }
  if (model.hasExtras) box.append(actionButton("gs-link", "Show more", toggle, { "data-focus": "more" }));
  return box;
}

/** What a closed row says aloud: the change, or the words it is about. */
function rowText(item: WindowItem): string {
  const fixed = typeof item.replacement === "string" || typeof item.sentenceCorrected === "string";
  return fixed && offersChange(item) ? fixedText(item) : suggestionSubject(item);
}

function listRow(item: WindowItem, position: string, onSelect: () => void): Element {
  const kind = viewKind(item);
  const row = actionButton("gs-row", "", onSelect, {
    "data-focus": `row:${item.id}`, "data-id": item.id, "aria-expanded": "false",
    "aria-label": `Review suggestion ${position}: ${suggestionActionLabel(item)}. ${rowText(item)}`,
  });
  const body = el("span", "gs-row-body");
  body.append(el("span", "gs-row-label", suggestionActionLabel(item)));
  const line = el("span", "gs-row-text");
  appendChange(line, rowChange(suggestionChange(item)));
  body.append(line);
  row.append(uiIcon(KIND_ICONS[kind], `gs-ic gs-kind-${kind}`), body);
  return row;
}

/** Puts the new window on screen. An open list keeps its own scrolling box: a
 * new one would end the scrolling under the person's fingers. */
function show(root: Element, nodes: Element[]): void {
  const was = listOf(root);
  const at = nodes.findIndex((node) => node.getAttribute("class") === "gs-list");
  if (!was || at < 0) {
    root.replaceChildren(...nodes);
    return;
  }
  was.replaceChildren(...nodes[at].children);
  for (const child of [...root.children]) if (child !== was) root.removeChild(child);
  for (const node of nodes.slice(0, at)) root.insertBefore(node, was);
  root.append(...nodes.slice(at + 1));
}

/** Renders the window into `root`. */
export function renderSuggestionWindow(root: Element, model: WindowModel, handlers: WindowHandlers = {}): void {
  const items = Array.isArray(model.items) ? model.items : [];
  const view = model.view === "list" && (items.length > 0 || model.hasExtras) ? "list" : "one";
  const index = items.length ? Math.max(0, Math.min(Number(model.index) || 0, items.length - 1)) : 0;
  const rerender = (next: Partial<WindowModel>) => renderSuggestionWindow(root, { ...model, ...next }, handlers);
  const select = (next: number) => {
    if (typeof handlers.onIndex === "function") handlers.onIndex(next);
    else rerender({ index: next });
  };
  const toggle = () => {
    const next = view === "list" ? "one" : "list";
    if (typeof handlers.onToggleView === "function") handlers.onToggleView(next);
    else rerender({ view: next });
  };
  const place = rememberPlace(root);
  const wasList = listOf(root) !== null;
  const focused = focusedRow(root);
  const page = document.createElement("div");
  page.append(header(handlers));
  const finish = (shown: string | null) => {
    show(root, [...page.children]);
    setClass(root, view);
    if (view === "list" && !wasList) revealOpenRow(root);
    else returnToPlace(root, place, shown, focused);
    handlers.onPreview?.(shown);
  };
  if (!items.length && view === "one") {
    if (model.status) page.append(renderStatusLine(model.status, handlers.onUndo));
    page.append(emptyState(model, handlers, toggle));
    finish(null);
    return;
  }
  const title = el("div", "gs-titlerow");
  title.append(el("span", "gs-title", "Review suggestions"));
  if (items.length) {
    // Every row of the list. The badge at the field counts mistakes only.
    const count = el("span", "gs-count", String(items.length));
    count.setAttribute("aria-label", `${items.length} ${items.length === 1 ? "suggestion" : "suggestions"}`);
    title.append(count);
  }
  if (view === "list" || items.length > 1 || model.hasExtras) {
    const more = actionButton("gs-more", view === "list" ? "Show less" : "Show more", toggle, {
      "data-focus": "more", "aria-expanded": String(view === "list"),
    });
    more.append(uiIcon("chevronUpDown", "gs-ic"));
    title.append(more);
  }
  page.append(title);
  if (model.status) page.append(renderStatusLine(model.status, handlers.onUndo));
  if (view === "list") {
    const list = el("div", "gs-list");
    list.setAttribute("role", "list");
    list.setAttribute("aria-label", "Suggestions");
    items.forEach((item, at) => {
      const position = `${at + 1} of ${items.length}`;
      const says = [item.sentenceOriginal, item.original, item.replacement].join("\n");
      if (at === index) {
        const open = el("div", "gs-item");
        open.setAttribute("role", "listitem");
        open.setAttribute("data-id", item.id);
        open.append(...renderSuggestionBody(item, itemActions(item, handlers)));
        const actions = el("div", "gs-actions");
        actions.append(...decisionButtons(item, handlers, position));
        open.append(actions, ...dictionaryLink(item, handlers));
        nameRow(open, says);
        list.append(open);
      } else {
        const holder = el("div", "gs-rowholder");
        holder.setAttribute("role", "listitem");
        holder.append(listRow(item, position, () => select(at)));
        nameRow(holder, says);
        list.append(holder);
      }
    });
    if (items.length) page.append(list);
    page.append(...checkingLine(model, items[index]), ...heldBackLine(model), ...checkAiButton(model, handlers));
    if (typeof handlers.renderExtras === "function") handlers.renderExtras(page);
    appendRefusedWrite(page, items[index], model, handlers);
    finish(items[index]?.id ?? null);
    return;
  }
  const item = items[index];
  const position = `${index + 1} of ${items.length}`;
  const slot = el("div", "gs-item");
  slot.setAttribute("data-id", item.id);
  slot.setAttribute("aria-label", `Suggestion ${position}`);
  slot.append(...renderSuggestionBody(item, itemActions(item, handlers)));
  page.append(slot);
  const actions = el("div", "gs-actions");
  actions.append(...decisionButtons(item, handlers, position));
  if (items.length > 1) {
    // Accept and Dismiss stay small at the left; the arrows sit apart at the right.
    const arrows = el("div", "gs-arrows");
    arrows.append(
      iconButton("gs-arrow", "chevronLeft", "Previous suggestion",
        () => select((index + items.length - 1) % items.length), "prev"),
      iconButton("gs-arrow", "chevronRight", "Next suggestion",
        () => select((index + 1) % items.length), "next"),
    );
    actions.append(arrows);
  }
  page.append(actions, ...dictionaryLink(item, handlers));
  const counters = renderKindCounters(items, index, select);
  if (counters) page.append(counters);
  page.append(...checkingLine(model, item), ...heldBackLine(model), ...checkAiButton(model, handlers));
  appendRefusedWrite(page, item, model, handlers);
  finish(item.id);
}

