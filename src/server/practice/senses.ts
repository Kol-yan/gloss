import { starterEntry } from "../learning/starter";

// Optional sense data for polysemous starter expressions. Old/saved records
// without starter senses simply yield undefined — shown meaning stays the
// learner's own saved meaning.
export function senseTokens(text: string): string[] {
  return text.toLowerCase().match(/[a-z]{3,}/g) ?? [];
}

export function shownSenseFor(word: string, meaning: string) {
  const senses = starterEntry(word)?.senses;
  if (!senses?.length) return null;
  const meaningTokens = new Set(senseTokens(meaning));
  let best = senses[0];
  let bestScore = -1;
  for (const sense of senses) {
    const score = senseTokens(`${sense.gloss} ${sense.example ?? ""}`).filter((tok) => meaningTokens.has(tok)).length;
    if (score > bestScore) { best = sense; bestScore = score; }
  }
  return { shown: best, others: senses.filter((s) => s !== best).map((s) => s.gloss) };
}

export function otherSensesFor(word: string, meaning: string): string[] | undefined {
  const split = shownSenseFor(word, meaning);
  return split && split.others.length ? split.others : undefined;
}

// Meaning text for generation prompts: pin one contextual sense for
// polysemous expressions so the situation/example cannot drift to another.
export function contextualMeaning(word: string, meaning: string): string {
  const split = shownSenseFor(word, meaning);
  if (!split) return meaning;
  const ex = split.shown.example ? ` Example sense use: ${split.shown.example}` : "";
  return `${meaning}. In this task use only this sense: ${split.shown.gloss}.${ex}`;
}
