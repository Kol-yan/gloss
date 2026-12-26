// Words of the day. Pure: takes the learner's stored words, the days each word
// was last used and the earlier daily lists, and returns today's list in order.
//
// The four signals of word priority enter in this order:
// - familiarity is a filter: only words the learner understands but does not
//   use yet (Ready, or Learning with a correct practice answer);
// - personal relevance orders the groups: saved words, then Word check words,
//   then the starter set;
// - learner level removes words over one band below and prefers an exact-level
//   word before a nearby one within the same source group;
// - progress removes and rotates: a word used recently rests, an unused word
//   stays at most DAILY_WORD_MAX_DAYS days in a row and then gives way, and a
//   word that was not on the list lately comes before one that just was;
// - frequency breaks ties: more frequent words first.

import type { CefrLevel } from "@/shared/contracts";
import { DAY_MS, DAILY_WORD_MAX_DAYS, DAILY_WORD_MAX_LEVELS_BELOW, DAILY_WORD_REST_AFTER_USE_DAYS, DAILY_WORD_ROTATION_DAYS,
  DAILY_WORD_SOURCE_ORDER, WORDS_OF_THE_DAY } from "./settings";
import { dailyReasonFor, isBrandNew, isUserSaved } from "./scheduler";
import type { FrequencyBand, StoredWord } from "./types";

const FREQUENCY_ORDER: readonly FrequencyBand[] = ["core", "common", "uncommon", "rare"];
const LEVEL_ORDER: readonly CefrLevel[] = ["A2", "B1", "B2", "C1"];

export interface DailyHistoryEntry {
  day: string;
  wordId: string;
}

export interface DailyChoiceInput {
  words: readonly StoredWord[];
  // The day of the latest own use, keyed by normalized word text.
  lastUsedDay: ReadonlyMap<string, string>;
  // Earlier lists, any order. Entries for today or later are ignored.
  history: readonly DailyHistoryEntry[];
  today: string;
  learnerLevel?: CefrLevel;
  size?: number;
}

export interface DailyPick {
  word: StoredWord;
  position: number;
  continuing: boolean;
  reason: string;
}

// Why a word was left out today. Exported for the simulation and tests, which
// check the rules against what the chooser actually did.
export type DailyExclusion =
  | "not_understood_yet"
  | "used_recently"
  | "resting"
  | "stayed_long_enough";

export function dayNumber(day: string): number {
  return Math.floor(Date.parse(`${day}T00:00:00.000Z`) / DAY_MS);
}

export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

// 0 for a word the learner saved, 1 for a Word check word, 2 otherwise.
export function relevanceGroup(word: StoredWord): number {
  const source = isUserSaved(word)
    ? "saved"
    : word.source === "word_check" || word.wordCheckAnswer !== null ? "word_check" : "starter";
  return DAILY_WORD_SOURCE_ORDER.indexOf(source);
}

// 0 for Ready, 1 for a Learning word with a correct answer, null otherwise.
export function familiarityTier(word: StoredWord): number | null {
  // The list is for words the learner does not use yet.
  if (word.knownSince) return null;
  if (word.status === "ready") return 0;
  if (word.status === "learning" && word.correctAnswers > 0 && !isBrandNew(word)) return 1;
  return null;
}

interface ListFacts {
  // Consecutive days ending yesterday on which the word was on the list.
  run: number;
  lastShown: number | null;
}

function listFacts(history: readonly DailyHistoryEntry[], today: number): Map<string, ListFacts> {
  const days = new Map<string, Set<number>>();
  for (const entry of history) {
    const day = dayNumber(entry.day);
    if (!Number.isFinite(day) || day >= today) continue;
    const set = days.get(entry.wordId) ?? new Set<number>();
    set.add(day);
    days.set(entry.wordId, set);
  }
  const facts = new Map<string, ListFacts>();
  for (const [wordId, set] of days) {
    let run = 0;
    while (set.has(today - 1 - run)) run += 1;
    facts.set(wordId, { run, lastShown: Math.max(...set) });
  }
  return facts;
}

export function exclusionFor(
  word: StoredWord,
  facts: ListFacts | undefined,
  lastUsed: string | undefined,
  today: number,
): DailyExclusion | null {
  if (familiarityTier(word) === null) return "not_understood_yet";
  if (word.resting) return "resting";
  if (lastUsed !== undefined && today - dayNumber(lastUsed) < DAILY_WORD_REST_AFTER_USE_DAYS) return "used_recently";
  if (facts && facts.run >= DAILY_WORD_MAX_DAYS) return "stayed_long_enough";
  return null;
}

export function chooseDailyWords(input: DailyChoiceInput): DailyPick[] {
  const size = Math.max(0, Math.floor(input.size ?? WORDS_OF_THE_DAY));
  const today = dayNumber(input.today);
  if (!Number.isFinite(today)) throw new TypeError("chooseDailyWords requires a calendar day");
  const facts = listFacts(input.history, today);
  const learnerRank = input.learnerLevel ? LEVEL_ORDER.indexOf(input.learnerLevel) : -1;
  const levelFit = (word: StoredWord): number | null => {
    if (learnerRank < 0 || !word.level) return learnerRank < 0 ? 0 : 2;
    const difference = LEVEL_ORDER.indexOf(word.level) - learnerRank;
    if (difference < -DAILY_WORD_MAX_LEVELS_BELOW) return null;
    if (difference === 0) return 0;
    if (difference > 0) return difference;
    return 3;
  };

  const ranked = input.words
    .filter((word) => levelFit(word) !== null)
    .filter((word) => exclusionFor(word, facts.get(word.expressionId), input.lastUsedDay.get(word.normalized), today) === null)
    .map((word) => {
      const fact = facts.get(word.expressionId);
      const continuing = (fact?.run ?? 0) > 0;
      const resting = !continuing && fact?.lastShown !== null && fact?.lastShown !== undefined
        && today - fact.lastShown <= DAILY_WORD_ROTATION_DAYS;
      return { word, continuing, resting, lastShown: fact?.lastShown ?? Number.NEGATIVE_INFINITY };
    })
    .sort((a, b) =>
      relevanceGroup(a.word) - relevanceGroup(b.word)
      || (levelFit(a.word) ?? 9) - (levelFit(b.word) ?? 9)
      || Number(b.continuing) - Number(a.continuing)
      || Number(a.resting) - Number(b.resting)
      || (familiarityTier(a.word) ?? 9) - (familiarityTier(b.word) ?? 9)
      || FREQUENCY_ORDER.indexOf(a.word.band) - FREQUENCY_ORDER.indexOf(b.word.band)
      || a.lastShown - b.lastShown
      || (a.word.expressionId < b.word.expressionId ? -1 : a.word.expressionId > b.word.expressionId ? 1 : 0));

  // One entry per normalized text, even if two rows ever shared it.
  const seen = new Set<string>();
  const picks: DailyPick[] = [];
  for (const candidate of ranked) {
    if (picks.length >= size) break;
    if (seen.has(candidate.word.normalized)) continue;
    seen.add(candidate.word.normalized);
    picks.push({
      word: candidate.word,
      position: picks.length + 1,
      continuing: candidate.continuing,
      reason: dailyReasonFor(candidate.word, candidate.continuing),
    });
  }
  return picks;
}
