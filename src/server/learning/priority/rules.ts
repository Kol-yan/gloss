// Status transitions and the practice ladder. Pure: no database, no clock of
// its own; the caller passes time so every rule is testable.

import {
  ACTIVE_SUCCESS_INTERVAL_DAYS,
  DEFAULT_RUNG,
  ERROR_INTERVAL_DAYS,
  ERRORS_TO_STEP_DOWN,
  FIRST_PRODUCTIVE_RUNG,
  KNOWN_CHECK_DAYS,
  MISSES_TO_LOWER_FAMILIARITY,
  REAL_USE_DAYS_GAP,
  REAL_USES_TO_ACTIVE,
  RUNG_MAX,
  RUNG_MIN,
  REST_DAYS,
  SUCCESS_INTERVAL_DAYS,
  DAY_MS,
  MISS_RETURN_MINUTES,
} from "./settings";
import type {
  PracticeResult,
  PracticeResultInput,
  Reaction,
  StoredWord,
  WordStatus,
} from "./types";

export type AnswerInput = Omit<PracticeResultInput, "learnerId">;

function addMinutes(from: Date, minutes: number): string {
  return new Date(from.getTime() + minutes * 60_000).toISOString();
}

function addDays(from: Date, days: number): string {
  return new Date(from.getTime() + days * DAY_MS).toISOString();
}

// An answer about familiarity stops counting after this many misses since it was
// given: the word is treated as "seen before" and gets easy tasks again. Only
// real use or the learner's own answer calls a word "in use".
export function familiarityAfterMisses<T extends string>(rating: T, misses: number): T | "seen_in_context" {
  const knewIt = rating === "know_not_using" || rating === "actively_using";
  return knewIt && misses >= MISSES_TO_LOWER_FAMILIARITY ? "seen_in_context" : rating;
}

// The next rung after a correct unassisted answer. Rung 1 is the entry rung;
// assistance does not lift it. Practice picks the task by this rung.
export function nextRungUp(rung: number): number {
  if (!Number.isFinite(rung)) return DEFAULT_RUNG;
  const current = clampRung(rung);
  return current >= RUNG_MAX ? RUNG_MAX : current + 1;
}

// One step down, never below the first rung.
export function nextRungDown(rung: number): number {
  const current = clampRung(rung);
  return current <= RUNG_MIN ? RUNG_MIN : current - 1;
}

export function clampRung(rung: number): number {
  if (!Number.isFinite(rung)) return DEFAULT_RUNG;
  return Math.min(RUNG_MAX, Math.max(RUNG_MIN, Math.round(rung)));
}

// Active words have a fixed maintenance interval; success never shortens it.
export function activeCheckDays(): number {
  return ACTIVE_SUCCESS_INTERVAL_DAYS;
}

export interface Outcome {
  status: WordStatus;
  rung: number;
}

// Reactions are self-reports. They can put a word on the Ready edge, but never
// make it Active; only independent real use can do that.
export function applyReaction(word: StoredWord, reaction: Reaction | undefined | null): Outcome {
  switch (reaction) {
    case "already_know":
      return {
        status: word.status === "active" ? "active" : "ready",
        rung: Math.max(clampRung(word.rung), FIRST_PRODUCTIVE_RUNG),
      };
    case "not_relevant":
      return { status: "hidden", rung: clampRung(word.rung) };
    case "too_hard":
      return {
        status: word.knownSince && word.status !== "active" ? "learning" : word.status,
        rung: nextRungDown(word.rung),
      };
    case "too_easy":
      return {
        status: word.status === "active" ? "active" : "ready",
        rung: Math.max(clampRung(word.rung), FIRST_PRODUCTIVE_RUNG),
      };
    default:
      return { status: word.status, rung: clampRung(word.rung) };
  }
}

// "I use it" in practice: the word leaves learning and returns only for a rare
// check. It is a self-report, so it never makes a word Active.
export function markKnown(word: StoredWord, now: Date): Outcome & { knownSince: string; comesBackAt: string } {
  return {
    status: word.status === "active" ? "active" : "ready",
    rung: Math.max(clampRung(word.rung), FIRST_PRODUCTIVE_RUNG),
    knownSince: now.toISOString(),
    comesBackAt: addDays(now, KNOWN_CHECK_DAYS),
  };
}

// Whether a word the learner said they use keeps that state after an answer or
// a reaction. A wrong answer or "too hard" puts it back into learning.
export function staysKnown(word: StoredWord, input: Pick<AnswerInput, "correct" | "reaction">): boolean {
  if (!word.knownSince) return false;
  if (input.reaction === "too_hard" || input.reaction === "not_relevant") return false;
  return input.correct || input.reaction != null;
}

// This remains a cumulative count for reporting. It does not activate words.
export function productiveAfterAnswer(
  word: StoredWord,
  input: AnswerInput,
  errorsAfter: number,
): number {
  void errorsAfter;
  return word.productiveAnswers + (input.correct && input.productive && !input.usedHint ? 1 : 0);
}

export function statusAfterAnswer(
  word: StoredWord,
  input: AnswerInput,
  outcome: Outcome,
  errorsAfter: number,
): WordStatus {
  if (outcome.status === "hidden") return "hidden";
  if (word.knownSince && word.status !== "active" && !staysKnown(word, input)) return "learning";

  // The existing two-error demotion is the only practice transition out of
  // Active. Past real-use evidence is retained, but answers cannot reactivate.
  if (word.status === "active") {
    return errorsAfter >= ERRORS_TO_STEP_DOWN && !input.correct ? "ready" : "active";
  }

  if (input.reaction === "already_know" || input.reaction === "too_easy") return "ready";
  if (errorsAfter >= ERRORS_TO_STEP_DOWN && !input.correct) {
    return outcome.status === "ready" ? "learning" : outcome.status;
  }
  if (input.correct || outcome.status === "ready") return "ready";
  return "learning";
}

// The end of a rest that started at `restedAt`.
export function restEndsAt(restedAt: string): string {
  return addDays(new Date(restedAt), REST_DAYS);
}

// The trailing right answers without help that choose the next interval. A word
// can be practiced at any time, so repeating it within a day counts once: only
// success on another turn makes the interval longer.
export interface SuccessStreak { count: number; countedAt: string | null }
export const NO_SUCCESS: SuccessStreak = { count: 0, countedAt: null };
export function extendSuccessStreak(streak: SuccessStreak, clean: boolean, at: string): SuccessStreak {
  if (!clean) return NO_SUCCESS;
  if (streak.countedAt && Date.parse(at) - Date.parse(streak.countedAt) < SUCCESS_INTERVAL_DAYS[0] * DAY_MS) return streak;
  return { count: streak.count + 1, countedAt: at };
}

function successfulUnhintedAnswer(input: AnswerInput): boolean {
  return input.correct && !input.usedHint && input.aiVerdict !== "almost" && input.reaction == null;
}

export function comebackAfter(
  word: StoredWord,
  input: AnswerInput,
  outcome: Outcome,
  now: Date,
): string {
  if (outcome.status === "hidden") return addDays(now, 0);
  if (staysKnown(word, input)) return addDays(now, KNOWN_CHECK_DAYS);

  // A miss comes back within the hour so the next round can try it again;
  // a hinted or almost right answer waits the usual first interval.
  if (!input.correct && input.reaction == null) return addMinutes(now, MISS_RETURN_MINUTES);
  if (!successfulUnhintedAnswer(input)) return addDays(now, ERROR_INTERVAL_DAYS);
  // Practiced before its turn: the turn stays where it was, so an extra round
  // neither delays the word nor brings it closer. After a miss the turn is only
  // minutes away, and the usual first interval applies.
  if (word.nextAt && Date.parse(word.nextAt) > now.getTime()) {
    const first = addDays(now, SUCCESS_INTERVAL_DAYS[0]);
    return Date.parse(word.nextAt) > Date.parse(first) ? word.nextAt : first;
  }
  if (outcome.status === "active") return addDays(now, ACTIVE_SUCCESS_INTERVAL_DAYS);

  const priorSuccesses = Math.max(0, Math.floor(word.successStreak ?? 0));
  const intervalIndex = Math.min(priorSuccesses, SUCCESS_INTERVAL_DAYS.length - 1);
  return addDays(now, SUCCESS_INTERVAL_DAYS[intervalIndex]);
}

// One recorded answer. Only a clean right answer raises the rung: with a hint or
// a slip ("almost") it stays, a miss or "I don't know" lowers it. The engine
// persists the trailing unhinted-correct streak; a wrong or hinted answer resets
// it there. Practice never activates.
export function recordAnswer(
  input: AnswerInput,
  word: StoredWord,
  now: Date,
  errorsAfter: number = input.correct ? 0 : word.consecutiveErrors + 1,
): PracticeResult {
  if (!word) throw new TypeError("recordAnswer requires a stored word");
  const rung0 = clampRung(word.rung);

  if (input.reaction === "not_relevant" || word.status === "hidden") {
    return { status: "hidden", nextRung: rung0, comesBackAt: addDays(now, 0) };
  }

  const reacted = applyReaction(word, input.reaction);
  let rung = reacted.rung;
  if (reacted.rung === rung0) {
    if (input.correct) {
      if (!input.usedHint && input.aiVerdict !== "almost") rung = nextRungUp(rung0);
    } else if (input.reaction !== "too_hard") {
      rung = nextRungDown(rung0);
    }
  }
  const outcome: Outcome = { status: reacted.status, rung };
  const status = statusAfterAnswer(word, input, outcome, errorsAfter);
  return { status, nextRung: rung, comesBackAt: comebackAfter(word, input, { status, rung }, now) };
}

export interface RealUseOutcome {
  status: WordStatus;
  active: boolean;
  accepted: boolean;
  realUseCount: number;
  realUseDays: number;
  realUseLastAt: string | null;
}

// Record one independent writing or speech event. A later event counts only on a
// different UTC day and at least the configured gap after the last accepted
// use. The caller deduplicates documents before applying this rule.
export function applyRealUse(word: StoredWord, now: Date): RealUseOutcome {
  const unchanged: RealUseOutcome = {
    status: word.status,
    active: word.status === "active",
    accepted: false,
    realUseCount: word.realUseCount,
    realUseDays: word.realUseDays,
    realUseLastAt: word.realUseLastAt,
  };
  if (word.status === "hidden") return unchanged;
  if (!Number.isFinite(now.getTime())) throw new TypeError("applyRealUse requires a valid timestamp");

  const lastUseMs = word.realUseLastAt ? Date.parse(word.realUseLastAt) : Number.NaN;
  const lastUseDay = Number.isFinite(lastUseMs)
    ? new Date(lastUseMs).toISOString().slice(0, 10)
    : null;
  const today = now.toISOString().slice(0, 10);
  const isFirstUse = word.realUseCount === 0;
  const spacedLaterUse =
    word.realUseCount > 0 &&
    lastUseDay !== null &&
    lastUseDay !== today &&
    now.getTime() - lastUseMs >= REAL_USE_DAYS_GAP * DAY_MS;
  if (!isFirstUse && !spacedLaterUse) return unchanged;

  const realUseCount = word.realUseCount + 1;
  const realUseDays = word.realUseDays + 1;
  const status =
    word.status === "active" || realUseDays >= REAL_USES_TO_ACTIVE ? "active" : "ready";
  return {
    status,
    active: status === "active",
    accepted: true,
    realUseCount,
    realUseDays,
    realUseLastAt: now.toISOString(),
  };
}
