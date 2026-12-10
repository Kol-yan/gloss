// The Mac suggestion window over the badge: the shared window (one
// suggestion at a time with arrows and kind counters, Show more into the
// list), fed by the Rust "compact-view" model. It owns only the selected
// row, the view and the quiet Fixed / Dismissed line; whether and when the
// window opens or closes stays with the Rust side.
import { renderProviderPauseNotice } from "../../src/shared/suggestions/ui/card";
import {
  renderSuggestionWindow,
  type WindowHandlers,
  type WindowStatus,
} from "../../src/shared/suggestions/ui/suggestion-window";
import {
  UNDO_FAILED_NOTE,
  decisionStatus,
  mayAccept,
  selectedIndex,
  toWindowItems,
  type CardResult,
  type MacCompactModel,
} from "./window-model";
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

export function createCompactWindow(env: CompactEnv): CompactWindow {
  const setTimer = env.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const clearTimer = env.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let model: MacCompactModel | null = null;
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
  let undoable = true;

  const stopTimer = () => {
    if (statusTimer !== null) clearTimer(statusTimer);
    statusTimer = null;
  };

  const clearStatus = () => {
    status = null;
    awaiting = null;
    undoable = true;
    stopTimer();
  };

  const startTimer = () => {
    stopTimer();
    statusTimer = setTimer(() => {
      statusTimer = null;
      status = null;
      awaiting = null;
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
    onUndo: () => {
      if (awaiting || !status || !undoable) return;
      const shown = status;
      sendDecision("undo", "card_undo");
      status = shown;
    },
    onIndex: (next) => {
      index = next;
      selectedId = model?.items[next]?.id ?? null;
      clearStatus();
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
    index = selectedIndex(items, selectedId, index);
    selectedId = items[index]?.id ?? null;
    renderSuggestionWindow(env.host, {
      items,
      index,
      view,
      status,
      checking: items.some((item) => item.checking === true),
      failedId: model.failed ?? undefined,
    }, undoable ? handlers : { ...handlers, onUndo: undefined });
    const notice = renderProviderPauseNotice(model.providerPauseUntil, (page) => {
      void env.send("open_settings_page", { page });
    }, model.providerPauseTask, model.providerPauseFallbackConfigured);
    if (notice) env.host.prepend(notice);
    env.fit();
  }

  return {
    show(next) {
      if (!next || !Array.isArray(next.items)) return;
      model = next;
      draw();
    },
    result(result) {
      const was = awaiting;
      if (!was || result.kind !== was) return;
      awaiting = null;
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
