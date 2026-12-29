import type { Suggestion } from "../contracts";

// Text helpers shared by the editor and the server. All ranges are UTF-16
// indices (plain JavaScript string indices) into text produced by
// normalizeText, so client and server always address the same characters.

export function normalizeText(text: string): string {
  return text.normalize("NFC").replace(/\r\n?/g, "\n");
}

/** Whole-sentence AI wording is a rewrite, including in older answers. */
export function isSentenceRewrite(
  fix: Pick<Suggestion, "source" | "origin" | "category" | "start" | "end">,
  sentence: { start: number; end: number },
): boolean {
  return fix.source === "ai" && fix.origin !== "learning" && fix.category === "style"
    && fix.start === sentence.start && fix.end === sentence.end && fix.end > fix.start;
}

const OTHER_SPACES = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/gu;

/**
 * The same text with every kind of space written as a plain one. Editors swap
 * a plain and a no-break space while a person types, which changes nothing a
 * reader sees. Lengths stay equal, so ranges fit both texts.
 */
export function plainSpaces(text: string): string {
  return text.replace(OTHER_SPACES, " ");
}

export async function hashText(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export type Sentence = {
  index: number;
  start: number;
  end: number;
  text: string;
};

let sentenceSegmenter: Intl.Segmenter | undefined;

// Older system webviews lack Intl.Segmenter. Keep offsets and complete
// fragments available there, with conservative punctuation boundaries.
function* basicSentenceSegments(text: string): Iterable<{ segment: string; index: number }> {
  let index = 0;
  for (const match of text.matchAll(/[.!?]+["')\]]*(?=\s|$)|\n+/gu)) {
    const end = match.index + match[0].length;
    if (match[0] === "." && /(?:^|\s)(?:Mr|Ms|Mrs|Dr|St|Prof|[A-Z])$/u.test(text.slice(index, match.index))) continue;
    yield { segment: text.slice(index, end), index };
    index = end;
  }
  if (index < text.length) yield { segment: text.slice(index), index };
}

// The segmenter joins "I went home. then we ate" into one sentence, because the
// next word has a small letter. A person who types without capitals would then
// have every finished sentence checked again with the next one, so a period
// after a normal word ends the sentence here too.
const SMALL_LETTER_START = /(?<![.\p{Lu}])\.["'\u2019)\]]*(\s+)(?=[^\p{L}\p{N}\s.!?]*\s*\p{Ll})/gu;
const LAST_WORD = /[\p{L}\p{M}\p{N}.'\u2019-]+$/u;
const ABBREVIATIONS = new Set(
  ("etc vs approx dept est fig figs inc ltd co corp vol vols pp ed eds al cf ca min max sec hr hrs jr sr st mr mrs ms dr prof tel ext ave "
  + "resp incl excl misc avg nr num ch lit refs pg jan feb apr jun jul aug sep sept oct nov dec tue thu fri")
    .split(" "),
);
const MIN_SPLIT_WORDS = 2;

function* splitBeforeSmallLetters(segment: string, index: number): Iterable<{ segment: string; index: number }> {
  let from = 0;
  for (const match of segment.matchAll(SMALL_LETTER_START)) {
    const before = segment.slice(from, match.index);
    const word = LAST_WORD.exec(before)?.[0] ?? "";
    // "e.g.", "p.m.", "etc.", "1." and initials do not end a sentence.
    if (!/^\p{L}[\p{L}\p{M}'\u2019-]+$/u.test(word) || ABBREVIATIONS.has(word.toLowerCase())
      || before.trim().split(/\s+/u).length < MIN_SPLIT_WORDS) continue;
    const end = match.index + match[0].length;
    yield { segment: segment.slice(from, end), index: index + from };
    from = end;
  }
  yield { segment: segment.slice(from), index: index + from };
}

function* sentenceSegments(text: string): Iterable<{ segment: string; index: number }> {
  if (typeof Intl.Segmenter === "function") sentenceSegmenter ??= new Intl.Segmenter("en", { granularity: "sentence" });
  const segments = typeof Intl.Segmenter === "function" && sentenceSegmenter
    ? sentenceSegmenter.segment(text) : basicSentenceSegments(text);
  for (const { segment, index } of segments) yield* splitBeforeSmallLetters(segment, index);
}

// Splits text into sentences with trailing whitespace trimmed from each range.
export function splitSentences(text: string): Sentence[] {
  const sentences: Sentence[] = [];
  for (const segment of sentenceSegments(text)) {
    const trimmed = segment.segment.trimEnd();
    const leading = trimmed.length - trimmed.trimStart().length;
    const body = trimmed.trimStart();
    if (!body) continue;
    const start = segment.index + leading;
    sentences.push({ index: sentences.length, start, end: start + body.length, text: body });
  }
  return sentences;
}

// Finds a fragment inside one sentence. Returns absolute indices only when the
// fragment occurs exactly once; ambiguous or missing fragments are rejected
// rather than guessed.
export function locateFragment(
  sentence: Sentence,
  fragment: string,
): { start: number; end: number } | null {
  if (!fragment) return null;
  const first = sentence.text.indexOf(fragment);
  if (first === -1) return null;
  if (sentence.text.indexOf(fragment, first + 1) !== -1) return null;
  const start = sentence.start + first;
  return { start, end: start + fragment.length };
}

type Range = { start: number; end: number; original: string; replacement: string };

// A suggestion may only be applied to the exact text it was computed for.
export function canApply(text: string, range: Range): boolean {
  return range.end <= text.length && text.slice(range.start, range.end) === range.original;
}

export function applyRange(text: string, range: Range): string | null {
  if (!canApply(text, range)) return null;
  return text.slice(0, range.start) + range.replacement + text.slice(range.end);
}

// Includes "cannot" and apostrophe-less contractions ("dont"), so fixing their
// spelling does not look like a change of meaning.
const NEGATIONS =
  /\b(not|no|never|none|nobody|nothing|neither|nor|without|cannot|(?:do|does|did|is|are|was|were|has|have|had|wo|ca|could|would|should|must|need)nt)\b|n't\b/gi;

function tokens(text: string, pattern: RegExp): string[] {
  return (text.match(pattern) ?? []).map((t) => t.toLowerCase()).sort();
}

function sameTokens(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((t, i) => t === b[i]);
}

// Flags edits that may change what the author meant: different numbers,
// different negation, or different capitalized words (likely names).
export function touchesMeaning(original: string, replacement: string): boolean {
  const numbers = /\d+(?:[.,]\d+)*/g;
  const names = /\b[A-Z][a-zA-Z]+\b/g;
  if (!sameTokens(tokens(original, numbers), tokens(replacement, numbers))) return true;
  // Contractions count as the same negation: "is not" and "isn't" agree.
  if (tokens(original, NEGATIONS).length !== tokens(replacement, NEGATIONS).length) return true;
  const originalNames = (original.match(names) ?? []).filter((w, i) => i > 0 || !isSentenceStart(original, w));
  const replacementNames = (replacement.match(names) ?? []).filter((w, i) => i > 0 || !isSentenceStart(replacement, w));
  return !sameTokens(originalNames.sort(), replacementNames.sort());
}

function isSentenceStart(text: string, word: string): boolean {
  return text.trimStart().startsWith(word);
}
