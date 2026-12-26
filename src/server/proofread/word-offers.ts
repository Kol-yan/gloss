// Decides whether a word the learner is learning may be offered in place of
// what they wrote. The model proposes; this is the deterministic check behind
// it. The word must be one of theirs, stand in the text it replaces, and leave
// the sentence saying the same. In doubt nothing is offered.
import { locateFragment, normalizeText, type Sentence } from "@/lib/text";
import { sanitizeIpa } from "@/lib/pronunciation";
import { matchExpressions } from "@/shared/suggestions/expression-matches";
import type { Suggestion } from "@/shared/contracts";
import { BASE_CHECK_LANGUAGE } from "@/shared/writing/check-languages";
import { sentencesToCheck } from "@/shared/writing/checked-text";
import { newId } from "../ids";
import { asExpression, type MyWord } from "../learning/my-words";
import { normalizeWord } from "../learning/priority/intake";
import { tidy } from "./edits";
import { keepsMeaning } from "./rewrites";
import { MAX_MEANING_LENGTH, MAX_REASON_LENGTH, type RawWordOffer } from "./schema";

const FALLBACK_REASON = "It says the same thing here.";
// "move ... to a later date" to "postpone" takes three words away. More than
// that is likely to drop something the learner meant.
const MAX_WORDS_TAKEN_AWAY = 3;
const MAX_REPLACED_WORDS = 10;
const WORD = /[\p{L}\p{M}\p{N}]+(?:['\u2019-][\p{L}\p{M}\p{N}]+)*/gu;
const SMALL_WORDS = new Set((
  "a an the this that these those it its and or but so to of in on at by for from with as into onto over up out off about "
  + "is are was were be been being am do does did have has had will would can could i you he she we they me him her us them my your his our their"
).split(" "));

const tokens = (text: string): string[] => text.toLowerCase().replace(/\u2019/gu, "'").match(WORD) ?? [];

/** The learner's words `after` uses and `before` does not. */
export function wordsAddedBy(before: string, after: string, words: readonly MyWord[]): MyWord[] {
  if (!words.length || !after) return [];
  const expressions = words.map(asExpression);
  const had = new Set(matchExpressions(before, expressions).map((match) => match.expression.id));
  const has = new Set(matchExpressions(after, expressions).map((match) => match.expression.id));
  return words.filter((word) => has.has(word.id) && !had.has(word.id));
}

export function resolveWordOffers(
  sentences: readonly Sentence[],
  offers: readonly RawWordOffer[],
  words: readonly MyWord[],
  errors: readonly Suggestion[],
  rewrites: readonly Suggestion[],
): Suggestion[] {
  if (!offers.length || !words.length) return [];
  const english = sentencesToCheck(sentences.map(({ text }) => text), [BASE_CHECK_LANGUAGE]);
  const best = new Map<number, Suggestion>();
  for (const offer of offers) {
    const sentence = sentences[offer.sentence_index];
    const word = words.find((item) => item.normalized === normalizeWord(offer.word));
    if (!sentence || !word || word.mastered || !english[offer.sentence_index]) continue;
    const current = best.get(offer.sentence_index);
    if (current && (current.word?.rank ?? 0) <= word.rank) continue;
    const rewritten = rewrites.find((item) => item.start === sentence.start);
    if (rewritten && matchExpressions(rewritten.replacement, [asExpression(word)]).length) continue;
    const edit = usableOffer(sentence, offer, word);
    if (!edit || errors.some((fix) => fix.start <= edit.end && edit.start <= fix.end)) continue;
    best.set(offer.sentence_index, {
      id: newId(),
      source: "ai",
      origin: "learning",
      category: "expression",
      ...edit,
      reason: tidy(offer.reason, MAX_REASON_LENGTH) || FALLBACK_REASON,
      // Numbers, names and negation are the same (keepsMeaning).
      meaningChange: false,
      meaning: tidy(word.meaning, MAX_MEANING_LENGTH) || null,
      ipa: sanitizeIpa(word.ipa ?? "", word.text),
      word: { text: word.normalized, rank: word.rank },
    });
  }
  return [...best.values()];
}

type Edit = Pick<Suggestion, "start" | "end" | "original" | "replacement">;

function usableOffer(sentence: Sentence, offer: RawWordOffer, word: MyWord): Edit | null {
  const replacement = normalizeText(offer.replacement).trim();
  if (!offer.original.trim() || !replacement || /[\r\n]/u.test(replacement)) return null;
  const range = locateFragment(sentence, offer.original);
  if (!range) return null;
  const expression = asExpression(word);
  const used = matchExpressions(replacement, [expression]);
  // Exactly one use, and none in the sentence already.
  if (used.length !== 1 || matchExpressions(sentence.text, [expression]).length) return null;

  const before = tokens(offer.original);
  const after = tokens(replacement.slice(0, used[0].start) + " " + replacement.slice(used[0].end));
  // Around the word only what the learner wrote, or small words.
  if (after.some((token) => !SMALL_WORDS.has(token) && !before.includes(token))) return null;
  if (before.length > MAX_REPLACED_WORDS) return null;
  const content = (list: readonly string[]): number => list.filter((token) => !SMALL_WORDS.has(token)).length;
  if (content(before) - content(after) > MAX_WORDS_TAKEN_AWAY + 1) return null;

  const edit = withArticle(sentence, withCapital(sentence, { ...range, original: offer.original, replacement }));
  const at = edit.start - sentence.start;
  const nextWith = (replacement: string) => sentence.text.slice(0, at) + replacement + sentence.text.slice(edit.end - sentence.start);
  if (!reversesWord(word, before) && keepsMeaning(sentence.text, nextWith(edit.replacement))) return edit;
  // "not willing" to "reluctant" loses a "not" that the word itself holds, so
  // the sentence is compared once more with the meaning in the word's place.
  const inEdit = matchExpressions(edit.replacement, [expression])[0];
  const spelledOut = edit.replacement.slice(0, inEdit.start) + word.meaning + edit.replacement.slice(inEdit.end);
  return keepsMeaning(sentence.text, nextWith(spelledOut)) ? edit : null;
}

// "willing" to "reluctant": the word means "not willing", so words of its
// meaning in the original call for the comparison that counts the "not".
function reversesWord(word: MyWord, original: readonly string[]): boolean {
  const meaning = tokens(word.meaning);
  return /^(?:not|no|never|unable)$/u.test(meaning[0] ?? "")
    && meaning.slice(1).some((token) => !SMALL_WORDS.has(token) && original.includes(token));
}

function withCapital(sentence: Sentence, edit: Edit): Edit {
  if (edit.start !== sentence.start || !/^\p{Lu}/u.test(edit.original)) return edit;
  return { ...edit, replacement: edit.replacement.replace(/^\p{Ll}/u, (letter) => letter.toUpperCase()) };
}

const VOWEL_SOUND = /^(?:(?!uni(?![nm])|us[ae]|usu|uti|eu|one\b|once\b)[aeiou]|hour|honest|hono[u]?r|heir)/iu;

// "a problem" to "an obstacle": the article before the replaced words belongs
// to the change when the new word needs the other one.
function withArticle(sentence: Sentence, edit: Edit): Edit {
  const lead = sentence.text.slice(0, edit.start - sentence.start);
  const article = /(?<![\p{L}\p{N}'])(an?)(\s+)$/iu.exec(lead);
  if (!article) return edit;
  const needed = VOWEL_SOUND.test(edit.replacement) ? "an" : "a";
  if (article[1].toLowerCase() === needed) return edit;
  const fixed = /^A/u.test(article[1]) ? needed.replace("a", "A") : needed;
  return {
    start: edit.start - article[0].length,
    end: edit.end,
    original: article[0] + edit.original,
    replacement: fixed + article[2] + edit.replacement,
  };
}

/** Marks the word offers among suggestions read back from the database, which
 * keeps no origin: AI wording that brings in one of the learner's words. */
export function asWordOffers(suggestions: readonly Suggestion[], words: readonly MyWord[]): Suggestion[] {
  return suggestions.map((fix) => {
    if (fix.category !== "expression") return fix;
    const word = wordsAddedBy(fix.original, fix.replacement, words)[0];
    return word ? { ...fix, origin: "learning" as const, word: { text: word.normalized, rank: word.rank } } : fix;
  });
}
