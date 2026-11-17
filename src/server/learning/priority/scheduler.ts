// Priority and the session mix. Pure: takes stored words, a clock and a few
// counts, and returns the words in order. Every selected word must be due and
// below its per-day and consecutive-session caps.

import type {
  FrequencyBand,
  SessionSlot,
  SessionWord,
  StoredWord,
} from "./types";
import {
  BRAND_NEW_PER_DAY,
  COMPAT_PRIORITY_SCORE,
  DAY_MS,
  FIRST_SAVED_WAIT_DAYS,
  MAX_CONSECUTIVE_SESSIONS,
  MAX_DAILY_SHOWS,
  REDUCED_NEW_PER_DAY,
  REVIEW_BACKLOG,
  RUNG_MAX,
  RUNG_MIN,
  SESSION_MAX_SIZE,
  SLOT_CAPACITY,
  USER_SAVED_WORDS_FIRST,
  WEAK_ACCURACY,
} from "./settings";

const FREQUENCY_ORDER: readonly FrequencyBand[] = ["core", "common", "uncommon", "rare"];

export interface PriorityContext {
  now: Date;
  // Words introduced as brand new on the current day (UTC).
  brandNewToday: number;
  // Reviews that are due now and not yet selected.
  reviewBacklog: number;
  // The learner's recent answer share over every word.
  accuracy: number | null;
}

// Compatibility score for existing callers. Session selection uses explicit
// comparisons below so saved-word fairness and due-time rules cannot be
// overwhelmed by a weighted sum.
export function priorityScore(word: StoredWord, ctx: PriorityContext): number {
  const weights = COMPAT_PRIORITY_SCORE;
  const nowMs = ctx.now.getTime();
  const overdueDays = word.nextAt
    ? Math.max(0, (nowMs - Date.parse(word.nextAt)) / DAY_MS)
    : 0;
  const sourceWeight = isUserSaved(word)
    ? weights.source.saved
    : weights.source[word.source];
  return (
    (word.status === "ready" ? weights.readyBonus : 0) +
    weights.band[word.band] * weights.bandMultiplier +
    sourceWeight * weights.sourceMultiplier +
    Math.min(overdueDays, weights.maxOverdueDays) * weights.overdueMultiplier +
    word.consecutiveErrors * weights.consecutiveErrors +
    word.deepKnown * weights.deepKnown +
    word.bland * weights.bland +
    word.productiveAnswers * weights.productiveAnswers +
    word.realUseCount * weights.realUseCount
  );
}

// Short, learner-facing English based only on stored intake and progress facts.
export function reasonFor(word: StoredWord): string {
  return `${personalReason(word)}; ${progressReason(word)}.`;
}

// The same personal and frequency facts for a word of the day, with a progress
// clause about own use rather than practice due times. A word kept from
// yesterday says so, because it was not used.
export function dailyReasonFor(word: StoredWord, continuing: boolean): string {
  const progress = word.status === "ready"
    ? word.wordCheckAnswer === "know_unused" || word.savedFamiliarity === "known_unused"
      ? "you know it but have not used it yourself yet"
      : "your practice made it ready and you have not used it yourself yet"
    : "you answered it correctly in practice and have not used it yourself yet";
  return `${personalReason(word)}; ${progress}${continuing ? "; it stays one more day" : ""}.`;
}

function personalReason(word: StoredWord): string {
  const band = BAND_LABEL[word.band].toLowerCase();
  return isUserSaved(word)
    ? `You saved this ${band} word${word.savedFamiliarity === "new"
      ? " and marked it new"
      : word.savedFamiliarity === "known_unused"
        ? " and marked it known but unused"
        : word.savedFamiliarity === "used"
          ? " and marked it familiar"
          : ""}`
    : word.wordCheckAnswer === "know_unused"
      ? `You marked this ${band} word as known but unused`
      : word.wordCheckAnswer === "not_sure"
        ? `You were unsure about this ${band} word`
        : word.wordCheckAnswer === "new"
          ? `You marked this ${band} word as new`
        : `This ${band} word is in your practice set`;
}

function progressReason(word: StoredWord): string {
  return word.status === "hidden"
    ? "you hid it from practice for now"
    : word.status === "active"
      ? "you have used it yourself, so it is due for a refresher"
    : word.status === "ready"
      ? word.wordCheckAnswer === "know_unused" || word.savedFamiliarity === "known_unused"
        ? "you marked it as familiar but not yet in use"
        : "your practice has made it ready for independent use"
      : word.realUseCount > 0
        ? "you have used it yourself once; build on that"
        : word.consecutiveErrors > 0
          ? "it was difficult last time and is due again"
          : word.answers > 0
            ? "you are still learning it and it is due again"
            : "it is new to your practice";
}

const BAND_LABEL: Record<FrequencyBand, string> = {
  core: "Core",
  common: "Common",
  uncommon: "Uncommon",
  rare: "Rare",
};

export function slotFor(word: StoredWord): SessionSlot {
  if (word.status === "active") return "keep";
  if (word.status === "ready") return "activate";
  if (word.status === "learning") return "learn";
  return "activate";
}

// A brand-new word is one the learner is meeting from scratch: Learning, never
// answered and with no independent use. A Word Check "know unused" answer is
// already-known vocabulary, not a first meeting.
export function isBrandNew(word: StoredWord): boolean {
  return (
    word.status === "learning" &&
    word.answers === 0 &&
    word.productiveAnswers === 0 &&
    word.realUseCount === 0 &&
    word.wordCheckAnswer !== "know_unused"
  );
}

export function brandNewToday(words: readonly StoredWord[], now: Date): number {
  const day = now.toISOString().slice(0, 10);
  return words.filter((word) => isBrandNew(word) && word.introducedOn === day).length;
}

export function dailyLearnAllowance(
  ctx: Pick<PriorityContext, "brandNewToday" | "reviewBacklog" | "accuracy">,
): number {
  const left = Math.max(0, BRAND_NEW_PER_DAY - ctx.brandNewToday);
  if (left === 0) return 0;
  const weak = ctx.accuracy !== null && ctx.accuracy < WEAK_ACCURACY;
  if (ctx.reviewBacklog >= REVIEW_BACKLOG || weak) return Math.min(left, REDUCED_NEW_PER_DAY);
  return left;
}

export interface SelectionInput {
  words: readonly StoredWord[];
  brandNewToday: number;
  accuracy: number | null;
  now: Date;
  size?: number;
}

// Fill the 3/3/2 session shape first, then use any remaining seats for due
// candidates. The tail still respects due time and history caps.
export function pickWords(input: SelectionInput): SessionWord[] {
  const size = Math.max(0, Math.min(SESSION_MAX_SIZE, Math.floor(input.size ?? SESSION_MAX_SIZE)));
  const now = input.now;
  const nowMs = now.getTime();
  const eligible = input.words.filter((word) =>
    word.status !== "hidden" &&
    isDue(word, nowMs) &&
    (word.dailyShows ?? 0) < MAX_DAILY_SHOWS &&
    (word.consecutiveSessions ?? 0) < MAX_CONSECUTIVE_SESSIONS,
  );

  const backlog = eligible.filter(
    (word) =>
      !isBrandNew(word) &&
      ((word.status === "ready" && isDue(word, nowMs)) ||
        (word.status === "active" && isDue(word, nowMs)) ||
        (word.status === "learning" && word.answers > 0 && isDue(word, nowMs))),
  ).length;
  const ctx: PriorityContext = {
    now,
    brandNewToday: input.brandNewToday,
    reviewBacklog: backlog,
    accuracy: input.accuracy,
  };
  const ordered = [...eligible].sort((a, b) => compareWords(a, b, ctx));

  const picked: StoredWord[] = [];
  const pickedIds = new Set<string>();
  const pickedSlot = new Map<string, SessionSlot>();
  const take = (word: StoredWord, slot: SessionSlot = slotFor(word)) => {
    if (picked.length >= size || pickedIds.has(word.expressionId)) return;
    picked.push(word);
    pickedIds.add(word.expressionId);
    pickedSlot.set(word.expressionId, slot);
  };
  const countIn = (slot: SessionSlot) =>
    [...pickedSlot.values()].filter((pickedGroup) => pickedGroup === slot).length;
  const canTake = (word: StoredWord) =>
    !pickedIds.has(word.expressionId) && picked.length < size;

  // Activation edge first.
  for (const word of ordered) {
    if (countIn("activate") >= SLOT_CAPACITY.activate) break;
    if (slotFor(word) !== "activate" || isBrandNew(word)) continue;
    take(word);
  }

  // Brand-new words consume one of the remaining daily places.
  let allowance = dailyLearnAllowance({
    brandNewToday: input.brandNewToday,
    reviewBacklog: backlog,
    accuracy: input.accuracy,
  });
  for (const word of ordered) {
    if (allowance <= 0 || countIn("learn") >= SLOT_CAPACITY.learn) break;
    if (slotFor(word) !== "learn" || !isBrandNew(word) || !canTake(word)) continue;
    take(word);
    allowance -= 1;
  }

  // Due active words keep their fixed maintenance slot.
  for (const word of ordered) {
    if (countIn("keep") >= SLOT_CAPACITY.keep) break;
    if (slotFor(word) !== "keep" || !canTake(word)) continue;
    take(word);
  }

  // Started learning words are reviews and do not use the new-word allowance.
  for (const word of ordered) {
    if (countIn("learn") >= SLOT_CAPACITY.learn) break;
    if (slotFor(word) !== "learn" || isBrandNew(word) || !canTake(word)) continue;
    take(word);
  }

  // Fill unclaimed seats in the planned shape, then top up from any remaining
  // due candidate. Since `ordered` is already eligibility-filtered, no tail
  // path can bypass nextAt or the history caps.
  const fillSeat = (seat: "activate" | "keep") => {
    while (countIn(seat) < SLOT_CAPACITY[seat] && picked.length < size) {
      const candidate = ordered.find((word) => {
        if (!canTake(word) || slotFor(word) !== seat) return false;
        return seat === "activate"
          ? word.status === "ready" || (word.status === "learning" && word.answers > 0)
          : true;
      });
      if (!candidate) return;
      take(candidate, seat);
    }
  };
  fillSeat("activate");
  fillSeat("keep");

  for (const word of ordered) {
    if (picked.length >= size) break;
    if (canTake(word) && !isBrandNew(word)) take(word);
  }

  return picked.map((word) => toSessionWord(word, pickedSlot.get(word.expressionId) ?? slotFor(word)));
}

export function toSessionWord(word: StoredWord, slot: SessionSlot): SessionWord {
  return {
    expressionId: word.expressionId,
    text: word.text,
    slot,
    status: word.status,
    startRung: startRungFor(word),
    frequency: word.band,
    reason: reasonFor(word),
  };
}

export function startRungFor(word: StoredWord): 1 | 2 | 3 | 4 | 5 | 6 {
  const rung = Math.min(RUNG_MAX, Math.max(RUNG_MIN, Math.round(word.rung)));
  return rung as 1 | 2 | 3 | 4 | 5 | 6;
}

function isDue(word: StoredWord, nowMs: number): boolean {
  if (word.nextAt === null) return true;
  const dueAt = Date.parse(word.nextAt);
  return Number.isFinite(dueAt) && dueAt <= nowMs;
}

export function isUserSaved(word: StoredWord): boolean {
  return Boolean(word.savedByUser) || word.source === "saved" || word.source === "added";
}

function hasPracticeHistory(word: StoredWord): boolean {
  return word.answers > 0 || word.lastPracticedAt !== null;
}

function savedAtMs(word: StoredWord): number {
  const timestamp = Date.parse(word.savedAt ?? word.createdAt);
  return Number.isFinite(timestamp) ? timestamp : Number.POSITIVE_INFINITY;
}

function isPastSavedWaitTarget(word: StoredWord, nowMs: number): boolean {
  return nowMs - savedAtMs(word) >= FIRST_SAVED_WAIT_DAYS * DAY_MS;
}

function compareEarlier(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareWords(a: StoredWord, b: StoredWord, ctx: PriorityContext): number {
  const aSaved = isUserSaved(a);
  const bSaved = isUserSaved(b);
  if (USER_SAVED_WORDS_FIRST && aSaved !== bSaved) return aSaved ? -1 : 1;

  if (aSaved && bSaved) {
    const aUnserved = !hasPracticeHistory(a);
    const bUnserved = !hasPracticeHistory(b);
    if (aUnserved !== bUnserved) return aUnserved ? -1 : 1;
    if (aUnserved && bUnserved) {
      const aPastTarget = isPastSavedWaitTarget(a, ctx.now.getTime());
      const bPastTarget = isPastSavedWaitTarget(b, ctx.now.getTime());
      if (aPastTarget !== bPastTarget) return aPastTarget ? -1 : 1;
      if (aPastTarget && bPastTarget) {
        const oldestFirst = compareEarlier(savedAtMs(a), savedAtMs(b));
        if (oldestFirst !== 0) return oldestFirst;
      }
    }
  }

  // Frequency orders each saved/general group. Waiting time breaks ties after
  // frequency, except an unserved saved word past its target is FIFO above.
  const byFrequency = FREQUENCY_ORDER.indexOf(a.band) - FREQUENCY_ORDER.indexOf(b.band);
  if (byFrequency !== 0) return byFrequency;
  const aDueAt = a.nextAt === null ? savedAtMs(a) : Date.parse(a.nextAt);
  const bDueAt = b.nextAt === null ? savedAtMs(b) : Date.parse(b.nextAt);
  const byWait = compareEarlier(aDueAt, bDueAt);
  if (byWait !== 0) return byWait;
  if (a.consecutiveErrors !== b.consecutiveErrors) return b.consecutiveErrors - a.consecutiveErrors;
  if (a.deepKnown !== b.deepKnown) return b.deepKnown - a.deepKnown;
  if (a.bland !== b.bland) return b.bland - a.bland;
  return a.expressionId < b.expressionId ? -1 : a.expressionId > b.expressionId ? 1 : 0;
}
