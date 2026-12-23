// The editor's save-an-expression offer. Accepting a fix is help, not
// knowledge, so after an accepted expression suggestion the learner is
// asked how well they know the word before it is saved to their list.
import type { Familiarity, Suggestion } from "@/shared/contracts";

export type { Familiarity };

export const FAMILIARITY_OPTIONS: ReadonlyArray<{ value: Familiarity; label: string }> = [
  { value: "new", label: "New to me" },
  { value: "known_unused", label: "I know it but don't use it" },
  { value: "used", label: "I use it" },
];

// Offered after the learner accepts a suggestion worth learning.
export type PracticeOffer = {
  suggestionId: string;
  expression: string;
  ipa?: string | null;
  // One short line in plain English.
  meaning: string;
};

// Only AI "expression" suggestions that carry a meaning can become practice.
export function offerFromSuggestion(suggestion: Suggestion): PracticeOffer | null {
  if (suggestion.source !== "ai" || suggestion.category !== "expression") return null;
  if (!suggestion.meaning || suggestion.replacement.trim() === "") return null;
  return { suggestionId: suggestion.id, expression: suggestion.replacement.trim(), meaning: suggestion.meaning, ipa: suggestion.ipa ?? null };
}
