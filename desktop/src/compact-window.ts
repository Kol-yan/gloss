// The Mac suggestion window over the badge: the shared window (one
// suggestion at a time with arrows and kind counters, Show more into the
// list), fed by the Rust "compact-view" model. It owns only the selected
// row, the view and the quiet Fixed / Dismissed line; whether and when the
// window opens or closes stays with the Rust side.
import { windowStatus } from "./status-view";
import { appendWindowStatus, appendWriteRefusal } from "./window-status";
import {
  renderFixAllSection,
  renderSuggestionWindow,
  type WindowHandlers,
  type WindowStatus,
} from "../../src/shared/suggestions/ui/suggestion-window";
import {
  UNDO_FAILED_NOTE,
  decisionStatus,
  fixAllIds,
  mayAccept,
  offersCopyFix,
  selectedIndex,
  toWindowItems,
  type CardResult,
  type MacCompactModel,
} from "./window-model";
import { addWord } from "./add-word";
import { firstIndexOfKind } from "../../src/shared/suggestions/kinds";
import type { Send } from "./card-view";

/** How long the Fixed / Dismissed line stays when nothing else happens. */
export const STATUS_MS = 10_000;

export type CompactEnv = {
  host: Element;
  send: Send;
  /** Called after every draw: the host measures and fits the window. */
  fit: () => void;
  onClose: () => void;
  onSettings: () => void;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export type CompactWindow = {
  show(model: MacCompactModel): void;
  /** Rust's answer to the last Accept, Dismiss or Undo. */
  result(result: CardResult): void;
  hide(): void;
  isOpen(): boolean;
};

/** The window moves by its header; the buttons in it keep their clicks. */
function markDragRegion(host: Element): void {
  const head = [...host.children].find((child) => child.getAttribute("class")?.split(" ").includes("gs-head"));
  head?.setAttribute("data-tauri-drag-region", "deep");
}

/** The control under the keyboard, or null while focus is elsewhere. */
function focusedControl(host: Element): string | null {
  const active = host.ownerDocument?.activeElement;
  return active && active !== host && host.contains(active) ? active.getAttribute("data-focus") ?? "" : null;
}

// A redraw replaces every control. Keep the keyboard on the same one, or on the
// first action of the suggestion that took its place.
function refocus(host: Element, name: string): void {
  const controls = [...host.querySelectorAll<HTMLButtonElement>("button")].filter((item) => !item.disabled);
  const find = (wanted: string) => controls.find((item) => item.getAttribute("data-focus") === wanted);
  ((name && find(name)) || find("accept") || find("undo") || find("close") || controls[0])?.focus({ preventScroll: true });
}

export function createCompactWindow(env: CompactEnv): CompactWindow {
  const setTimer = env.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const clearTimer = env.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let model: MacCompactModel | null = null;
  let shownModel = "";
  let view: "one" | "list" = "one";
  let selectedId: string | null = null;
  let index = 0;
  let status: WindowStatus | null = null;
  let statusTimer: unknown = null;
  let previewed: string | null = null;
  // A decision is on its way to Rust and nothing is shown as done until
  // Rust says so (`card-result`). Its token (a fix index) may point at
  // another sentence once the list shrinks, so no second decision is sent
  // until the answer arrives (or the guard times out).
  let awaiting: CardResult["kind"] | null = null;
  let bulkCount: number | undefined;
  let undoable = true;

  const stopTimer = () => {
    if (statusTimer !== null) clearTimer(statusTimer);
    statusTimer = null;
  };

  const clearStatus = () => {
    status = null;
    awaiting = null;
    bulkCount = undefined;
    undoable = true;
    stopTimer();
  };

  const startTimer = () => {
    stopTimer();
    statusTimer = setTimer(() => {
      statusTimer = null;
      status = null;
      awaiting = null;
      bulkCount = undefined;
      undoable = true;
      if (model) draw();
    }, STATUS_MS);
  };

  const sendDecision = (kind: CardResult["kind"], command: string, args?: Record<string, unknown>) => {
    clearStatus();
    awaiting = kind;
    startTimer();
    void env.send(command, args);
  };

  const find = (id: string) => model?.items.find((item) => item.id === id);

  const fixAll = (ids: string[]) => {
    if (awaiting || !model) return;
    const fieldToken = model.token;
    clearStatus();
    awaiting = "accept";
    bulkCount = ids.length;
    startTimer();
    draw();
    void Promise.resolve(env.send("card_fix_all", { fieldToken, ids })).catch(() => {
      if (model?.token === fieldToken && bulkCount !== undefined) {
        clearStatus();
        draw();
      }
    });
  };

  // The list's extra section, as in the extension: one quiet line with Fix all.
  function appendFixAll(target: Element): void {
    const ids = model ? fixAllIds(model) : [];
    if (!ids.length) return;
    target.append(renderFixAllSection(ids.length, () => fixAll(ids), awaiting !== null));
  }

  const handlers: WindowHandlers = {
    onAccept: (id, replacement) => {
      const found = find(id);
      // Nothing unconfirmed is written while the model is still checking.
      if (awaiting || !found || !mayAccept(found)) return;
      sendDecision("accept", "card_accept", { token: found.token, replacement: replacement ?? null });
    },
    onDismiss: (id) => {
      const found = find(id);
      if (awaiting || !found) return;
      sendDecision("dismiss", "card_dismiss", { token: found.token });
    },
    onAddToDictionary: (id) => {
      const found = find(id);
      if (found) void addWord(env.host, found.original ?? "", env.send, env.fit);
    },
    onUndo: () => {
      if (awaiting || !status || !undoable) return;
      const shown = status;
      sendDecision("undo", "card_undo");
      status = shown;
    },
    onCheckAi: () => void env.send("status_retry", { release: true }),
    onIndex: (next) => {
      index = next;
      selectedId = model?.items[next]?.id ?? null;
      if (!awaiting) clearStatus();
      draw();
    },
    onToggleView: (next) => {
      view = next;
      draw();
    },
    onClose: env.onClose,
    onSettings: env.onSettings,
    onCopyFix: (id) => {
      const found = find(id);
      if (found) void env.send("card_copy_fix", { token: found.token });
    },
    renderExtras: appendFixAll,
    // The highlight in the other app follows the shown sentence.
    onPreview: (id) => {
      const found = id ? find(id) : null;
      if (!found || id === previewed) return;
      previewed = id;
      void env.send("compact_preview", { token: found.token });
    },
  };

  function draw(): void {
    if (!model) return;
    const items = toWindowItems(model.items);
    if (selectedId === null) index = Math.max(0, firstIndexOfKind(items, "correction"));
    index = selectedIndex(items, selectedId, index);
    selectedId = items[index]?.id ?? null;
    const focused = focusedControl(env.host);
    renderSuggestionWindow(env.host, {
      items,
      index,
      view,
      status,
      checking: model.checking || items.some((item) => item.checking === true),
      // Copy fix only where the app refused a verified write; every other
      // refusal keeps its own truthful line below and offers no copy.
      failedId: offersCopyFix(model) ? model.failed ?? undefined : undefined,
      notChecked: windowStatus(model)?.reason ?? model.notChecked ?? undefined,
      heldBack: model.heldBack === true,
      aiWaits: model.aiWaits === true,
    }, undoable ? handlers : { ...handlers, onUndo: undefined });
    appendWriteRefusal(env.host, model);
    appendWindowStatus(env.host, model, env.send);
    markDragRegion(env.host);
    // A row of the list has its keyboard back already.
    if (focused !== null && focusedControl(env.host) === null) refocus(env.host, focused);
    env.fit();
  }

  return {
    show(sent) {
      if (!sent || !Array.isArray(sent.items)) return;
      const { open, ...next } = sent;
      const same = JSON.stringify(next);
      // Rust sends the window again for every look at the field. The same
      // content leaves the page alone and only fits the window to it.
      if (model && same === shownModel && !open) return env.fit();
      if (model && model.token !== next.token) clearStatus();
      if (open) {
        view = "list";
        selectedId = open;
        // The card took its highlight away with it.
        previewed = null;
        // Drawn anew, the list starts from the asked row.
        env.host.replaceChildren();
      }
      model = next;
      shownModel = same;
      draw();
    },
    result(result) {
      const was = awaiting;
      if (!was || result.kind !== was) return;
      awaiting = null;
      const count = bulkCount;
      bulkCount = undefined;
      if (was === "undo") {
        if (result.ok) {
          clearStatus();
        } else {
          // Nothing was taken back: say so and offer nothing more.
          undoable = false;
          status = { kind: status?.kind ?? "fixed", note: UNDO_FAILED_NOTE };
          startTimer();
        }
      } else if (result.ok) {
        status = decisionStatus(was === "accept" ? "fixed" : "dismissed");
        if (count !== undefined) status.count = count;
        startTimer();
      } else {
        // The text was not changed / nothing was hidden: no Fixed, no Undo.
        stopTimer();
      }
      if (model) draw();
    },
    hide() {
      model = null;
      view = "one";
      selectedId = null;
      index = 0;
      previewed = null;
      clearStatus();
      env.host.replaceChildren();
      env.host.removeAttribute("class");
    },
    isOpen: () => model !== null,
  };
}
