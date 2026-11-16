// Word check: the onboarding step that finds where the learner's passive
// vocabulary ends and the edge to active use begins.
//
// One round is 24 curated starter entries picked around the learner's level:
// eight at the level below, eight at the level and eight above, so the answers
// reveal both the words the learner already uses and the words they have not
// met. The rounds are persisted per learner, which lets the POST map the ids
// the page sends back to entry texts, keeps "I use it" words out of later
// rounds and makes a repeated POST idempotent.
//
// Nothing here calls a model and nothing is shared between learners.

import type { DatabaseSync } from "node:sqlite";
import { OnboardingLevelInput, resolveOnboardingEngineLevel } from "@/shared/contracts";
import { isKnownLanguageCode } from "@/shared/practice-languages";
import { getDb, immediate } from "../../db";
import { newId } from "../../ids";
import { InvalidRequestError } from "../../errors";
import { starterSet } from "../starter";
import type { StarterEntry } from "../starter/entries";
import { entryRung, estimateBand, normalizeWord, wordCheckOutcome } from "../priority/intake";
import { DEFAULT_LEVEL, WORD_CHECK_ANSWER_WEIGHTS, WORD_CHECK_PER_LEVEL, WORD_CHECK_SIZE } from "../priority/settings";
import type { CefrLevel as StarterLevel } from "../starter/entries";

// The Word check answers, from the shared contract.
export type WordCheckAnswer = "use" | "know_unused" | "not_sure" | "new";
export type CefrLevel = StarterLevel;

export { DEFAULT_LEVEL, WORD_CHECK_SIZE };

// Lowest to highest. Written out rather than imported so the level order the
// estimate depends on is visible where it is used.
const LEVELS = ["A2", "B1", "B2", "C1"] as const satisfies readonly CefrLevel[];

export interface WordCheckEntryView {
  id: string;
  text: string;
  level: CefrLevel;
  definition: string;
  example: string;
  answer: WordCheckAnswer | null;
}

export interface WordCheckRound {
  entries: WordCheckEntryView[];
  // Entries in the round, answered or not.
  roundSize: number;
  answered: number;
  completed: boolean;
  level: CefrLevel | null;
}

export interface WordCheckResult {
  level: CefrLevel;
  answered: number;
  counts: { active: number; ready: number; learning: number };
}

// Zero for A2 up to three for C1. Written as a switch rather than a list
// lookup so a level string from data always maps to its rank.
export function levelRank(level: CefrLevel): number {
  switch (level) {
    case "A2":
      return 0;
    case "B1":
      return 1;
    case "B2":
      return 2;
    case "C1":
      return 3;
    default:
      return -1;
  }
}

export function isCefrLevel(value: unknown): value is CefrLevel {
  return typeof value === "string" && (LEVELS as readonly string[]).includes(value);
}

// Measured Word check evidence takes priority; otherwise use the learner's
// self-reported starting level or the default.
export function learnerLevel(learnerId: string, db: DatabaseSync = getDb()): CefrLevel {
  const chosen = readChosenLevel(db, learnerId);
  return measuredLevelFromEvidence(db, learnerId) ?? chosen ?? DEFAULT_LEVEL;
}

// Read the estimate without replacing the self-reported level in learners.
export function measuredLearnerLevel(learnerId: string, db: DatabaseSync = getDb()): CefrLevel | null {
  readChosenLevel(db, learnerId);
  return measuredLevelFromEvidence(db, learnerId);
}

// One level below, the learner's own and one above, clamped at the ends of the
// range. At A2 the round takes A2 and B1; at C1 it takes B2 and C1.
export function roundLevels(level: CefrLevel): { level: CefrLevel; share: number }[] {
  const index = levelRank(level);
  const below = LEVELS[Math.max(0, index - 1)];
  const above = LEVELS[Math.min(LEVELS.length - 1, index + 1)];
  if (below === above) return [{ level, share: WORD_CHECK_SIZE }];
  if (below === level) return [{ level, share: WORD_CHECK_PER_LEVEL * 2 }, { level: above, share: WORD_CHECK_PER_LEVEL }];
  if (above === level) return [{ level: below, share: WORD_CHECK_PER_LEVEL }, { level, share: WORD_CHECK_PER_LEVEL * 2 }];
  return [
    { level: below, share: WORD_CHECK_PER_LEVEL },
    { level, share: WORD_CHECK_PER_LEVEL },
    { level: above, share: WORD_CHECK_PER_LEVEL },
  ];
}

interface History {
  shows: number;
  lastShown: string | null;
}

// Fewest shows first, then the longest not shown, then alphabetical for a
// stable order.
function orderCandidates(entries: StarterEntry[], history: Map<string, History>): StarterEntry[] {
  return [...entries].sort((a, b) => {
    const first = history.get(normalizeWord(a.text)) ?? { shows: 0, lastShown: null };
    const second = history.get(normalizeWord(b.text)) ?? { shows: 0, lastShown: null };
    if (first.shows !== second.shows) return first.shows - second.shows;
    if (first.lastShown !== second.lastShown) {
      return (first.lastShown ?? "") < (second.lastShown ?? "") ? -1 : 1;
    }
    return a.text < b.text ? -1 : 1;
  });
}

// Read today's served round without creating one. The onboarding page uses this
// to resume saved work while leaving a new learner's level choice in control of
// the first round.
export function getCurrentWordCheckEntries(
  learnerId: string,
  deps: { db?: DatabaseSync; now?: Date } = {},
): WordCheckRound | null {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const today = now.toISOString().slice(0, 10);
  const served = readRoundForDay(db, learnerId, today);
  if (!served.length) return null;
  return roundView(served, readChosenLevel(db, learnerId));
}

// The 24 entries for this learner. Deterministic for a given database state so
// the same page load sees the same list, and stable across reloads on the same
// day through the persisted round. Words the learner has already answered in
// any round, or already keeps, are not offered again.
//
// The round belongs to the learner, not to the session: a reload returns the
// same round, each entry carries the answer already given (or null), and an
// entry answered in the round is never open again. `completed` is true once
// every entry of the round has an answer.
export function pickWordCheckEntries(
  learnerId: string,
  deps: { db?: DatabaseSync; now?: Date } = {},
): WordCheckRound {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const today = now.toISOString().slice(0, 10);
  const chosenLevel = readChosenLevel(db, learnerId);
  const measuredLevel = measuredLevelFromEvidence(db, learnerId);
  const level = measuredLevel ?? chosenLevel;

  // The round the learner is in today. It is frozen once served: a level
  // chosen after the first GET moves the next round, never this one, so the
  // ids the page already holds keep answering the same words.
  const served = readRoundForDay(db, learnerId, today);
  if (served.length) return roundView(served, chosenLevel);

  // Already answered in an earlier round, or already a word this learner
  // keeps (for example from the editor): do not ask again.
  const taken = new Set<string>();
  for (const row of db
    .prepare("SELECT text FROM word_check_entries WHERE learner_id = ?")
    .all(learnerId) as unknown as { text: string }[]) {
    taken.add(normalizeWord(row.text));
  }
  for (const row of db
    .prepare("SELECT normalized FROM word_progress WHERE learner_id = ?")
    .all(learnerId) as unknown as { normalized: string }[]) {
    taken.add(row.normalized);
  }
  const history = readHistory(db, learnerId);
  const picked: StarterEntry[] = [];
  const pool = starterSet().entries;
  // An explicit choice from the Level step is the starting point: the round is
  // built around it. No choice yet reads the stored estimate, which with no
  // answers is DEFAULT_LEVEL.
  for (const { level: rung, share } of roundLevels(level ?? DEFAULT_LEVEL)) {
    const candidates = orderCandidates(
      pool.filter((entry) => entry.level === rung && !taken.has(normalizeWord(entry.text))),
      history,
    );
    for (const entry of candidates.slice(0, share)) {
      picked.push(entry);
      taken.add(normalizeWord(entry.text));
    }
  }
  // A level can run short after a long history; fill from every remaining
  // entry in the learned order so a round is still 24 entries when the set
  // allows it.
  if (picked.length < WORD_CHECK_SIZE) {
    const rest = orderCandidates(pool.filter((entry) => !taken.has(normalizeWord(entry.text))), history);
    for (const entry of rest) {
      if (picked.length >= WORD_CHECK_SIZE) break;
      picked.push(entry);
      taken.add(normalizeWord(entry.text));
    }
  }

  const iso = now.toISOString();
  const rows = immediate((tx) => {
    const insert = tx.prepare(
      `INSERT INTO word_check_entries (id, learner_id, text, level, last_shown_on, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const views: ServedRow[] = [];
    for (const entry of picked) {
      const id = newId();
      insert.run(id, learnerId, entry.text, entry.level, today, iso);
      views.push({ id, text: entry.text, level: entry.level, word_check_answer: null });
    }
    return views;
  }, db);
  return roundView(rows, chosenLevel);
}

interface ServedRow {
  id: string;
  text: string;
  level: string;
  word_check_answer: string | null;
}

// The round in the order it was served, each entry resolved against the
// curated set (a word that has since left the set is skipped).
function roundView(served: ServedRow[], level: CefrLevel | null): WordCheckRound {
  const byText = starterSet().byText;
  const entries: WordCheckEntryView[] = [];
  for (const row of served) {
    const entry = byText.get(normalizeWord(row.text));
    if (entry) entries.push(toView(row.id, entry, asAnswer(row.word_check_answer)));
  }
  const answered = entries.filter((entry) => entry.answer !== null).length;
  return {
    entries,
    roundSize: entries.length,
    answered,
    completed: entries.length > 0 && answered === entries.length,
    level,
  };
}

function asAnswer(value: string | null): WordCheckAnswer | null {
  if (value === "use" || value === "know_unused" || value === "not_sure" || value === "new") return value;
  return null;
}

function toView(id: string, entry: StarterEntry, answer: WordCheckAnswer | null): WordCheckEntryView {
  return { id, text: entry.text, level: entry.level, definition: entry.definition, example: entry.example, answer };
}

// The round this learner was served today, in the order it was served.
function readRoundForDay(db: DatabaseSync, learnerId: string, day: string): ServedRow[] {
  return db
    .prepare(
      `SELECT id, text, level, word_check_answer FROM word_check_entries
       WHERE learner_id = ? AND last_shown_on = ?
       ORDER BY rowid`,
    )
    .all(learnerId, day) as unknown as ServedRow[];
}

function readChosenLevel(db: DatabaseSync, learnerId: string): CefrLevel | null {
  const row = db.prepare("SELECT level FROM learners WHERE id = ?").get(learnerId) as
    | { level: string | null }
    | undefined;
  if (!row) throw new InvalidRequestError();
  return isCefrLevel(row.level) ? row.level : null;
}

function measuredLevelFromEvidence(db: DatabaseSync, learnerId: string): CefrLevel | null {
  const answers = readAnswered(db, learnerId);
  return answers.length ? estimateLevel(answers) : null;
}

function readHistory(db: DatabaseSync, learnerId: string): Map<string, History> {
  const rows = db
    .prepare(
      `SELECT text, COUNT(*) AS shows, MAX(last_shown_on) AS last_shown
       FROM word_check_entries WHERE learner_id = ? GROUP BY text`,
    )
    .all(learnerId) as unknown as { text: string; shows: number; last_shown: string | null }[];
  const map = new Map<string, History>();
  for (const row of rows) map.set(normalizeWord(row.text), { shows: row.shows, lastShown: row.last_shown });
  return map;
}

// Store the level chosen on the Level step. It is the starting point for the
// next Word check round; Word check answers then refine `learners.level` from
// their own evidence (see estimateLevel). Accepts a legacy CEFR level or a
// named group; the stored value is always the canonical A2/B1/B2/C1 level.
export function recordChosenLevel(
  learnerId: string,
  level: OnboardingLevelInput,
  deps: { db?: DatabaseSync; translationLanguage?: string } = {},
): CefrLevel {
  const db = deps.db ?? getDb();
  const parsed = OnboardingLevelInput.safeParse(level);
  if (!parsed.success) throw new InvalidRequestError();
  const canonical = resolveOnboardingEngineLevel(parsed.data);
  const translationLanguage = deps.translationLanguage === undefined
    ? undefined
    : normalizeTranslationLanguage(deps.translationLanguage);
  const result = translationLanguage === undefined
    ? db.prepare("UPDATE learners SET level = ? WHERE id = ?").run(canonical, learnerId)
    : db.prepare("UPDATE learners SET level = ?, translation_language = ? WHERE id = ?")
      .run(canonical, translationLanguage, learnerId);
  if (result.changes === 0) throw new InvalidRequestError();
  return canonical;
}

export function normalizeTranslationLanguage(value: string): string {
  if (value === "none") return value;
  if (!isKnownLanguageCode(value) || value !== value.toLowerCase()) throw new InvalidRequestError();
  return value;
}

export function recordTranslationLanguage(
  learnerId: string,
  value: string,
  deps: { db?: DatabaseSync } = {},
): string {
  const db = deps.db ?? getDb();
  const language = normalizeTranslationLanguage(value);
  const result = db.prepare("UPDATE learners SET translation_language = ? WHERE id = ?").run(language, learnerId);
  if (result.changes === 0) throw new InvalidRequestError();
  return language;
}

// The level estimate from Word check answers.
//
// Every answer is one line drawn from the curated level of its word:
//
//   "use"          -> level + 1 (this word is already active for the learner)
//   "know_unused"  -> level     (known, on the edge)
//   "not_sure"     -> level - 1 (met, not known)
//   "new"          -> level - 2 (not met)
//
// The mean of all answered words, rounded down and clamped to A2..C1, is
// the estimate. It is cumulative: a second round averages over both rounds, so
// the estimate refines itself without a stored history. No answers yet means
// DEFAULT_LEVEL. The rule is deliberately coarse - it separates adjacent
// levels and nothing more - and is documented in ARCHITECTURE.md.
export function estimateLevel(
  answers: readonly { level: CefrLevel; answer: WordCheckAnswer }[],
): CefrLevel {
  if (!answers.length) return DEFAULT_LEVEL;
  let total = 0;
  let count = 0;
  for (const item of answers) {
    if (!isCefrLevel(item.level)) continue;
    const weight = WORD_CHECK_ANSWER_WEIGHTS[item.answer];
    if (typeof weight !== "number") continue;
    total += levelRank(item.level) + weight;
    count += 1;
  }
  if (!count) return DEFAULT_LEVEL;
  const mean = total / count;
  // Rounded down: a mean of 2.99 is B2, not C1. Clamped to the range.
  const index = Math.max(0, Math.min(3, Math.floor(mean)));
  return LEVELS[index];
}

// The stored answers, one per word, read back from the round rows and the
// word rows, so a second POST continues from what the first one saved instead
// of starting over. The round row is authoritative for the current answer: a
// correction updates it and the level estimate, while the word row keeps the
// first answer that decided the word's practice state.
function readAnswered(db: DatabaseSync, learnerId: string): { level: CefrLevel; answer: WordCheckAnswer }[] {
  const out: { level: CefrLevel; answer: WordCheckAnswer }[] = [];
  const seen = new Set<string>();
  // The round rows first: they hold the latest answer given to the word,
  // including "I use it" words that have no word row and corrections made by
  // revisiting a card. Latest round first, so one word is never counted twice.
  for (const row of db
    .prepare(
      `SELECT text, level, word_check_answer AS answer FROM word_check_entries
       WHERE learner_id = ? AND word_check_answer IS NOT NULL
       ORDER BY last_shown_on DESC, rowid DESC`,
    )
    .all(learnerId) as unknown as { text: string; level: string; answer: string }[]) {
    const key = normalizeWord(row.text);
    if (seen.has(key) || !isCefrLevel(row.level)) continue;
    const answer = asAnswer(row.answer);
    if (!answer) continue;
    seen.add(key);
    out.push({ level: row.level, answer });
  }
  // Then word rows without a round row, for example a word that entered
  // through Word check before round rows were introduced.
  for (const row of db
    .prepare("SELECT text, level, word_check_answer AS answer FROM word_progress WHERE learner_id = ? AND word_check_answer IS NOT NULL")
    .all(learnerId) as unknown as { text: string; level: string; answer: string }[]) {
    const key = normalizeWord(row.text);
    const answer = asAnswer(row.answer);
    if (!answer || seen.has(key) || !isCefrLevel(row.level)) continue;
    seen.add(key);
    out.push({ level: row.level, answer });
  }
  return out;
}

interface ServedRow {
  id: string;
  text: string;
  word_check_answer: string | null;
}

// Store Word check answers. Every id must be one this learner was served; an
// unknown id rejects the whole request, so a page bug cannot write part of a
// round against the wrong words. A repeated POST rewrites the same word rows
// with the same result: rows are keyed by the learner's normalized text, so no
// duplicate word or duplicate brand-new place is created.
export function recordWordCheckAnswers(
  learnerId: string,
  answers: readonly { id: string; answer: WordCheckAnswer }[],
  deps: { db?: DatabaseSync; now?: Date } = {},
): WordCheckResult {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const iso = now.toISOString();

  const served = new Map<string, ServedRow>();
  for (const row of db
    .prepare("SELECT id, text, word_check_answer FROM word_check_entries WHERE learner_id = ?")
    .all(learnerId) as unknown as ServedRow[]) {
    served.set(row.id, row);
  }
  const seen = new Set<string>();
  for (const item of answers) {
    if (!served.has(item.id)) throw new InvalidRequestError();
    // The same id twice would let one answer silently overwrite another.
    if (seen.has(item.id)) throw new InvalidRequestError();
    seen.add(item.id);
  }

  return immediate((tx): WordCheckResult => {
    const counts = { active: 0, ready: 0, learning: 0 };
    for (const item of answers) {
      const entry = served.get(item.id);
      if (!entry) throw new InvalidRequestError();
      if (entry.word_check_answer === null) {
        // The first answer decides the practice state.
        writeAnswer(tx, learnerId, entry.text, item.answer, iso);
      } else if (item.answer !== entry.word_check_answer) {
        // A correction from revisiting the card. The round row and the level
        // estimate always follow the latest answer; the word row follows it
        // only while the word is still untouched Word check intake (see
        // applyCorrection). Anything practiced, saved or added keeps its state.
        applyCorrection(tx, learnerId, entry.text, item.answer, iso);
      }
      tx.prepare("UPDATE word_check_entries SET word_check_answer = ? WHERE learner_id = ? AND id = ?").run(
        item.answer,
        learnerId,
        item.id,
      );
      // The counts describe this request's answers.
      const outcome = wordCheckOutcome(item.answer);
      counts[outcome.add ? (outcome.status === "ready" ? "ready" : "learning") : "active"] += 1;
    }
    const level = estimateLevel(readAnswered(tx, learnerId));
    return { level, answered: answers.length, counts };
  }, db);
}

// A correction to an already-answered Word check card.
//
// The round row (written by the caller) and the level estimate always follow
// the latest answer. The word row follows it only while the word is still
// untouched Word check intake: source `word_check`, no practice answers, no
// productive answers, no real use, never practiced and never placed into a
// practice session. Anything else — a practiced word, a saved or added word,
// a starter word — keeps its established state, so a correction can never
// demote or delete real learning history. A repeated POST of the same answer
// never reaches this function and stays idempotent.
function applyCorrection(
  db: DatabaseSync,
  learnerId: string,
  text: string,
  answer: WordCheckAnswer,
  iso: string,
): void {
  const outcome = wordCheckOutcome(answer);
  const normalized = normalizeWord(text);
  const row = db
    .prepare(
      `SELECT expression_id, source, answers, productive_answers, real_use_count, last_practiced_at
       FROM word_progress WHERE learner_id = ? AND normalized = ?`,
    )
    .get(learnerId, normalized) as
    | {
        expression_id: string;
        source: string;
        answers: number;
        productive_answers: number;
        real_use_count: number;
        last_practiced_at: string | null;
      }
    | undefined;

  // "I use it" corrected from anything: no word row exists yet, so a word that
  // adds practice state is created now and the map stops misleading the
  // learner. Otherwise there is nothing to add.
  if (!row) {
    if (outcome.add) writeAnswer(db, learnerId, text, answer, iso);
    return;
  }
  if (row.source !== "word_check") return;
  // A word_check row can share its normalized text with a saved expression the
  // learner kept separately: the source column does not change when that
  // happens, so a correction to "use" must not delete the saved-linked
  // canonical identity. The saved expression stays the record of what the
  // learner chose to practise.
  const savedAlias = db
    .prepare("SELECT text FROM expressions WHERE learner_id = ?")
    .all(learnerId) as unknown as { text: string }[];
  for (const saved of savedAlias) {
    if (normalizeWord(saved.text) === normalized) return;
  }
  if (
    row.answers !== 0 ||
    row.productive_answers !== 0 ||
    row.real_use_count !== 0 ||
    row.last_practiced_at !== null
  ) {
    return;
  }
  const inSession = db
    .prepare("SELECT 1 FROM practice_session_items WHERE learner_id = ? AND expression_id = ?")
    .get(learnerId, row.expression_id);
  if (inSession) return;
  const practiced = db
    .prepare("SELECT 1 FROM word_practice_events WHERE learner_id = ? AND expression_id = ?")
    .get(learnerId, row.expression_id);
  if (practiced) return;

  // Still untouched intake: rebuild it from the corrected answer. "I use it"
  // removes the fresh row so the word leaves My words and practice; any other
  // answer replaces it so the initial practice selection follows the latest
  // correction instead of the first tap.
  db.prepare("DELETE FROM word_progress WHERE learner_id = ? AND normalized = ?").run(learnerId, normalized);
  if (outcome.add) writeAnswer(db, learnerId, text, answer, iso);
}

// One Word check answer.
//
// "I use it" is known vocabulary and nothing more: the round row already
// records that the learner was asked and answered, so the level estimate and
// future rounds read the answer from `word_check_answer` there. No word row is
// written, the word never enters My words and the practice session never ranks
// it.
//
// The other answers create (or reuse) the learner's word row, with the starter
// level kept on it for the estimate. A word the learner already keeps keeps
// its own state: the answer is not allowed to demote it back to learning.
function writeAnswer(
  db: DatabaseSync,
  learnerId: string,
  text: string,
  answer: WordCheckAnswer,
  iso: string,
): void {
  const outcome = wordCheckOutcome(answer);
  const normalized = normalizeWord(text);
  const entry = starterSet().byText.get(normalized);
  const level = entry?.level ?? null;

  if (!outcome.add) return;

  // "New to me" is a deep first meeting. "Not sure" is not: the word is met.
  // A repeated POST of the same answer changes nothing (see the conflict
  // branch), so it cannot turn a "not sure" word into a deep one either.
  const isDeep = answer === "new";
  db.prepare(
    `INSERT INTO word_progress
       (expression_id, learner_id, text, normalized, source, status, band, rung,
        deep_known, introduced_on, word_check_answer, level, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'word_check', ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (learner_id, normalized) DO UPDATE SET
       -- The first answer is kept: a repeated POST of the same body changes
       -- nothing, and a later round does not re-ask an answered word anyway.
       updated_at = word_progress.updated_at`,
  ).run(
    newId(),
    learnerId,
    text.trim(),
    normalized,
    outcome.status,
    entry?.band ?? estimateBand(text, entry?.tags),
    entryRung(outcome.status),
    isDeep ? 1 : 0,
    null,
    answer,
    level,
    iso,
    iso,
  );
}
