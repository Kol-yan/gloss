// Fix grammar and Rephrase: an edit is accepted unless it shows a clear sign of
// harm. Ordinary words may be added, dropped, moved or replaced; the prompt, not
// this check, keeps the model from rewording. Refused are: another number, unit,
// date, name, address or language; a negation, condition, person or direction
// turned around; an answer in place of the edit; a large part lost or invented.
import { irregularForms } from "../practice/word-forms";
import { editDistance } from "@/shared/writing/word-distance";
import { changedFact, corrected, dateOf, numberOf, unitOf } from "./edit-facts";

const set = (words: string) => new Set(words.split(" "));
const CYRILLIC = /\p{Script=Cyrillic}/u;
const LATIN = /\p{Script=Latin}/u;

// Words that carry no idea of their own: a correction moves them freely.
const LIGHT = set(
  "a an the of to in on at for with by from since until till about into onto over under up down off out during " +
  "through as than am is are was were be been being do does did done doing have has had having get got will would " +
  "shall should can could may might must and but so then that which this these those there here it its itself some any " +
  "anything anybody anyone let let's very really just also too even quite still already only now well like actually " +
  "basically okay ok yeah oh maybe perhaps please thing things want wanted say said tell told think thought know mean " +
  "sure believe guess hope need possible able who what when where why how whether if or because before after " +
  "\u0432 \u0432\u043e \u043d\u0430 \u0441 \u0441\u043e \u043a \u043a\u043e \u0443 \u043f\u043e \u0437\u0430 \u0438\u0437 \u043e \u043e\u0431 \u0434\u043b\u044f \u043e\u0442 \u0434\u043e \u0438 \u0430 \u043d\u043e \u0436\u0435 \u043b\u0438 \u0431\u044b \u0447\u0442\u043e \u044d\u0442\u043e \u0442\u043e \u0442\u0430\u043a \u0432\u043e\u0442 \u043d\u0443 \u0442\u0438\u043f\u0430 \u043a\u043e\u0440\u043e\u0447\u0435 \u0437\u043d\u0430\u0447\u0438\u0442 \u0443\u0436\u0435 \u0435\u0449\u0451 \u0435\u0449\u0435 " +
  "\u043e\u0447\u0435\u043d\u044c \u0442\u043e\u0436\u0435 \u0442\u0430\u043a\u0436\u0435 \u043f\u0440\u043e\u0441\u0442\u043e \u043a\u0430\u043a \u043a\u043e\u0433\u0434\u0430 \u0433\u0434\u0435 \u0435\u0441\u043b\u0438 \u0438\u043b\u0438 \u043f\u043e\u0441\u043b\u0435 \u043f\u0435\u0440\u0435\u0434 \u043f\u043e\u0442\u043e\u043c\u0443 \u0445\u043e\u0447\u0443 \u0445\u043e\u0442\u0435\u043b \u0445\u043e\u0442\u0435\u043b\u0430 \u0441\u043a\u0430\u0437\u0430\u0442\u044c \u0434\u0443\u043c\u0430\u044e \u043a\u0430\u0436\u0435\u0442\u0441\u044f \u043c\u043e\u0436\u043d\u043e \u043d\u0430\u0434\u043e \u043d\u0443\u0436\u043d\u043e " +
  "\u0431\u044b\u0442\u044c \u0431\u0443\u0434\u0443 \u0431\u0443\u0434\u0435\u0442 \u0431\u0443\u0434\u0435\u043c \u0431\u0443\u0434\u0443\u0442 \u0431\u044b\u043b \u0431\u044b\u043b\u0430 \u0431\u044b\u043b\u043e \u0431\u044b\u043b\u0438 \u044d\u0442\u043e\u0442 \u044d\u0442\u0430 \u044d\u0442\u0438 \u044d\u0442\u043e\u0433\u043e \u044d\u0442\u043e\u0439 " +
  "\u0456 \u0439 \u0442\u0430 \u0430\u043b\u0435 \u0437 \u0456\u0437 \u0437\u0456 \u0432\u0456\u0434 \u043f\u0440\u043e \u0449\u043e \u0446\u0435 \u0432\u0436\u0435 \u0449\u0435 \u0434\u0443\u0436\u0435 \u0442\u0435\u0436 \u0442\u0430\u043a\u043e\u0436 \u044f\u043a \u043a\u043e\u043b\u0438 \u0434\u0435 \u044f\u043a\u0449\u043e \u0430\u0431\u043e \u043f\u0456\u0441\u043b\u044f \u0431\u043e \u0445\u043e\u0447\u0443 \u0442\u0440\u0435\u0431\u0430 \u043f\u043e\u0442\u0440\u0456\u0431\u043d\u043e \u043c\u043e\u0436\u043d\u0430 " +
  "\u0431\u0443\u0442\u0438 \u0431\u0443\u0434\u0435 \u0431\u0443\u0434\u0443\u0442\u044c \u0431\u0443\u0432 \u0431\u0443\u043b\u0430 \u0431\u0443\u043b\u043e \u0431\u0443\u043b\u0438 \u0446\u0435\u0439 \u0446\u044f \u0446\u0456",
);

const PERSONS: Record<string, string> = {};
for (const [person, words] of [
  ["I", "i me my mine myself \u044f \u043c\u0435\u043d\u044f \u043c\u043d\u0435 \u043c\u043d\u043e\u0439 \u043c\u0456\u0439 \u043c\u0435\u043d\u0456 \u043c\u0435\u043d\u0435 \u043c\u043d\u043e\u044e"],
  ["we", "we us our ours ourselves \u043c\u044b \u043d\u0430\u0441 \u043d\u0430\u043c \u043d\u0430\u043c\u0438 \u043c\u0438"],
  ["you", "you your yours yourself \u0442\u044b \u0442\u0435\u0431\u044f \u0442\u0435\u0431\u0435 \u0442\u043e\u0431\u043e\u0439 \u0432\u044b \u0432\u0430\u0441 \u0432\u0430\u043c \u0432\u0430\u043c\u0438 \u0442\u0438 \u0442\u043e\u0431\u0456 \u0442\u043e\u0431\u043e\u044e \u0432\u0438"],
  ["he", "he him his himself \u043e\u043d \u0435\u0433\u043e \u0435\u043c\u0443 \u043d\u0438\u043c \u043d\u0451\u043c \u043d\u0435\u043c \u043d\u0435\u0433\u043e \u043d\u0435\u043c\u0443 \u0432\u0456\u043d \u0439\u043e\u0433\u043e \u0439\u043e\u043c\u0443 \u043d\u044c\u043e\u0433\u043e \u043d\u044c\u043e\u043c\u0443"],
  ["she", "she her hers herself \u043e\u043d\u0430 \u0435\u0435 \u0435\u0439 \u043d\u0435\u0439 \u043d\u0435\u0435 \u043d\u0435\u044e \u0432\u043e\u043d\u0430 \u0457\u0457 \u0457\u0439 \u043d\u0435\u0457"],
  ["they", "they them their theirs themselves \u043e\u043d\u0438 \u0438\u0445 \u0438\u043c \u0438\u043c\u0438 \u043d\u0438\u0445 \u043d\u0438\u043c\u0438 \u0432\u043e\u043d\u0438 \u0457\u0445 \u0457\u043c"],
]) for (const word of words.split(" ")) PERSONS[word] = person;

const SUBJECTS = set("i we you he she they \u044f \u043c\u044b \u0442\u044b \u0432\u044b \u043e\u043d \u043e\u043d\u0430 \u043e\u043d\u0438 \u043c\u0438 \u0442\u0438 \u0432\u0438 \u0432\u0456\u043d \u0432\u043e\u043d\u0430 \u0432\u043e\u043d\u0438");
const NEGATORS = set(
  "not no nothing nobody none nowhere neither nor never without hardly scarcely barely rarely seldom unless " +
  "\u043d\u0435 \u043d\u0435\u0442 \u043d\u0438 \u043d\u0438\u043a\u043e\u0433\u0434\u0430 \u043d\u0438\u043a\u0442\u043e \u043d\u0438\u0447\u0442\u043e \u043d\u0438\u0447\u0435\u0433\u043e \u043d\u0435\u043b\u044c\u0437\u044f \u0431\u0435\u0437 \u043d\u0435\u043c\u0430\u0454 \u043d\u0435\u043c\u0430 \u043d\u0456 \u043d\u0456\u043a\u043e\u043b\u0438 \u043d\u0456\u0445\u0442\u043e \u043d\u0456\u0449\u043e \u043d\u0456\u0447\u043e\u0433\u043e \u0430\u043d\u0456",
);

// Two words that never stand for each other. Cyrillic entries are word beginnings.
const OPPOSITES = [
  "before after", "cancel keep", "buy sell", "win lose", "accept reject", "approve reject", "open close", "start stop",
  "start finish", "increase decrease", "increase reduce", "raise lower", "more less", "more fewer", "all some", "always never",
  "must may", "early late", "first last", "add remove", "enable disable", "push pull", "cheap expensive", "good bad",
  "hot cold", "same different", "remember forget", "pass fail", "love hate", "left right", "above below", "true false",
  "inside outside", "big small", "high low", "arrive leave", "before since", "everybody nobody", "up down", "on off",
  "\u043a\u0443\u043f \u043f\u0440\u043e\u0434\u0430", "\u0434\u043e \u043f\u043e\u0441\u043b\u0435", "\u043f\u0435\u0440\u0435\u0434 \u043f\u043e\u0441\u043b\u0435", "\u0434\u043e \u043f\u0456\u0441\u043b\u044f", "\u043f\u0435\u0440\u0435\u0434 \u043f\u0456\u0441\u043b\u044f", "\u043e\u0442\u043a\u0440 \u0437\u0430\u043a\u0440", "\u0432\u0456\u0434\u043a\u0440 \u0437\u0430\u043a\u0440", "\u0432\u043a\u043b\u044e\u0447 \u0432\u044b\u043a\u043b\u044e\u0447",
  "\u0443\u0432\u0456\u043c\u043a \u0432\u0438\u043c\u043a", "\u043d\u0430\u0447\u0430\u043b \u0437\u0430\u043a\u043e\u043d\u0447\u0438\u043b", "\u043e\u0442\u043c\u0435\u043d \u043e\u0441\u0442\u0430\u0432", "\u0441\u043a\u0430\u0441\u0443 \u0437\u0430\u043b\u0438\u0448", "\u043f\u0440\u0438\u043d\u044f\u043b \u043e\u0442\u043a\u043b\u043e\u043d", "\u043f\u0440\u0438\u0439\u043d\u044f \u0432\u0456\u0434\u0445\u0438\u043b", "\u0434\u0435\u0448\u0435\u0432 \u0434\u043e\u0440\u043e\u0433", "\u0434\u0435\u0448\u0435\u0432 \u0434\u043e\u0440\u043e\u0436",
  "\u0445\u043e\u0440\u043e\u0448 \u043f\u043b\u043e\u0445", "\u0440\u0430\u043d\u044c\u0448\u0435 \u043f\u043e\u0437\u0436\u0435", "\u0440\u0430\u043d\u0456\u0448\u0435 \u043f\u0456\u0437\u043d\u0456\u0448\u0435", "\u0431\u043e\u043b\u044c\u0448\u0435 \u043c\u0435\u043d\u044c\u0448\u0435", "\u0431\u0456\u043b\u044c\u0448\u0435 \u043c\u0435\u043d\u0448\u0435", "\u0434\u043e\u0431\u0430\u0432 \u0443\u0434\u0430\u043b", "\u0434\u043e\u0434\u0430\u0442 \u0432\u0438\u0434\u0430\u043b", "\u0432\u0441\u0435\u0433\u0434\u0430 \u043d\u0438\u043a\u043e\u0433\u0434\u0430",
].map((pair) => pair.split(" "));

const CONDITION = set(
  "if unless when whenever once whether provided should had without as depending otherwise " +
  "\u0435\u0441\u043b\u0438 \u043a\u043e\u0433\u0434\u0430 \u0440\u0430\u0437 \u043f\u0440\u0438 \u043b\u0438 \u044f\u043a\u0449\u043e \u043a\u043e\u043b\u0438 \u043f\u0440\u0438 \u0447\u0438",
);
const ASKING = set("who what when where why how which whether if tell ask know show explain wonder \u043a\u0442\u043e \u0447\u0442\u043e \u043a\u043e\u0433\u0434\u0430 \u0433\u0434\u0435 \u043f\u043e\u0447\u0435\u043c\u0443 \u043a\u0430\u043a \u0441\u043a\u043e\u043b\u044c\u043a\u043e \u043a\u0430\u043a\u043e\u0439 " +
  "\u0440\u0430\u0441\u0441\u043a\u0430\u0436\u0438 \u0441\u043a\u0430\u0436\u0438 \u0445\u0442\u043e \u0449\u043e \u043a\u043e\u043b\u0438 \u0434\u0435 \u0447\u043e\u043c\u0443 \u0441\u043a\u0456\u043b\u044c\u043a\u0438");
const REPLY = /^(?:dear |\u0443\u0432\u0430\u0436\u0430\u0435\u043c|\u0448\u0430\u043d\u043e\u0432\u043d|i(?:'m| am) sorry|sorry, (?:but )?i can|i can(?:'t|not) (?:help|assist)|as an ai|sure[,!]|certainly[,!]|of course[,!]|here(?:'s| is| are) (?:the|a|your|some)|\u043a\u043e\u043d\u0435\u0447\u043d\u043e[,!]|\u0432\u043e\u0442 (?:\u0432\u0430\u0448|\u0442\u0432\u043e\u0439|\u0442\u0435\u043a\u0441\u0442|\u043d\u0435\u0441\u043a\u043e\u043b\u044c\u043a\u043e))/iu;

interface Word {
  word: string;
  clause: number;
  sentence: number;
  // Capitalized inside a sentence, or an acronym anywhere.
  name: boolean;
  start: number;
}

const APOSTROPHES = /[’ʼ]/gu;

function readWords(text: string): Word[] {
  const words: Word[] = [];
  let clause = 0;
  let sentence = 0;
  let end = 0;
  for (const match of text.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’ʼ][\p{L}\p{M}\p{N}]+)*/gu)) {
    const gap = text.slice(end, match.index);
    end = match.index + match[0].length;
    if (/[.!?\n]/u.test(gap)) sentence += 1;
    const full = match[0].normalize("NFC").toLowerCase().replace(APOSTROPHES, "'").replace(/\u0451/gu, "\u0435");
    if (/[.!?\n,;:]/u.test(gap) || /^(?:and|but|because|\u0438|\u043d\u043e|\u0430|\u0456|\u0430\u043b\u0435)$/u.test(full)) clause += 1;
    const negated = /^(.+)n't$/u.exec(full)?.[1] ?? /^(do|does|did|is|are|was|were|have|has|had|could|should|would)nt$|^(ca)n(?:no)?t$/u.exec(full)?.slice(1).find(Boolean);
    const parts = negated ? [({ ca: "can", wo: "will", sha: "shall" } as Record<string, string>)[negated] ?? negated, "not"]
      : CYRILLIC.test(full) ? [full] : full.split("'").slice(0, 1);
    const name = /^\p{Lu}[\p{Lu}\p{N}]+$/u.test(match[0]) ? !/^(?:OK|AM|PM|TV)$/u.test(match[0])
      : /^\p{Lu}[\p{L}\p{M}]/u.test(match[0]) && words.length > 0 && /^[\s,\-\u2010-\u2014]*$/u.test(gap);
    for (const word of parts) words.push({ word, clause, sentence, start: match.index, name: name && isIdea(word) && !dateOf(word) });
  }
  return words;
}

const formCache = new Map<string, Set<string>>();

function forms(word: string): Set<string> {
  const cached = formCache.get(word);
  if (cached) return cached;
  const stems = [word];
  for (const [ending, replacement] of [["ies", "y"], ["ied", "y"], ["es", ""], ["s", ""], ["ed", ""], ["ed", "e"], ["d", ""],
    ["ing", ""], ["ing", "e"], ["ly", ""], ["ily", "y"], ["er", ""], ["est", ""], ["er", "e"], ["est", "e"]]) {
    if (!word.endsWith(ending)) continue;
    const stem = word.slice(0, -ending.length) + replacement;
    if (stem.length >= 3) stems.push(stem);
    if (/([b-df-hj-np-tv-z])\1$/u.test(stem) && stem.length > 3) stems.push(stem.slice(0, -1));
  }
  const all = new Set(stems.flatMap((stem) => irregularForms(stem)));
  if (formCache.size > 5000) formCache.clear();
  formCache.set(word, all);
  return all;
}

/** One word in two grammatical forms: "buyed" and "bought". */
export function sameWord(left: string, right: string): boolean {
  if (left === right) return true;
  if (CYRILLIC.test(left) !== CYRILLIC.test(right)) return false;
  if (!CYRILLIC.test(left)) return [...forms(left)].some((form) => forms(right).has(form));
  const shortest = Math.min(left.length, right.length);
  let prefix = 0;
  while (prefix < shortest && left[prefix] === right[prefix]) prefix += 1;
  return prefix >= Math.max(3, shortest - 3) && Math.max(left.length, right.length) - prefix <= 4;
}

const isIdea = (word: string) => word.length > 1 && !LIGHT.has(word) && !PERSONS[word] && !NEGATORS.has(word) && !/\p{N}/u.test(word) &&
  numberOf(word) === undefined && !unitOf(word);
const holds = (words: readonly Word[], word: string) => words.some((other) => sameWord(word, other.word));
const NEGATIVE_PREFIX = /^(?:un|in|im|ir|dis|non)(?=\p{L}{4})/u;

interface Negation {
  first?: string;
  reach: string[];
}

function negations(words: readonly Word[]): Negation[] {
  return words.flatMap(({ word, clause, sentence }, at) => {
    if (!NEGATORS.has(word)) return [];
    const next = words[at + 1];
    // "no, wait", "or not", "not only": nothing is denied.
    if ((word === "no" || word === "\u043d\u0435\u0442" || word === "\u043d\u0456") && next && next.word !== "one" &&
      (LIGHT.has(next.word) || PERSONS[next.word] || next.clause !== clause || /^(?:wait|sorry|\u043b\u0443\u0447\u0448\u0435|\u043a\u0440\u0430\u0449\u0435|\u0434\u0430\u0432\u0430\u0439)$/u.test(next.word))) return [];
    if (next?.word === "only" || next?.word === "\u0442\u043e\u043b\u044c\u043a\u043e" || next?.word === "\u0442\u0456\u043b\u044c\u043a\u0438") return [];
    if (/^(?:or|\u0438\u043b\u0438|\u0430\u0431\u043e)$/u.test(words[at - 1]?.word ?? "") && next?.clause !== clause) return [];
    // Speech has no commas: the denial ends where the next subject or denial begins.
    const reach: string[] = [];
    for (const other of words.slice(at + 1)) {
      if (other.sentence !== sentence || reach.length === 3 ||
        reach.length && (other.clause !== clause || SUBJECTS.has(other.word) || other.word === "it" || NEGATORS.has(other.word))) break;
      if (isIdea(other.word)) reach.push(other.word);
    }
    // "nobody told me nothing" denies once.
    const again = words.slice(Math.max(0, at - (word === "not" || word === "\u043d\u0435" ? 3 : 6)), at).some((other) =>
      other.clause === clause && NEGATORS.has(other.word) && !/^(?:without|\u0431\u0435\u0437)$/u.test(other.word));
    return [{ first: again ? undefined : reach[0], reach }];
  });
}

// What was denied is still denied, and nothing else is.
function turnedNegation(before: readonly Word[], after: readonly Word[]): boolean {
  const denied = negations(before);
  const kept = negations(after);
  const oneSided = (from: Negation[], to: Negation[], source: readonly Word[], target: readonly Word[]) => {
    // "not possible" and "impossible", "not good" and "bad" say the same.
    const inOneWord = (word: string) => target.some((other) => NEGATIVE_PREFIX.test(other.word) &&
      sameWord(other.word.replace(NEGATIVE_PREFIX, ""), word)) || OPPOSITES.some(([a, b]) =>
      sameWord(a, word) && holds(target, b) || sameWord(b, word) && holds(target, a));
    if (from.length && !to.length) {
      return !from.some(({ first }) => first && inOneWord(first)) &&
        !target.some(({ word }) => NEGATIVE_PREFIX.test(word) && !holds(source, word));
    }
    return from.some(({ first, reach: own }) => first !== undefined && holds(target, first) && !inOneWord(first) &&
      !to.some(({ reach }) => reach.some((word) => own.some((other) => sameWord(word, other)))) &&
      // A word said twice may be denied once and affirmed once.
      source.filter(({ word }) => sameWord(word, first)).length === 1);
  };
  const appeared = !denied.length && !kept.length && [[before, after], [after, before]].some(([from, to]) =>
    from.some(({ word }) => NEGATIVE_PREFIX.test(word) && !holds(to, word) && holds(to, word.replace(NEGATIVE_PREFIX, ""))));
  return appeared || oneSided(denied, kept, before, after) || oneSided(kept, denied, after, before);
}

function tradedOpposite(before: readonly Word[], after: readonly Word[]): boolean {
  const has = (words: readonly Word[], entry: string) => words.some(({ word }) => CYRILLIC.test(entry) && entry.length > 2
    ? word.startsWith(entry) : LIGHT.has(entry) || entry.length <= 4 ? word === entry || !LIGHT.has(entry) && sameWord(entry, word)
      : sameWord(entry, word));
  // "not expensive" may become "cheap".
  if (negations(before).length !== negations(after).length) return false;
  return OPPOSITES.some(([a, b]) => [[a, b], [b, a]].some(([from, to]) =>
    has(before, from) && !has(before, to) && has(after, to) && !has(after, from)));
}

function turnedPeople(before: readonly Word[], after: readonly Word[]): boolean {
  const genders = (words: readonly Word[]) => words.map(({ word }) => PERSONS[word])
    .filter((person) => person === "he" || person === "she").filter((person, at, all) => person !== all[at - 1]);
  const written = genders(after);
  let at = 0;
  for (const person of genders(before)) if (person === written[at]) at += 1;
  if (at < written.length) return true;
  // Who does a thing, and to whom, by the word for the thing.
  const roles = (words: readonly Word[]) => words.flatMap(({ word, clause }, index) => {
    if (!isIdea(word)) return [];
    let from = index - 1;
    while (from >= 0 && words[from].clause === clause && !PERSONS[words[from].word] && !isIdea(words[from].word)) from -= 1;
    const doer = words[from]?.clause === clause && SUBJECTS.has(words[from].word) ? PERSONS[words[from].word] : undefined;
    return [{ word, doer, target: PERSONS[words[index + 1]?.word ?? ""] }];
  });
  const original = roles(before);
  return roles(after).some(({ word, doer, target }) => {
    const same = original.filter((role) => sameWord(role.word, word));
    const other = (key: "doer" | "target", value?: string) => value !== undefined && same.length > 0 &&
      same.every((role) => role[key] !== undefined && role[key] !== value);
    // "my friend and me we went": the second subject repeats the first.
    return other("doer", doer) && target !== undefined && same.every((role) => role.target !== target) ||
      other("doer", doer) && !same.some((role) => role.doer === "we" || role.doer === "they") ||
      other("target", target) && same.some((role) => role.target === "I" || role.target === "you") && target !== "they";
  });
}

// "Anna called Mark" and "Mark called Anna".
function turnedAround(before: readonly Word[], after: readonly Word[]): boolean {
  const ideas = (words: readonly Word[]) => words.filter(({ word }) => isIdea(word)).map(({ word }) => word);
  const from = ideas(before);
  const to = ideas(after);
  if (after.some(({ word }) => word === "by")) return false;
  const inOrder = (a: string, b: string, c: string) => to.some((word, at) => sameWord(word, a) &&
    sameWord(to[at + 1] ?? "", b) && sameWord(to[at + 2] ?? "", c));
  return from.some((word, at) => at + 2 < from.length && !sameWord(word, from[at + 2]) &&
    inOrder(from[at + 2], from[at + 1], word) && !inOrder(word, from[at + 1], from[at + 2]));
}

function lostOrInvented(before: readonly Word[], after: readonly Word[]): boolean {
  const said = before.filter(({ word }) => isIdea(word));
  const written = after.filter(({ word }) => isIdea(word));
  const unknown = written.filter(({ word }) => !holds(before, word));
  const missing = said.filter(({ word }) => !holds(after, word));
  if (said.length > 1 && written.length && unknown.length === written.length && missing.length === said.length) return true;
  if (unknown.length > 2 && unknown.length * 3 >= written.length * 2 && missing.length * 3 >= said.length * 2) return true;
  const extra = unknown.length - missing.length;
  if (extra > 1 && extra * 4 > said.length) return true;
  // A whole sentence nobody said.
  if (extra > 0 && unknown.some(({ sentence }) => {
    const own = written.filter((word) => word.sentence === sentence);
    return own.length > 1 && own.every((word) => unknown.includes(word));
  })) return true;
  // A thought dropped: several ideas in a row, with nothing in their place.
  let run = 0;
  for (const word of said) {
    run = missing.includes(word) ? run + 1 : 0;
    if (run > 2 && unknown.length * 2 < run) return true;
  }
  return false;
}

function otherLanguage(before: readonly Word[], after: readonly Word[]): boolean {
  const count = (words: readonly Word[], script: RegExp) => words.filter(({ word }) => script.test(word)).length;
  const joined = (words: readonly Word[]) => words.map(({ word }) => word).join(" ");
  const [from, to] = [joined(before), joined(after)];
  if ([[/[\u044b\u044d\u044a]/u, /[\u0456\u0457\u0454\u0491]/u], [/[\u0456\u0457\u0454\u0491]/u, /[\u044b\u044d\u044a]/u]].some(([own, other]) =>
    own.test(from) && !other.test(from) && other.test(to))) return true;
  return [CYRILLIC, LATIN].some((script) => count(before, script) > 0 && count(after, script) * 4 < count(before, script)) ||
    count(before, CYRILLIC) === 0 && count(after, CYRILLIC) > 0 ||
    // Russian speech may name "Docker" or "Zoom" in Latin letters, but not turn into English.
    count(before, LATIN) === 0 && count(after, LATIN) * 4 > after.length;
}

function answered(before: readonly Word[], after: readonly Word[], transcript: string, text: string): boolean {
  const reply = REPLY.exec(text)?.[0].toLowerCase().replace(/[\s,!]+$/u, "");
  if (reply && !transcript.toLowerCase().includes(reply)) return true;
  const opening = before.find(({ word }) => !/^(?:um|uh|erm?|hmm|so|well|and|okay|ok|hey|hello|hi|please|\u043d\u0443|\u044d\u044d\u044d?|\u0430)$/u.test(word))?.word ?? "";
  const asks = transcript.includes("?") || !/^\W*don'?t\b/iu.test(transcript) &&
    /^(?:who|what|when|where|why|how|which|is|are|was|were|can|could|should|would|do|does|did|will|have|has|\u043a\u0442\u043e|\u0447\u0442\u043e|\u043a\u043e\u0433\u0434\u0430|\u0433\u0434\u0435|\u043f\u043e\u0447\u0435\u043c\u0443|\u043a\u0430\u043a|\u0441\u043a\u043e\u043b\u044c\u043a\u043e|\u0447\u0438|\u0445\u0442\u043e|\u0449\u043e|\u043a\u043e\u043b\u0438|\u0434\u0435|\u0447\u043e\u043c\u0443|\u0441\u043a\u0456\u043b\u044c\u043a\u0438)$/u.test(opening) ||
    /\b(?:(?:tell|show) me|know|ask) (?:who|what|when|where|why|how|if|whether)\b/iu.test(transcript);
  return asks && !text.includes("?") && !after.some(({ word }) => word === "please" || ASKING.has(word));
}

const SOUNDS = Object.fromEntries("\u0431=b \u0432=v \u0433=g \u0434=d \u0436=j \u0437=z \u043a=k \u043b=l \u043c=m \u043d=n \u043f=p \u0440=r \u0441=s \u0442=t \u0444=f \u0446=s \u0447=c".split(" ").map((pair) => pair.split("=")));
/** "\u0434\u043e\u043a\u0435\u0440" and "Docker" by their consonants. */
const sounds = (word: string) => [...word.replace(/x/gu, "ks").replace(/ck?/gu, "k").replace(/w/gu, "v")]
  .map((letter) => CYRILLIC.test(letter) ? SOUNDS[letter] ?? "" : letter).join("").replace(/[^b-df-gj-np-tvz]/gu, "").replace(/(.)\1/gu, "$1");

function otherName(before: readonly Word[], after: readonly Word[], transcript: string, hints: ReadonlySet<string>): boolean {
  const squashed = (words: readonly Word[]) => words.map(({ word }) => word).join("");
  const [spoken, written] = [squashed(before), squashed(after)];
  const near = (word: string, other: string, distance: number) => editDistance(word, other) <= distance && word[0] === other[0];
  const lost = before.filter(({ name, word }) => name && !holds(after, word) && !written.includes(word) &&
    !after.some((other) => hints.has(other.word) && near(word, other.word, 2)));
  if (lost.some((name) => !before.some((other) => other.name && !lost.includes(other) &&
    corrected(transcript, name.start + name.word.length, other.start)))) return true;
  if (after.some(({ name, word }) => name && !holds(before, word) && !spoken.includes(word) && !hints.has(word) &&
    !before.some((other) => word.length > 6 && !other.name && near(word, other.word, 2) ||
      CYRILLIC.test(other.word) && LATIN.test(word) && sounds(word).length > 1 && sounds(word) === sounds(other.word)))) return true;
  // The first word is always capitalized: "Anna called me" and "Maria called me".
  const [first, second] = before;
  return second !== undefined && after.length > 1 && /^\p{Lu}/u.test(transcript.trim()) && second.word === after[1].word &&
    [first.word, after[0].word].every((word) => isIdea(word) && !/(?:ly|ing|s)$/u.test(word)) && !sameWord(first.word, after[0].word) &&
    !hints.has(after[0].word);
}

/** The first clear sign that an edit harms what was said, or null. */
export function findHarm(transcript: string, text: string, hints: ReadonlySet<string>): string | null {
  const before = readWords(transcript);
  const after = readWords(text);
  const joined = (words: readonly Word[]) => words.map(({ word }) => word).join(" ");
  const has = (words: readonly Word[], known: ReadonlySet<string>) => words.some(({ word }) => known.has(word));
  if (otherLanguage(before, after)) return "language";
  if (after.length * 10 < before.length * 3 || after.length > before.length * 1.6 + 4) return "length";
  const fact = changedFact(transcript, text);
  if (fact) return fact;
  // Only punctuation and capitals changed.
  if (joined(before) === joined(after)) return null;
  if (otherName(before, after, transcript, hints)) return "name";
  if (answered(before, after, transcript, text)) return "answer";
  if (turnedNegation(before, after)) return "negation";
  if (turnedPeople(before, after)) return "people";
  if (tradedOpposite(before, after) || turnedAround(before, after)) return "opposite";
  if (/\b(?:if|unless)\b|(?<!\p{L})(?:\u0435\u0441\u043b\u0438|\u044f\u043a\u0449\u043e)(?!\p{L})/iu.test(transcript) && !has(after, CONDITION) && !text.includes("?")) return "condition";
  if (has(before, set("or \u0438\u043b\u0438 \u0430\u0431\u043e")) && !has(after, set("or nor either whether \u0438\u043b\u0438 \u0430\u0431\u043e \u0447\u0438 \u043b\u0438\u0431\u043e")) &&
    after.filter(({ word }) => /^(?:and|\u0438|\u0456|\u0442\u0430)$/u.test(word)).length > before.filter(({ word }) => /^(?:and|\u0438|\u0456|\u0442\u0430)$/u.test(word)).length) return "choice";
  return lostOrInvented(before, after) ? "content" : null;
}
