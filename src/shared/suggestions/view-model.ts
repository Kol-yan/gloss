// One suggestion interface for the browser extension and the Mac app.
// The view model owns the numbers and names behind the field badge and the
// compact window: how many suggestions are open, what the badge announces,
// and which suggestion of the list is on screen. Hosts (the extension
// content scripts, the Mac badge and compact windows) only place the
// rendered views; they never recompute these values.

import { openCounts, type OpenCounts } from "./kinds";

export type SuggestionCounts = {
  checks?: number;
  ai?: number;
  learning?: number;
};

export type SuggestionListModel = {
  compactItems?: unknown[];
  counts?: SuggestionCounts;
  scanning?: boolean;
};

/** What the field badge counts, from the rows of the window: the badge and the
 * window can not disagree. */
export function openSuggestionCounts(model: SuggestionListModel | null | undefined): OpenCounts {
  return openCounts(model?.compactItems as Parameters<typeof openCounts>[0]);
}

/** A lasting problem in words: the status line's text and its reason. */
export type BadgeProblem = { text: string; reason: string };

/** Accessible name of the field badge. The wording is shared so the Mac
 * badge announces the same text as the extension widget. */
export function badgeAccessibleName({ mistakes, hints }: OpenCounts, problem: BadgeProblem | null = null): string {
  const open = [
    mistakes > 0 ? `${mistakes} ${mistakes === 1 ? "correction" : "corrections"}` : "",
    hints > 0 ? `${hints} ${hints === 1 ? "suggestion" : "suggestions"}` : "",
  ].filter(Boolean).join(" and ");
  const name = open ? `Open gloss writing suggestions, ${open}` : "Open gloss writing suggestions";
  return problem ? `${name}. ${problem.text}. ${problem.reason}` : name;
}

/** The hover text of the badge: while something is wrong it says what, so a
 * calm badge is not read as "no mistakes". */
export function badgeTitle(problem: BadgeProblem | null = null): string {
  return problem ? `${problem.text}. ${problem.reason}` : "Open gloss writing suggestions";
}

/** One-based position of the shown suggestion inside the compact list. */
export function compactPosition(index: number, total: number): { index: number; total: number } {
  return { index: index + 1, total };
}

export type SuggestionLike = {
  id: string;
  tab?: string;
  origin?: string;
  source?: string;
  category?: string;
  sentenceParts?: unknown;
  sentenceGroup?: unknown;
  [key: string]: unknown;
};

export type CompactItemLike = {
  id: string;
  tab?: string;
  suggestion: SuggestionLike;
  [key: string]: unknown;
};

/** Finds one compact item by id. Hosts use it to map an applied or dismissed
 * suggestion back to the row the compact window shows. */
export function suggestionById<T extends { id: string }>(items: readonly T[] | null | undefined, id: string): T | null {
  if (!Array.isArray(items)) return null;
  return items.find((item) => item.id === id) ?? null;
}

/** One applied or dismissed suggestion, as the Mac card, the compact
 * window and the extension report it to their hosts. Hosts map the id
 * back to a row with `suggestionById`, then send this event to the
 * platform side (Tauri command on the Mac, controller call in the
 * extension), which writes the fix or forgets the suggestion. */
export type SuggestionDecision = "applied" | "dismissed";

export type SuggestionDecisionEvent = {
  id: string;
  decision: SuggestionDecision;
};

/** Builds the accept/dismiss event for one compact item. Hosts use it so
 * every surface reports the same decision shape; null when the id is not
 * on screen, so a stale click is dropped instead of misapplied. */
export function decisionForItem<T extends { id: string }>(
  items: readonly T[] | null | undefined,
  id: string,
  decision: SuggestionDecision,
): SuggestionDecisionEvent | null {
  const found = suggestionById(items, id);
  if (!found) return null;
  return { id: found.id, decision };
}

/** Next compact index with wrap-around, copying the extension behaviour:
 * previous from the first row lands on the last one, next from the last
 * row lands on the first one. Out-of-range indexes are clamped first. */
export function compactStep(index: number, total: number, direction: -1 | 1): number {
  if (total <= 0) return 0;
  const clamped = Math.max(0, Math.min(index, total - 1));
  return (clamped + direction + total) % total;
}

/** How many suggestions each full-list tab holds. The caller maps every
 * suggestion to its tab with the rail-state `tabForSuggestion` helper. */
export function tabCounts<T>(items: readonly T[], tabFor: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const tab = tabFor(item);
    counts[tab] = (counts[tab] ?? 0) + 1;
  }
  return counts;
}

/** Items of one full-list tab, in the order the list shows them. */
export function suggestionsForTab<T>(items: readonly T[], tab: string, tabFor: (item: T) => string): T[] {
  return items.filter((item) => tabFor(item) === tab);
}
