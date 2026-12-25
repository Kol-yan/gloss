// Turns raw Harper lints into Suggestions. Kept free of any Harper import so it
// runs on the main thread and in tests; the worker does the actual linting and
// posts plain RawLint objects back.
import { englishOffsets } from "./check-languages";
import { pastTimeReplacement } from "./past-time-agreement";
import { touchesMeaning } from "./text";
import { dictionaryKey, dictionaryKeys } from "./dictionary";
import { editDistance, looksLikeFix } from "./word-distance";
import { SPELLING_FREQUENCY_DATA } from "./spelling-frequency-words";
import type { Suggestion, SuggestionCategory } from "@/shared/contracts";

export { editDistance, looksLikeFix };

export type RawFix =
  | { type: "replace"; text: string }
  | { type: "remove" }
  // Text that Harper wants added right after the flagged span.
  | { type: "insert_after"; text: string };

export type RawLint = {
  // Name of the rule that produced the lint.
  rule: string;
  kind: string;
  // Span as Harper reports it. Verified against `problem` before use.
  start: number;
  end: number;
  problem: string;
  message: string;
  // First suggested fix, or null when Harper only flags the problem.
  fix: RawFix | null;
  // Replacement texts of every suggestion Harper offered, best first. Lets the
  // mapper skip spelling lints whose candidates look nothing like the word.
  candidates?: string[];
};

// Every rule of the device checker is either a mistake or advice. A mistake is
// wrong English: grammar, spelling, a missing or extra preposition, a wrong
// word, punctuation. Advice is about a text that was already correct: a
// synonym, a shorter wording, a spelled-out abbreviation, a typographic dash.
// A mistake holds back the clearer version of its sentence, so a rule filed
// wrongly here puts a mistake into the text we offer.
//
// The checker files each rule under a kind. These kinds hold mistakes; a kind
// that is not listed (Style, Redundancy, Formatting, Enhancement, Readability,
// Regionalism, or a new one) holds advice.
const MISTAKE_KINDS = new Set([
  "Agreement",
  "BoundaryError",
  "Capitalization",
  "Eggcorn",
  "Grammar",
  "Malapropism",
  "Miscellaneous",
  "Nonstandard",
  "Punctuation",
  "Repetition",
  "Spelling",
  "Typo",
  "Usage",
  "WordChoice",
  "WordOrder",
]);

const names = (list: string): ReadonlySet<string> => new Set(list.trim().split(/\s+/u));

// Mistakes the checker files under a kind of advice.
const MISTAKE_RULES = names(`
  ACoupleMore AdjectiveDoubleDegree AnAnother AnotherAn AsIfThough AwaitFor CallThem Cant
  CurrencyPlacement EllipsisLength EverPronounRelPronoun ForFreeOfCharge InTimeFromNow
  ItLooksLikeThat KindOf MoreBetter NoFrenchSpaces QuoteSpacing Spaces Towards UnclosedQuotes
  WillGonna
`);

// Advice the checker files under a kind of mistakes. The text is correct as it
// stands: another word is more usual, an abbreviation is spelled out, a hyphen
// or a comma is a matter of style.
const ADVICE_RULES = names(`
  AnotherThingComing AsItHappens AsOfCurrently Audible AvoidCurses BackwardEngineer BarelyUn
  BlacklistWhitelist BluRayHyphen Brutality CommitmentTo Damages DegreesKelvin DegreesKelvinSymbol
  DenyOffer DigUnderTheHood DoubleCheckHyphen DoubleClick EasyGoingCompoundAdjective
  ExpandMemoryShorthands ExpandTimeShorthands FedUpWith FibreOptic FindOut Gonna Gotta
  IncludingButNotLimitedToPunctuation Insensitive Insurmountable IntroCueCommaBeforeThanks InvestIn
  LeaveToFor LessWorse LikeThePlague LikeTheresNoTomorrow MultipleFrequencyAdverbs Oxymorons
  PlayAFactor PostItNoteHyphen PreferPleaded PreferSneaked RightClick RoadMap RollerSkated
  SoonerOrLater SubjectAndObjectPronoun SufficeItToSay Surreality TakeMedicine Themself
  ThrowRubbish ToDoHyphen Touristic UpdatePlaceNames VerseAsVerb VeryUnique Wanna WaveFunction
  WellKept AsFarAsICanTell AsFarAsIKnow AsIUnderstandIt BeRightBack ByTheWay ExplainLikeImFive
  ForWhatItsWorth ForYourInformation IDontKnow IfIRecallCorrectly IfIUnderstandCorrectly
  IfYouKnowYouKnow InCaseYouMissedIt InMyHumbleOpinion InMyOpinion InRealLife LetMeKnow NeverMind
  OhMyGod OnTheOtherHand OutOfTheBox PleaseTakeALook Really TalkToYouLater ToBeFair ToBeHonest
`);

export function categoryFor(lint: Pick<RawLint, "kind" | "rule">): SuggestionCategory {
  if (MISTAKE_RULES.has(lint.rule)) return "error";
  if (ADVICE_RULES.has(lint.rule)) return "style";
  return MISTAKE_KINDS.has(lint.kind) ? "error" : "style";
}

// Maps an index counted in Unicode code points to a UTF-16 index.
function codePointToUtf16(text: string, index: number): number {
  let units = 0;
  let points = 0;
  for (const ch of text) {
    if (points === index) return units;
    units += ch.length;
    points += 1;
  }
  return points === index ? units : -1;
}

// Harper 3.0 reports UTF-16 indices, which is what the editor uses. If a later
// version switches to code points (Rust chars), the fallback converts them. A
// span is accepted only when it points at the text Harper says is the problem.
export function resolveSpan(text: string, lint: Pick<RawLint, "start" | "end" | "problem">): { start: number; end: number } | null {
  const { start, end, problem } = lint;
  if (end > start && text.slice(start, end) === problem) return { start, end };
  const s = codePointToUtf16(text, start);
  const e = codePointToUtf16(text, end);
  if (s >= 0 && e > s && text.slice(s, e) === problem) return { start: s, end: e };
  return null;
}

function hash36(value: string): string {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

// Harper wraps words in backticks; the UI shows them as quotes.
function tidyMessage(message: string): string {
  return message.replace(/`([^`]*)`/g, "“$1”").replace(/\s+/g, " ").trim().slice(0, 200);
}

// Punctuation that separates clauses. When it sits between two letters with no
// space ("Enor,ous", "yesterday,and") the surrounding words are not a spelling
// problem; the missing space is. A full stop is left out on purpose: it is also
// part of "e.g.", "a.m." and file names.
const GLUE = new Set([",", ";", ":", "!", "?"]);
const LETTER = /\p{L}/u;
const WORD_CHAR = /[\p{L}\p{N}_'’]/u;
const TOKEN_CHAR = /[\p{L}\p{N}_@#./\\:'’\-]/u;
const CHAT_ABBREVIATIONS = new Set([
  "msg", "pls", "thx", "u", "w", "idk", "btw", "imo", "fyi", "tbh", "brb", "asap", "np", "ty",
  "lol", "omg",
]);

function isLetter(ch: string | undefined): boolean {
  return ch !== undefined && LETTER.test(ch);
}

// True when a punctuation mark touches the span with a letter on its far side.
export function gluedToPunctuation(text: string, start: number, end: number): boolean {
  const left = GLUE.has(text[start - 1] ?? "") && isLetter(text[start - 2]);
  const right = GLUE.has(text[end] ?? "") && isLetter(text[end + 1]);
  return left || right;
}

type Candidate = { start: number; end: number; original: string; replacement: string };

function preserveCase(original: string, candidate: string): string {
  if (original.toLocaleUpperCase("en") === original && original.toLocaleLowerCase("en") !== original) {
    return candidate.toLocaleUpperCase("en");
  }
  if (/^\p{Lu}\p{Ll}+$/u.test(original)) {
    return candidate.length > 0 ? candidate[0].toLocaleUpperCase("en") + candidate.slice(1) : candidate;
  }
  return candidate;
}

const COMMON_CONTRACTION_FIXES: Readonly<Record<string, string>> = {
  dont: "don't",
  cant: "can't",
  wont: "won't",
  isnt: "isn't",
  arent: "aren't",
  wasnt: "wasn't",
  werent: "weren't",
  didnt: "didn't",
  doesnt: "doesn't",
  couldnt: "couldn't",
  wouldnt: "wouldn't",
  shouldnt: "shouldn't",
  havent: "haven't",
  hasnt: "hasn't",
  hadnt: "hadn't",
  thats: "that's",
  whats: "what's",
  hes: "he's",
  shes: "she's",
  youre: "you're",
};

function contractionFix(word: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(COMMON_CONTRACTION_FIXES, word) ? COMMON_CONTRACTION_FIXES[word] : undefined;
}

type FrequencyRank = 0 | 1 | 2 | 3;
type EditKind = "missing-apostrophe" | "double-letter" | "swapped-neighbors" | "dropped-vowel" | "dropped-consonant" | "wrong-vowel" | "neighboring-key" | "sounds-like" | "other";

const FREQUENCY_RANK = new Map<string, FrequencyRank>();
for (const line of SPELLING_FREQUENCY_DATA.split("\n")) {
  const splitAt = line.indexOf(" ");
  const rank = line.charAt(0);
  if (splitAt < 0 || (rank !== "0" && rank !== "1" && rank !== "2" && rank !== "3")) continue;
  const band = Number(rank) as FrequencyRank;
  for (const word of line.slice(splitAt + 1).split(" ")) if (word) FREQUENCY_RANK.set(word, band);
}

type CandidateIndex = {
  deletions: Map<string, string[]>;
  consonants: Map<string, string[]>;
  phonetics: Map<string, string[]>;
};

let candidateIndex: CandidateIndex | undefined;

function addIndexedValue(index: Map<string, string[]>, key: string, word: string): void {
  if (!key) return;
  const words = index.get(key);
  if (words) words.push(word);
  else index.set(key, [word]);
}

function deletionForms(word: string, maxDepth: number): Set<string> {
  const all = new Set([word]);
  let previous = [word];
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const next = new Set<string>();
    for (const form of previous) {
      for (let i = 0; i < form.length; i += 1) {
        const shorter = form.slice(0, i) + form.slice(i + 1);
        if (all.has(shorter)) continue;
        all.add(shorter);
        next.add(shorter);
      }
    }
    previous = [...next];
  }
  return all;
}

function consonantSkeleton(word: string): string {
  return word.replace(/[aeiouy]/gu, "");
}

function phoneticKey(value: string): string {
  return value.toLocaleLowerCase("en")
    .replace(/[^a-z]/gu, "")
    .replace(/^duz$/gu, "does")
    .replace(/wh/gu, "w")
    .replace(/sch/gu, "sk")
    .replace(/ph/gu, "f")
    .replace(/augh/gu, "af")
    .replace(/ough$/gu, "uf")
    .replace(/ight/gu, "ite")
    .replace(/ck/gu, "k")
    .replace(/qu/gu, "kw")
    .replace(/c(?=[eiy])/gu, "s")
    .replace(/c/gu, "k")
    .replace(/z/gu, "s")
    .replace(/ay/gu, "e")
    .replace(/ai/gu, "e")
    .replace(/oo/gu, "u")
    .replace(/ou/gu, "u")
    .replace(/u(?=n)/gu, "o")
    .replace(/u(?=s)/gu, "i")
    .replace(/u(?=v$)/gu, "o")
    .replace(/e$/gu, "")
    .replace(/y/gu, "i")
    .replace(/(.)\1+/gu, "$1");
}

function getCandidateIndex(): CandidateIndex {
  if (candidateIndex) return candidateIndex;
  const index: CandidateIndex = { deletions: new Map(), consonants: new Map(), phonetics: new Map() };
  for (const word of FREQUENCY_RANK.keys()) {
    if (word.length < 3) continue;
    const maxDepth = (FREQUENCY_RANK.get(word) ?? 2) <= 1 ? 2 : 1;
    for (const form of deletionForms(word, maxDepth)) addIndexedValue(index.deletions, form, word);
    addIndexedValue(index.consonants, consonantSkeleton(word), word);
    addIndexedValue(index.phonetics, phoneticKey(word), word);
  }
  candidateIndex = index;
  return index;
}

function oneInsertion(shorter: string, longer: string): string | null {
  if (longer.length !== shorter.length + 1) return null;
  for (let i = 0; i < longer.length; i += 1) {
    if (shorter === longer.slice(0, i) + longer.slice(i + 1)) return longer[i];
  }
  return null;
}

function oneDeletion(longer: string, shorter: string): string | null {
  if (longer.length !== shorter.length + 1) return null;
  for (let i = 0; i < longer.length; i += 1) {
    if (shorter === longer.slice(0, i) + longer.slice(i + 1)) return longer[i];
  }
  return null;
}

const KEY_ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm"];

function neighboringKeys(a: string, b: string): boolean {
  const offsets = [0, 0.25, 0.75];
  for (let rowA = 0; rowA < KEY_ROWS.length; rowA += 1) {
    const indexA = KEY_ROWS[rowA].indexOf(a);
    if (indexA < 0) continue;
    for (let rowB = 0; rowB < KEY_ROWS.length; rowB += 1) {
      const indexB = KEY_ROWS[rowB].indexOf(b);
      if (indexB < 0 || Math.abs(rowA - rowB) > 1) continue;
      if (Math.abs(indexA + offsets[rowA] - indexB - offsets[rowB]) <= 1.25) return true;
    }
  }
  return false;
}

function oneTransposition(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const changed: number[] = [];
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) changed.push(i);
  return changed.length === 2 && changed[1] === changed[0] + 1 && a[changed[0]] === b[changed[1]] && a[changed[1]] === b[changed[0]];
}

function editKind(original: string, candidate: string): EditKind {
  if (candidate.replace(/[’']/gu, "") === original.replace(/[’']/gu, "") && candidate.includes("'") !== original.includes("'")) return "missing-apostrophe";
  if (oneTransposition(original, candidate)) return "swapped-neighbors";

  const inserted = oneInsertion(original, candidate);
  if (inserted !== null) {
    const at = candidate.indexOf(inserted);
    if (candidate[at - 1] === inserted || candidate[at + 1] === inserted) return "double-letter";
    return /[aeiouy]/u.test(inserted) ? "dropped-vowel" : "dropped-consonant";
  }

  const deleted = oneDeletion(original, candidate);
  if (deleted !== null) {
    const at = original.indexOf(deleted);
    if (original[at - 1] === deleted || original[at + 1] === deleted) return "double-letter";
  }

  if (original.length === candidate.length) {
    const changed = [] as Array<[string, string]>;
    for (let i = 0; i < original.length; i += 1) if (original[i] !== candidate[i]) changed.push([original[i], candidate[i]]);
    if (changed.length === 1) {
      const [from, to] = changed[0];
      if (/[aeiouy]/u.test(from) && /[aeiouy]/u.test(to)) return "wrong-vowel";
      if (neighboringKeys(from, to)) return "neighboring-key";
    }
  }

  if (phoneticKey(original) === phoneticKey(candidate)) return "sounds-like";
  return "other";
}

const KIND_PENALTY: Record<EditKind, number> = {
  "missing-apostrophe": -50,
  "double-letter": -3,
  "swapped-neighbors": -3,
  "dropped-vowel": -3,
  "dropped-consonant": -3,
  "wrong-vowel": -2,
  "neighboring-key": -1,
  "sounds-like": -4,
  other: 2,
};

function glossaryCandidates(original: string): string[] {
  const word = original.toLocaleLowerCase("en");
  const index = getCandidateIndex();
  const found = new Set<string>();
  for (const form of deletionForms(word, 2)) for (const candidate of index.deletions.get(form) ?? []) found.add(candidate);
  const skeleton = consonantSkeleton(word);
  for (const candidate of index.consonants.get(skeleton) ?? []) found.add(candidate);
  const sound = phoneticKey(word);
  for (const candidate of index.phonetics.get(sound) ?? []) found.add(candidate);
  const contraction = contractionFix(word);
  if (contraction) found.add(contraction);

  return [...found].filter((candidate) => candidate !== word && (
    editDistance(word, candidate) <= 2 ||
    (editDistance(word, candidate) <= 4 && sound === phoneticKey(candidate)) ||
    (skeleton.length > 0 && skeleton === consonantSkeleton(candidate) && Math.abs(word.length - candidate.length) <= 2) ||
    contraction === candidate
  ));
}

function rankCandidates(original: string, offered: readonly string[]): string[] {
  const all = new Set(offered);
  return [...all]
    .map((candidate, index) => {
      const lower = candidate.toLocaleLowerCase("en");
      const distance = editDistance(original.toLocaleLowerCase("en"), lower);
      const band = FREQUENCY_RANK.get(lower) ?? 3;
      const kind = editKind(original.toLocaleLowerCase("en"), lower);
      const phoneticBonus = phoneticKey(original) === phoneticKey(lower) ? -1000 : 0;
      return { candidate, index, score: phoneticBonus + distance * 100 + band * 10 + KIND_PENALTY[kind] };
    })
    .filter(({ candidate }) => {
      const lower = candidate.toLocaleLowerCase("en");
      const sound = phoneticKey(original) === phoneticKey(lower);
      const oneWord = /^\p{L}+(?:['’]\p{L}+)?$/u.test(candidate);
      return oneWord && lower !== original.toLocaleLowerCase("en") && (looksLikeFix(original, candidate) || (sound && editDistance(original.toLocaleLowerCase("en"), lower) <= 4));
    })
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map(({ candidate }) => preserveCase(original, candidate))
    .filter((candidate, index, candidates) => candidates.findIndex((item) => item.toLocaleLowerCase("en") === candidate.toLocaleLowerCase("en")) === index)
    .slice(0, 3);
}

function rankSpellingCandidates(lint: RawLint, original: string): string[] {
  const offered = lint.candidates?.length ? lint.candidates : lint.fix?.type === "replace" ? [lint.fix.text] : [];
  return rankCandidates(original, [...offered, ...glossaryCandidates(original)]);
}

function isSentenceInitial(text: string, start: number): boolean {
  const previous = text.slice(0, start).trimEnd().replace(/["'”’)}\]]+$/u, "").trimEnd();
  return previous.length === 0 || /[.!?]\s*$/u.test(previous);
}

function tokenAround(text: string, start: number, end: number): string {
  let from = start;
  let to = end;
  while (from > 0 && TOKEN_CHAR.test(text[from - 1])) from--;
  while (to < text.length && TOKEN_CHAR.test(text[to])) to++;
  return text.slice(from, to);
}

function ignoredByStructure(token: string): boolean {
  return /\d|[_@#/:\\]/u.test(token)
    || /\p{L}[.'’\-]\p{L}/u.test(token)
    || /\p{Ll}\p{Lu}/u.test(token);
}

type TextRange = { start: number; end: number };

function codeRanges(text: string): TextRange[] {
  if (!/[`~=;{}<>]/u.test(text) && !/^\s*(?:const|let|var|function|class|interface|type|import|export|return|new|async|await|def|from)\b/mu.test(text)) return [];
  // Harper can spellcheck Markdown code contents, but those tokens are identifiers or examples.
  const ranges: TextRange[] = [];
  const lines = text.split("\n");
  let offset = 0;
  let fence: { marker: string; length: number } | undefined;

  for (const line of lines) {
    const lineEnd = offset + line.length;
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/u);
    if (fence) {
      ranges.push({ start: offset, end: lineEnd + (lineEnd < text.length ? 1 : 0) });
      const closing = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/u)?.[1];
      if (closing && closing[0] === fence.marker && closing.length >= fence.length) fence = undefined;
    } else if (fenceMatch) {
      const marker = fenceMatch[1];
      ranges.push({ start: offset, end: lineEnd + (lineEnd < text.length ? 1 : 0) });
      fence = { marker: marker[0], length: marker.length };
    } else if (/^\s*(?:const|let|var|function|class|interface|type|import|export|return|new|async|await|def|from)\b/u.test(line)
      || /(?:=>|===?|!==?|[{}]|\bconsole\s*\.|;\s*(?:$|[}]))/u.test(line)
      || /\b[\p{L}_$][\p{L}\p{N}_$]*\s*=\s*[\p{L}_$"'\d([{]/u.test(line)) {
      ranges.push({ start: offset, end: lineEnd + (lineEnd < text.length ? 1 : 0) });
    } else {
      for (const match of line.matchAll(/(`+)(?!`)(.*?)\1(?!`)/gu)) {
        const start = offset + (match.index ?? 0);
        ranges.push({ start, end: start + match[0].length });
      }
    }
    offset = lineEnd + 1;
  }

  return ranges;
}

function isCodeAt(ranges: readonly TextRange[], start: number, end: number): boolean {
  return ranges.some((range) => start < range.end && end > range.start);
}

function ignoredByDictionary(original: string, words: readonly string[]): boolean {
  return dictionaryKeys(words).has(dictionaryKey(original));
}

function ignoreSpelling(text: string, start: number, end: number, original: string, dictionaryWords: readonly string[]): boolean {
  if (Array.from(original).length <= 2 || ignoredByDictionary(original, dictionaryWords)) return true;
  if (original.toLocaleUpperCase("en") === original && original.toLocaleLowerCase("en") !== original) return true;
  if (CHAT_ABBREVIATIONS.has(original.toLocaleLowerCase("en"))) return true;
  if (ignoredByStructure(tokenAround(text, start, end))) return true;

  const hasUppercase = original[0] !== original[0]?.toLocaleLowerCase("en");
  if (!hasUppercase) return false;
  if (!isSentenceInitial(text, start)) return true;

  // A capitalized word followed by a comma at the start of a sentence is a
  // common form of address; do not guess at the learner's name.
  return /^\s*,\s*\p{Ll}/u.test(text.slice(end));
}

// A missing space after a comma between two words is reported on the comma
// alone. Showing the whole glued span ("Enor,ous" -> "Enor, ous") makes the
// card and the highlight say what is wrong.
function widenGluedSpacing(text: string, c: Candidate): Candidate {
  const tail = c.replacement.slice(1);
  const spacingFix =
    c.original.length === 1 &&
    GLUE.has(c.original) &&
    c.replacement.startsWith(c.original) &&
    tail.length > 0 &&
    tail.trim() === "" &&
    isLetter(text[c.start - 1]) &&
    isLetter(text[c.end]);
  if (!spacingFix) return c;
  let start = c.start;
  let end = c.end;
  while (start > 0 && WORD_CHAR.test(text[start - 1])) start--;
  while (end < text.length && WORD_CHAR.test(text[end])) end++;
  return {
    start,
    end,
    original: text.slice(start, end),
    replacement: text.slice(start, c.start) + c.replacement + text.slice(c.end, end),
  };
}

// Rules that put a single word where another single word stands. The grammar
// engine may offer a word that has nothing to do with the written one ("untill"
// -> "distill"); such a lint is treated like a spelling one, so only candidates
// that look like the written word are offered, and the finding is dropped when
// none does.
function isUnrelatedWordChoice(lint: RawLint, original: string, replacement: string): boolean {
  return lint.kind === "WordChoice"
    && /^\p{L}+$/u.test(original)
    && /^\p{L}+$/u.test(replacement)
    && !looksLikeFix(original, replacement);
}

// Lints about layout rather than meaning that fire on pieces of a web address
// ("gloss.li" read as a sentence start) or that glue a one-letter word onto the
// next one ("w Anna" -> "wAnna").
function structuralNoise(text: string, span: TextRange, original: string, lint: RawLint): boolean {
  if (lint.rule === "MergeWords") {
    return original.split(/\s+/u).some((part) => part.length <= 1 || CHAT_ABBREVIATIONS.has(part.toLocaleLowerCase("en")));
  }
  if (lint.kind === "Capitalization") return /\p{L}[.\-]\p{L}/u.test(tokenAround(text, span.start, span.end));
  return false;
}

export function mapLints(text: string, lints: RawLint[], dictionaryWords: readonly string[] = []): Suggestion[] {
  const result: Suggestion[] = [];
  const code = codeRanges(text);
  // The rules know English only: other languages would light up as mistakes.
  const isEnglish = englishOffsets(text);
  for (const lint of lints) {
    if (lint.kind !== "Spelling" && !lint.fix) continue;
    const span = resolveSpan(text, lint);
    if (!span || !isEnglish(span.start)) continue;
    const original = text.slice(span.start, span.end);
    const spellingLike = lint.kind === "Spelling" || lint.rule === "SplitWords";
    if (spellingLike && !lint.fix && !lint.candidates?.length) continue;
    if (CHAT_ABBREVIATIONS.has(original.toLocaleLowerCase("en"))) continue;
    if (!spellingLike && structuralNoise(text, span, original, lint)) continue;
    let replacement =
      lint.fix?.type === "replace" ? lint.fix.text : lint.fix?.type === "remove" ? "" : lint.fix?.type === "insert_after" ? original + lint.fix.text : "";
    let candidates: string[] | undefined;
    const unrelatedWordChoice = !spellingLike && isUnrelatedWordChoice(lint, original, replacement);
    if (spellingLike || unrelatedWordChoice) {
      // Harper guesses wildly at words glued to punctuation or at unknown
      // strings; a wrong-looking card teaches nothing.
      if (isCodeAt(code, span.start, span.end) || gluedToPunctuation(text, span.start, span.end)) continue;
      if (ignoreSpelling(text, span.start, span.end, original, dictionaryWords)) continue;
      candidates = rankSpellingCandidates(lint, original);
      if (candidates.length === 0) continue;
      const initialCapital = original[0] !== original[0]?.toLocaleLowerCase("en") && isSentenceInitial(text, span.start);
      if (initialCapital) candidates = candidates.filter((candidate) => editDistance(original.toLocaleLowerCase("en"), candidate.toLocaleLowerCase("en")) <= 1);
      if (candidates.length === 0) continue;
      replacement = candidates[0];
    }
    // A past-time word in the same clause makes the past form, not the
    // third-person form, the honest fix for a bare verb.
    let pastTimeFix = false;
    if (!spellingLike && lint.fix?.type === "replace") {
      const past = pastTimeReplacement(text, span.start, span.end, replacement);
      if (past !== null) {
        replacement = past;
        pastTimeFix = true;
      }
    }
    if (replacement === original) continue;
    const c = widenGluedSpacing(text, { ...span, original, replacement });
    result.push({
      id: `local-${c.start}-${c.end}-${hash36(`${lint.rule}|${c.replacement}`)}`,
      source: "local",
      category: categoryFor(lint),
      start: c.start,
      end: c.end,
      original: c.original,
      replacement: c.replacement,
      ...(candidates ? { candidates } : {}),
      reason: pastTimeFix ? "Use the past form with a past time." : unrelatedWordChoice ? `Did you mean to spell \u201c${c.original}\u201d this way?` : tidyMessage(lint.message),
      meaningChange: touchesMeaning(c.original, c.replacement),
      meaning: null,
    });
  }

  const unique = new Map<string, Suggestion>();
  for (const suggestion of result) {
    const key = `${suggestion.start}:${suggestion.end}:${suggestion.original.toLocaleLowerCase("en")}:${suggestion.replacement.toLocaleLowerCase("en")}`;
    if (!unique.has(key)) unique.set(key, suggestion);
  }
  return [...unique.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}
