// Word check: the onboarding step that finds where the learner's passive
// vocabulary ends and the edge to active use begins.
//
// One round is 24 curated starter entries picked around the learner's level.
// The mix by level is WORD_CHECK_MIX (priority/settings.ts): most entries sit at
// the learner's level or above, and below it at most a quarter. The entries
// are chosen by usefulness (frequent band first, mixed topics and kinds) and
// ordered by a seed from the learner id, so two learners never get the same
// round and one learner's order does not change. The rounds are persisted per
// learner, which lets the POST map the ids the page sends back to entry texts,
// keeps "I use it" words out of later rounds and makes a repeated POST
// idempotent.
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
import { entryRung, estimateBand, normalizeWord, seededHash, starterFrequency, wordCheckOutcome } from "../priority/intake";
import { DEFAULT_LEVEL, WORD_CHECK_ANSWER_WEIGHTS, WORD_CHECK_LEVEL_TOLERANCE, WORD_CHECK_MIX, WORD_CHECK_NEED_WEIGHTS, WORD_CHECK_SIZE } from "../priority/settings";
import { learningDay } from "../day";
import { appendLearningEvent } from "../events";
import type { CefrLevel as StarterLevel, FrequencyBand } from "../starter/entries";

// The Word check answers, from the shared contract.
export type WordCheckAnswer = "use" | "know_unused" | "not_sure" | "new";
export type CefrLevel = StarterLevel;

export { DEFAULT_LEVEL, WORD_CHECK_SIZE, seededHash };

// Lowest to highest. Written out rather than imported so the level order the
// estimate depends on is visible where it is used.
const LEVELS = ["A2", "B1", "B2", "C1"] as const satisfies readonly CefrLevel[];

export interface WordCheckEntryView {
  id: string;
  text: string;
  level: CefrLevel;
  definition: string;
  example: string;
  ipa: string | null;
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

// How many entries of each level the round takes for this learner's level.
// Rows come from WORD_CHECK_MIX; each row is a copy so callers cannot edit it.
export function roundLevels(level: CefrLevel): { level: CefrLevel; share: number }[] {
  return WORD_CHECK_MIX[level].map((row) => ({ ...row }));
}

// Usefulness order for one learner. A more frequent band comes first. Inside a
// band the entries are dealt out by queue, where a queue is a main topic and a
// kind (word or expression), so the first entries of a band mix topics and
// kinds. The queues are visited in an order seeded by the learner id, and the
// entries inside each queue are seeded too. Same learner, same order; another
// learner gets another order.
const BAND_RANK: Record<FrequencyBand, number> = { core: 0, common: 1, uncommon: 2, rare: 3 };

function queueKey(entry: StarterEntry): string {
  return `${entry.tags[0]}|${entry.text.includes(" ") ? "expression" : "word"}`;
}

// How much each queue needs practice, from the learner's Word check answers:
// the mean of WORD_CHECK_NEED_WEIGHTS over the answers it received.
export function wordCheckNeeds(learnerId: string, db: DatabaseSync = getDb()): Map<string, number> {
  const totals = new Map<string, { sum: number; count: number }>();
  const byText = starterSet().byText;
  for (const { text, answer } of readAnswered(db, learnerId)) {
    const entry = byText.get(text);
    if (!entry) continue;
    const total = totals.get(queueKey(entry)) ?? { sum: 0, count: 0 };
    total.sum += WORD_CHECK_NEED_WEIGHTS[answer];
    total.count += 1;
    totals.set(queueKey(entry), total);
  }
  return new Map([...totals].map(([key, { sum, count }]) => [key, sum / count]));
}

// `needs` puts the queues the learner needs most first inside each turn; it
// never outweighs frequency or the mix of topics and kinds.
export function usefulnessOrder(
  entries: readonly StarterEntry[],
  learnerId: string,
  needs: ReadonlyMap<string, number> = new Map(),
): StarterEntry[] {
  const turns = new Map<string, number>();
  const ranked = [...entries]
    .sort((a, b) => seededHash(learnerId, a.text) - seededHash(learnerId, b.text))
    .map((entry) => {
      const band = starterFrequency(entry);
      const slot = `${band}|${queueKey(entry)}`;
      const turn = turns.get(slot) ?? 0;
      turns.set(slot, turn + 1);
      return {
        entry,
        band: BAND_RANK[band],
        turn,
        need: needs.get(queueKey(entry)) ?? 0,
        queue: seededHash(learnerId, queueKey(entry)),
        text: seededHash(learnerId, entry.text),
      };
    });
  ranked.sort((a, b) => a.band - b.band || a.turn - b.turn || b.need - a.need || a.queue - b.queue || a.text - b.text);
  return ranked.map((item) => item.entry);
}

// Interleave per-level picks so the served order mixes levels: the most useful
// pick of each level first, then the second of each, and so on.
function interleave(picks: StarterEntry[][]): StarterEntry[] {
  const served: StarterEntry[] = [];
  const longest = Math.max(0, ...picks.map((list) => list.length));
  for (let index = 0; index < longest; index += 1) {
    for (const list of picks) {
      if (index < list.length) served.push(list[index]);
    }
  }
  return served;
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
  const { day: today } = learningDay(db, learnerId, now);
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
  const { day: today } = learningDay(db, learnerId, now);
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
  const anchor = level ?? DEFAULT_LEVEL;
  const mix = roundLevels(anchor);
  const pool = starterSet().entries;
  // An explicit choice from the Level step is the starting point: the round is
  // built around it. No choice yet reads the stored estimate, which with no
  // answers is DEFAULT_LEVEL.
  const picks = mix.map(({ level: rung, share }) => {
    const chosen = usefulnessOrder(
      pool.filter((entry) => entry.level === rung && !taken.has(normalizeWord(entry.text))),
      learnerId,
    ).slice(0, share);
    for (const entry of chosen) taken.add(normalizeWord(entry.text));
    return chosen;
  });
  const picked = interleave(picks);
  // A level can run short once many entries are taken. Fill only from the
  // levels of this mix (so a B2 or C1 round never takes A2) and never beyond
  // the quarter below the learner's level. A round can then stay short when
  // the mix has no entries left: that is preferred to a round that breaks it.
  if (picked.length < WORD_CHECK_SIZE) {
    const mixLevels = new Set(mix.map((row) => row.level));
    const belowCap = mix
      .filter((row) => levelRank(row.level) < levelRank(anchor))
      .reduce((sum, row) => sum + row.share, 0);
    let belowUsed = picked.filter((entry) => levelRank(entry.level) < levelRank(anchor)).length;
    const rest = usefulnessOrder(
      pool.filter((entry) => mixLevels.has(entry.level) && !taken.has(normalizeWord(entry.text))),
      learnerId,
    );
    for (const entry of rest) {
      if (picked.length >= WORD_CHECK_SIZE) break;
      const below = levelRank(entry.level) < levelRank(anchor);
      if (below && belowUsed >= belowCap) continue;
      if (below) belowUsed += 1;
      picked.push(entry);
      taken.add(normalizeWord(entry.text));
    }
  }

  // The quarter holds for the round actually served, not only for the nominal
  // size: with A entries at or above the level, at most floor(A / 3) may sit
  // below it. A short round is preferred to one that breaks the mix.
  const atOrAbove = picked.filter((entry) => levelRank(entry.level) >= levelRank(anchor)).length;
  let belowLeft = Math.floor(atOrAbove / 3);
  const kept = picked.filter((entry) => {
    if (levelRank(entry.level) >= levelRank(anchor)) return true;
    if (belowLeft <= 0) return false;
    belowLeft -= 1;
    return true;
  });
  picked.length = 0;
  picked.push(...kept);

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
  return { id, text: entry.text, level: entry.level, definition: entry.definition, example: entry.example, ipa: entry.pronunciation ?? null, answer };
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

// Store the level chosen on the Level step. It is the starting point for the
// next Word check round; Word check answers then refine `learners.level` from
// their own evidence (see estimateLevel). Accepts a legacy CEFR level or a
// named group; the stored value is always the canonical A2/B1/B2/C1 level.
export function recordChosenLevel(
  learnerId: string,
  level: OnboardingLevelInput,
  deps: { db?: DatabaseSync; now?: Date; translationLanguage?: string } = {},
): CefrLevel {
  const db = deps.db ?? getDb();
  const parsed = OnboardingLevelInput.safeParse(level);
  if (!parsed.success) throw new InvalidRequestError();
  const canonical = resolveOnboardingEngineLevel(parsed.data);
  const translationLanguage = deps.translationLanguage === undefined
    ? undefined
    : normalizeTranslationLanguage(deps.translationLanguage);
  immediate((tx) => {
    const result = translationLanguage === undefined
      ? tx.prepare("UPDATE learners SET level = ? WHERE id = ?").run(canonical, learnerId)
      : tx.prepare("UPDATE learners SET level = ?, translation_language = ? WHERE id = ?")
        .run(canonical, translationLanguage, learnerId);
    if (result.changes === 0) throw new InvalidRequestError();
    appendLearningEvent(tx, learnerId, {
      kind: "level_selected",
      occurredAt: (deps.now ?? new Date()).toISOString(),
      payload: { level: canonical },
    });
  }, db);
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
// The mean of all answered words, rounded down with a small tolerance
// (WORD_CHECK_LEVEL_TOLERANCE) and clamped to A2..C1, is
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
  // Rounded down after the tolerance: 1.8 is B2, 1.79 is B1. Clamped to the range.
  const index = Math.max(0, Math.min(3, Math.floor(mean + WORD_CHECK_LEVEL_TOLERANCE)));
  return LEVELS[index];
}

// The stored answers, one per word, read back from the round rows and the
// word rows, so a second POST continues from what the first one saved instead
// of starting over. The round row is authoritative for the current answer: a
// correction updates it and the level estimate, while the word row keeps the
// first answer that decided the word's practice state.
//
// The level is the entry's current curated level. The stored copy only serves a
// word that has left the set, so a corrected level corrects the estimate too.
function readAnswered(
  db: DatabaseSync,
  learnerId: string,
): { text: string; level: CefrLevel; answer: WordCheckAnswer }[] {
  const out: { text: string; level: CefrLevel; answer: WordCheckAnswer }[] = [];
  const byText = starterSet().byText;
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
    const level = byText.get(key)?.level ?? row.level;
    const answer = asAnswer(row.answer);
    if (!answer || seen.has(key) || !isCefrLevel(level)) continue;
    seen.add(key);
    out.push({ text: key, level, answer });
  }
  // Then word rows without a round row, for example a word that entered
  // through Word check before round rows were introduced.
  for (const row of db
    .prepare("SELECT text, level, word_check_answer AS answer FROM word_progress WHERE learner_id = ? AND word_check_answer IS NOT NULL")
    .all(learnerId) as unknown as { text: string; level: string; answer: string }[]) {
    const key = normalizeWord(row.text);
    if (!isCefrLevel(row.level)) continue;
    const level = byText.get(key)?.level ?? row.level;
    const answer = asAnswer(row.answer);
    if (!answer || seen.has(key)) continue;
    seen.add(key);
    out.push({ text: key, level, answer });
  }
  return out;
}

interface ServedRow {
  id: string;
  text: string;
  level: string;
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
    .prepare("SELECT id, text, level, word_check_answer FROM word_check_entries WHERE learner_id = ?")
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
      let applied = false;
      const existingWord = tx.prepare("SELECT expression_id FROM word_progress WHERE learner_id = ? AND normalized = ?")
        .get(learnerId, normalizeWord(entry.text)) as { expression_id: string } | undefined;
      if (entry.word_check_answer === null) {
        // The first answer decides the practice state.
        applied = writeAnswer(tx, learnerId, entry.text, item.answer, iso);
      } else if (item.answer !== entry.word_check_answer) {
        // A correction from revisiting the card. The round row and the level
        // estimate always follow the latest answer; the word row follows it
        // only while the word is still untouched Word check intake (see
        // applyCorrection). Anything practiced, saved or added keeps its state.
        applied = applyCorrection(tx, learnerId, entry.text, item.answer, iso);
      }
      tx.prepare("UPDATE word_check_entries SET word_check_answer = ? WHERE learner_id = ? AND id = ?").run(
        item.answer,
        learnerId,
        item.id,
      );
      if (item.answer !== entry.word_check_answer) {
        const currentWord = tx.prepare("SELECT expression_id FROM word_progress WHERE learner_id = ? AND normalized = ?")
          .get(learnerId, normalizeWord(entry.text)) as { expression_id: string } | undefined;
        appendLearningEvent(tx, learnerId, {
          kind: "word_check_answer",
          occurredAt: iso,
          wordId: currentWord?.expression_id ?? existingWord?.expression_id ?? null,
          payload: { entryId: item.id, level: entry.level, answer: item.answer, applied },
          replayable: true,
        });
      }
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
): boolean {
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
    if (outcome.add) return writeAnswer(db, learnerId, text, answer, iso);
    return false;
  }
  if (row.source !== "word_check") return false;
  // A word_check row can share its normalized text with a saved expression the
  // learner kept separately: the source column does not change when that
  // happens, so a correction to "use" must not delete the saved-linked
  // canonical identity. The saved expression stays the record of what the
  // learner chose to practise.
  const savedAlias = db
    .prepare("SELECT text FROM expressions WHERE learner_id = ?")
    .all(learnerId) as unknown as { text: string }[];
  for (const saved of savedAlias) {
    if (normalizeWord(saved.text) === normalized) return false;
  }
  if (
    row.answers !== 0 ||
    row.productive_answers !== 0 ||
    row.real_use_count !== 0 ||
    row.last_practiced_at !== null
  ) {
    return false;
  }
  const inSession = db
    .prepare("SELECT 1 FROM practice_session_items WHERE learner_id = ? AND expression_id = ?")
    .get(learnerId, row.expression_id);
  if (inSession) return false;
  const practiced = db
    .prepare("SELECT 1 FROM word_practice_events WHERE learner_id = ? AND expression_id = ?")
    .get(learnerId, row.expression_id);
  if (practiced) return false;

  // Still untouched intake: rebuild it from the corrected answer. "I use it"
  // removes the fresh row so the word leaves My words and practice; any other
  // answer replaces it so the initial practice selection follows the latest
  // correction instead of the first tap.
  db.prepare("DELETE FROM word_progress WHERE learner_id = ? AND normalized = ?").run(learnerId, normalized);
  if (outcome.add) writeAnswer(db, learnerId, text, answer, iso);
  return true;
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
): boolean {
  const outcome = wordCheckOutcome(answer);
  const normalized = normalizeWord(text);
  const entry = starterSet().byText.get(normalized);
  const level = entry?.level ?? null;

  if (!outcome.add) return false;

  const exists = db.prepare("SELECT 1 FROM word_progress WHERE learner_id = ? AND normalized = ?")
    .get(learnerId, normalized);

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
    entry ? starterFrequency(entry) : estimateBand(text),
    entryRung(outcome.status),
    isDeep ? 1 : 0,
    null,
    answer,
    level,
    iso,
    iso,
  );
  return !exists;
}
