// The word engine functions of track B. They read and write the learner's
// `word_progress` table and keep the pure rules in `rules.ts` and
// `scheduler.ts` free of database code.
//
// Every query filters by the learner passed in; there is no default learner.
// A saved expression and a starter entry text are the same word: before the
// first answer the engine materialises one row per saved expression, and a
// starter entry whose text matches it joins that row.

import type { DatabaseSync } from "node:sqlite";
import { getDb, immediate } from "../../db";
import { ConflictError, NotFoundError } from "../../errors";
import { newId } from "../../ids";
import { currentStarterMeaning, starterSet } from "../starter";
import type { StarterEntry } from "../starter/entries";
import { learnerLevel, levelRank, usefulnessOrder, wordCheckNeeds, type CefrLevel } from "../onboarding/word-check";
import { entryRung, estimateBand, normalizeWord, starterFrequency, wordCheckOutcome, type WordCheckAnswer } from "./intake";
import { readIndependentUseEvents, readPracticeAnswerHistory } from "../journal";
import { appendLearningEvent, appendWordProgressSeed } from "../events";
import {
  recordAnswer, applyRealUse, productiveAfterAnswer, applyReaction, comebackAfter, extendSuccessStreak, markKnown, NO_SUCCESS, restEndsAt,
  staysKnown, type SuccessStreak,
} from "./rules";
import { dailyLearnAllowance, isBelowLevelSeed, isBrandNew, isUserSaved, pickWords, slotFor, toSessionWord } from "./scheduler";
import {
  ACCURACY_WINDOW,
  DAY_MS,
  ERRORS_TO_STEP_DOWN,
  MAX_CONSECUTIVE_SESSIONS,
  MAX_DAILY_SHOWS,
  REAL_USES_TO_ACTIVE,
  RUNG_MAX,
  RUNG_MIN,
  REPLENISH_LEARNING_BELOW,
  REPLENISH_PER_DAY,
  STARTER_INTAKE_LEVELS_ABOVE,
  SESSION_MAX_SIZE,
  WEAK_ACCURACY,
  WEAK_MIN_ANSWERS,
} from "./settings";
import {
  DEFAULT_RUNG,
  RARE_CHECK_DAYS,
  type FrequencyBand,
  type PracticeResult,
  type PracticeResultInput,
  type SessionWord,
  type StoredWord,
  type WordSource,
  type WordStatus,
} from "./types";

export type { SessionWord, WordStatus, FrequencyBand };

// Accuracy over the learner's last answers; a small sample is ignored.
const ACCURACY_MIN_ANSWERS = WEAK_MIN_ANSWERS;

interface WordRow {
  expression_id: string;
  learner_id: string;
  text: string;
  normalized: string;
  source: string;
  level: string | null;
  status: string;
  band: string | null;
  rung: number;
  productive_answers: number;
  real_use_count: number;
  real_use_documents: number;
  real_use_days: number;
  real_use_last_at: string | null;
  word_check_answer: string | null;
  consecutive_errors: number;
  answers: number;
  correct_answers: number;
  deep_known: number;
  bland: number;
  last_practiced_at: string | null;
  next_at: string | null;
  introduced_on: string | null;
  created_at: string;
  known_since: string | null;
}

function toStored(row: WordRow): StoredWord {
  const savedStarter = row.source === "saved" ? starterIndex().get(row.normalized) : undefined;
  return {
    expressionId: row.expression_id,
    learnerId: row.learner_id,
    text: row.text,
    normalized: row.normalized,
    source: row.source as WordSource,
    // The curated level wins over the stored copy, so a corrected level also
    // reaches words that were added before the correction.
    level: starterIndex().get(row.normalized)?.level ?? (row.level as StoredWord["level"]) ?? null,
    transparent: starterIndex().get(row.normalized)?.transparent ?? false,
    senses: starterIndex().get(row.normalized)?.senses,
    status: row.status as WordStatus,
    band: row.source === "saved"
      ? estimateBand(row.text, savedStarter?.tags)
      : (row.band as FrequencyBand | null) ?? estimateBand(row.text),
    rung: row.rung,
    productiveAnswers: row.productive_answers,
    realUseCount: row.real_use_count,
    realUseDocuments: row.real_use_documents,
    realUseDays: row.real_use_days,
    realUseLastAt: row.real_use_last_at,
    wordCheckAnswer: row.word_check_answer as StoredWord["wordCheckAnswer"],
    consecutiveErrors: row.consecutive_errors,
    answers: row.answers,
    correctAnswers: row.correct_answers,
    deepKnown: row.deep_known,
    bland: row.bland,
    lastPracticedAt: row.last_practiced_at,
    nextAt: row.next_at,
    introducedOn: row.introduced_on,
    createdAt: row.created_at,
    knownSince: row.known_since,
  };
}

function readWords(db: DatabaseSync, learnerId: string, now: Date): StoredWord[] {
  const rows = db
    .prepare("SELECT * FROM word_progress WHERE learner_id = ?")
    .all(learnerId) as unknown as WordRow[];
  return enrichWords(db, learnerId, rows.map(toStored), now);
}

// The learner's words without starter words below their level that they never
// started. Those stay stored, but nothing offers them.
function offeredWords(db: DatabaseSync, learnerId: string, now: Date): StoredWord[] {
  return withoutBelowLevel(readWords(db, learnerId, now), learnerLevel(learnerId, db));
}

// The same words for readers outside the engine. Changes nothing.
export function readOfferedWords(db: DatabaseSync, learnerId: string, now: Date): StoredWord[] {
  return offeredWords(db, learnerId, now);
}

// The ids of those stored but not offered words, for lists that read the rows
// themselves.
export function belowLevelWordIds(db: DatabaseSync, learnerId: string, now: Date): Set<string> {
  const level = learnerLevel(learnerId, db);
  return new Set(readWords(db, learnerId, now)
    .filter((word) => isBelowLevelSeed(word, level))
    .map((word) => word.expressionId));
}

function withoutBelowLevel(words: readonly StoredWord[], level: CefrLevel): StoredWord[] {
  return words.filter((word) => !isBelowLevelSeed(word, level));
}

interface SavedExpressionFact {
  savedAt: string;
  familiarity: "new" | "known_unused" | "used";
}

function savedExpressionFacts(db: DatabaseSync, learnerId: string): Map<string, SavedExpressionFact> {
  const rows = db
    .prepare("SELECT text, created_at, familiarity FROM expressions WHERE learner_id = ? ORDER BY created_at, id")
    .all(learnerId) as unknown as { text: string; created_at: string; familiarity: "new" | "known_unused" | "used" }[];
  const facts = new Map<string, SavedExpressionFact>();
  for (const row of rows) {
    const normalized = normalizeWord(row.text);
    const current = facts.get(normalized);
    if (!current || row.created_at < current.savedAt) {
      facts.set(normalized, { savedAt: row.created_at, familiarity: row.familiarity });
    }
  }
  return facts;
}

function enrichWords(db: DatabaseSync, learnerId: string, words: StoredWord[], now = new Date()): StoredWord[] {
  if (!words.length) return words;
  const saved = savedExpressionFacts(db, learnerId);
  const wanted = new Set(words.map((word) => word.normalized));
  const successStreaks = new Map<string, SuccessStreak>();
  const attempted = new Set<string>();
  const events = readPracticeAnswerHistory(db, learnerId);
  for (const event of events) {
    if (event.normalizedText) attempted.add(event.normalizedText);
    // A provider outage records the attempt but is not evidence of success or
    // failure, so it must not break the learner's evaluated-answer streak.
    if (event.aiVerdict === "unavailable") continue;
    if (!event.normalizedText) continue;
    const normalized = event.normalizedText;
    if (!wanted.has(normalized)) continue;
    successStreaks.set(normalized, extendSuccessStreak(successStreaks.get(normalized) ?? NO_SUCCESS,
      event.correct === 1 && event.usedHint === 0 && event.aiVerdict !== "almost", event.createdAt));
  }

  // Words the learner rated in practice or moved by hand in My words.
  const handled = new Set((db
    .prepare(
      `SELECT expression_id FROM practice_word_familiarity WHERE learner_id = :learner
       UNION SELECT expression_id FROM word_move_undo WHERE learner_id = :learner`,
    )
    .all({ learner: learnerId }) as unknown as { expression_id: string }[]).map((row) => row.expression_id));
  const restEnds = new Map((db
    .prepare("SELECT expression_id, moved_at FROM word_move_undo WHERE learner_id = ? AND moved_to = previous_status")
    .all(learnerId) as unknown as { expression_id: string; moved_at: string }[]).map((row) => [row.expression_id, restEndsAt(row.moved_at)]));

  const day = now.toISOString().slice(0, 10);
  const dayStart = `${day}T00:00:00.000Z`;
  const dayEnd = new Date(Date.parse(dayStart) + DAY_MS).toISOString();
  const dailyShows = new Map<string, number>();
  const todayItems = db
    .prepare(
      `SELECT i.word_text FROM practice_session_items i
       JOIN practice_sessions s ON s.id = i.session_id AND s.learner_id = i.learner_id
       WHERE i.learner_id = ? AND s.created_at >= ? AND s.created_at < ?`,
    )
    .all(learnerId, dayStart, dayEnd) as unknown as { word_text: string }[];
  for (const item of todayItems) {
    const normalized = normalizeWord(item.word_text);
    if (wanted.has(normalized)) dailyShows.set(normalized, (dailyShows.get(normalized) ?? 0) + 1);
  }

  // The last three session records are the streak window. Empty and failed
  // sessions remain breaks; only item reservations in non-failed sessions
  // contribute membership, including items that are still unanswered.
  const recentSessions = db
    .prepare("SELECT id, status FROM practice_sessions WHERE learner_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .all(learnerId, MAX_CONSECUTIVE_SESSIONS) as unknown as { id: string; status: string }[];
  const sessionMembership = recentSessions.map(() => new Set<string>());
  recentSessions.forEach((session, index) => {
    if (session.status === "failed") return;
    const items = db
      .prepare(
        `SELECT word_text FROM practice_session_items
         WHERE learner_id = ? AND session_id = ?`,
      )
      .all(learnerId, session.id) as unknown as { word_text: string }[];
    for (const item of items) {
      const normalized = normalizeWord(item.word_text);
      if (wanted.has(normalized)) sessionMembership[index].add(normalized);
    }
  });
  const consecutive = new Map<string, number>();
  for (const normalized of wanted) {
    let count = 0;
    for (const membership of sessionMembership) {
      if (!membership.has(normalized)) break;
      count += 1;
    }
    consecutive.set(normalized, count);
  }

  return words.map((word) => {
    const savedFact = saved.get(word.normalized);
    return {
      ...word,
      touched: attempted.has(word.normalized) || handled.has(word.expressionId),
      savedByUser: Boolean(savedFact),
      savedAt: savedFact?.savedAt ?? null,
      savedFamiliarity: savedFact?.familiarity,
      successStreak: successStreaks.get(word.normalized)?.count ?? 0,
      resting: word.nextAt !== null && word.nextAt === restEnds.get(word.expressionId) && Date.parse(word.nextAt) > now.getTime(),
      dailyShows: dailyShows.get(word.normalized) ?? 0,
      consecutiveSessions: consecutive.get(word.normalized) ?? 0,
    };
  });
}

function syncExpressionSchedule(
  db: DatabaseSync,
  learnerId: string,
  normalized: string,
  nextAt: string | null,
): void {
  const aliases = db
    .prepare("SELECT id, text FROM expressions WHERE learner_id = ?")
    .all(learnerId) as unknown as { id: string; text: string }[];
  const update = db.prepare("UPDATE expressions SET next_practice_at = ? WHERE learner_id = ? AND id = ?");
  for (const alias of aliases) {
    if (normalizeWord(alias.text) === normalized) update.run(nextAt, learnerId, alias.id);
  }
}

// The old real-use evidence can arrive before the engine is asked for a
// session, so the engine reads it directly. One document counts once even when
// the Learning tab reports it twice.
interface RealUseDocument {
  documentId: string;
  firstAt: string;
  lastAt: string;
}

interface RealUseFact {
  documents: RealUseDocument[];
  firstAt: string | null;
  lastAt: string | null;
}

// A word and every expression id that shares its normalized text. The engine
// keeps one row per normalized text, but the Learning tab records writing
// evidence under whichever expression the matcher found: the saved expression,
// a starter entry, or both when texts collide. Counting the evidence of the
// whole identity set means nothing is lost and nothing is counted twice.
// The empty set for a word that has no evidence rows.
function realUseFacts(db: DatabaseSync, learnerId: string, words: readonly StoredWord[], now: Date): Map<string, RealUseFact> {
  if (!words.length) return new Map();
  const wanted = new Set(words.map((word) => word.normalized));
  // Writing and speech are read through the same journal helper, so both
  // kinds advance a word identically. Document ids are namespaced per kind.
  const rows = readIndependentUseEvents(db, learnerId, { until: now });
  const grouped = new Map<string, Map<string, RealUseDocument>>();
  const boundaries = new Map<string, { firstAt: string; lastAt: string }>();
  for (const row of rows) {
    if (!wanted.has(row.normalizedText)) continue;
    const at = Date.parse(row.createdAt);
    if (!Number.isFinite(at)) continue;
    const createdAt = new Date(at).toISOString();
    const documents = grouped.get(row.normalizedText) ?? new Map<string, RealUseDocument>();
    const current = documents.get(row.documentId);
    if (!current) documents.set(row.documentId, { documentId: row.documentId, firstAt: createdAt, lastAt: createdAt });
    else current.lastAt = createdAt;
    grouped.set(row.normalizedText, documents);
    const boundary = boundaries.get(row.normalizedText);
    if (!boundary) boundaries.set(row.normalizedText, { firstAt: createdAt, lastAt: createdAt });
    else boundary.lastAt = createdAt;
  }
  const facts = new Map<string, RealUseFact>();
  for (const word of words) {
    const documents = [...(grouped.get(word.normalized)?.values() ?? [])]
      .sort((a, b) => a.firstAt.localeCompare(b.firstAt) || a.documentId.localeCompare(b.documentId));
    const boundary = boundaries.get(word.normalized);
    facts.set(word.normalized, {
      documents,
      firstAt: boundary?.firstAt ?? null,
      lastAt: boundary?.lastAt ?? null,
    });
  }
  return facts;
}

// Bring stored real-use counters in line with distinct, independent use
// documents. Only newly observed, sufficiently spaced documents can advance
// the activation state; old evidence is not replayed after a demotion.
function syncRealUse(
  db: DatabaseSync,
  learnerId: string,
  words: StoredWord[],
  now: Date,
): StoredWord[] {
  const facts = realUseFacts(db, learnerId, words, now);
  const update = db.prepare(
    `UPDATE word_progress SET
       status = ?, real_use_count = ?, real_use_documents = ?, real_use_days = ?,
       real_use_last_at = ?, next_at = ?, updated_at = ?
     WHERE learner_id = ? AND expression_id = ?`,
  );
  return words.map((word) => {
    const fact = facts.get(word.normalized);
    if (!fact) return word;

    const hasVerifiedCheckpoint =
      word.realUseLastAt !== null && fact.documents.some((document) => document.firstAt === word.realUseLastAt);
    let state: StoredWord = hasVerifiedCheckpoint
      ? word
      : { ...word, realUseCount: 0, realUseDays: 0, realUseLastAt: null };
    const lastAt = state.realUseLastAt;
    const aggregateHasEvidence = fact.firstAt !== null && fact.lastAt !== null;
    const aggregateHasUnseenTime = fact.lastAt !== null && (!lastAt || fact.lastAt > lastAt);
    for (const document of fact.documents) {
      if (!aggregateHasEvidence) continue;
      if (lastAt && document.firstAt <= lastAt) continue;
      if (hasVerifiedCheckpoint && !aggregateHasUnseenTime) continue;
      const result = applyRealUse(state, new Date(document.firstAt));
      state = {
        ...state,
        status: result.status,
        realUseCount: result.realUseCount,
        realUseDays: result.realUseDays,
        realUseLastAt: result.realUseLastAt,
      };
    }

    const documents = fact.documents.length;
    const realUseCount = state.realUseCount;
    const realUseDays = state.realUseDays;
    let status = state.status;
    let nextAt = word.nextAt;
    if (status === "active" && realUseCount < REAL_USES_TO_ACTIVE) {
      status = "ready";
      nextAt = now.toISOString();
    }
    if (status === "active" && word.status !== "active") {
      nextAt = new Date(now.getTime() + RARE_CHECK_DAYS * DAY_MS).toISOString();
    }
    if (
      documents !== word.realUseDocuments ||
      realUseCount !== word.realUseCount ||
      realUseDays !== word.realUseDays ||
      state.realUseLastAt !== word.realUseLastAt ||
      status !== word.status ||
      nextAt !== word.nextAt
    ) {
      update.run(
        status,
        realUseCount,
        documents,
        realUseDays,
        state.realUseLastAt,
        nextAt,
        now.toISOString(),
        learnerId,
        word.expressionId,
      );
      appendLearningEvent(db, learnerId, {
        kind: "real_use_sync",
        occurredAt: now.toISOString(),
        wordId: word.expressionId,
        payload: { syncAt: now.toISOString() },
        replayable: true,
      });
      syncExpressionSchedule(db, learnerId, word.normalized, nextAt);
    }
    return {
      ...word,
      realUseCount,
      realUseDocuments: documents,
      realUseDays,
      realUseLastAt: state.realUseLastAt,
      status,
      nextAt,
    };
  });
}

function starterIndex(): Map<string, StarterEntry> {
  return starterSet().byText;
}

// One row per saved expression. A saved expression keeps saved provenance and
// takes a curated band when its normalized text matches a starter entry. If a
// starter identity already exists, the unique normalized key preserves its id,
// source and progress while the saved fact is derived at read time.
function materializeSavedWords(db: DatabaseSync, learnerId: string, now: Date): void {
  const saved = db
    .prepare("SELECT id, text, meaning, familiarity, next_practice_at FROM expressions WHERE learner_id = ? ORDER BY created_at, id")
    .all(learnerId) as unknown as {
    id: string;
    text: string;
    meaning: string;
    familiarity: string;
    next_practice_at: string | null;
  }[];
  if (!saved.length) return;

  const insert = db.prepare(
    `INSERT INTO word_progress
       (expression_id, learner_id, text, normalized, source, status, band, rung, level,
        next_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (learner_id, normalized) DO NOTHING`,
  );
  // A copy of a starter definition follows the corrected definition.
  const correct = db.prepare("UPDATE expressions SET meaning = ? WHERE learner_id = ? AND id = ?");
  const starter = starterIndex();
  const schedule = db.prepare("SELECT next_at FROM word_progress WHERE learner_id = ? AND normalized = ?");
  const iso = now.toISOString();
  for (const expression of saved) {
    const normalized = normalizeWord(expression.text);
    const matched = starter.get(normalized);
    const meaning = currentStarterMeaning(expression.text, expression.meaning);
    if (meaning !== expression.meaning) correct.run(meaning, learnerId, expression.id);
    // A saved word the learner marked "known but unused" starts on the edge.
    const status: WordStatus = expression.familiarity === "known_unused" ? "ready" : "learning";
    // A saved expression uses its corpus frequency even when its text matches
    // a starter entry; a starter-origin row keeps its curated band.
    const source: WordSource = "saved";
    const band = estimateBand(expression.text, matched?.tags);
    insert.run(
      expression.id,
      learnerId,
      expression.text,
      normalized,
      source,
      status,
      band,
      entryRung(status),
      matched?.level ?? null,
      expression.next_practice_at,
      iso,
      iso,
    );
    const row = schedule.get(learnerId, normalized) as { next_at: string | null } | undefined;
    if (row) syncExpressionSchedule(db, learnerId, normalized, row.next_at);
  }
}

function readAccuracy(db: DatabaseSync, learnerId: string): number | null {
  const rows = readPracticeAnswerHistory(db, learnerId).reverse()
    .filter((row) => row.aiVerdict !== "unavailable")
    .slice(0, ACCURACY_WINDOW);
  if (rows.length < ACCURACY_MIN_ANSWERS) return null;
  return rows.filter((row) => row.correct === 1).length / rows.length;
}

function latestFinishedSessionAccuracy(db: DatabaseSync, learnerId: string): number | null {
  const session = db
    .prepare(
      `SELECT s.id FROM practice_sessions s
       WHERE s.learner_id = ? AND s.status = 'finished' AND s.total > 0
       ORDER BY s.finished_at DESC, s.created_at DESC, s.rowid DESC LIMIT 1`,
    )
    .get(learnerId) as { id: string } | undefined;
  if (!session) return readAccuracy(db, learnerId);
  const score = db
    .prepare(
      `SELECT COUNT(item.answer_correct) AS answered, COALESCE(SUM(item.answer_correct), 0) AS correct
       FROM practice_session_items AS item
       WHERE item.learner_id = ? AND item.session_id = ?
         AND CASE WHEN json_valid(item.output_evaluation_json)
           THEN json_extract(item.output_evaluation_json, '$.verdict')
         END IS NOT 'unavailable'
         AND CASE WHEN json_valid(item.answer_json)
           THEN json_extract(item.answer_json, '$.aiVerdict')
         END IS NOT 'unavailable'
         AND NOT EXISTS (
           SELECT 1 FROM word_practice_events AS event
           WHERE event.id = item.id AND event.learner_id = item.learner_id
             AND event.ai_verdict = 'unavailable'
         )`,
    )
    .get(learnerId, session.id) as { answered: number; correct: number };
  if (!score.answered) return readAccuracy(db, learnerId);
  return Number(score.correct) / Number(score.answered);
}

function createdStarterToday(db: DatabaseSync, learnerId: string, now: Date): number {
  const day = now.toISOString().slice(0, 10);
  const start = `${day}T00:00:00.000Z`;
  const end = new Date(Date.parse(start) + DAY_MS).toISOString();
  return Number(
    (db.prepare(
      `SELECT COUNT(*) AS n FROM word_progress
       WHERE learner_id = ? AND source = 'starter' AND created_at >= ? AND created_at < ?`,
    ).get(learnerId, start, end) as { n: number }).n,
  );
}

// Starter entries that replenishment may still add, most useful first. The
// order is computed over whole levels before taken words are left out, so it
// stays the same for one learner from day to day.
function starterFillCandidates(
  db: DatabaseSync,
  learnerId: string,
  level: CefrLevel,
): StarterEntry[] {
  const existing = new Set(
    (db.prepare("SELECT normalized FROM word_progress WHERE learner_id = ?").all(learnerId) as { normalized: string }[])
      .map((row) => row.normalized),
  );
  const savedExpressions = db
    .prepare("SELECT text FROM expressions WHERE learner_id = ?")
    .all(learnerId) as unknown as { text: string }[];
  for (const row of savedExpressions) existing.add(normalizeWord(row.text));
  const answeredWordCheck = db
    .prepare("SELECT text FROM word_check_entries WHERE learner_id = ? AND word_check_answer IS NOT NULL")
    .all(learnerId) as unknown as { text: string }[];
  for (const row of answeredWordCheck) existing.add(normalizeWord(row.text));

  const needs = wordCheckNeeds(learnerId, db);
  const learnerRank = levelRank(level);
  const ordered: StarterEntry[] = [];
  for (let rank = learnerRank; rank <= learnerRank + STARTER_INTAKE_LEVELS_ABOVE; rank += 1) {
    const atRank = starterSet().entries.filter((entry) => levelRank(entry.level) === rank);
    ordered.push(...usefulnessOrder(atRank, learnerId, needs));
  }
  return ordered.filter((entry) => !existing.has(normalizeWord(entry.text)));
}

function insertStarterWords(
  db: DatabaseSync,
  learnerId: string,
  level: CefrLevel,
  now: Date,
  requested: number,
): number {
  if (requested <= 0) return 0;
  const remaining = Math.max(0, REPLENISH_PER_DAY - createdStarterToday(db, learnerId, now));
  if (remaining === 0) return 0;
  const selected = starterFillCandidates(db, learnerId, level).slice(0, Math.min(remaining, requested));

  const insert = db.prepare(
    `INSERT INTO word_progress
       (expression_id, learner_id, text, normalized, source, status, band, rung, level, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'starter', 'learning', ?, ?, ?, ?, ?)
     ON CONFLICT (learner_id, normalized) DO NOTHING`,
  );
  let inserted = 0;
  for (const [index, entry] of selected.entries()) {
    // One millisecond apart, so a round keeps the order the words were chosen in.
    const createdAt = new Date(now.getTime() + index).toISOString();
    const result = insert.run(
      newId(), learnerId, entry.text, normalizeWord(entry.text), starterFrequency(entry),
      entryRung("learning"), entry.level, createdAt, createdAt,
    );
    inserted += Number(result.changes);
  }
  return inserted;
}

function replenishStarterWords(
  db: DatabaseSync,
  learnerId: string,
  level: CefrLevel,
  now: Date,
  words: readonly StoredWord[],
): number {
  const learningCount = words.filter((word) => word.status === "learning").length;
  if (learningCount >= REPLENISH_LEARNING_BELOW) return 0;
  const accuracy = latestFinishedSessionAccuracy(db, learnerId);
  if (accuracy !== null && accuracy < WEAK_ACCURACY) return 0;
  return insertStarterWords(
    db,
    learnerId,
    level,
    now,
    REPLENISH_LEARNING_BELOW - learningCount,
  );
}

let previewSavepointId = 0;

// A read-only preview of the next round, used by the finished-session screen.
// It runs the exact prepare pipeline (materialise, real-use sync, replenish,
// select) inside a savepoint and rolls it back, so scheduling cannot change.
// `nextAt` is the earliest honest return time when nothing is available now.
export interface NextRoundPreview {
  available: boolean;
  nextAt: string | null;
  // How many words the next round would take (0 when none is due).
  size: number;
  // True when a brand-new word waits only because new words come a few a day.
  newWordsHeldBack: boolean;
}

function finishPreview(db: DatabaseSync, name: string, result: NextRoundPreview): NextRoundPreview {
  db.exec(`ROLLBACK TO ${name}`);
  db.exec(`RELEASE ${name}`);
  return result;
}

export function previewNextRound(
  learnerId: string,
  deps: { db?: DatabaseSync; now?: Date } = {},
): NextRoundPreview {
  if (!learnerId) throw new TypeError("A learner id is required");
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const nowMs = now.getTime();
  const name = `preview_next_round_${(previewSavepointId += 1)}`;
  db.exec(`SAVEPOINT ${name}`);
  try {
    const picked = selectSessionWords(db, learnerId, now, SESSION_MAX_SIZE);
    if (picked.length > 0) {
      const heldBack = newWordsHeldBack(db, learnerId, now, new Set(picked.map((word) => word.expressionId)));
      return finishPreview(db, name, { available: true, nextAt: null, size: picked.length, newWordsHeldBack: heldBack });
    }

    // The savepoint above already materialised saved words, so word_progress
    // carries every honest return date. Hidden and reserved words never return
    // to this learner, so their dates stay out of the estimate.
    const words = offeredWords(db, learnerId, now);
    const byExpr = new Map(words.map((word) => [word.expressionId, word]));
    const reserved = reservedExpressions(db, learnerId);
    const visible = words.filter((word) => word.status !== "hidden" && !reserved.has(word.normalized));
    const futureDates: number[] = [];
    const rows = db
      .prepare("SELECT expression_id, next_at FROM word_progress WHERE learner_id = ? AND next_at IS NOT NULL")
      .all(learnerId) as unknown as { expression_id: string; next_at: string }[];
    for (const row of rows) {
      const word = byExpr.get(row.expression_id);
      if (!word || word.status === "hidden" || reserved.has(word.normalized)) continue;
      const at = Date.parse(row.next_at);
      if (Number.isFinite(at) && at > nowMs) futureDates.push(at);
    }
    const today = now.toISOString().slice(0, 10);
    const dueNow = (word: StoredWord) => {
      if (word.nextAt === null) return true;
      const at = Date.parse(word.nextAt);
      return Number.isFinite(at) && at <= nowMs;
    };
    const withinCaps = (word: StoredWord) =>
      (word.dailyShows ?? 0) < MAX_DAILY_SHOWS && (word.consecutiveSessions ?? 0) < MAX_CONSECUTIVE_SESSIONS;
    const backlog = visible.filter((word) =>
      !isBrandNew(word) && dueNow(word) &&
      (word.status === "ready" || word.status === "active" || (word.status === "learning" && word.answers > 0)),
    ).length;
    const allowance = dailyLearnAllowance({
      brandNewToday: words.filter((word) => word.introducedOn === today).length,
      reviewBacklog: backlog,
      accuracy: readAccuracy(db, learnerId),
    });
    let blockedSoon = false;
    for (const word of visible) {
      if (!dueNow(word)) continue;
      if (!withinCaps(word) || (isBrandNew(word) && allowance <= 0)) blockedSoon = true;
    }

    // A due word blocked by today's caps or the new-word allowance waits for
    // the next UTC day, when those limits reset.
    const dayStart = Date.parse(`${today}T00:00:00.000Z`);
    const candidates = [...futureDates];
    if (blockedSoon) candidates.push(dayStart + DAY_MS);
    return finishPreview(db, name, {
      available: false,
      nextAt: candidates.length ? new Date(Math.min(...candidates)).toISOString() : null,
      size: 0,
      newWordsHeldBack: false,
    });
  } catch (error) {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    throw error;
  }
}

// A brand-new word that is not in a round (nor in the given picked set) and
// not hidden waits only because new words come a few a day: the daily pace is
// what keeps a round short. Read-only.
export function newWordsHeldBack(
  db: DatabaseSync,
  learnerId: string,
  now: Date,
  pickedIds: ReadonlySet<string> = new Set(),
): boolean {
  const reserved = reservedExpressions(db, learnerId);
  return offeredWords(db, learnerId, now).some((word) =>
    isBrandNew(word) && word.status !== "hidden" && !pickedIds.has(word.expressionId) && !reserved.has(word.normalized),
  );
}

function reservedExpressions(db: DatabaseSync, learnerId: string): Set<string> {
  const rows = db
    .prepare(
      `SELECT i.word_text FROM practice_session_items i
       JOIN practice_sessions s ON s.id = i.session_id AND s.learner_id = i.learner_id
       WHERE i.learner_id = ? AND s.status IN ('preparing', 'ready')
         AND i.status IN ('pending', 'generating', 'ready', 'issued')`,
    )
    .all(learnerId) as unknown as { word_text: string }[];
  return new Set(rows.map((row) => normalizeWord(row.word_text)));
}

// The session for this learner. Deterministic for a given database state and
// clock.
export function pickSessionWords(
  learnerId: string,
  size: number = SESSION_MAX_SIZE,
  deps: { db?: DatabaseSync; now?: Date } = {},
): SessionWord[] {
  if (!learnerId) throw new TypeError("A learner id is required");
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const limit = Math.max(1, Math.min(SESSION_MAX_SIZE, Number.isFinite(size) ? Math.trunc(size) : SESSION_MAX_SIZE));
  return immediate((tx) => selectSessionWords(tx, learnerId, now, limit), db);
}

// The exact prepare pipeline without the transaction wrapper, so the
// read-only preview can run it inside a savepoint and roll it back.
function selectSessionWords(tx: DatabaseSync, learnerId: string, now: Date, limit: number): SessionWord[] {
    materializeSavedWords(tx, learnerId, now);
    const level = learnerLevel(learnerId, tx);
    const existingWords = syncRealUse(tx, learnerId, readWords(tx, learnerId, now), now);
    replenishStarterWords(tx, learnerId, level, now, withoutBelowLevel(existingWords, level));
    const words = withoutBelowLevel(syncRealUse(tx, learnerId, readWords(tx, learnerId, now), now), level);
    const today = now.toISOString().slice(0, 10);
    const reserved = reservedExpressions(tx, learnerId);
    const picked = pickWords({
      learnerLevel: level,
      words: words.filter((word) => !reserved.has(word.normalized)),
      brandNewToday: words.filter((word) => word.introducedOn === today).length,
      accuracy: readAccuracy(tx, learnerId),
      now,
      size: limit,
    });
    // Reserve brand-new daily places atomically with the session selection.
    const brandNew = new Map(words.filter(isBrandNew).map((word) => [word.expressionId, word.createdAt]));
    const mark = tx.prepare(
      `UPDATE word_progress SET introduced_on = ?
       WHERE learner_id = ? AND expression_id = ? AND introduced_on IS NULL`,
    );
    for (const word of picked) {
      const createdAt = brandNew.get(word.expressionId);
      if (word.slot === "learn" && createdAt !== undefined) {
        mark.run(today, learnerId, word.expressionId);
        const pickedAt = now.toISOString();
        appendLearningEvent(tx, learnerId, {
          kind: "word_introduced",
          // Starter words are created up to a few milliseconds after `now`. A
          // rebuild replays by time and must see the word before this event.
          occurredAt: createdAt > pickedAt ? createdAt : pickedAt,
          wordId: word.expressionId,
          replayable: true,
          payload: { introducedOn: today },
        });
      }
    }
    return picked;
}

// One freshly saved word as a session item, for a round that is already open.
// It follows the same rules as a round's own selection (due, not hidden, not
// already in a round, daily shows and the new-word allowance) and, like it,
// takes one of today's new-word places. Returns null when the word cannot join.
// Call inside a write transaction.
// The reason a saved word carries when it joined an open round beyond the
// daily limit of new words. Rounds count these by this text.
export const OPEN_ROUND_EXTRA_REASON = "You saved this word just now.";

// `extraAllowed`: the round has not yet taken its one extra saved word. Such a
// word does not count against the daily limit of new words (its "introduced"
// day stays empty), because the learner chose it from their own text.
// `chosen`: the learner picked this very word ("Practice now", "Try an easier
// task"), so it is taken whatever its turn, the show limits and the day's new
// words say. A word saved from text keeps all of them.
export function pickSavedWordForOpenRound(
  tx: DatabaseSync,
  learnerId: string,
  expressionId: string,
  now: Date,
  extraAllowed = false,
  chosen = false,
): SessionWord | null {
  if (!learnerId) throw new TypeError("A learner id is required");
  materializeSavedWords(tx, learnerId, now);
  const words = syncRealUse(tx, learnerId, readWords(tx, learnerId, now), now);
  const word = words.find((candidate) => candidate.expressionId === expressionId);
  if (!word || word.status === "hidden") return null;
  const nowMs = now.getTime();
  const due = word.nextAt === null || (Number.isFinite(Date.parse(word.nextAt)) && Date.parse(word.nextAt) <= nowMs);
  if (!chosen && !due) return null;
  if (!chosen && ((word.dailyShows ?? 0) >= MAX_DAILY_SHOWS || (word.consecutiveSessions ?? 0) >= MAX_CONSECUTIVE_SESSIONS)) return null;
  if (reservedExpressions(tx, learnerId).has(word.normalized)) return null;
  const today = now.toISOString().slice(0, 10);
  if (isBrandNew(word)) {
    const allowance = dailyLearnAllowance({
      brandNewToday: words.filter((candidate) => candidate.introducedOn === today).length,
      reviewBacklog: 0,
      accuracy: readAccuracy(tx, learnerId),
    });
    if (allowance <= 0) {
      if (chosen && !isUserSaved(word)) return toSessionWord(word, slotFor(word));
      if (!extraAllowed || !isUserSaved(word)) return null;
      return { ...toSessionWord(word, slotFor(word)), reason: OPEN_ROUND_EXTRA_REASON };
    }
    tx.prepare(
      `UPDATE word_progress SET introduced_on = ?
       WHERE learner_id = ? AND expression_id = ? AND introduced_on IS NULL`,
    ).run(today, learnerId, word.expressionId);
    appendLearningEvent(tx, learnerId, {
      kind: "word_introduced",
      occurredAt: now.toISOString(),
      wordId: word.expressionId,
      replayable: true,
      payload: { introducedOn: today },
    });
  }
  return toSessionWord(word, slotFor(word));
}

// The words the daily choice ranks, as a session would see them: saved
// expressions materialised and own-use counters synchronised. It neither
// replenishes starter words nor reserves anything. Call inside a write
// transaction, because materialising and synchronising may update rows.
export function readWordsForDailyChoice(tx: DatabaseSync, learnerId: string, now: Date): StoredWord[] {
  if (!learnerId) throw new TypeError("A learner id is required");
  materializeSavedWords(tx, learnerId, now);
  const words = syncRealUse(tx, learnerId, readWords(tx, learnerId, now), now);
  return withoutBelowLevel(words, learnerLevel(learnerId, tx));
}

function findWord(
  db: DatabaseSync,
  learnerId: string,
  expressionId: string,
  now: Date = new Date(),
): StoredWord {
  const row = db
    .prepare("SELECT * FROM word_progress WHERE learner_id = ? AND expression_id = ?")
    .get(learnerId, expressionId) as unknown as WordRow | undefined;
  if (row) return syncRealUse(db, learnerId, enrichWords(db, learnerId, [toStored(row)], now), now)[0];
  // A saved expression whose row was not materialised yet (the first answer
  // can arrive before the first session).
  const saved = db
    .prepare("SELECT id, text, familiarity, next_practice_at FROM expressions WHERE learner_id = ? AND id = ?")
    .get(learnerId, expressionId) as unknown as {
    id: string;
    text: string;
    familiarity: string;
    next_practice_at: string | null;
  } | undefined;
  if (!saved) throw new NotFoundError();
  const normalized = normalizeWord(saved.text);
  // A saved expression and a starter entry with the same text are one word.
  // Reuse the existing row instead of inserting a second row for the same
  // normalized text: the unique key would reject it.
  const existing = db
    .prepare("SELECT * FROM word_progress WHERE learner_id = ? AND normalized = ?")
    .get(learnerId, normalized) as unknown as WordRow | undefined;
  if (existing) {
    // Engine-issued identities stay stable even when a saved expression with
    // the same text appears later. Aliases resolve through normalized text.
    return syncRealUse(db, learnerId, enrichWords(db, learnerId, [toStored(existing)], now), now)[0];
  }
  const status: WordStatus = saved.familiarity === "known_unused" ? "ready" : "learning";
  const matched = starterIndex().get(normalized);
  const band = estimateBand(saved.text, matched?.tags);
  const iso = now.toISOString();
  db.prepare(
    `INSERT INTO word_progress
       (expression_id, learner_id, text, normalized, source, status, band, rung, level, next_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'saved', ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (learner_id, normalized) DO NOTHING`,
  ).run(
    expressionId, learnerId, saved.text, normalized, status, band,
    entryRung(status), matched?.level ?? null, saved.next_practice_at, iso, iso,
  );
  const row2 = db
    .prepare(
      "SELECT * FROM word_progress WHERE learner_id = ? AND (expression_id = ? OR normalized = ?) LIMIT 1",
    )
    .get(learnerId, expressionId, normalized) as unknown as WordRow;
  return syncRealUse(db, learnerId, enrichWords(db, learnerId, [toStored(row2)], now), now)[0];
}

// Where a word may be moved by hand from My words. Active is earned through
// independent use and never set or undone by a click.
export type ManualWordStatus = "learning" | "ready" | "hidden";
// A word marked as known is checked again after this many days.
export const KNOWN_RECHECK_DAYS = 1;

// How long Undo may put a hand move back.
export const WORD_MOVE_UNDO_MS = 10 * 60 * 1000;

// The learner moves one word by hand: mark it known, hide it, or bring it back
// to learning. A word keeps the rung it has; only a word without one starts on
// the entry rung. The new state is written to the journal as a full seed, so a
// rebuild from events reproduces it exactly. The state before the move is kept
// on the server (never taken from the request) so Undo can restore it.
export function setWordStatus(
  input: { learnerId: string; expressionId: string; status: ManualWordStatus },
  deps: { db?: DatabaseSync; now?: Date } = {},
): { status: WordStatus } {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  return immediate((tx) => {
    const word = findWord(tx, input.learnerId, input.expressionId, now);
    if (word.status === "active") throw new ConflictError();
    const iso = now.toISOString();
    const current = tx
      .prepare("SELECT rung, consecutive_errors, next_at, known_since FROM word_progress WHERE learner_id = ? AND expression_id = ?")
      .get(input.learnerId, word.expressionId) as {
        rung: number; consecutive_errors: number; next_at: string | null; known_since: string | null;
      };
    // "I know it" agrees with "I use it", so the rare check stays; any other
    // move by hand takes the word out of that state.
    const knownSince = input.status === "ready" ? current.known_since : null;
    const rung = input.status === "ready" ? Math.max(word.rung, entryRung("ready"))
      : Math.max(word.rung, entryRung("learning"));
    const nextAt = knownSince ? current.next_at : input.status === "ready" ? new Date(now.getTime() + KNOWN_RECHECK_DAYS * DAY_MS).toISOString()
      : input.status === "learning" ? iso : null;
    // Moving to the state the word is already in changes nothing, so it must
    // not replace the snapshot of an earlier move.
    if (word.status !== input.status) {
      tx.prepare(
        `INSERT OR REPLACE INTO word_move_undo
           (learner_id, expression_id, moved_to, previous_status, previous_rung, previous_consecutive_errors, previous_next_at,
            previous_known_since, moved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(input.learnerId, word.expressionId, input.status, word.status, current.rung, current.consecutive_errors,
        current.next_at, current.known_since, iso);
    }
    tx.prepare(
      `UPDATE word_progress SET status = ?, rung = ?, consecutive_errors = 0, next_at = ?, known_since = ?, updated_at = ?
       WHERE learner_id = ? AND expression_id = ?`,
    ).run(input.status, rung, nextAt, knownSince, iso, input.learnerId, word.expressionId);
    syncExpressionSchedule(tx, input.learnerId, word.normalized, nextAt);
    appendWordProgressSeed(tx, input.learnerId, word.expressionId, iso);
    return { status: input.status };
  }, db);
}

// "Show it less often": the word keeps its state and rests for REST_DAYS. The
// move is stored like the moves above, with the same state on both sides, so
// the same Undo takes it back. An active word already returns only for a light
// check, and a hidden one never does.
export function restWord(
  input: { learnerId: string; expressionId: string },
  deps: { db?: DatabaseSync; now?: Date } = {},
): { status: WordStatus } {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  return immediate((tx) => {
    const word = findWord(tx, input.learnerId, input.expressionId, now);
    if (word.status === "active" || word.status === "hidden") throw new ConflictError();
    // A repeated request keeps the first snapshot, so Undo still works.
    if (word.resting) return { status: word.status };
    const iso = now.toISOString();
    const nextAt = restEndsAt(iso);
    tx.prepare(
      `INSERT OR REPLACE INTO word_move_undo
         (learner_id, expression_id, moved_to, previous_status, previous_rung, previous_consecutive_errors, previous_next_at,
          previous_known_since, moved_at)
       SELECT learner_id, expression_id, status, status, rung, consecutive_errors, next_at, known_since, ?
       FROM word_progress WHERE learner_id = ? AND expression_id = ?`,
    ).run(iso, input.learnerId, word.expressionId);
    tx.prepare("UPDATE word_progress SET next_at = ?, updated_at = ? WHERE learner_id = ? AND expression_id = ?")
      .run(nextAt, iso, input.learnerId, word.expressionId);
    syncExpressionSchedule(tx, input.learnerId, word.normalized, nextAt);
    appendWordProgressSeed(tx, input.learnerId, word.expressionId, iso);
    return { status: word.status };
  }, db);
}

// Undo the last hand move of a word: status, rung, error streak and next
// review time come back exactly as the server saw them before the move. It
// answers a conflict when there is nothing to undo, the snapshot is older than
// WORD_MOVE_UNDO_MS, or the word changed since (for example it was practiced).
export function undoWordMove(
  input: { learnerId: string; expressionId: string },
  deps: { db?: DatabaseSync; now?: Date } = {},
): { status: WordStatus } {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  return immediate((tx) => {
    const word = findWord(tx, input.learnerId, input.expressionId, now);
    const snapshot = tx
      .prepare(
        `SELECT moved_to, previous_status, previous_rung, previous_consecutive_errors, previous_next_at,
                previous_known_since, moved_at
         FROM word_move_undo WHERE learner_id = ? AND expression_id = ?`,
      )
      .get(input.learnerId, word.expressionId) as {
        moved_to: string;
        previous_status: WordStatus;
        previous_rung: number;
        previous_consecutive_errors: number;
        previous_next_at: string | null;
        previous_known_since: string | null;
        moved_at: string;
      } | undefined;
    if (!snapshot) throw new ConflictError();
    const fresh = now.getTime() - new Date(snapshot.moved_at).getTime() <= WORD_MOVE_UNDO_MS;
    // A rest keeps the state, so the date and the last answer tell whether the
    // word changed since.
    const rested = snapshot.moved_to === snapshot.previous_status;
    const untouched = word.status === snapshot.moved_to && (!rested
      || (word.nextAt === restEndsAt(snapshot.moved_at) && !(word.lastPracticedAt && word.lastPracticedAt > snapshot.moved_at)));
    if (!fresh || !untouched) {
      tx.prepare("DELETE FROM word_move_undo WHERE learner_id = ? AND expression_id = ?").run(input.learnerId, word.expressionId);
      throw new ConflictError();
    }
    const iso = now.toISOString();
    tx.prepare(
      `UPDATE word_progress SET status = ?, rung = ?, consecutive_errors = ?, next_at = ?, known_since = ?, updated_at = ?
       WHERE learner_id = ? AND expression_id = ?`,
    ).run(
      snapshot.previous_status, snapshot.previous_rung, snapshot.previous_consecutive_errors,
      snapshot.previous_next_at, snapshot.previous_known_since, iso, input.learnerId, word.expressionId,
    );
    syncExpressionSchedule(tx, input.learnerId, word.normalized, snapshot.previous_next_at);
    appendWordProgressSeed(tx, input.learnerId, word.expressionId, iso);
    tx.prepare("DELETE FROM word_move_undo WHERE learner_id = ? AND expression_id = ?").run(input.learnerId, word.expressionId);
    return { status: snapshot.previous_status };
  }, db);
}

// The learner answered "I use it" about a practised word. It leaves the words
// being learned and comes back only for a rare check; an error there returns
// it (see staysKnown). A hidden word stays hidden. The journal already holds the
// answer itself, and replaying it applies the same rule.
export function markWordKnown(
  input: { learnerId: string; expressionId: string },
  deps: { db?: DatabaseSync; now?: Date } = {},
): void {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  immediate((tx) => {
    const word = findWord(tx, input.learnerId, input.expressionId, now);
    if (word.status === "hidden") return;
    const known = markKnown(word, now);
    tx.prepare(
      `UPDATE word_progress SET status = ?, rung = ?, consecutive_errors = 0, next_at = ?, known_since = ?, updated_at = ?
       WHERE learner_id = ? AND expression_id = ?`,
    ).run(known.status, known.rung, known.comesBackAt, known.knownSince, now.toISOString(), input.learnerId, word.expressionId);
    syncExpressionSchedule(tx, input.learnerId, word.normalized, known.comesBackAt);
  }, db);
}

// Store one practice answer and return where the word goes next. Two errors in
// a row also reset the streak, so a third failure does not move the word again.
export function recordPracticeResult(
  input: PracticeResultInput,
  deps: { db?: DatabaseSync; now?: Date } = {},
): PracticeResult {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const eventId = input.eventId ?? newId();
  return immediate((tx) => {
    const word = findWord(tx, input.learnerId, input.expressionId, now);
    const errorsAfter = input.correct ? 0 : word.consecutiveErrors + 1;
    const result = recordAnswer(input, word, now, errorsAfter);
    if (input.reaction === "not_relevant") {
      persist(tx, word, result, input, now, {
        answers: word.answers,
        correct: word.correctAnswers,
        errors: 0,
        productive: word.productiveAnswers,
        bland: word.bland,
        realUse: word.realUseCount,
      }, eventId);
      return result;
    }
    const steppedDown = errorsAfter >= ERRORS_TO_STEP_DOWN && !input.correct;
    const productiveAnswers = productiveAfterAnswer(word, input, errorsAfter);
    persist(tx, word, result, input, now, {
      answers: word.answers + 1,
      correct: word.correctAnswers + (input.correct ? 1 : 0),
      errors: steppedDown || input.correct ? 0 : errorsAfter,
      productive: productiveAnswers,
      bland: word.bland + (input.reaction === "too_easy" ? 1 : 0),
      realUse: word.realUseCount,
    }, eventId);
    return result;
  }, db);
}

// Preserve answered output attempts when evaluation is unavailable. The journal
// keeps the task, hint and result while progress and scheduling stay unchanged.
export function recordUnscoredPracticeAttempt(
  input: PracticeResultInput,
  deps: { db?: DatabaseSync; now?: Date } = {},
): void {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const eventId = input.eventId ?? newId();
  immediate((tx) => {
    const word = findWord(tx, input.learnerId, input.expressionId, now);
    insertPracticeEvent(tx, word, input, now, eventId);
  }, db);
}

// A reaction annotates the already-recorded answer event and adjusts its
// schedule. It never replays the answer or changes answer counters.
export function recordPracticeReaction(
  input: {
    learnerId: string;
    expressionId: string;
    eventId: string;
    reaction: import("./types").Reaction;
    correct: boolean;
  },
  deps: { db?: DatabaseSync; now?: Date } = {},
): PracticeResult {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  return immediate((tx) => {
    const word = findWord(tx, input.learnerId, input.expressionId, now);
    // Another session may have hidden the word since this answer was served.
    // A late reaction annotates its event but cannot bring the word back.
    const outcome = word.status === "hidden"
      ? { status: "hidden" as WordStatus, rung: word.rung }
      : applyReaction(word, input.reaction);
    const comesBackAt = comebackAfter(word, {
      expressionId: input.expressionId,
      rung: word.rung,
      productive: false,
      correct: input.correct,
      usedHint: true,
      reaction: input.reaction,
    }, outcome, now);
    const updatedEvent = tx.prepare(
      `UPDATE word_practice_events SET reaction = ?, reaction_created_at = ?
       WHERE id = ? AND learner_id = ? AND expression_id = ? AND reaction IS NULL`,
    ).run(input.reaction, now.toISOString(), input.eventId, input.learnerId, word.expressionId);
    if (Number(updatedEvent.changes) !== 1) throw new ConflictError();
    tx.prepare(
      `UPDATE word_progress SET status = ?, rung = ?, bland = ?, next_at = ?, known_since = ?, updated_at = ?
       WHERE learner_id = ? AND expression_id = ?`,
    ).run(
      outcome.status,
      outcome.rung,
      word.bland + (word.status !== "hidden" && input.reaction === "too_easy" ? 1 : 0),
      comesBackAt,
      staysKnown(word, input) ? word.knownSince ?? null : null,
      now.toISOString(),
      input.learnerId,
      word.expressionId,
    );
    syncExpressionSchedule(tx, input.learnerId, word.normalized, comesBackAt);
    return { status: outcome.status, nextRung: outcome.rung, comesBackAt };
  }, db);
}

interface Counters {
  answers: number;
  correct: number;
  errors: number;
  productive: number;
  bland: number;
  realUse: number;
}

function persist(
  db: DatabaseSync,
  word: StoredWord,
  result: PracticeResult,
  input: PracticeResultInput,
  now: Date,
  counters: Counters,
  eventId: string,
): void {
  db.prepare(
    `UPDATE word_progress SET
       status = ?, rung = ?, productive_answers = ?, consecutive_errors = ?,
       answers = ?, correct_answers = ?, bland = ?, last_practiced_at = ?,
       next_at = ?, known_since = ?, updated_at = ?
     WHERE learner_id = ? AND expression_id = ?`,
  ).run(
    result.status,
    result.nextRung,
    counters.productive,
    counters.errors,
    counters.answers,
    counters.correct,
    counters.bland,
    now.toISOString(),
    result.comesBackAt,
    staysKnown(word, input) ? word.knownSince ?? null : null,
    now.toISOString(),
    word.learnerId,
    word.expressionId,
  );
  insertPracticeEvent(db, word, input, now, eventId);
  syncExpressionSchedule(db, word.learnerId, word.normalized, result.comesBackAt);
}

function insertPracticeEvent(
  db: DatabaseSync,
  word: StoredWord,
  input: PracticeResultInput,
  now: Date,
  eventId: string,
): void {
  db.prepare(
    `INSERT INTO word_practice_events
       (id, learner_id, expression_id, rung, productive, correct, used_hint, reaction, created_at,
        task_type, hint_level, response_ms, ai_verdict)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    eventId,
    word.learnerId,
    word.expressionId,
    Math.min(RUNG_MAX, Math.max(RUNG_MIN, Math.round(input.rung))) || DEFAULT_RUNG,
    input.productive ? 1 : 0,
    input.correct ? 1 : 0,
    input.usedHint ? 1 : 0,
    input.reaction ?? null,
    now.toISOString(),
    input.taskType ?? null,
    Math.max(0, Math.min(3, Math.floor(input.hintLevel ?? (input.usedHint ? 1 : 0)))),
    input.responseMs ?? null,
    input.aiVerdict ?? null,
  );
}

// Synchronize only verified Learning-tab evidence. Calling this function by
// itself is not a self-report and cannot manufacture a use.
export function recordRealUse(
  learnerId: string,
  expressionId: string,
  deps: { db?: DatabaseSync; now?: Date } = {},
): { status: WordStatus; active: boolean } {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  return immediate((tx) => {
    const word = findWord(tx, learnerId, expressionId, now);
    return { status: word.status, active: word.status === "active" };
  }, db);
}

// Add a bounded, idempotent batch. Normalized identities and all saved or
// answered Word check texts are excluded, regardless of their source/status.
export function seedStarterWords(
  learnerId: string,
  level: CefrLevel = "B1",
  deps: { db?: DatabaseSync; now?: Date } = {},
): number {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  return immediate((tx) => insertStarterWords(tx, learnerId, level, now, REPLENISH_PER_DAY), db);
}

// Word check answers. "I use it" is known vocabulary, not a My words row.
export function recordWordCheckAnswer(
  learnerId: string,
  text: string,
  answer: WordCheckAnswer,
  deps: { db?: DatabaseSync; now?: Date } = {},
): { added: boolean; status: WordStatus } {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const outcome = wordCheckOutcome(answer);
  const normalized = normalizeWord(text);
  const iso = now.toISOString();
  return immediate((tx) => {
    const previous = tx.prepare("SELECT deep_known FROM word_progress WHERE learner_id = ? AND normalized = ?")
      .get(learnerId, normalized) as unknown as { deep_known: number } | undefined;
    if (!outcome.add) {
      appendLearningEvent(tx, learnerId, {
        kind: "word_check_answer",
        occurredAt: iso,
        payload: { entryId: newId(), level: starterSet().byText.get(normalized)?.level ?? null, answer, applied: false },
        replayable: true,
      });
      return { added: false, status: outcome.status };
    }

    // A second "not sure" is a deep first meeting, not a second state.
    const repeatedHalfKnown = answer === "not_sure" && (previous?.deep_known ?? 0) >= 1;
    const isDeep = answer === "new" || repeatedHalfKnown;
    tx.prepare(
      `INSERT INTO word_progress
         (expression_id, learner_id, text, normalized, source, status, band, rung,
          deep_known, introduced_on, word_check_answer, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (learner_id, normalized) DO UPDATE SET
         -- A later "not sure" upgrades a half-known word; "confirmed" is kept.
         deep_known = excluded.deep_known,
         word_check_answer = excluded.word_check_answer,
         status = CASE
           WHEN word_progress.status = 'active' THEN 'active'
           WHEN word_progress.status = 'ready' AND excluded.status = 'learning' THEN 'ready'
           ELSE excluded.status END,
         updated_at = excluded.updated_at`,
    ).run(
      newId(), learnerId, text.trim(), normalized, outcome.source, outcome.status,
      estimateBand(text), entryRung(outcome.status), answer === "not_sure" ? 1 : isDeep ? 1 : 0,
      null, answer, iso, iso,
    );
    const row = tx.prepare("SELECT expression_id, status FROM word_progress WHERE learner_id = ? AND normalized = ?")
      .get(learnerId, normalized) as unknown as { expression_id: string; status: string };
    appendLearningEvent(tx, learnerId, {
      kind: "word_check_answer",
      occurredAt: iso,
      wordId: row.expression_id,
      payload: { entryId: newId(), level: starterSet().byText.get(normalized)?.level ?? null, answer, applied: true },
      replayable: true,
    });
    if (previous) appendWordProgressSeed(tx, learnerId, row.expression_id, iso);
    return { added: true, status: row.status as WordStatus };
  }, db);
}

// Which words need attention today, for a simple Today screen.
export function wordEngineCounts(
  learnerId: string,
  deps: { db?: DatabaseSync; now?: Date } = {},
): Record<WordStatus | "due", number> {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  return immediate((tx) => {
    const words = syncRealUse(tx, learnerId, readWords(tx, learnerId, now), now);
    const counts = { learning: 0, ready: 0, active: 0, hidden: 0, due: 0 };
    for (const word of words) {
      counts[word.status] += 1;
      if (word.status !== "hidden" && (!word.nextAt || Date.parse(word.nextAt) - now.getTime() <= DAY_MS)) {
        counts.due += 1;
      }
    }
    return counts;
  }, db);
}
