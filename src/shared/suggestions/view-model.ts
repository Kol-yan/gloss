// One suggestion interface for the browser extension and the Mac app.
// The view model owns the numbers and names behind the field badge and the
// compact window: how many suggestions are open, what the badge announces,
// and which suggestion of the list is on screen. Hosts (the extension
// content scripts, the Mac badge and compact windows) only place the
// rendered views; they never recompute these values.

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

/** How many open suggestions the field badge shows. Compact items win when
 * the list is built; otherwise the per-tab counters are added up. */
export function openSuggestionCount(model: SuggestionListModel | null | undefined): number {
  if (Array.isArray(model?.compactItems)) return model.compactItems.length;
  const counts = model?.counts ?? {};
  return Number(counts.checks ?? 0) + Number(counts.ai ?? 0) + Number(counts.learning ?? 0);
}

/** Accessible name of the field badge. The wording is shared so the Mac
 * badge announces the same text as the extension widget. */
export function badgeAccessibleName(total: number): string {
  if (total > 0) return `Open gloss writing suggestions, ${total} open`;
  return "Open gloss writing suggestions";
}

/** One-based position of the shown suggestion inside the compact list. */
export function compactPosition(index: number, total: number): { index: number; total: number } {
  return { index: index + 1, total };
}
