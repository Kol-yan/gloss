import { starterEntry } from "../learning/starter";
import { containsPhraseForm, normalizeForMatch } from "./text";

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

// The curated example sentence for this meaning: the shown sense's own example,
// or the entry's example when the learner practises the entry's own meaning.
export function curatedExampleFor(word: string, meaning: string): string | null {
  const split = shownSenseFor(word, meaning);
  const entry = starterEntry(word);
  // A saved meaning that no curated sense describes has no curated example:
  // the first sense would show the word in another meaning.
  if (split) {
    const wanted = new Set(senseTokens(meaning).filter((token) => !GENERIC_TOKENS.has(token)));
    const known = normalizeForMatch(entry?.definition ?? "") === normalizeForMatch(meaning) ||
      senseTokens(`${split.shown.gloss} ${split.shown.example ?? ""}`).some((token) => wanted.has(token));
    return known ? split.shown.example ?? null : null;
  }
  return entry && normalizeForMatch(entry.definition) === normalizeForMatch(meaning) ? entry.example : null;
}

// Words too general to tell one sense from another.
const GENERIC_TOKENS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "will", "would", "your", "you", "are", "was", "were",
  "been", "being", "can", "could", "should", "about", "into", "over", "after", "before", "when", "while", "what",
  "them", "they", "then", "than", "also", "just", "like", "some", "more", "most", "other", "only", "please", "tell",
  "done", "does", "doing", "someone", "something", "time", "take", "took", "make", "making", "made", "next", "two",
  "almost", "during", "near", "every", "because", "very", "start", "started", "stop", "period", "place", "she", "her", "his", "our", "out", "not", "but", "all",
  // Places and settings from the example sentences: any sense can happen there.
  "kitchen", "warm", "station", "storm", "morning",
]);

// True when a sentence speaks about another curated sense of the word more
// clearly than about the shown one. A sentence that shares no words with any
// sense is fine: a good sentence rarely repeats the dictionary wording.
export function pointsToAnotherSense(word: string, meaning: string, sentence: string): boolean {
  const split = shownSenseFor(word, meaning);
  if (!split) return false;
  // The practised word itself, in any form, says nothing about the sense.
  const target = normalizeForMatch(word).split(" ");
  const isTarget = (token: string) => target.some((part) => containsPhraseForm(token, part));
  const vocabulary = (gloss: string, example?: string) => new Set(
    senseTokens(`${gloss} ${example ?? ""}`).filter((token) => !GENERIC_TOKENS.has(token) && !isTarget(token)),
  );
  const senses = starterEntry(word)?.senses ?? [];
  const shown = vocabulary(split.shown.gloss, split.shown.example);
  const rivals = senses.filter((sense) => sense.id !== split.shown.id).map((sense) => vocabulary(sense.gloss, sense.example));
  const tokens = [...new Set(senseTokens(sentence))];
  const shownScore = tokens.filter((token) => shown.has(token) && !rivals.some((rival) => rival.has(token))).length;
  const rivalScore = Math.max(0, ...rivals.map((rival) => tokens.filter((token) => rival.has(token) && !shown.has(token)).length));
  return rivalScore > shownScore;
}
