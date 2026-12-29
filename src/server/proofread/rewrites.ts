// Decides whether a model's clearer version of a sentence may be shown. The
// prompt asks for the same meaning; this is the deterministic check behind it.
// It compares what a reader would act on: numbers, names, links, negation,
// strength ("must", "should", "may"), doubt, politeness, people and time. When
// in doubt the answer is no: a missing suggestion costs little, a changed
// promise in someone's email costs a lot.
import { SPELLING_FREQUENCY_DATA } from "@/shared/writing/spelling-frequency-words";

const MIN_WORDS = 4;
// Fewer changed words than this is a word choice, not a clearer sentence.
const MIN_CHANGED_WORDS = 3;
const MAX_GROWTH = 1.25;
const MAX_EXTRA_WORDS = 3;
const MIN_KEPT_LENGTH = 0.25;

const WORD = /[\p{L}\p{M}\p{N}]+(?:['\u2019-][\p{L}\p{M}\p{N}]+)*/gu;
const FIXED = /https?:\/\/\S+|www\.\S+|[\w.+-]+@[\w-]+\.[\w.-]+|[@#][\p{L}\p{N}_-]+|`[^`]+`|\p{Extended_Pictographic}/gu;
const QUOTED = /"([^"]+)"|\u201c([^\u201d]+)\u201d/gu;

// A word of `strong` on one side needs a word of `strong` or `also` on the
// other, in both directions. So "must" may become "have to" but not "should",
// and a new "probably" is refused as firmly as a lost one.
type Sense = { strong: string; also?: string };
const SENSES: readonly Sense[] = [
  { strong: "never" },
  { strong: "always", also: "every time|each time" },
  { strong: "usually|normally|generally|typically", also: "in most cases|most of the time|tend to|tends to" },
  { strong: "often|frequently", also: "many times|a lot" },
  { strong: "sometimes|occasionally", also: "from time to time|at times|now and then" },
  { strong: "rarely|seldom|hardly ever", also: "not often" },
  { strong: "only|solely|exclusively", also: "just|merely|nothing but|no more than" },
  { strong: "must|mandatory|obligatory|obliged", also: "have to|has to|had to|required|no choice" },
  { strong: "need to|needs to|needed to|have to|has to|had to|necessary|necessity|required", also: "must|need|needs|needed|require|requires|requirement|obliged|mandatory" },
  { strong: "should|ought to|advisable|recommend|recommends|recommended", also: "suggest|suggests|advise|advice|recommendation|had better|best to" },
  { strong: "maybe|perhaps|possibly|might|may", also: "could|possible|possibility|chance|can" },
  { strong: "probably|presumably|most likely", also: "likely|probable|probability" },
  { strong: "definitely|certainly|surely|guarantee|guaranteed", also: "sure|certain|for sure|without doubt|without a doubt" },
  { strong: "i think|i believe|i guess|i suppose|i feel that|in my opinion|in my view|of the opinion|my opinion|seem|seems|seemed|appears to|as far as i know", also: "i feel|feeling|think|believe|to me|opinion|appear|appears|apparently|find" },
  { strong: "please|kindly|would you mind", also: "could you|would you|can you|request|requested|would it be possible|appreciate|grateful|wondering|may i|could i|could we" },
  { strong: "thank|thanks|grateful|thankful", also: "appreciate|gratitude" },
  { strong: "sorry|apologize|apologise|apologies|apology", also: "excuse|regret" },
  { strong: "all|every|everyone|everybody|everything|each", also: "whole|entire|both|always|any|anyone|total|daily|weekly|monthly|yearly" },
  { strong: "most|majority" },
  { strong: "almost|nearly|approximately|roughly", also: "about|around|close to|some" },
  { strong: "at least|minimum", also: "or more|no less than|no fewer than" },
  { strong: "at most|maximum|up to", also: "no more than|or less|or fewer|limit" },
  { strong: "more than", also: "over|above|exceed|exceeds|exceeded" },
  { strong: "less than|fewer than", also: "under|below" },
  { strong: "unless" },
  { strong: "if|in case|provided that|as long as", also: "when|whenever|whether|appreciate|should|unless|once|depends|depending" },
  { strong: "yesterday" }, { strong: "today" }, { strong: "tomorrow" }, { strong: "tonight" },
  { strong: "ago" },
  { strong: "until|till", also: "by|before|up to" },
  { strong: "before|prior to", also: "until|earlier|ahead|first|previous|previously|by|then" },
  { strong: "after|afterwards", also: "once|then|when|following|later|since|next" },
  { strong: "because|due to|owing to", also: "since|as|so|therefore|reason|cause|caused|causes|thanks to|with|that is why|which is why|means|meant|for|given|considering|consideration" },
  { strong: "although|though|despite|in spite of|however", also: "but|even if|while|still|yet|whereas" },
];
const pattern = (words: string) => new RegExp(`(?<![\\p{L}\\p{N}'-])(?:${words})(?![\\p{L}\\p{N}'-])`, "u");
const SENSE_PATTERNS = SENSES.map(({ strong, also }) => ({
  strong: pattern(strong), any: pattern(also ? `${strong}|${also}` : strong),
}));

// Every one of these turns a statement around, so their number must agree.
const NEGATION = /(?<![\p{L}\p{N}'-])(?:not|no|never|none|nobody|nothing|nowhere|neither|without|unable|impossible|lack|lacks|lacked)(?![\p{L}\p{N}'-])/gu;

// People: a rewrite may leave someone out ("I would like to inform you that
// ...") but never brings in someone the sentence did not mention.
const PEOPLE = [
  pattern("i|me|my|mine|myself|i'm|i'll|i've|i'd"),
  pattern("we|us|our|ours|ourselves|we're|we'll|we've|we'd|let's"),
  pattern("he|him|his|himself|he's"),
  pattern("she|her|hers|herself|she's"),
  pattern("they|them|their|theirs|themself|themselves|they're|they've"),
];
const YOU = pattern("you|your|yours|yourself|you're|you'll|you've|you'd");
const REQUEST = pattern("please|kindly|could you|would you|can you|ask|request|requested|asked");

const NUMBER_WORDS: Readonly<Record<string, string>> = {
  zero: "0", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
  eleven: "11", twelve: "12", fifteen: "15", twenty: "20", thirty: "30", forty: "40", fifty: "50", sixty: "60",
  hundred: "hundred", thousand: "thousand", million: "million", billion: "billion", half: "half", dozen: "dozen",
  twice: "twice", double: "double", quarter: "quarter", first: "1st", second: "2nd", third: "3rd",
};

let commonWords: ReadonlySet<string> | undefined;
function isCommonWord(word: string): boolean {
  commonWords ??= new Set(SPELLING_FREQUENCY_DATA.split(/\s+/u));
  return word.length < 3 || commonWords.has(word);
}

function plain(text: string): string {
  return text.toLowerCase().replace(/\u2019/gu, "'")
    .replace(/\bcannot\b/gu, "can not").replace(/\bcan't\b/gu, "can not")
    .replace(/\bwon't\b/gu, "will not").replace(/\bshan't\b/gu, "shall not")
    .replace(/n't\b/gu, " not").replace(/\s+/gu, " ").trim();
}

function same(a: readonly string[], b: readonly string[]): boolean {
  const right = [...b].sort();
  return a.length === b.length && [...a].sort().every((value, index) => value === right[index]);
}

const words = (text: string): string[] => text.match(WORD) ?? [];

function numbers(text: string): string[] {
  const digits = text.match(/\d+(?:[.,:/]\d+)*/gu) ?? [];
  return [...digits, ...words(text.toLowerCase()).flatMap((word) => word.split("-"))
    .flatMap((word) => (Object.hasOwn(NUMBER_WORDS, word) ? [NUMBER_WORDS[word]] : []))];
}

// Capitalized words other than "I". The first word of a sentence counts only
// when it is not an everyday word: "Priya" is a name there, "Because" is not.
function names(text: string): string[] {
  return [...text.matchAll(WORD)].flatMap((match) => {
    const word = match[0].replace(/\u2019/gu, "'").replace(/'s$/u, "");
    if (!/^\p{Lu}/u.test(word) || /^I(?:'\p{L}+)?$/u.test(word)) return [];
    const opens = /(?:^|[.!?:]["')\]]?\s+)["'(\[]?$/u.test(text.slice(0, match.index));
    return opens && isCommonWord(plain(word).split(" ")[0]) ? [] : [word.toLowerCase()];
  });
}

export function keepsNames(before: string, after: string): boolean {
  const inBefore = new Set(words(before).map((word) => word.toLowerCase().replace(/['\u2019]s$/u, "")));
  const inAfter = new Set(words(after).map((word) => word.toLowerCase().replace(/['\u2019]s$/u, "")));
  return names(before).every((name) => inAfter.has(name)) && names(after).every((name) => inBefore.has(name));
}

function changedWords(before: readonly string[], after: readonly string[]): number {
  let previous = new Array<number>(after.length + 1).fill(0);
  for (const word of before) {
    const row = [0];
    after.forEach((other, index) => {
      row.push(word === other ? previous[index] + 1 : Math.max(previous[index + 1], row[index]));
    });
    previous = row;
  }
  return before.length + after.length - 2 * previous[after.length];
}

/** Whether `after` says what `before` says, as far as code can tell. */
export function keepsMeaning(before: string, after: string): boolean {
  const a = plain(before);
  const b = plain(after);
  const fixed = (text: string) => text.match(FIXED) ?? [];
  if (!same(fixed(before), fixed(after)) || !same(numbers(before), numbers(after))) return false;
  if ([...before.matchAll(QUOTED)].some((match) => !after.includes(match[1] ?? match[2]))) return false;
  if (before.includes("?") !== after.includes("?")) return false;
  if ((a.match(NEGATION) ?? []).length !== (b.match(NEGATION) ?? []).length) return false;
  if (!keepsNames(before, after)) return false;
  if (SENSE_PATTERNS.some(({ strong, any }) => (strong.test(a) && !any.test(b)) || (strong.test(b) && !any.test(a)))) return false;
  if (PEOPLE.some((person) => person.test(b) && !person.test(a))) return false;
  return !YOU.test(b) || YOU.test(a) || REQUEST.test(a);
}

/**
 * The text to offer in place of `sentence`, or null when there is nothing safe
 * and worthwhile to offer. `corrected` is the sentence with its mistakes fixed.
 */
export function usableRewrite(corrected: string, rewritten: string): string | null {
  // A message without a final period keeps its style.
  const text = /[\p{L}\p{N}]$/u.test(corrected) ? rewritten.replace(/\.$/u, "") : rewritten;
  if (!text || /[\r\n]/u.test(text)) return null;
  const before = words(plain(corrected));
  const after = words(plain(text));
  if (before.length < MIN_WORDS || after.length > before.length * MAX_GROWTH + MAX_EXTRA_WORDS
    || after.length < before.length * MIN_KEPT_LENGTH) return null;
  if (changedWords(before, after) < MIN_CHANGED_WORDS) return null;
  return keepsMeaning(corrected, text) ? text : null;
}
