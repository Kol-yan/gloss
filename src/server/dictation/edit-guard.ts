// What a grammar correction or a rephrasing may change, and what it may not.
// Words are compared by meaning: articles, prepositions and helper verbs are
// free, other words are compared by their base form, and numbers, negations,
// people and names are checked on their own.
import { irregularForms } from "../practice/word-forms";

export type EditLevel = "grammar" | "rephrase";

export interface EditToken {
  value: string;
  normalized: string;
  start: number;
  end: number;
}

const set = (words: string) => new Set(words.split(" "));

const CYRILLIC = /\p{Script=Cyrillic}/u;

// Words a correction may add, drop or swap without changing what was said.
const FUNCTION_WORDS = set(
  "a an the of to in on at for with by from since until till about into onto over under up down off out " +
  "during through as than am is are was were be been being do does did done doing have has had having " +
  "will would shall and but so then that which this these those there it its itself some any " +
  "\u0446\u0435\u0439 \u0446\u044f \u0446\u0456 \u0446\u044c\u043e\u0433\u043e \u0446\u0456\u0454\u0457 \u0446\u0438\u043c \u0446\u0438\u043c\u0438 \u044d\u0442\u043e\u0442 \u044d\u0442\u0430 \u044d\u0442\u0438 \u044d\u0442\u043e\u0433\u043e \u044d\u0442\u043e\u0439 \u044d\u0442\u0438\u043c \u044d\u0442\u0438\u043c\u0438 \u0442\u043e\u0442 \u044d\u0442\u0443 " +
  "anything anybody anyone anywhere ever let " +
  "\u0432 \u0432\u043e \u043d\u0430 \u0441 \u0441\u043e \u043a \u043a\u043e \u0443 \u043f\u043e \u0437\u0430 \u0438\u0437 \u043e \u043e\u0431 \u0434\u043b\u044f \u043e\u0442 \u0434\u043e \u0438 \u0430 \u043d\u043e \u0436\u0435 \u043b\u0438 \u0431\u044b \u0447\u0442\u043e \u044d\u0442\u043e \u0442\u043e " +
  "\u0456 \u0439 \u0442\u0430 \u0430\u043b\u0435 \u0437 \u0456\u0437 \u0437\u0456 \u0432\u0456\u0434 \u043f\u0440\u043e \u0449\u043e \u0446\u0435 " +
  "\u0431\u044b\u0442\u044c \u0431\u0443\u0434\u0443 \u0431\u0443\u0434\u0435\u0448\u044c \u0431\u0443\u0434\u0435\u0442 \u0431\u0443\u0434\u0435\u043c \u0431\u0443\u0434\u0435\u0442\u0435 \u0431\u0443\u0434\u0443\u0442 \u0431\u044b\u043b \u0431\u044b\u043b\u0430 \u0431\u044b\u043b\u043e \u0431\u044b\u043b\u0438 \u0454 \u0431\u0443\u0434\u0435 \u0431\u0443\u0434\u0435\u043c\u043e \u0431\u0443\u0434\u0443\u0442\u044c \u0431\u0443\u0432 \u0431\u0443\u043b\u0430 \u0431\u0443\u043b\u043e \u0431\u0443\u043b\u0438",
);

// Spoken padding that a correction may remove.
const DISCOURSE = set("well like actually basically okay ok yeah oh \u043d\u0443 \u0432\u043e\u0442 \u0442\u0438\u043f\u0430 \u043a\u043e\u0440\u043e\u0447\u0435 \u0437\u043d\u0430\u0447\u0438\u0442 \u043e\u0442 \u0442\u0438\u043f\u0443 \u043a\u043e\u0440\u043e\u0442\u0448\u0435");
const DISCOURSE_PAIRS = ["you know", "i mean", "kind of", "sort of"];

// Adverbs a correction may move to their natural place.
const MOVABLE = set(
  "yesterday today tomorrow tonight here now always often sometimes usually already also only still just " +
  "very too again \u0432\u0447\u0435\u0440\u0430 \u0441\u0435\u0433\u043e\u0434\u043d\u044f \u0437\u0430\u0432\u0442\u0440\u0430 \u0443\u0447\u043e\u0440\u0430 \u0441\u044c\u043e\u0433\u043e\u0434\u043d\u0456 \u0443\u0436\u0435 \u0432\u0436\u0435 \u0442\u043e\u0436\u0435 \u0442\u0430\u043a\u043e\u0436",
);

const PERSONS: Record<string, string> = {};
for (const [person, words] of [
  ["1s", "i me my mine myself \u044f \u043c\u0435\u043d\u044f \u043c\u043d\u0435 \u043c\u043d\u043e\u0439 \u043c\u043e\u0439 \u043c\u043e\u044f \u043c\u043e\u0435 \u043c\u043e\u0438 \u043c\u043e\u0435\u0433\u043e \u043c\u043e\u0435\u0439 \u043c\u043e\u0438\u0445 \u043c\u043e\u0438\u043c \u043c\u043d\u043e\u044e \u043c\u0435\u043d\u0456 \u043c\u0435\u043d\u0435 \u043c\u0456\u0439 \u043c\u043e\u0454 \u043c\u043e\u0457 \u043c\u043e\u0433\u043e \u043c\u043e\u0454\u0457 \u043c\u043e\u0457\u0445"],
  ["1p", "we us our ours ourselves \u043c\u044b \u043d\u0430\u0441 \u043d\u0430\u043c \u043d\u0430\u043c\u0438 \u043d\u0430\u0448 \u043d\u0430\u0448\u0430 \u043d\u0430\u0448\u0435 \u043d\u0430\u0448\u0438 \u043d\u0430\u0448\u0435\u0433\u043e \u043d\u0430\u0448\u0435\u0439 \u043d\u0430\u0448\u0443 \u043d\u0430\u0448\u0438\u043c \u043d\u0430\u0448\u0438\u0445 \u043d\u0430\u0448\u0438\u043c\u0438 \u043c\u0438 \u043d\u0430\u0448\u0456 \u043d\u0430\u0448\u043e\u0433\u043e \u043d\u0430\u0448\u043e\u0457"],
  ["2", "you your yours yourself yourselves \u0442\u044b \u0442\u0435\u0431\u044f \u0442\u0435\u0431\u0435 \u0442\u043e\u0431\u043e\u0439 \u0442\u0432\u043e\u0439 \u0442\u0432\u043e\u044f \u0442\u0432\u043e\u0435 \u0442\u0432\u043e\u0438 \u0432\u044b \u0432\u0430\u0441 \u0432\u0430\u043c \u0432\u0430\u043c\u0438 \u0432\u0430\u0448 \u0432\u0430\u0448\u0430 \u0432\u0430\u0448\u0435 \u0432\u0430\u0448\u0438 \u0432\u0430\u0448\u0443 \u0432\u0430\u0448\u0438\u043c \u0432\u0430\u0448\u0438\u0445 \u0442\u0438 \u0442\u043e\u0431\u0456 \u0442\u0432\u0456\u0439 \u0442\u0432\u043e\u0454 \u0442\u0432\u043e\u0457 \u0432\u0438"],
  ["3m", "he him his himself \u043e\u043d \u0439\u043e\u0433\u043e \u0432\u0456\u043d"],
  ["3f", "she her hers herself \u043e\u043d\u0430 \u0435\u0435 \u0435\u0439 \u0432\u043e\u043d\u0430 \u0457\u0457 \u0457\u0439"],
  ["3p", "they them their theirs themselves \u043e\u043d\u0438 \u0438\u0445 \u0438\u043c \u0438\u043c\u0438 \u0432\u043e\u043d\u0438 \u0457\u0445 \u0457\u043c \u043d\u0438\u043c\u0438"],
]) for (const word of words.split(" ")) PERSONS[word] = person;

// The other cases of the possessive words.
for (const [person, words] of [
  ["1s", "\u043c\u043e\u0435\u043c\u0443 \u043c\u043e\u044e \u043c\u043e\u0438\u043c\u0438 \u043c\u043e\u0454\u043c\u0443 \u043c\u043e\u0457\u043c \u043c\u043e\u0457\u043c\u0438"],
  ["1p", "\u043d\u0430\u0448\u0435\u043c\u0443 \u043d\u0430\u0448\u0438\u043c\u0438 \u043d\u0430\u0448\u043e\u043c\u0443 \u043d\u0430\u0448\u0438\u043c\u0438"],
  ["2", "\u0442\u0432\u043e\u0435\u043c\u0443 \u0442\u0432\u043e\u0438\u0445 \u0442\u0432\u043e\u0438\u043c \u0442\u0432\u043e\u0438\u043c\u0438 \u0432\u0430\u0448\u0435\u043c\u0443 \u0432\u0430\u0448\u0435\u0433\u043e \u0432\u0430\u0448\u0435\u0439 \u0432\u0430\u0448\u0438\u043c\u0438 \u0442\u0432\u043e\u0454\u043c\u0443 \u0432\u0430\u0448\u043e\u043c\u0443"],
]) for (const word of words.split(" ")) PERSONS[word] = person;

// Forms of "he" that also stand for "it" or follow a preposition.
for (const word of "\u043d\u0435\u0433\u043e \u043d\u0435\u043c\u0443 \u043d\u0438\u043c \u043d\u0435\u043c \u043d\u044c\u043e\u0433\u043e \u043d\u044c\u043e\u043c\u0443".split(" ")) PERSONS[word] = "3m";
for (const word of "\u043d\u0435\u0435 \u043d\u0435\u0439 \u043d\u0435\u044e \u043d\u0435\u0457".split(" ")) PERSONS[word] = "3f";
for (const word of "\u043d\u0438\u0445 \u043d\u0438\u043c \u043d\u0438\u043c\u0438".split(" ")) PERSONS[word] = "3p";

const MODALS: Record<string, string> = { must: "must", should: "should", can: "can", could: "can", may: "may", might: "may" };

// Small words that carry a condition, a choice or an order in time.
const ANCHORS: Record<string, string> = {
  before: "before", after: "after", afterwards: "after", afterward: "after", if: "if", or: "or",
  \u0435\u0441\u043b\u0438: "if", \u044f\u043a\u0449\u043e: "if", \u0438\u043b\u0438: "or", \u0430\u0431\u043e: "or", \u0434\u043e: "", \u043f\u043e\u0441\u043b\u0435: "after", \u043f\u0456\u0441\u043b\u044f: "after", \u043f\u0435\u0440\u0435\u0434: "before",
};

const NEGATORS: Record<string, string> = {};
for (const [kind, words] of [
  ["not", "not \u043d\u0435"],
  ["neg", "no nothing nobody none nowhere neither nor \u043d\u0435\u0442 \u043d\u0438 \u043d\u0438\u043a\u0442\u043e \u043d\u0438\u0447\u0442\u043e \u043d\u0438\u0447\u0435\u0433\u043e \u043d\u0438\u0447\u0435\u043c\u0443 \u043d\u0438\u0447\u0435\u043c \u043d\u0435\u043b\u044c\u0437\u044f \u043d\u0435\u043c\u0430\u0454 \u043d\u0435\u043c\u0430 \u043d\u0456 \u043d\u0456\u0445\u0442\u043e \u043d\u0456\u0449\u043e \u043d\u0456\u0447\u043e\u0433\u043e \u0430\u043d\u0456"],
  ["never", "never \u043d\u0438\u043a\u043e\u0433\u0434\u0430 \u043d\u0456\u043a\u043e\u043b\u0438"],
  ["without", "without \u0431\u0435\u0437"],
  ["hardly", "hardly scarcely barely"],
  ["rarely", "rarely seldom"],
  ["unless", "unless"],
]) for (const word of words.split(" ")) NEGATORS[word] = kind;

const NUMBER_FORMS: Record<string, string> = {};
for (const [value, forms] of [
  ["1", "\u043e\u0434\u0438\u043d \u043e\u0434\u043d\u0430 \u043e\u0434\u043d\u043e \u043e\u0434\u043d\u0435 \u043e\u0434\u043d\u0443 \u043e\u0434\u043d\u043e\u0433\u043e \u043e\u0434\u043d\u043e\u0439 \u043e\u0434\u043d\u043e\u043c\u0443 \u043e\u0434\u043d\u0438\u043c \u043e\u0434\u043d\u043e\u043c \u043e\u0434\u043d\u0456\u0454\u0457 \u043e\u0434\u043d\u0456\u0439 \u043e\u0434\u043d\u043e\u044e"],
  ["2", "\u0434\u0432\u0430 \u0434\u0432\u0435 \u0434\u0432\u0456 \u0434\u0432\u0443\u0445 \u0434\u0432\u0443\u043c \u0434\u0432\u0443\u043c\u044f \u0434\u0432\u043e\u0445 \u0434\u0432\u043e\u043c \u0434\u0432\u043e\u043c\u0430"],
  ["3", "\u0442\u0440\u0438 \u0442\u0440\u0435\u0445 \u0442\u0440\u0435\u043c \u0442\u0440\u0435\u043c\u044f \u0442\u0440\u044c\u043e\u0445 \u0442\u0440\u044c\u043e\u043c \u0442\u0440\u044c\u043e\u043c\u0430"],
  ["4", "\u0447\u0435\u0442\u044b\u0440\u0435 \u0447\u0435\u0442\u044b\u0440\u0435\u0445 \u0447\u0435\u0442\u044b\u0440\u0435\u043c \u0447\u0435\u0442\u044b\u0440\u044c\u043c\u044f \u0447\u043e\u0442\u0438\u0440\u0438 \u0447\u043e\u0442\u0438\u0440\u044c\u043e\u0445 \u0447\u043e\u0442\u0438\u0440\u044c\u043e\u043c \u0447\u043e\u0442\u0438\u0440\u043c\u0430"],
  ["5", "\u043f\u044f\u0442\u044c \u043f\u044f\u0442\u0438 \u043f\u044f\u0442\u044c\u044e \u043f'\u044f\u0442\u044c \u043f'\u044f\u0442\u0438 \u043f'\u044f\u0442\u044c\u043e\u0445"],
  ["6", "\u0448\u0435\u0441\u0442\u044c \u0448\u0435\u0441\u0442\u0438 \u0448\u0435\u0441\u0442\u044c\u044e \u0448\u0456\u0441\u0442\u044c \u0448\u0435\u0441\u0442\u0438 \u0448\u0456\u0441\u0442\u044c\u043e\u0445"],
  ["7", "\u0441\u0435\u043c\u044c \u0441\u0435\u043c\u0438 \u0441\u0435\u043c\u044c\u044e \u0441\u0456\u043c \u0441\u0435\u043c\u0438 \u0441\u0456\u043c\u043e\u0445"],
  ["8", "\u0432\u043e\u0441\u0435\u043c\u044c \u0432\u043e\u0441\u044c\u043c\u0438 \u0432\u043e\u0441\u0435\u043c\u044c\u044e \u0432\u0456\u0441\u0456\u043c \u0432\u043e\u0441\u044c\u043c\u0438 \u0432\u0456\u0441\u044c\u043c\u043e\u0445"],
  ["9", "\u0434\u0435\u0432\u044f\u0442\u044c \u0434\u0435\u0432\u044f\u0442\u0438 \u0434\u0435\u0432\u044f\u0442\u044c\u044e \u0434\u0435\u0432'\u044f\u0442\u044c \u0434\u0435\u0432'\u044f\u0442\u0438 \u0434\u0435\u0432'\u044f\u0442\u044c\u043e\u0445"],
  ["10", "\u0434\u0435\u0441\u044f\u0442\u044c \u0434\u0435\u0441\u044f\u0442\u0438 \u0434\u0435\u0441\u044f\u0442\u044c\u044e \u0434\u0435\u0441\u044f\u0442\u044c\u043e\u0445"],
]) for (const form of forms.split(" ")) NUMBER_FORMS[form] = value;

// Pairs that a learner mixes up and a correction swaps.
const SWAPS = ["good well", "much many", "little few", "less fewer", "say tell", "\u0433\u043e\u0434 \u043b\u0435\u0442", "\u0447\u0435\u043b\u043e\u0432\u0435\u043a \u043b\u044e\u0434\u0438",
  "\u0447\u0435\u043b\u043e\u0432\u0435\u043a \u043b\u044e\u0434\u0435\u0439", "\u0440\u0435\u0431\u0435\u043d\u043e\u043a \u0434\u0435\u0442\u0438", "\u0440\u0435\u0431\u0435\u043d\u043e\u043a \u0434\u0435\u0442\u0435\u0439", "\u0438\u0434\u0442\u0438 \u0448\u0435\u043b", "\u0438\u0434\u0442\u0438 \u0448\u043b\u0430", "\u0438\u0434\u0442\u0438 \u0448\u043b\u0438", "\u0434\u0435\u043d\u044c \u0434\u043d\u044f", "\u0434\u0435\u043d\u044c \u0434\u043d\u0435\u0439",
  "\u043b\u044e\u0434\u0438\u043d\u0430 \u043b\u044e\u0434\u0438", "\u0434\u0438\u0442\u0438\u043d\u0430 \u0434\u0456\u0442\u0438", "\u0440\u0456\u043a \u0440\u043e\u043a\u0456\u0432", "\u0440\u0456\u043a \u0440\u043e\u043a\u0438", "\u0456\u0442\u0438 \u0439\u0448\u043e\u0432", "\u0456\u0442\u0438 \u0439\u0448\u043b\u0430"].map((pair) => pair.split(" "));

// Words a rewording never trades for each other.
const ANTONYMS = [["win", "lose"], ["won", "lost"], ["buy", "sell"], ["increase", "decrease"], ["accept", "reject"],
  ["open", "close"], ["start", "stop"], ["more", "less"], ["more", "fewer"], ["all", "some"], ["always", "never"]];

const OPPOSITES = [["from", "to"], ["up", "down"], ["on", "off"], ["in", "out"], ["over", "under"]];

interface Atom {
  word: string;
  token: number;
  sentence: number;
  clause: number;
}

const CONTRACTED: Record<string, string> = {
  "n't": "not", "'m": "am", "'re": "are", "'ve": "have", "'ll": "will", "'d": "would",
};
const UNMARKED = set("dont doesnt didnt isnt arent wasnt werent havent hasnt couldnt shouldnt wouldnt");

function splitWord(word: string): string[] {
  const plain = word.replace(/\u0451/gu, "\u0435");
  if (CYRILLIC.test(plain)) return [plain];
  if (plain === "cannot" || plain === "can't") return ["can", "not"];
  if (plain === "won't") return ["will", "not"];
  if (plain === "shan't") return ["shall", "not"];
  if (plain === "let's") return ["let", "us"];
  if (UNMARKED.has(plain)) return [plain.slice(0, -2), "not"];
  const contracted = /^(.+?)(n't|'m|'re|'ve|'ll|'d)$/u.exec(plain);
  if (contracted) return [contracted[1], CONTRACTED[contracted[2]]];
  const s = /^(.+)'s$/u.exec(plain);
  if (!s) return [plain];
  return /^(it|he|she|that|there|what|where|who|how|here)$/u.test(s[1]) ? [s[1], "is"] : [s[1]];
}

function atoms(text: string, tokens: readonly EditToken[]): Atom[] {
  const result: Atom[] = [];
  let sentence = 0;
  let clause = 0;
  tokens.forEach((token, index) => {
    const gap = index ? text.slice(tokens[index - 1].end, token.start) : "";
    if (/[.!?\n]/u.test(gap)) sentence += 1;
    if (/[.!?\n,;:]/u.test(gap) || /^(and|but|\u0438|\u043d\u043e|\u0456|\u0430\u043b\u0435)$/u.test(token.normalized)) clause += 1;
    for (const word of splitWord(token.normalized)) result.push({ word, token: index, sentence, clause });
  });
  return result;
}

const keyCache = new Map<string, Set<string>>();

// The base forms a Latin word may come from: "liking", "buyed", "peoples".
function baseKeys(word: string): Set<string> {
  const cached = keyCache.get(word);
  if (cached) return cached;
  const stems = [word];
  for (const [ending, replacement] of [["ies", "y"], ["ied", "y"], ["es", ""], ["s", ""], ["ed", ""], ["ed", "e"],
    ["ing", ""], ["ing", "e"], ["ly", ""], ["ily", "y"], ["wards", ""], ["ward", ""], ["d", ""]]) {
    if (!word.endsWith(ending)) continue;
    const stem = word.slice(0, -ending.length) + replacement;
    if (stem.length >= 3 || stem.length === 2 && irregularForms(stem).length > 1) stems.push(stem);
    if (/([b-df-hj-np-tv-z])\1$/u.test(stem) && stem.length > 3) stems.push(stem.slice(0, -1));
  }
  const keys = new Set(stems.flatMap((stem) => irregularForms(stem)));
  if (keyCache.size > 5000) keyCache.clear();
  keyCache.set(word, keys);
  return keys;
}

// Russian and Ukrainian change the end of a word, rarely more than three letters.
function sameStem(left: string, right: string): boolean {
  const shortest = Math.min(left.length, right.length);
  if (shortest < 3) return false;
  let prefix = 0;
  while (prefix < shortest && left[prefix] === right[prefix]) prefix += 1;
  return prefix >= Math.max(3, shortest - 3) && Math.max(left.length, right.length) - prefix <= 3;
}

type Slip = (before: string, after: string) => boolean;

function sameWord(before: string, after: string, slip: Slip): boolean {
  if (before === after || slip(before, after)) return true;
  if (/\p{N}/u.test(before + after)) return false;
  const cyrillic = CYRILLIC.test(before);
  if (cyrillic !== CYRILLIC.test(after)) return false;
  const keysOf = (word: string) => cyrillic ? new Set([word]) : baseKeys(word);
  const from = keysOf(before);
  const to = keysOf(after);
  if (SWAPS.some(([a, b]) => from.has(a) && to.has(b) || from.has(b) && to.has(a))) return true;
  return cyrillic ? sameStem(before, after) : [...from].some((key) => to.has(key));
}

function isContent(word: string, numbers: ReadonlySet<string>): boolean {
  return !FUNCTION_WORDS.has(word) && !PERSONS[word] && !NEGATORS[word] && !MODALS[word] &&
    !numbers.has(word) && !NUMBER_FORMS[word];
}

function sorted(words: string[]): string {
  return words.sort().join(" ");
}

function numberValues(list: readonly Atom[], numbers: ReadonlySet<string>): string {
  return list.filter(({ word }) => numbers.has(word) || NUMBER_FORMS[word])
    .map(({ word }) => NUMBER_FORMS[word] ?? word).join(" ");
}

interface Negation {
  kind: string;
  anchor: string;
}

// "don't know nothing" is one negation, and so is Russian "never not".
function negations(list: readonly Atom[], numbers: ReadonlySet<string>): Negation[] {
  const found: { kind: string; at: number; clause: number }[] = [];
  list.forEach(({ word, clause }, at) => {
    const kind = NEGATORS[word];
    if (!kind) return;
    const same = found.filter((negation) => negation.clause === clause);
    if (CYRILLIC.test(word)) {
      const concord = same.find((negation) => CYRILLIC.test(list[negation.at].word) &&
        (list[negation.at].word === "\u043d\u0435") !== (word === "\u043d\u0435") &&
        [kind, negation.kind].some((value) => value === "neg" || value === "never"));
      if (concord) {
        if (word !== "\u043d\u0435") concord.kind = kind;
        return;
      }
    } else if (kind === "neg" || kind === "never") {
      const verbal = same.find((negation) => negation.kind === "not" && at - negation.at <= 5 &&
        !list.slice(negation.at + 1, at).some((atom) => atom.word === "just" || atom.word === "only"));
      if (verbal) {
        verbal.kind = kind === "never" ? "never" : "joined";
        return;
      }
    }
    // "nobody didn't call": the same, the other way round.
    const earlier = kind === "not" && same.find((negation) => negation.kind === "neg" && at - negation.at <= 2);
    if (earlier) {
      earlier.kind = "joined";
      return;
    }
    found.push({ kind, at, clause });
  });
  return found.map(({ kind, at }) => {
    const near = (atom: Atom) => atom.sentence === list[at].sentence && isContent(atom.word, numbers);
    const anchor = list.slice(at + 1).find(near) ?? list.slice(0, at).reverse().find(near);
    return { kind: kind === "not" || kind === "joined" ? "neg" : kind, anchor: anchor?.word ?? "" };
  });
}

function sameNegations(before: Negation[], after: Negation[], cleaned: readonly Atom[], slip: Slip): boolean {
  if (sorted(before.map(({ kind }) => kind)) !== sorted(after.map(({ kind }) => kind))) return false;
  const free = [...after];
  // What was negated must still be the negated thing, when its word survived.
  for (const { kind, anchor } of before) {
    if (!anchor || !cleaned.some(({ word }) => sameWord(anchor, word, slip))) continue;
    const at = free.findIndex((other) => other.kind === kind && sameWord(anchor, other.anchor, slip));
    if (at < 0) return false;
    free.splice(at, 1);
  }
  return true;
}

function persons(list: readonly Atom[]): string[] {
  return list.map(({ word }) => PERSONS[word]).filter(Boolean);
}

// Nobody new appears, and "he ... she" never turns into "she ... he".
function samePeople(before: readonly Atom[], after: readonly Atom[]): boolean {
  const original = persons(before);
  const revised = persons(after);
  if (revised.some((person) => !original.includes(person))) return false;
  const gendered = (list: string[]) => list.filter((person) => person === "3m" || person === "3f")
    .filter((person, index, all) => person !== all[index - 1]);
  const source = gendered(original);
  const target = gendered(revised);
  if (source.length && !target.length && new Set(source).size > 1) return false;
  let at = 0;
  for (const person of source) if (person === target[at]) at += 1;
  return at === target.length;
}

// "I will send you" never turns into "you will send me": who does a thing stays.
const SUBJECTS = new Set("i we you he she they \u044f \u043c\u044b \u0442\u044b \u0432\u044b \u043e\u043d \u043e\u043d\u0430 \u043e\u043d\u0438 \u043c\u0438 \u0442\u0438 \u0432\u0438 \u0432\u0456\u043d \u0432\u043e\u043d\u0430 \u0432\u043e\u043d\u0438".split(" "));

function sameDoers(before: readonly Atom[], after: readonly Atom[], numbers: ReadonlySet<string>, slip: Slip): boolean {
  const doings = (list: readonly Atom[]) => list.flatMap(({ word, clause }, at) => {
    if (!SUBJECTS.has(word)) return [];
    const next = list.slice(at + 1).find((atom) => atom.clause !== clause || PERSONS[atom.word] ||
      isContent(atom.word, numbers));
    return next && next.clause === clause && !PERSONS[next.word] ? [{ who: PERSONS[word], what: next.word }] : [];
  });
  const original = doings(before);
  return doings(after).every(({ who, what }) => {
    const said = original.filter((doing) => sameWord(doing.what, what, slip));
    if (!said.length || said.some((doing) => doing.who === who)) return true;
    // "my friend and me we went": the second subject only repeats the first.
    return said.every((doing) => doing.who === "1p" || doing.who === "3p") && persons(before).includes(who);
  });
}

function tradedAntonym(before: readonly Atom[], after: readonly Atom[], slip: Slip): boolean {
  const has = (list: readonly Atom[], word: string) => list.some((atom) => sameWord(word, atom.word, slip));
  return ANTONYMS.some(([a, b]) => [[a, b], [b, a]].some(([from, to]) =>
    has(before, from) && !has(before, to) && has(after, to) && !has(after, from)));
}

function opposedDirection(before: readonly Atom[], after: readonly Atom[], numbers: ReadonlySet<string>): boolean {
  const phrases = (list: readonly Atom[]) => new Set(list.flatMap(({ word }, at) => {
    const next = list.slice(at + 1, at + 4).find((atom) => isContent(atom.word, numbers) || numbers.has(atom.word));
    return next ? [`${word} ${next.word}`] : [];
  }));
  const original = phrases(before);
  const revised = phrases(after);
  return OPPOSITES.some(([a, b]) => [[a, b], [b, a]].some(([from, to]) => [...original].some((phrase) => {
    const [word, object] = phrase.split(" ");
    return word === from && revised.has(`${to} ${object}`) && !original.has(`${to} ${object}`) &&
      !revised.has(phrase);
  })));
}

function longestRise(values: readonly number[]): number {
  const tails: number[] = [];
  for (const value of values) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (tails[middle] < value) low = middle + 1;
      else high = middle;
    }
    tails[low] = value;
  }
  return tails.length;
}

// Every name the speaker said, in the same order.
function keptNames(names: readonly string[], cleaned: readonly Atom[], slip: Slip): boolean {
  let at = 0;
  for (const spoken of names) {
    const name = splitWord(spoken)[0];
    if (FUNCTION_WORDS.has(name) || PERSONS[name] || NEGATORS[name] || MODALS[name]) continue;
    while (at < cleaned.length && !sameWord(name, cleaned[at].word, slip)) at += 1;
    if (at === cleaned.length) return false;
    at += 1;
  }
  return true;
}

export interface EditCheck {
  level: EditLevel;
  transcript: string;
  text: string;
  spoken: readonly EditToken[];
  cleaned: readonly EditToken[];
  // Token positions the speaker merely repeated, and filler sounds.
  droppable: ReadonlySet<number>;
  spokenNames: readonly string[];
  addedNames: readonly string[];
  numbers: ReadonlySet<string>;
  slip: Slip;
}

export function keepsMeaning(check: EditCheck): boolean {
  const { level, numbers, slip, droppable } = check;
  const before = atoms(check.transcript, check.spoken);
  const after = atoms(check.text, check.cleaned);

  if (numberValues(before, numbers) !== numberValues(after, numbers)) return false;
  const anchored = (list: readonly Atom[], table: Record<string, string>) =>
    sorted(list.map(({ word }) => table[word] ?? "").filter(Boolean));
  if (anchored(before, MODALS) !== anchored(after, MODALS) || anchored(before, ANCHORS) !== anchored(after, ANCHORS)) {
    return false;
  }
  if (!sameNegations(negations(before, numbers), negations(after, numbers), after, slip)) return false;
  if (!samePeople(before, after) || !sameDoers(before, after, numbers, slip) ||
    opposedDirection(before, after, numbers) || tradedAntonym(before, after, slip)) return false;
  if (!keptNames(check.spokenNames, after, slip)) return false;
  if (check.addedNames.some((name) => {
    const word = splitWord(name)[0];
    return !FUNCTION_WORDS.has(word) && !PERSONS[word] && !before.some((atom) => sameWord(atom.word, word, slip));
  })) return false;

  const source = before.filter(({ word }) => isContent(word, numbers));
  const target = after.filter(({ word }) => isContent(word, numbers));
  const used = new Set<number>();
  const matches: { from: Atom; to: number }[] = [];
  const missing: Atom[] = [];
  let previous = -1;
  for (const atom of source) {
    let found = -1;
    for (let step = 1; step <= target.length; step += 1) {
      const at = (previous + step) % target.length;
      if (!used.has(at) && sameWord(atom.word, target[at].word, slip)) {
        found = at;
        break;
      }
    }
    if (found < 0) {
      const pair = DISCOURSE_PAIRS.some((phrase) => check.transcript.toLowerCase().includes(phrase) &&
        phrase.split(" ").includes(atom.word));
      // A filler or a repeated word may go.
      if (!DISCOURSE.has(atom.word) && !pair && !droppable.has(atom.token)) missing.push(atom);
      continue;
    }
    used.add(found);
    previous = found;
    matches.push({ from: atom, to: found });
  }
  const added = target.filter((_, at) => !used.has(at));

  if (level === "grammar") {
    // "make homework" becomes "do homework", "have went" becomes "have been":
    // the new verb is a helper word and is not counted.
    const has = (list: readonly Atom[], pattern: RegExp) => list.some(({ word }) => pattern.test(word));
    const DO = /^(do|does|did|done)$/u;
    const swapped = (atom: Atom) => has(after, DO) && sameWord("make", atom.word, slip) ||
      has(after, /^been$/u) && sameWord("go", atom.word, slip);
    if (missing.some((atom) => !swapped(atom))) return false;
    if (added.some((atom) => !(has(before, DO) && sameWord("make", atom.word, slip)))) return false;
    const ordered = matches.filter(({ from }) => !MOVABLE.has(from.word)).map(({ to }) => to);
    return ordered.length - longestRise(ordered) <= Math.max(1, Math.floor(ordered.length / 5));
  }

  // A rephrasing swaps words, but adds no more than it replaces and keeps
  // most of what was said.
  if (added.length > missing.length + 1 || added.length > Math.max(2, Math.ceil(source.length * 0.4))) return false;
  if (missing.length > Math.ceil(source.length / 2) ||
    missing.length - added.length > Math.max(2, Math.floor(source.length / 5))) return false;
  const sentences = new Map<number, { all: number; known: number }>();
  target.forEach(({ sentence }, at) => {
    const count = sentences.get(sentence) ?? { all: 0, known: 0 };
    count.all += 1;
    if (used.has(at)) count.known += 1;
    sentences.set(sentence, count);
  });
  return [...sentences.values()].every(({ all, known }) => all < 2 || known * 2 >= all);
}
