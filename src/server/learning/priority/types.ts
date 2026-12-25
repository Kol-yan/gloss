// The word engine: statuses, session slots and frequency bands.
//
// A "word" is one ranked unit: a saved expression, a starter entry or a word
// the learner marked as known in Word check. The engine never shows a score;
// it returns one short reason so a caller can answer
// "Why this word?" without exposing an ordering.
//
// Bands and levels are shared with the curated starter set and are declared
// once in `src/shared/contracts.ts`; this module re-exports them so server code
// has a single import.

import type {
  CefrLevel,
  FrequencyBand,
  SessionSlot,
  WordStatus,
} from "@/shared/contracts";

export type { FrequencyBand, SessionSlot, WordStatus };

// Where a word came from. The union is closed so a typo cannot create a new
// source that quietly changes priority.
export type WordSource = "saved" | "starter" | "word_check" | "added";

export interface SessionWord {
  expressionId: string;
  text: string;
  slot: SessionSlot;
  status: WordStatus;
  startRung: 1 | 2 | 3 | 4 | 5 | 6;
  frequency: FrequencyBand;
  reason: string;
}

export type Reaction = "already_know" | "too_easy" | "not_relevant" | "too_hard";

export interface PracticeResultInput {
  learnerId: string;
  expressionId: string;
  rung: number;
  productive: boolean;
  correct: boolean;
  usedHint: boolean;
  // A reaction may accompany an answer in direct engine use. Practice sessions
  // apply later reactions through recordPracticeReaction instead.
  reaction?: Reaction;
  // Practice sessions use the stable item id so a later reaction annotates
  // the answer event that created that item.
  eventId?: string;
  taskType?: "cloze" | "meaning_recognition" | "definition_match" | "collocation_fill"
    | "meaning_to_word" | "define_in_own_words" | "use_in_sentence";
  hintLevel?: number;
  responseMs?: number | null;
  aiVerdict?: "pass" | "almost" | "fail" | "unavailable" | null;
}

export interface PracticeResult {
  status: WordStatus;
  nextRung: number;
  comesBackAt: string;
}

export type StoredWordCheckAnswer =
  | "use"
  | "know_unused"
  | "not_sure"
  | "new";

// A word as it is stored, with the facts the rules and scheduler need.
// `deepKnown` counts Word check "not sure" answers; `bland` counts "too easy"
// reactions. Both are deterministic tie-breakers and are never shown as scores.
export interface StoredWord {
  expressionId: string;
  learnerId: string;
  text: string;
  normalized: string;
  source: WordSource;
  // Curated CEFR level when the word is in the starter set.
  level?: CefrLevel | null;
  // Derived from this learner's saved expressions; source remains the stable
  // persisted identity/origin used by starter seeding.
  savedByUser?: boolean;
  transparent?: boolean;
  senses?: { id: string; gloss: string; example?: string }[];
  // The learner's initial self-report on the saved expression, when present.
  savedFamiliarity?: "new" | "known_unused" | "used";
  // First saved-expression timestamp; keeps the original priority wait when a
  // saved alias appears after its starter identity.
  savedAt?: string | null;
  // Derived from practice history when loading words for a session.
  successStreak?: number;
  dailyShows?: number;
  consecutiveSessions?: number;
  // The learner asked to see the word less often and the rest is not over.
  resting?: boolean;
  status: WordStatus;
  band: FrequencyBand;
  rung: number;
  productiveAnswers: number;
  realUseCount: number;
  // Distinct documents and days with independent writing evidence. They are
  // stored so the same document never counts twice.
  realUseDocuments: number;
  realUseDays: number;
  realUseLastAt: string | null;
  // The Word check answer that created the row, when it came from Word check.
  wordCheckAnswer: StoredWordCheckAnswer | null;
  consecutiveErrors: number;
  answers: number;
  correctAnswers: number;
  deepKnown: number;
  bland: number;
  lastPracticedAt: string | null;
  nextAt: string | null;
  // The day this word took a brand-new place, for the daily cap.
  introducedOn: string | null;
  createdAt: string;
  // When the learner said in practice that they already use the word. Such a
  // word is out of learning until a rare check goes wrong.
  knownSince?: string | null;
  // The learner acted on the word in a way the counters above do not show: an
  // attempt that could not be scored, a self-rating or a move by hand.
  touched?: boolean;
}

// Preserve existing imports while keeping every learning-policy value in one
// module.
export {
  BRAND_NEW_PER_DAY,
  DEFAULT_RUNG,
  FIRST_PRODUCTIVE_RUNG,
  RARE_CHECK_DAYS,
  RUNG_MAX,
  RUNG_MIN,
  SESSION_SIZE,
  SLOT_CAPACITY,
  WEAK_ACCURACY,
  WEAK_MIN_ANSWERS,
} from "./settings";
