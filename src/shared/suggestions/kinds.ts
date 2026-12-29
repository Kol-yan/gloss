// The three kinds a suggestion is shown as, shared by the browser extension
// and the Mac app: corrections (shield), AI suggestions (sparkle) and words
// to learn (book). The suggestion window lists every suggestion in one
// stream in text order; a row of kind counters with numbers only replaces
// the "4 of 5" position line. The rules for that row live here so both
// surfaces count, highlight and jump the same way.

export const SUGGESTION_KINDS = ["correction", "ai", "learning"] as const;
export type SuggestionKind = (typeof SUGGESTION_KINDS)[number];
export const CLARITY_REWRITE_LABEL = "Rewrite for clarity";

export type KindSource = {
  origin?: string | null;
  source?: string | null;
  category?: string | null;
};

/** The kind one suggestion is shown as. A saved-word proposal is always a
 * word to learn; a model suggestion that is not a plain mistake (clarity,
 * wording, a more natural phrase) is an AI suggestion; everything else is a
 * correction: device-local checks and the model's fixes of mistakes. */
export function suggestionKind(suggestion: KindSource | null | undefined): SuggestionKind {
  if (suggestion?.origin === "learning") return "learning";
  if (suggestion?.source === "ai" && suggestion.category !== "error" && suggestion.category !== "correction") return "ai";
  return "correction";
}

type ItemLike = { suggestion?: KindSource | null; kind?: SuggestionKind | null } & KindSource;

/** The kind of one window row. Hosts may pass the row itself or a row that
 * wraps its suggestion (`{ id, suggestion }`), or set `kind` directly. */
export function itemKind(item: ItemLike | null | undefined): SuggestionKind {
  if (item?.kind && (SUGGESTION_KINDS as readonly string[]).includes(item.kind)) return item.kind;
  return suggestionKind(item?.suggestion ?? item);
}

/** What the field badge says: how many mistakes are open, and how many other
 * suggestions wait. Only mistakes are a red number. */
export type OpenCounts = { mistakes: number; hints: number };

export function openCounts(items: readonly ItemLike[] | null | undefined): OpenCounts {
  const list = Array.isArray(items) ? items : [];
  const mistakes = list.filter((item) => itemKind(item) === "correction").length;
  return { mistakes, hints: list.length - mistakes };
}

export type KindCounter = { kind: SuggestionKind; count: number };

/** Counters in a fixed order (corrections, AI, words), only for kinds that
 * have at least one suggestion: a kind with zero is never shown. The first
 * one is the red number of the badge. */
export function kindCounters(items: readonly ItemLike[] | null | undefined): KindCounter[] {
  const counts = new Map<SuggestionKind, number>();
  for (const item of Array.isArray(items) ? items : []) {
    const kind = itemKind(item);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return SUGGESTION_KINDS.filter((kind) => (counts.get(kind) ?? 0) > 0)
    .map((kind) => ({ kind, count: counts.get(kind) ?? 0 }));
}

/** The counter row is shown only when more than one kind is present: with
 * one kind the number in the header already says everything. */
export function showKindCounters(counters: readonly KindCounter[]): boolean {
  return counters.length > 1;
}

/** Index of the first row of a kind, in the stream order; -1 when absent. */
export function firstIndexOfKind(items: readonly ItemLike[] | null | undefined, kind: SuggestionKind): number {
  return (Array.isArray(items) ? items : []).findIndex((item) => itemKind(item) === kind);
}

/** Tooltip and accessible name of one counter: "3 corrections",
 * "1 AI suggestion", "1 word to learn". */
export function kindCounterLabel(kind: SuggestionKind, count: number): string {
  const one = count === 1;
  if (kind === "ai") return `${count} ${one ? "AI suggestion" : "AI suggestions"}`;
  if (kind === "learning") return `${count} ${one ? "word" : "words"} to learn`;
  return `${count} ${one ? "correction" : "corrections"}`;
}

/** The source word of the category line above a suggestion. A correction has
 * none: "Fix the mistake" already says what it is. */
export const KIND_SOURCE_LABELS: Record<SuggestionKind, string> = {
  correction: "",
  ai: "AI",
  learning: "Learning",
};
