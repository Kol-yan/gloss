import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { newId } from "@/server/ids";
import { rebuildLearningProgress } from "@/server/learning/events";
import { pickSessionWords } from "@/server/learning/priority/engine";
import { normalizeWord } from "@/server/learning/priority/intake";
import { createTempDb, insertLearner, type TempDb } from "./helpers/db";

const CREATED_AT = "2026-11-17T09:00:00.000Z";
const SELECTED_AT = "2026-11-17T10:00:00.000Z";
const NEXT_AT = "2026-11-18T10:00:00.000Z";

interface ProgressRow {
  expression_id: string;
  learner_id: string;
  text: string;
  normalized: string;
  source: string;
  status: string;
  band: string | null;
  rung: number;
  productive_answers: number;
  real_use_count: number;
  real_use_documents: number;
  real_use_days: number;
  real_use_last_at: string | null;
  consecutive_errors: number;
  answers: number;
  correct_answers: number;
  deep_known: number;
  bland: number;
  introduced_on: string | null;
  last_practiced_at: string | null;
  next_at: string | null;
  word_check_answer: string | null;
  level: string | null;
  created_at: string;
  updated_at: string;
}

interface JournalSnapshot {
  events: unknown[];
  sequence: string;
}

let temp: TempDb | undefined;
afterEach(() => {
  temp?.cleanup();
  temp = undefined;
});

function fresh(): TempDb {
  temp = createTempDb();
  return temp;
}

function progressRow(db: DatabaseSync, learnerId: string, wordId: string): ProgressRow | undefined {
  return db.prepare("SELECT * FROM word_progress WHERE learner_id = ? AND expression_id = ?")
    .get(learnerId, wordId) as unknown as ProgressRow | undefined;
}

function journalSnapshot(db: DatabaseSync): JournalSnapshot {
  return {
    events: db.prepare("SELECT * FROM learning_events ORDER BY event_id").all(),
    sequence: (db.prepare("SELECT value FROM settings WHERE key = 'learning_event_sequence'")
      .get() as { value: string }).value,
  };
}

// A saved word the way the app creates it: the suggestion, the expression and
// its practice state. The expression and the progress insert journal word_added
// and word_state_seed; the state below is the state the seed must preserve.
function addSavedWord(db: DatabaseSync, learnerId: string, text: string): string {
  const wordId = newId();
  const checkRunId = newId();
  const suggestionId = newId();
  db.prepare(`INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
    VALUES (?, ?, ?, 'hash', 1, 'test', 'test', 'ok', ?)`).run(checkRunId, learnerId, newId(), CREATED_AT);
  db.prepare(`INSERT INTO suggestions (id, check_run_id, learner_id, start, end, original, replacement, category, reason, meaning)
    VALUES (?, ?, ?, 0, 1, 'x', ?, 'expression', 'test', 'a meaning')`).run(suggestionId, checkRunId, learnerId, text);
  db.prepare(`INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, created_at)
    VALUES (?, ?, ?, ?, 'a meaning', 'new', ?)`).run(wordId, learnerId, suggestionId, text, CREATED_AT);
  db.prepare(`INSERT INTO word_progress
    (expression_id, learner_id, text, normalized, source, status, band, rung, productive_answers,
     answers, correct_answers, next_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'saved', 'ready', 'common', 3, 1, 1, 1, ?, ?, ?)`)
    .run(wordId, learnerId, text, normalizeWord(text), NEXT_AT, CREATED_AT, CREATED_AT);
  return wordId;
}

describe("rebuildLearningProgress recovery after the cache is deleted", () => {
  it("restores a deleted saved word from the journal and its expression", () => {
    const db = fresh().db;
    const learnerId = insertLearner(db, "pilot");
    const wordId = addSavedWord(db, learnerId, "Resolve");

    const before = progressRow(db, learnerId, wordId);
    expect(before).toBeDefined();
    const beforeJournal = journalSnapshot(db);

    db.prepare("DELETE FROM word_progress WHERE learner_id = ? AND expression_id = ?").run(learnerId, wordId);
    expect(progressRow(db, learnerId, wordId)).toBeUndefined();

    const rebuilt = rebuildLearningProgress(db, learnerId);
    const after = progressRow(db, learnerId, wordId);

    expect(after).toMatchObject({
      expression_id: wordId,
      learner_id: learnerId,
      text: "Resolve",
      normalized: "resolve",
      source: "saved",
      status: "ready",
      band: "common",
      rung: 3,
      productive_answers: 1,
      answers: 1,
      correct_answers: 1,
      next_at: NEXT_AT,
      created_at: CREATED_AT,
      updated_at: CREATED_AT,
    });
    expect(rebuilt.get(wordId)).toMatchObject({
      wordId,
      source: "saved",
      status: "ready",
      rung: 3,
      productiveAnswers: 1,
      answers: 1,
      correctAnswers: 1,
      nextAt: NEXT_AT,
    });
    // Rebuilding is a read of the journal, not a new learning step: it must
    // not journal seed events for the rows it recreates.
    expect(journalSnapshot(db)).toEqual(beforeJournal);
  });

  it("restores a deleted word that has no saved expression but whose identity is in the journal", () => {
    const db = fresh().db;
    const learnerId = insertLearner(db, "pilot");

    // A fresh learner gets starter words from the real scheduler. These have
    // engine-issued ids and no `expressions` row: the journal is their only
    // remaining identity once the cache row is gone.
    const picked = pickSessionWords(learnerId, 8, { db, now: new Date(SELECTED_AT) });
    const starter = db.prepare(`SELECT * FROM word_progress
      WHERE learner_id = ? AND source = 'starter' ORDER BY expression_id LIMIT 1`)
      .get(learnerId) as unknown as ProgressRow | undefined;
    expect(starter).toBeDefined();
    expect(picked.length).toBeGreaterThan(0);
    const wordId = starter!.expression_id;
    const text = starter!.text;

    const before = progressRow(db, learnerId, wordId);
    expect(before).toBeDefined();
    const beforeJournal = journalSnapshot(db);

    db.prepare("DELETE FROM word_progress WHERE learner_id = ? AND expression_id = ?").run(learnerId, wordId);
    expect(progressRow(db, learnerId, wordId)).toBeUndefined();

    const rebuilt = rebuildLearningProgress(db, learnerId);
    const after = progressRow(db, learnerId, wordId);

    expect(after).toMatchObject({
      expression_id: wordId,
      learner_id: learnerId,
      text,
      normalized: normalizeWord(text),
      source: "starter",
      status: before!.status,
      band: before!.band,
      rung: before!.rung,
      productive_answers: before!.productive_answers,
      real_use_count: before!.real_use_count,
      real_use_documents: before!.real_use_documents,
      real_use_days: before!.real_use_days,
      answers: before!.answers,
      correct_answers: before!.correct_answers,
      introduced_on: before!.introduced_on,
      last_practiced_at: before!.last_practiced_at,
      next_at: before!.next_at,
      created_at: before!.created_at,
      updated_at: before!.updated_at,
    });
    expect(rebuilt.get(wordId)).toMatchObject({
      wordId,
      source: "starter",
      status: before!.status,
      rung: before!.rung,
      introducedOn: before!.introduced_on,
    });
    expect(journalSnapshot(db)).toEqual(beforeJournal);
  });

  it("keeps the day each starter word was first shown, also for words created after the round began", () => {
    const db = fresh().db;
    const learnerId = insertLearner(db, "pilot");
    pickSessionWords(learnerId, 8, { db, now: new Date(SELECTED_AT) });
    const shown = db.prepare(`SELECT expression_id, introduced_on, created_at FROM word_progress
      WHERE learner_id = ? AND introduced_on IS NOT NULL ORDER BY expression_id`);
    const before = shown.all(learnerId) as { created_at: string }[];
    // Starter words are created one millisecond apart, so most come after the round's own time.
    expect(before.filter((row) => row.created_at > SELECTED_AT).length).toBeGreaterThan(0);

    db.prepare("DELETE FROM word_progress WHERE learner_id = ?").run(learnerId);
    rebuildLearningProgress(db, learnerId);

    expect(shown.all(learnerId)).toEqual(before);
  });
});
