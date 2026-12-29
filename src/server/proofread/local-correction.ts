import { normalizeText } from "@/lib/text";
import { readLanguage } from "@/shared/writing/check-languages";
import { inlineItems } from "@/shared/writing/inline-items";
import { keepsNames } from "./rewrites";
import { diffHunks, type Hunk } from "./diff";
import type { RawCorrection } from "./schema";

const MIN_SIMILARITY = 0.75;
const MAX_SIMILARITY_CELLS = 2_000_000;
const NUMBER_WORDS =
  "zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|hundred|thousand|million|billion|half|quarter|dozen|first|second|third";
const CURRENCY_UNITS =
  "USD|EUR|GBP|CAD|AUD|NZD|JPY|CNY|INR|CHF|SEK|NOK|DKK|BRL|MXN|SGD|HKD|ZAR|dollars?|euros?|pounds?|yen|rupees?|rubles?|ruble";
const NUMBER_TOKEN = new RegExp(`(?:[+\\-\\u2212]?\\d+(?:[.,:/]\\d+)*(?:%|\\spercent)?|\\b(?:${NUMBER_WORDS})\\b)`, "giu");
const CURRENCY_MARKER = new RegExp(`[$€£¥₹₽₩]|\\b(?:${CURRENCY_UNITS})\\b`, "giu");
const MONEY_AMOUNT = new RegExp(
  `(?:[$€£¥₹₽₩]\\s*(?:\\d+(?:[.,:/]\\d+)*|${NUMBER_WORDS})|\\b(?:${CURRENCY_UNITS})\\s*(?:\\d+(?:[.,:/]\\d+)*|${NUMBER_WORDS})\\b|\\b(?:\\d+(?:[.,:/]\\d+)*|${NUMBER_WORDS})\\s*(?:${CURRENCY_UNITS})\\b)`,
  "giu",
);

const META_LINE = /^(?:corrected(?:\s+(?:text|sentence))?\s*:|answer\s*:|explanation\s*:|reason(?:ing)?\s*:|analysis\s*:|note\s*:|changes?\s*:|here(?:'s| is)\s+(?:the\s+)?corrected\b|(?:i|we)(?:'ve| have)?\s+(?:corrected|fixed|changed)\b|this\s+(?:corrects|fixes|changes)\b)/iu;
const REASONING = /<\/?(?:think|reasoning|analysis)>|^\x60{3}|[.!?]\s+(?:This is because|The correction is|I changed)\b/iu;
const REGIONAL_FORMS = /\b(behavi|col|fav|flav|harb|hon|hum|lab|neighb|od|rum|sav)ou?r(?=s?\b)/giu;

/**
 * Convert one local model completion into the sentence shape consumed by
 * resolveCorrections. Pass complete=false when the provider reports that its
 * output limit ended generation; text alone cannot reliably reveal truncation.
 */
export function localCorrection(source: string, answer: string, complete = true): RawCorrection | null {
  const original = normalizeText(source);
  const rawAnswer = normalizeText(answer).trim();
  if (!complete || !original.trim() || !rawAnswer) return null;
  if (rawAnswer === original || rawAnswer.length > original.length * 3 + 100 ||
    hasReasoning(original, rawAnswer) || !sameLanguage(original, rawAnswer) || !similarEnough(original, rawAnswer)) return null;

  const hunks = diffHunks(original, rawAnswer);
  if (hunks.length === 0) return null;

  // Reject only unsafe hunks where possible, so a changed protected fact does
  // not throw away a separate spelling or grammar fix in the same sentence.
  const replacements = hunks.map((hunk) => hunk.original);
  for (let index = 0; index < hunks.length; index += 1) {
    const hunk = hunks[index]!;
    if (cosmeticEquivalent(hunk.original, hunk.replacement) || unnecessaryWordChange(hunk)) continue;
    const trialReplacements = [...replacements];
    trialReplacements[index] = hunk.replacement;
    const trial = rebuild(original, hunks, trialReplacements);
    if (keepsProtectedText(original, trial)) {
      replacements[index] = hunk.replacement;
    }
  }

  const corrected = rebuild(original, hunks, replacements);
  if (!corrected.trim() || corrected === original) return null;
  if (!keepsProtectedText(original, corrected) || !sameLanguage(original, corrected)) return null;
  if (!similarEnough(original, corrected)) return null;

  return { sentence_index: 0, corrected, changes: [] };
}

function keepsProtectedText(original: string, candidate: string): boolean {
  const inline = (text: string) => inlineItems(text).map(({ start, end }) => text.slice(start, end));
  const withoutPronounContractions = (text: string) => text.replace(
    /\b(I|you|he|she|it|we|they)['\u2019](?:m|re|s|ve|ll|d)\b/giu, "$1",
  );
  return keepsNames(withoutPronounContractions(original), withoutPronounContractions(candidate))
    && sameSequence(inline(original), inline(candidate))
    && sameSequence(matches(original, NUMBER_TOKEN), matches(candidate, NUMBER_TOKEN), true)
    && sameSequence(matches(original, CURRENCY_MARKER), matches(candidate, CURRENCY_MARKER))
    && sameSequence(matches(original, MONEY_AMOUNT), matches(candidate, MONEY_AMOUNT), true);
}

function sameLanguage(original: string, candidate: string): boolean {
  const before = readLanguage(maskInline(original));
  const after = readLanguage(maskInline(candidate));
  if (before.languages.length > 0 && after.languages.length > 0) {
    return before.languages.some((language) => after.languages.includes(language));
  }
  if (before.languages.length > 0 && after.foreign) return false;
  if (after.languages.length > 0 && before.foreign) return false;
  return true;
}

function maskInline(text: string): string {
  let result = "";
  let cursor = 0;
  for (const item of inlineItems(text)) {
    result += text.slice(cursor, item.start) + " ".repeat(item.end - item.start);
    cursor = item.end;
  }
  return result + text.slice(cursor);
}

function sameSequence(left: string[], right: string[], insensitive = false): boolean {
  return left.length === right.length && left.every((value, index) =>
    insensitive ? value.toLowerCase() === right[index]!.toLowerCase() : value === right[index]);
}

function matches(text: string, pattern: RegExp): string[] {
  return Array.from(text.matchAll(pattern), (match) => match[0]);
}

function hasReasoning(source: string, answer: string): boolean {
  if (REASONING.test(answer) && !REASONING.test(source)) return true;
  const sourceLines = new Set(source.split("\n").map((line) => line.trim()).filter(Boolean));
  return answer.split("\n").some((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0 && !sourceLines.has(trimmed) && META_LINE.test(trimmed);
  });
}

function unnecessaryWordChange({ original, replacement }: Hunk): boolean {
  const before = original.trim().toLowerCase();
  const after = replacement.trim().toLowerCase();
  const regional = (word: string) => word.replace(REGIONAL_FORMS, "$1or");
  if (before !== after && regional(before) === regional(after)) return true;
  if (/^(?:the|a|an)$/u.test(before) && /^(?:my|your|his|her|its|our|their)$/u.test(after)) return true;
  // The long form of a job title is a word choice, rather than a correction.
  return /^leads?$/u.test(before) && /^leaders?$/u.test(after) && before.endsWith("s") === after.endsWith("s");
}

function cosmeticEquivalent(left: string, right: string): boolean {
  return cosmeticKey(left) === cosmeticKey(right);
}

function cosmeticKey(text: string): string {
  return text
    .replace(/[\s"“”„‟«»‹›]/gu, "")
    .replace(/(?<![\p{L}\p{N}])['‘’]|['‘’](?![\p{L}\p{N}])/gu, "")
    .replace(/[’]/gu, "'")
    .replace(/[‐‑‒–—―-]/gu, "")
    .replace(/…|\.{3}/gu, "");
}

function rebuild(source: string, hunks: Hunk[], replacements: string[]): string {
  let result = "";
  let cursor = 0;
  for (let index = 0; index < hunks.length; index += 1) {
    const hunk = hunks[index]!;
    result += source.slice(cursor, hunk.start) + replacements[index]!;
    cursor = hunk.end;
  }
  return result + source.slice(cursor);
}

function similarEnough(original: string, candidate: string): boolean {
  const hunks = diffHunks(original, candidate);
  let shared = 0;
  let cursor = 0;
  for (const hunk of hunks) {
    shared += hunk.start - cursor;
    const within = lcsLength(hunk.original, hunk.replacement);
    if (within === null) return false;
    shared += within;
    cursor = hunk.end;
  }
  shared += original.length - cursor;
  const share = (2 * shared) / (original.length + candidate.length);
  if (share >= MIN_SIMILARITY) return true;
  // A short phrase can move far enough to miss the character threshold
  // without adding or losing a single word.
  const words = (text: string) => (text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).sort();
  return share >= 0.70 && sameSequence(words(original), words(candidate));
}

function lcsLength(left: string, right: string): number | null {
  if (!left || !right) return 0;
  const a = left.length <= right.length ? left : right;
  const b = left.length <= right.length ? right : left;
  if (a.length * b.length > MAX_SIMILARITY_CELLS) return null;

  let previous = new Uint32Array(b.length + 1);
  let current = new Uint32Array(b.length + 1);
  for (let row = 0; row < a.length; row += 1) {
    current[0] = 0;
    for (let column = 0; column < b.length; column += 1) {
      current[column + 1] = a[row] === b[column]
        ? previous[column]! + 1
        : Math.max(previous[column + 1]!, current[column]!);
    }
    [previous, current] = [current, previous];
  }
  return previous[b.length]!;
}
