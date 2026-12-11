// What the Mac suggestion window and the card read from the Rust view model
// (src-tauri/src/auto_check/runtime.rs), turned into the shared window's
// input. Pure functions: no DOM, no Tauri, so tests can run them on the
// exact JSON shape Rust sends.
import type { SuggestionKind } from "../../src/shared/suggestions/kinds";
import type { SuggestionView } from "../../src/shared/suggestions/ui/suggestion-card";
import type { WindowItem, WindowStatus } from "../../src/shared/suggestions/ui/suggestion-window";

/** One sentence suggestion as Rust sends it. `token` is the group's first
 * fix index; the card intents (accept, dismiss, preview) use it. */
export type MacEntry = SuggestionView & {
  id: string;
  token: number;
  tab?: string;
  includesModelRewrite?: boolean;
};

export type MacCompactModel = {
  token: number;
  items: MacEntry[];
  rows?: MacEntry[];
  index: number;
  total: number;
  counts?: { checks: number; ai: number; learning: number };
  failed?: string | null;
  /** While the AI provider pauses checks: when they resume (ms since epoch). */
  providerPauseUntil?: number | null;
  providerPauseFallbackConfigured?: boolean | null;
  providerPauseTask?: unknown;
};

/** The Mac has no saved-word source yet, so only corrections and AI
 * suggestions occur. A sentence with a model rewrite (style or a more
 * natural phrase) is an AI suggestion, like in the browser extension; every
 * other sentence, on-device or a model fix of a mistake, is a correction.
 * Each row has exactly one kind, so the counters add up to the header count
 * and the badge. */
export function macKind(entry: Pick<MacEntry, "includesModelRewrite">): SuggestionKind {
  return entry.includesModelRewrite === true ? "ai" : "correction";
}

export function toWindowItems(entries: readonly MacEntry[] | null | undefined): WindowItem[] {
  return (Array.isArray(entries) ? entries : []).map((entry) => ({ ...entry, kind: macKind(entry) }));
}

/** Nothing unconfirmed is written while the model is still checking the
 * sentence: the shared renderer disables Accept for a checking row, and this
 * is the same rule for any other path that reaches the Rust command. */
export function mayAccept(entry: Pick<MacEntry, "checking"> | null | undefined): boolean {
  return Boolean(entry) && entry?.checking !== true;
}

/** What Rust reports (`card-result`) after a decision reached it: whether
 * the text was really changed / the sentence really hidden / the decision
 * really taken back. */
export type CardResult = { kind: "accept" | "dismiss" | "undo"; ok: boolean };

/** The quiet line after a confirmed decision; the shared window adds the
 * Undo link, which runs the app's own verified write (never Command-Z). */
export function decisionStatus(kind: WindowStatus["kind"]): WindowStatus {
  return { kind };
}

/** The line that tells Undo did not happen; no Undo link on it. */
export const UNDO_FAILED_NOTE = "Couldn't undo — the text changed";

/** The selected row stays selected at its new position after a model update;
 * a removed row falls back to the nearest kept index. */
export function selectedIndex(items: readonly { id: string }[], selectedId: string | null, fallback: number): number {
  if (!items.length) return 0;
  const at = selectedId === null ? -1 : items.findIndex((item) => item.id === selectedId);
  return at >= 0 ? at : Math.max(0, Math.min(Math.trunc(fallback) || 0, items.length - 1));
}
