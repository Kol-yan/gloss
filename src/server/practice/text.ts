import { matchExpressions } from "@/shared/suggestions/expression-matches";
import { irregularForms } from "./word-forms";

// Text matching helpers for practice. "Normalized" means lowercase letters and
// digits separated by single spaces, so punctuation, case and spacing do not
// hide an expression.
export function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

// True when `phrase` occurs in `text` as whole words.
export function containsPhrase(text: string, phrase: string): boolean {
  const needle = normalizeForMatch(phrase);
  if (!needle) return false;
  return ` ${normalizeForMatch(text)} `.includes(` ${needle} `);
}

// A learner can save a whole sentence, and the forms of its verbs multiply. Past
// this number the remaining words are looked for as they are written.
const MAX_SPELLINGS = 100;

// The phrase with each irregular word in all its forms.
function spellingsOf(phrase: string): string[] {
  return phrase.split(/(\s+)/).reduce<string[]>((built, part) => {
    const forms = irregularForms(part);
    if (built.length * forms.length > MAX_SPELLINGS) return built.map((start) => start + part);
    return built.flatMap((start) => forms.map((form) => start + form));
  }, [""]);
}

// Where the phrase stands in the text, in any form ("went off", "woke up").
export function phraseRanges(text: string, phrase: string): { start: number; end: number }[] {
  if (!normalizeForMatch(phrase)) return [];
  const spellings = spellingsOf(phrase);
  // Every form of a word keeps its first two letters or is spelled out above,
  // so most texts need no closer look.
  const shown = ` ${normalizeForMatch(text)}`;
  if (!spellings.some((spelling) => shown.includes(` ${normalizeForMatch(spelling).slice(0, 2).trimEnd()}`))) return [];
  const matches = matchExpressions(text, spellings.map((spelling) => ({ id: "", text: spelling, meaning: "", familiarity: "new" as const })));
  return matches.filter((match, index) => matches.findIndex((other) => other.start === match.start && other.end === match.end) === index)
    .map(({ start, end }) => ({ start, end }));
}

// The same as containsPhrase, in any form of the words.
export function containsPhraseForm(text: string, phrase: string): boolean {
  return containsPhrase(text, phrase) || phraseRanges(text, phrase).length > 0;
}

const PARTICLES = new Set(["up", "down", "off", "on", "out", "in", "over", "away", "back", "around", "through", "apart", "along"]);
const OBJECT_START = /^(?:it|them|him|her|me|us|you|this|that|these|those|the|a|an|my|your|his|its|our|their|some|any|every|all|someone|something|everyone|everything)$/;
const MAX_OBJECT_WORDS = 4;
const LINKING_END = new Set(["of", "in", "to", "with", "for", "on", "at", "from", "about", "as"]);
const FAMILY_ENDINGS = "(?:s|er|ers|or|ors|able|ation|ations|ion|ions|ment|ments|ness|al|ful|less|ive|ity|ance|ence|ly)";

// "turned the offer down": the object stands inside a phrasal verb.
function containsSplitPhrase(text: string, phrase: string): boolean {
  const parts = words(phrase);
  const particle = parts.at(-1) ?? "";
  if (parts.length !== 2 || !PARTICLES.has(particle)) return false;
  // A sentence end between the two means they do not belong together.
  return text.split(/[.!?;:,]/).some((clause) => {
    const tokens = words(clause);
    return tokens.some((token, index) => OBJECT_START.test(tokens[index + 1] ?? "") && containsPhraseForm(token, parts[0]) &&
      tokens.slice(index + 2, index + 2 + MAX_OBJECT_WORDS).includes(particle));
  });
}

// "measurements" for "measure", "preservation" for "preserve".
function containsFamilyWord(text: string, word: string): boolean {
  const own = normalizeForMatch(word);
  if (own.includes(" ") || own.length < 5) return false;
  const stem = own.replace(/[ey]$/, "");
  const family = new RegExp(`^(?:${own}|${stem})${FAMILY_ENDINGS}$`, "u");
  return words(text).some((token) => family.test(token));
}

// True when a text shows a word the learner has to recall or use: in any form,
// split by its object, without its last small word, or as a word built from it.
export function revealsPhrase(text: string, phrase: string): boolean {
  if (containsPhraseForm(text, phrase) || containsSplitPhrase(text, phrase) || containsFamilyWord(text, phrase)) return true;
  const parts = words(phrase);
  // "took part" gives "take part in" away.
  return parts.length > 2 && LINKING_END.has(parts.at(-1)!) && containsPhraseForm(text, parts.slice(0, -1).join(" "));
}

function words(text: string): string[] {
  const normalized = normalizeForMatch(text);
  return normalized ? normalized.split(" ") : [];
}

// Word-level Levenshtein distance between two texts.
export function wordEditDistance(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  let previous = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const current = [i];
    for (let j = 1; j <= y.length; j++) {
      const substitution = previous[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1);
      current[j] = Math.min(substitution, previous[j] + 1, current[j - 1] + 1);
    }
    previous = current;
  }
  return previous[y.length];
}

export const TRANSCRIPT_EDIT_THRESHOLD = 0.2;

// Did the learner change what the speech recognizer heard in a way that matters?
// Yes when more than 20% of the raw words were edited, or when the target
// expression is in the confirmed text but was not heard.
export function isTranscriptEdited(raw: string, confirmed: string, target: string): boolean {
  if (containsPhrase(confirmed, target) && !containsPhrase(raw, target)) return true;
  const rawWords = words(raw).length;
  const distance = wordEditDistance(raw, confirmed);
  if (distance === 0) return false;
  if (rawWords === 0) return true;
  return distance / rawWords > TRANSCRIPT_EDIT_THRESHOLD;
}
