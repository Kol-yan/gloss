// Words of the day and own use of every learned word.
//
// The day is the UTC day, the same day the own-use spacing rule, quotas and
// practice caps use. The first request of a day stores the list the engine
// chose; later requests that day return the same list with fresh "used today"
// flags. Own use from typing or speech arrives as word ids and a document id;
// the server never stores the source text.

import type { DatabaseSync } from "node:sqlite";
import {
  type OwnUseRequest,
  type OwnUseResponse,
  type TodayWord,
  type TodayWordsResponse,
} from "@/shared/contracts";
import type { Learner } from "../auth/sessions";
import { getDb, immediate } from "../db";
import type { ServerDeps } from "../deps";
import { newId } from "../ids";
import { readIndependentUseEvents } from "./journal";
import { learnerLevel } from "./onboarding/word-check";
import { chooseDailyWords, utcDay, type DailyHistoryEntry } from "./priority/daily";
import { readWordsForDailyChoice } from "./priority/engine";
import { normalizeWord } from "./priority/intake";
import { DAY_MS, DAILY_WORD_HISTORY_DAYS, DAILY_WORD_REST_AFTER_USE_DAYS, WORDS_OF_THE_DAY } from "./priority/settings";

interface StoredDailyRow {
  word_id: string;
  text: string;
  normalized: string;
  reason: string;
  status: string;
}

type DailyChoiceWords = ReturnType<typeof readWordsForDailyChoice>;

function dayStart(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

function readStoredList(db: DatabaseSync, learnerId: string, day: string): StoredDailyRow[] {
  return db.prepare(
    `SELECT d.word_id, p.text, p.normalized, d.reason, p.status
     FROM daily_words d
     JOIN word_progress p ON p.expression_id = d.word_id AND p.learner_id = d.learner_id
     WHERE d.learner_id = ? AND d.day = ?
     ORDER BY d.position`,
  ).all(learnerId, day) as unknown as StoredDailyRow[];
}

function hasDailyChoice(db: DatabaseSync, learnerId: string, day: string): boolean {
  return Boolean(db.prepare(
    "SELECT 1 AS chosen FROM daily_word_days WHERE learner_id = ? AND day = ?",
  ).get(learnerId, day));
}

function readHistory(db: DatabaseSync, learnerId: string, day: string): DailyHistoryEntry[] {
  const from = utcDay(new Date(dayStart(day).getTime() - DAILY_WORD_HISTORY_DAYS * DAY_MS));
  return (db.prepare(
    "SELECT day, word_id FROM daily_words WHERE learner_id = ? AND day >= ? AND day < ?",
  ).all(learnerId, from, day) as unknown as { day: string; word_id: string }[])
    .map((row) => ({ day: row.day, wordId: row.word_id }));
}

// The latest own-use day per normalized word, inside the rest window.
function lastUsedDays(db: DatabaseSync, learnerId: string, day: string, now: Date): Map<string, string> {
  const since = new Date(dayStart(day).getTime() - DAILY_WORD_REST_AFTER_USE_DAYS * DAY_MS);
  const days = new Map<string, string>();
  for (const event of readIndependentUseEvents(db, learnerId, { since, until: now })) {
    const at = Date.parse(event.createdAt);
    if (!Number.isFinite(at)) continue;
    const used = utcDay(new Date(at));
    const current = days.get(event.normalizedText);
    if (!current || used > current) days.set(event.normalizedText, used);
  }
  return days;
}

function usedToday(db: DatabaseSync, learnerId: string, day: string, now: Date): Set<string> {
  return new Set(readIndependentUseEvents(db, learnerId, { since: dayStart(day), until: now })
    .map((event) => event.normalizedText));
}

// Today's list, choosing and storing it on the first call of the day.
function todayList(
  tx: DatabaseSync,
  learnerId: string,
  day: string,
  now: Date,
  words: DailyChoiceWords,
  level: ReturnType<typeof learnerLevel>,
): StoredDailyRow[] {
  if (hasDailyChoice(tx, learnerId, day)) return readStoredList(tx, learnerId, day);
  const picks = chooseDailyWords({
    words,
    learnerLevel: level,
    lastUsedDay: lastUsedDays(tx, learnerId, day, now),
    history: readHistory(tx, learnerId, day),
    today: day,
    size: WORDS_OF_THE_DAY,
  });
  const insert = tx.prepare(
    `INSERT INTO daily_words (learner_id, day, word_id, position, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  );
  for (const pick of picks) {
    insert.run(learnerId, day, pick.word.expressionId, pick.position, pick.reason, now.toISOString());
  }
  tx.prepare(
    "INSERT INTO daily_word_days (learner_id, day, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
  ).run(learnerId, day, now.toISOString());
  return readStoredList(tx, learnerId, day);
}

function todayWords(
  tx: DatabaseSync,
  learnerId: string,
  day: string,
  now: Date,
  words: DailyChoiceWords,
  level: ReturnType<typeof learnerLevel>,
): TodayWord[] {
  const used = usedToday(tx, learnerId, day, now);
  // A word hidden during the day leaves the list; the stored row stays.
  return todayList(tx, learnerId, day, now, words, level)
    .filter((row) => row.status !== "hidden")
    .map((row) => ({ id: row.word_id, text: row.text, reason: row.reason, usedToday: used.has(row.normalized) }));
}

// Every visible learned word, newest first, without starter words the learner is
// not offered (see readWordsForDailyChoice). The extension counts own use only
// for these ids.
function ownWords(tx: DatabaseSync, learnerId: string, words: DailyChoiceWords): TodayWordsResponse["ownWords"] {
  const offered = new Set(words.map((word) => word.expressionId));
  return (tx.prepare(
    `SELECT expression_id AS id, text FROM word_progress
     WHERE learner_id = ? AND status <> 'hidden' AND length(text) BETWEEN 1 AND 120
     ORDER BY created_at DESC, rowid DESC`,
  ).all(learnerId) as unknown as { id: string; text: string }[])
    .filter((row) => offered.has(row.id))
    .map((row) => ({ id: row.id, text: row.text }));
}

export function wordsOfTheDay(learner: Learner, deps: ServerDeps = {}): TodayWordsResponse {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const day = utcDay(now);
  return immediate((tx) => {
    // Refresh the learned-word IDs on every request. The displayed daily list
    // remains frozen, but new saved words must be available to own-use checks.
    const words = readWordsForDailyChoice(tx, learner.id, now);
    const level = learnerLevel(learner.id, tx);
    // The daily choice materialises saved words first, so the own-word list
    // below already holds an engine id for every saved expression.
    const today = todayWords(tx, learner.id, day, now, words, level);
    return { day, words: today, ownWords: ownWords(tx, learner.id, words) };
  }, db);
}

export function recordOwnUse(learner: Learner, input: OwnUseRequest, deps: ServerDeps = {}): OwnUseResponse {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const day = utcDay(now);
  const requested = [...new Set(input.wordIds)];
  return immediate((tx) => {
    // Materialise saved words so an id from today's own-word list is known
    // even when this report is the first request of the day.
    const words = readWordsForDailyChoice(tx, learner.id, now);
    const level = learnerLevel(learner.id, tx);
    const placeholders = requested.map(() => "?").join(", ");
    const known = new Set((tx.prepare(
      `SELECT expression_id FROM word_progress
       WHERE learner_id = ? AND status <> 'hidden' AND expression_id IN (${placeholders})`,
    ).all(learner.id, ...requested) as unknown as { expression_id: string }[]).map((row) => row.expression_id));
    const recorded = requested.filter((id) => known.has(id));
    const insert = tx.prepare(
      `INSERT OR IGNORE INTO word_use_events
       (id, learner_id, word_id, kind, document_id, program_kind, created_at)
       VALUES (?, ?, ?, 'independent_writing', ?, 'browser', ?)`,
    );
    // A saved word also keeps its uses in its own history. Both rows name one
    // document, which counts once.
    const insertHistory = tx.prepare(
      `INSERT OR IGNORE INTO evidence_events
       (id, learner_id, expression_id, kind, created_at, document_id, program_kind)
       SELECT ?, learner_id, id, 'independent_writing', ?, ?, 'browser' FROM expressions WHERE learner_id = ? AND id = ?`,
    );
    for (const id of recorded) {
      insert.run(newId(), learner.id, id, input.documentId, now.toISOString());
      insertHistory.run(newId(), now.toISOString(), input.documentId, learner.id, id);
    }
    return { day, recorded, words: todayWords(tx, learner.id, day, now, words, level) };
  }, db);
}

// Exposed for tests and the simulation: the normalized texts used on a day.
export function usedOnDay(learnerId: string, day: string, deps: ServerDeps = {}): string[] {
  const db = deps.db ?? getDb();
  const end = new Date(dayStart(day).getTime() + DAY_MS - 1);
  return [...usedToday(db, learnerId, day, end)].map(normalizeWord).sort();
}
