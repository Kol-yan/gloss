import { normalizeForMatch } from "./text";

// Rules about the sentence a learner sees. They need no model, so they hold for
// freshly generated tasks, for tasks stored earlier and for stand-in tasks.

// Words that say nothing about the meaning of a sentence.
const FILLER = new Set(("a an the this that these those it its i you he she we they me him her us them my your his our their " +
  "someone somebody something anyone anything everyone everything one ones who whom whose which what when where why how " +
  "am is are was were be been being do does did doing done have has had having will would can could shall should may might must " +
  "to of in on at by for from with about into over as and or but if so not no yes very really just also too then than there here " +
  "say says said saying tell tells told ask asks asked reply replies replied think thinks thought " +
  "word words expression expressions phrase phrases sentence example").split(" "));

function stem(word: string): string {
  if (word.length <= 4) return word.replace(/s$/, "");
  return word.replace(/(?:ing|ed|es|ly|s|e)$/, "").replace(/([^aeiou])\1$/, "$1");
}

function contentWords(text: string): string[] {
  return normalizeForMatch(text).split(" ").filter((word) => word.length > 1 && !FILLER.has(word)).map(stem);
}

const DEFINING = "means?|meant|meaning|refers? to|is when|is where|is defined|is used (?:to|when|for)|is another (?:way|word)|stands for|describes?";

// True when the sentence explains the expression instead of using it, or
// repeats nearly all of the meaning the learner is asked for.
export function givesMeaningAway(sentence: string, expression: string, meaning: string): boolean {
  const gap = sentence.includes("___");
  const text = ` ${normalizeForMatch(sentence.replace("___", ` ${expression} `))} `;
  const target = normalizeForMatch(expression).replace(/ /g, " +");
  if (!target) return false;
  // Normalized text has no quotes, so "The word 'send' means ..." reads plainly.
  if (new RegExp(` ${target} +(?:${DEFINING}) `, "u").test(text) ||
    new RegExp(` (?:the|this|our|a) (?:word|expression|phrase|verb|noun|idiom|term|adjective|adverb) ${target} `, "u").test(text) ||
    new RegExp(`^ to ${target}(?: [^ ]+){0,4} (?:is to|means) `, "u").test(text)) return true;
  const own = new Set(contentWords(expression));
  const wanted = [...new Set(contentWords(meaning))].filter((word) => !own.has(word));
  if (wanted.length === 0 || (gap && wanted.length === 1)) return false;
  const shown = new Set(contentWords(sentence.replace("___", " ")));
  const shared = wanted.filter((word) => shown.has(word)).length;
  return shared === wanted.length || (wanted.length > 3 && shared / wanted.length >= 0.75);
}

const MIN_WORDS_AROUND_GAP = 4;
const MIN_CONTENT_WORDS_AROUND_GAP = 2;

// 'You say, "You should ___."' fits any verb: the words around a gap must say
// something about the situation.
export function gapHasContext(sentence: string): boolean {
  const around = sentence.replace("___", " ");
  return normalizeForMatch(around).split(" ").filter(Boolean).length >= MIN_WORDS_AROUND_GAP &&
    contentWords(around).length >= MIN_CONTENT_WORDS_AROUND_GAP;
}

// Two meanings that share a main word could both fit, so they never stand in
// one list of choices.
export function meaningsOverlap(left: string, right: string): boolean {
  const words = new Set(contentWords(left));
  return contentWords(right).some((word) => words.has(word));
}
