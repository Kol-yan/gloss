// Draws the Mac card under a word with the shared card renderer. The host
// (card.ts) owns the Tauri events and window fitting; this file only maps the
// Rust view model to the card and its buttons, so tests can run it on the
// exact JSON Rust sends.
import { renderProviderPauseNotice } from "../../src/shared/suggestions/ui/card";
import { renderSuggestionCard, type SuggestionView } from "../../src/shared/suggestions/ui/suggestion-card";
import { macKind, mayAccept, type MacEntry } from "./window-model";

export type CardViewModel = {
  suggestion: SuggestionView & Partial<MacEntry>;
  token: number;
  /** While the AI provider pauses checks: when they resume (ms since epoch). */
  providerPauseUntil?: number | null;
  /** Whether the server has a task fallback configured for this pause. */
  providerPauseFallbackConfigured?: boolean | null;
  providerPauseTask?: unknown;
};

export type Send = (command: string, args?: Record<string, unknown>) => unknown;

export function renderMacCard(host: Element, view: CardViewModel, send: Send): void {
  const suggestion = { ...view.suggestion, kind: macKind(view.suggestion) };
  renderSuggestionCard(host, suggestion, {
    // The sentence is the accept button (click to accept). While the model
    // is still checking the sentence nothing is written.
    accept: (replacement?: string) => {
      if (!mayAccept(suggestion)) return;
      void send("card_accept", { token: view.token, replacement: replacement ?? null });
    },
    dismiss: () => {
      void send("card_dismiss", { token: view.token });
    },
    seeMore: () => {
      void send("card_see_more", { token: view.token });
    },
  });
  const notice = renderProviderPauseNotice(view.providerPauseUntil, (page) => {
    void send("open_settings_page", { page });
  }, view.providerPauseTask, view.providerPauseFallbackConfigured);
  if (notice) host.prepend(notice);
}
