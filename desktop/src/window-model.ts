// What the Mac suggestion window and the card read from the Rust view model
// (src-tauri/src/auto_check/runtime.rs), turned into the shared window's
// input. Pure functions: no DOM, no Tauri, so tests can run them on the
// exact JSON shape Rust sends.
import type { ProblemView } from "./status-view";
import { suggestionKind, type SuggestionKind } from "../../src/shared/suggestions/kinds";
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

export type MacCompactModel = ProblemView & {
  token: number;
  items: MacEntry[];
  rows?: MacEntry[];
  checking?: boolean;
  /** A sentence stays out of AI because it has a key or a card number. */
  heldBack?: boolean;
  /** AI has not looked at a part of the text: the window offers "Check with AI". */
  aiWaits?: boolean;
  /** Why a part of the text stays unchecked, in words for the person. */
  notChecked?: string | null;
  index: number;
  total: number;
  counts?: { checks: number; ai: number; learning: number };
  failed?: string | null;
  /** The row the person asked to see from its card: the window opens as the
   * list with this row open. Sent once, with the opening. */
  open?: string | null;
  /** Row ids of the device-local single fixes Rust still finds valid. Fix all
   * sends them back; Rust revalidates them against its own list. */
  fixAll?: string[];
};

/** The Mac counts and labels rows with the shared suggestion rules
 * (kinds.ts), the same as the extension. A row without source, category or
 * origin (older fixtures) keeps the legacy rule: a model rewrite is an AI
 * suggestion, anything else a correction. Each row has exactly one kind, so
 * the counters add up to the header count and the badge. */
export function macKind(entry: Pick<MacEntry, "source" | "category" | "origin" | "includesModelRewrite">): SuggestionKind {
  const hasShape = [entry.source, entry.category, entry.origin].some((value) => typeof value === "string");
  if (!hasShape) return entry.includesModelRewrite === true ? "ai" : "correction";
  return suggestionKind(entry);
}

/** Fix all is offered from this many device-local fixes on, as in the
 * extension (`FIX_ALL_MIN` in its panel). */
export const FIX_ALL_MIN = 2;

/** The ids Fix all sends to Rust, or none while fewer than FIX_ALL_MIN
 * remain. Duplicates and empty ids are dropped; Rust still revalidates. */
export function fixAllIds(model: Pick<MacCompactModel, "fixAll">): string[] {
  const ids = Array.isArray(model.fixAll)
    ? model.fixAll.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const unique = [...new Set(ids)];
  return unique.length >= FIX_ALL_MIN ? unique : [];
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
