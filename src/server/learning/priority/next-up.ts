// Next up: which words to work on next, and one plain reason for each.
//
// Pure ordering (no database, no clock, no network). Four signals, each from 0
// to 1, are combined with the weights in settings:
// - edge: the person understands the word but does not use it yet;
// - fit: the word is close to what the person writes and says, measured against
//   the person's own texts that are already stored on this device;
// - progress: practice answers and own use so far;
// - common: how common the word is in everyday English.
// The signals never reach the screen as numbers. The signal that adds the most
// to the order of a word decides its label and its one sentence.

import type { NextUpLabel } from "@/shared/contracts";
import {
  NEXT_UP_COMMON_SCORE,
  NEXT_UP_FIT_WORDS,
  NEXT_UP_PROGRESS_LEAD,
  NEXT_UP_SIZE,
  NEXT_UP_WEIGHTS,
  REAL_USES_TO_ACTIVE,
} from "./settings";
import type { StoredWord } from "./types";

export type NextUpSignal = keyof typeof NEXT_UP_WEIGHTS;

export interface NextUpFacts {
  // Words of the definition, example and phrases of the candidate, already
  // lowercased by the caller through `contentWords`.
  profileWords: readonly string[];
  // Own independent uses the journal accepted; the word is done at two.
  acceptedUses: number;
  due: boolean;
}

export interface NextUpCandidate {
  word: StoredWord;
  facts: NextUpFacts;
}

export interface NextUpSignals {
  edge: number;
  fit: number;
  progress: number;
  common: number;
  // True when the person's own text holds the word itself.
  reachedFor: boolean;
}

export interface NextUpPick {
  word: StoredWord;
  label: NextUpLabel;
  reason: string;
  signal: NextUpSignal;
  brandNew: boolean;
}

const STOP_WORDS = new Set([
  "about", "above", "after", "again", "also", "because", "been", "before", "being", "between", "both",
  "could", "does", "doing", "down", "during", "each", "from", "further", "have", "having", "here",
  "into", "just", "more", "most", "much", "only", "other", "over", "same", "should", "some", "such",
  "than", "that", "their", "them", "then", "there", "these", "they", "this", "those", "through",
  "under", "very", "were", "what", "when", "where", "which", "while", "will", "with", "would", "your",
  "something", "someone", "usually", "often", "means", "used", "using",
]);

// Lowercase content words of a text: letters only, four letters or more, no
// everyday function words. Used for both sides of the fit comparison.
export function contentWords(text: string): string[] {
  const words = text.toLocaleLowerCase("en").match(/[a-z]+(?:'[a-z]+)?/g) ?? [];
  const seen = new Set<string>();
  for (const word of words) {
    if (word.length < 4 || STOP_WORDS.has(word)) continue;
    seen.add(word);
  }
  return [...seen];
}

// Crude plural and ending trim so "meetings" meets "meeting" and "meet".
export function stem(word: string): string {
  let value = word;
  if (value.length > 4 && value.endsWith("es")) value = value.slice(0, -2);
  else if (value.length > 4 && value.endsWith("s") && !value.endsWith("ss")) value = value.slice(0, -1);
  if (value.length > 5 && value.endsWith("ing")) return value.slice(0, -3);
  if (value.length > 4 && value.endsWith("ed")) return value.slice(0, -2);
  return value;
}

export function stemSet(words: Iterable<string>): Set<string> {
  const stems = new Set<string>();
  for (const word of words) stems.add(stem(word));
  return stems;
}

export function nextUpSignals(candidate: NextUpCandidate, ownStems: ReadonlySet<string>): NextUpSignals {
  const { word, facts } = candidate;
  const knownUnused =
    word.status === "ready" ||
    word.wordCheckAnswer === "know_unused" ||
    word.savedFamiliarity === "known_unused";
  const edge = facts.acceptedUses > 0 ? 0 : knownUnused ? 1 : word.correctAnswers > 0 ? 0.5 : 0;
  const own = word.normalized.split(" ").map(stem);
  const reachedFor = own.some((part) => part.length >= 3 && ownStems.has(part)) && own.length > 0;
  const profile = stemSet(facts.profileWords);
  for (const part of own) profile.delete(part);
  let shared = 0;
  for (const part of profile) if (ownStems.has(part)) shared += 1;
  const fit = Math.min(1, (reachedFor ? NEXT_UP_FIT_WORDS : shared) / NEXT_UP_FIT_WORDS);
  const progress =
    0.5 * Math.min(1, word.correctAnswers / 3) +
    0.5 * Math.min(1, facts.acceptedUses / REAL_USES_TO_ACTIVE);
  return { edge, fit, progress, common: NEXT_UP_COMMON_SCORE[word.band], reachedFor };
}

function weighted(signals: NextUpSignals): Record<NextUpSignal, number> {
  return {
    edge: signals.edge * NEXT_UP_WEIGHTS.edge,
    fit: signals.fit * NEXT_UP_WEIGHTS.fit,
    progress: signals.progress * NEXT_UP_WEIGHTS.progress,
    common: signals.common * NEXT_UP_WEIGHTS.common,
  };
}

const SIGNAL_ORDER: readonly NextUpSignal[] = ["edge", "fit", "progress", "common"];

export function nextUpScore(signals: NextUpSignals): number {
  const parts = weighted(signals);
  return SIGNAL_ORDER.reduce((sum, key) => sum + parts[key], 0);
}

export function leadingSignal(signals: NextUpSignals): NextUpSignal {
  const parts = weighted(signals);
  let best: NextUpSignal = "common";
  let top = -1;
  for (const key of SIGNAL_ORDER) {
    if (parts[key] > top + 1e-9) {
      best = key;
      top = parts[key];
    }
  }
  return best;
}

export function isNextUpEligible(candidate: NextUpCandidate): boolean {
  const { word, facts } = candidate;
  return (word.status === "learning" || word.status === "ready") && !word.knownSince &&
    facts.acceptedUses < REAL_USES_TO_ACTIVE &&
    facts.due;
}

function isBrandNewWord(word: StoredWord): boolean {
  return word.answers === 0 && word.productiveAnswers === 0 && word.realUseCount === 0;
}

type NextUpText = { label: NextUpLabel; reason: string };

const TEXT_YOUR_WRITING_OWN: NextUpText = { label: "your_writing", reason: "You reached for it in your own writing." };
const TEXT_YOUR_WRITING_NEAR: NextUpText = { label: "your_writing", reason: "Close to what you wrote this week." };
const TEXT_IN_PROGRESS: NextUpText = {
  label: "in_progress",
  reason: "You used it on your own once. One more time makes it active.",
};
// A word that has not turned up in gloss may still be one the person knows
// well, so these sentences speak about the word, never about the person.
const TEXT_COMMON: NextUpText = { label: "common", reason: "Very common, so it pays to know it." };
const TEXT_USEFUL: NextUpText = { label: "useful", reason: "Worth knowing." };
const TEXT_NOT_USED: NextUpText = { label: "not_used_yet", reason: "You understand it. Time to use it." };

// Every label that is true for this word, most specific first. A label is only
// offered when its own fact holds, so the screen never claims what the data
// does not show. "Not used yet" is true for every word the person understands,
// so it comes after the facts that tell words apart.
export function trueNextUpLabels(signals: NextUpSignals, word: StoredWord, facts?: NextUpFacts): NextUpText[] {
  return orderedLabels(signals, word, facts);
}

function orderedLabels(signals: NextUpSignals, word: StoredWord, facts?: NextUpFacts): NextUpText[] {
  const out: NextUpText[] = [];
  if (signals.reachedFor) out.push(TEXT_YOUR_WRITING_OWN);
  else if (signals.fit > 0) out.push(TEXT_YOUR_WRITING_NEAR);
  if (signals.progress >= NEXT_UP_PROGRESS_LEAD && (facts?.acceptedUses ?? word.realUseCount) > 0) out.push(TEXT_IN_PROGRESS);
  if (word.band === "core" || word.band === "common") {
    out.push(TEXT_COMMON);
  }
  if (signals.edge > 0) out.push(TEXT_NOT_USED);
  if (!(word.band === "core" || word.band === "common")) {
    out.push(TEXT_USEFUL);
  }
  return out;
}

export function nextUpLabel(_signal: NextUpSignal, signals: NextUpSignals, word: StoredWord): NextUpText {
  return trueNextUpLabels(signals, word)[0] ?? TEXT_USEFUL;
}

// The ordered Next up list, at most `size` words. Order: higher combined
// score first; ties go to the more common word, then to the word the person
// saved earlier, then to the id so the order never flickers.
export function rankNextUp(
  candidates: readonly NextUpCandidate[],
  ownStems: ReadonlySet<string>,
  size: number = NEXT_UP_SIZE,
): NextUpPick[] {
  const scored = candidates
    .filter(isNextUpEligible)
    .map((candidate) => {
      const signals = nextUpSignals(candidate, ownStems);
      return { candidate, signals, score: nextUpScore(signals) };
    })
    .sort((a, b) =>
      b.score - a.score
      || b.signals.common - a.signals.common
      || (a.candidate.word.createdAt < b.candidate.word.createdAt ? -1 : a.candidate.word.createdAt > b.candidate.word.createdAt ? 1 : 0)
      || (a.candidate.word.expressionId < b.candidate.word.expressionId ? -1 : a.candidate.word.expressionId > b.candidate.word.expressionId ? 1 : 0));

  const seen = new Set<string>();
  const picks: NextUpPick[] = [];
  for (const entry of scored) {
    if (picks.length >= Math.max(0, size)) break;
    const { word } = entry.candidate;
    if (seen.has(word.normalized)) continue;
    seen.add(word.normalized);
    const signal = leadingSignal(entry.signals);
    // Prefer a true label no earlier row already shows, so the list tells the
    // words apart whenever the facts allow it.
    const options = trueNextUpLabels(entry.signals, word, entry.candidate.facts);
    const shown = new Set(picks.map((pick) => pick.label));
    // A word the person reached for in their own writing always says so.
    const { label, reason } = (entry.signals.reachedFor ? options[0] : options.find((option) => !shown.has(option.label))) ?? options[0]
      ?? TEXT_USEFUL;
    picks.push({ word, label, reason, signal, brandNew: isBrandNewWord(word) });
  }
  return picks;
}
