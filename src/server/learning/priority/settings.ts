import type { CefrLevel, SessionSlot } from "@/shared/contracts";

// These values are product heuristics. Spaced practice and avoiding same-day
// cramming are supported by learning research, but this exact expanding ladder
// has not been shown to be optimal for productive vocabulary use. Anki uses a
// one-day default after a lapse; FSRS is not implemented here.
export const DAY_MS = 24 * 60 * 60 * 1000;
export const SUCCESS_INTERVAL_DAYS = [1, 3, 7, 14] as const;
export const ERROR_INTERVAL_DAYS = SUCCESS_INTERVAL_DAYS[0];
// A miss returns soon (still today) instead of waiting a day, so the next
// round can try the word again. A product choice, easy to change here.
export const MISS_RETURN_MINUTES = 10;
export const ACTIVE_SUCCESS_INTERVAL_DAYS = SUCCESS_INTERVAL_DAYS[3];
// "Show it less often" after a round: the word rests this long.
export const REST_DAYS = 30;
// This many answers in a row, all wrong or all right without help, make one
// word worth a line of advice after the round.
export const ADVICE_STREAK = 3;

// A word becomes Active only through independent, spaced real use. The
// three-day gap and two-use threshold are adjustable product rules, not a
// validated mastery threshold.
export const REAL_USES_TO_ACTIVE = 2;
export const REAL_USE_DAYS_GAP = 3;
export const ERRORS_TO_STEP_DOWN = 2;
// Misses since the learner said how well they know a word that lower the answer.
export const MISSES_TO_LOWER_FAMILIARITY = 3;

// A 3/3/2 session preserves the current balance of activation, learning and
// maintenance work. Daily and streak caps limit repetition; these exact caps
// are product choices rather than research-derived constants.
export const SLOT_CAPACITY: Record<SessionSlot, number> = {
  activate: 3,
  learn: 3,
  keep: 2,
};
export const SESSION_MAX_SIZE = SLOT_CAPACITY.activate + SLOT_CAPACITY.learn + SLOT_CAPACITY.keep;
export const SESSION_SIZE = SESSION_MAX_SIZE;
export const MAX_DAILY_SHOWS = 2;
export const MAX_CONSECUTIVE_SESSIONS = 3;

// New-word pacing is a workload heuristic. The research supports limiting new
// work when reviews pile up or accuracy is low, but does not establish these
// particular thresholds.
export const BRAND_NEW_PER_DAY = 3;
export const REDUCED_NEW_PER_DAY = 1;
// A word the learner saves from their own text while a round is open joins that
// round even when the day's new words are used up, up to this many per round.
export const MAX_EXTRA_SAVED_WORDS_PER_ROUND = 1;
export const REVIEW_BACKLOG = 6;
export const WEAK_ACCURACY = 0.5;
export const WEAK_MIN_ANSWERS = 4;
export const ACCURACY_WINDOW = 20;
export const REPLENISH_PER_DAY = 5;
export const REPLENISH_LEARNING_BELOW = 8;
// Starter intake takes words of the learner's level and never one below it.
// When the level runs out, it continues this many levels above.
export const STARTER_INTAKE_LEVELS_ABOVE = 1;
// How much a topic and kind (word or expression) needs practice, by the Word
// check answers given to it. Words the learner knows but does not use, or half
// knows, pull their topic forward; words already in use push it back.
export const WORD_CHECK_NEED_WEIGHTS = { use: -1, know_unused: 1, not_sure: 1, new: 0.5 } as const;
// A word the learner says they already use leaves learning and comes back only
// for a rare check, this many days after the last look at it.
export const KNOWN_CHECK_DAYS = 30;

// Saved words should receive a first task within a week when the learner
// practises daily and the incoming queue fits the session and daily limits.
// This is a conditional service target, not an unconditional guarantee.
export const FIRST_SAVED_WAIT_DAYS = 7;

// A learner's own saved words are the strongest available relevance signal.
// Verified writing changes their state through the independent-use journal.
export const USER_SAVED_WORDS_FIRST = true;

// Words of the day: a short daily list of words the learner understands but
// does not use yet, shown where they write. Every number below is a product
// default chosen during development, not a validated or owner-approved value.
// How many words one day offers.
export const WORDS_OF_THE_DAY = 3;
// An unused word stays on the list for at most this many days in a row, then
// gives way to the next one.
export const DAILY_WORD_MAX_DAYS = 2;
// After own use a word waits for its next use without reminders; it may come
// back to the list only when this many days have passed since that use. A
// word used yesterday is therefore never on today's list.
export const DAILY_WORD_REST_AFTER_USE_DAYS = 14;
// A word that gave way without being used ranks after words that have not been
// on the list during this many recent days, so a long-waiting word comes first.
export const DAILY_WORD_ROTATION_DAYS = 7;
export const DAILY_WORD_MAX_LEVELS_BELOW = 1;
// How far back the chooser reads its own earlier lists.
export const DAILY_WORD_HISTORY_DAYS = 30;
// Personal relevance order for the list: words the learner saved, then words
// they marked in Word check, then the general starter set.
export const DAILY_WORD_SOURCE_ORDER = ["saved", "word_check", "starter"] as const;
// The same saved reason is explained after an answer and in word details.
export const PRIORITY_REASON_DELIVERY = "answer_and_word_details" as const;
export const PRIORITY_REASON_STYLE = "one_short_english_sentence" as const;

// Next up: the short list of words to work on next. Four signals decide the
// order: how common the word is, how well it fits what the person writes and
// says, their progress, and whether they understand the word but do not use it
// yet. The weights add up to 1 and are product defaults chosen during
// development, not validated values; change them here.
export const NEXT_UP_SIZE = 3;
export const NEXT_UP_WEIGHTS = {
  edge: 0.35,
  fit: 0.25,
  progress: 0.2,
  common: 0.2,
} as const;
export const NEXT_UP_COMMON_SCORE = { core: 1, common: 0.75, uncommon: 0.35, rare: 0.1 } as const;
// How far back the person's own texts count as "this week".
export const NEXT_UP_TEXT_DAYS = 7;
// How many texts and how many characters of each the fit signal reads.
export const NEXT_UP_TEXT_LIMIT = 300;
export const NEXT_UP_TEXT_CHARS = 500;
// This many shared content words give the full fit signal.
export const NEXT_UP_FIT_WORDS = 3;
// "In progress" is claimed only from this progress signal, after an own use.
export const NEXT_UP_PROGRESS_LEAD = 0.25;

// Rung numbers are part of the learner-facing progression contract.
export const RUNG_MIN = 1;
export const RUNG_MAX = 6;
export const DEFAULT_RUNG = 1;
export const FIRST_PRODUCTIVE_RUNG = 2;

// Word Check estimates vocabulary level from learner self-reports; it is not a
// standardized CEFR assessment. The answer weights are coarse product choices.
export const DEFAULT_LEVEL = "B1" as const;
export const WORD_CHECK_SIZE = 24;
// How many entries of each level a round takes, by the learner's level. Each
// row sums to WORD_CHECK_SIZE. Most of the round sits at the learner's level or
// above; below it is at most a quarter. The top rows (B2, C1) take no A2 at all.
// Product choices, tested in tests/server/word-check.test.ts.
export const WORD_CHECK_MIX: Record<CefrLevel, { level: CefrLevel; share: number }[]> = {
  A2: [
    { level: "A2", share: 16 },
    { level: "B1", share: 8 },
  ],
  B1: [
    { level: "A2", share: 4 },
    { level: "B1", share: 12 },
    { level: "B2", share: 8 },
  ],
  B2: [
    { level: "B1", share: 6 },
    { level: "B2", share: 8 },
    { level: "C1", share: 10 },
  ],
  C1: [
    { level: "B2", share: 6 },
    { level: "C1", share: 18 },
  ],
};
// The least entries a level needs in the starter set: its largest share of a
// Word check round plus a month of new words at the daily pace.
export const STARTER_LEVEL_DAYS = 30;
export function starterLevelMinimum(level: CefrLevel): number {
  const largestShare = Math.max(...Object.values(WORD_CHECK_MIX).flat()
    .filter((row) => row.level === level).map((row) => row.share));
  return largestShare + STARTER_LEVEL_DAYS * BRAND_NEW_PER_DAY;
}
export const WORD_CHECK_ANSWER_WEIGHTS = {
  use: 1,
  know_unused: 0,
  not_sure: -1,
  new: -2,
} as const;
// A mean this close below the next level counts as that level. The mean of 24
// answers varies by about a fifth of a level by chance alone, so rounding
// strictly down placed four in ten simulated learners one level too low
// (eval/sim/first-words). At a quarter, "new to me" for a whole C1 round would
// already read as B1.
export const WORD_CHECK_LEVEL_TOLERANCE = 0.2;

// Kept only for the existing priorityScore export. The selector uses explicit
// ordering rules, so these compatibility coefficients do not decide sessions.
export const COMPAT_PRIORITY_SCORE = {
  readyBonus: 100,
  band: { core: 3, common: 2, uncommon: 1, rare: 0 },
  bandMultiplier: 6,
  source: { saved: 2, added: 2, word_check: 1, starter: 0 },
  sourceMultiplier: 5,
  maxOverdueDays: 30,
  overdueMultiplier: 2,
  consecutiveErrors: 3,
  deepKnown: 4,
  bland: 2,
  productiveAnswers: -2,
  realUseCount: -6,
} as const;

// Backward-compatible names used by the database engine and existing callers.
export const RARE_CHECK_DAYS = ACTIVE_SUCCESS_INTERVAL_DAYS;
