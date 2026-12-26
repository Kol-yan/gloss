// "My words" as one list: every word the learner is learning, whatever put it
// there. Practice words live in `word_progress`, words saved from a text in
// `expressions`; a saved word gets a practice row only later. Reading one table
// alone misses words, so anything that needs "the learner's words" reads them
// here. This module never writes.
import type { DatabaseSync } from "node:sqlite";
import type { Expression } from "@/shared/contracts";
import { matchExpressions } from "@/shared/suggestions/expression-matches";
import { contentWords, stemSet } from "./priority/next-up";
import { readOfferedWords } from "./priority/engine";
import { normalizeWord } from "./priority/intake";
import { learningDay } from "./day";
import { currentStarterMeaning, starterSet } from "./starter";

export interface MyWord {
  id: string;
  text: string;
  normalized: string;
  meaning: string;
  ipa: string | null;
  // The word is saved in `expressions` under this id; null for practice words.
  expressionId: string | null;
  // Already used by the learner without help, or marked as known.
  mastered: boolean;
  // Position in the order words are offered, 0 first: today's words, then the
  // words closest to being used by the learner alone.
  rank: number;
}

// How many words one check may name to the model, and how many of those are
// today's words whatever the text is about.
export const MAX_WORDS_PER_CHECK = 8;
const MAX_TODAY_WORDS_PER_CHECK = 3;
const NOT_TODAY = 1000;

interface SavedRow { id: string; text: string; meaning: string | null; ipa: string | null; familiarity: string; created_at: string }

export function readMyWords(db: DatabaseSync, learnerId: string, now: Date): MyWord[] {
  if (!learnerId) throw new TypeError("readMyWords requires a learner id");
  const saved = new Map<string, SavedRow>();
  for (const row of db.prepare(`SELECT id, text, meaning, ipa, familiarity, created_at FROM expressions
    WHERE learner_id = ? ORDER BY created_at DESC, id`).all(learnerId) as unknown as SavedRow[]) {
    const normalized = normalizeWord(row.text);
    if (normalized && !saved.has(normalized)) saved.set(normalized, row);
  }
  const today = new Map((db.prepare("SELECT word_id, position FROM daily_words WHERE learner_id = ? AND day = ?")
    .all(learnerId, learningDay(db, learnerId, now).day) as unknown as { word_id: string; position: number }[])
    .map((row) => [row.word_id, row.position]));
  // A practice word outside the starter set has its meaning in its tasks only.
  const practiceMeanings = new Map((db.prepare(`SELECT i.expression_id AS id, i.meaning FROM practice_session_items i
    JOIN practice_sessions s ON s.id = i.session_id AND s.learner_id = i.learner_id
    WHERE i.learner_id = ? AND TRIM(i.meaning) <> '' ORDER BY s.created_at, i.ordinal`)
    .all(learnerId) as unknown as { id: string; meaning: string }[]).map((row) => [row.id, row.meaning]));
  const practised = new Set((db.prepare("SELECT normalized FROM word_progress WHERE learner_id = ?")
    .all(learnerId) as unknown as { normalized: string }[]).map((row) => row.normalized));

  const found = readOfferedWords(db, learnerId, now).filter((word) => word.status !== "hidden").map((word) => ({
    id: word.expressionId, text: word.text, normalized: word.normalized,
    mastered: word.status === "active" || Boolean(word.knownSince),
    // Ready means understood but not used yet; a correct answer comes next.
    edge: word.status === "ready" ? 0 : word.correctAnswers > 0 ? 1 : 2,
    uses: word.realUseCount, rung: word.rung, createdAt: word.createdAt,
  }));
  for (const [normalized, row] of saved) {
    if (practised.has(normalized)) continue;
    found.push({ id: row.id, text: row.text, normalized, mastered: false,
      edge: row.familiarity === "known_unused" ? 0 : 2, uses: 0, rung: 1, createdAt: row.created_at });
  }
  const starter = starterSet().byText;
  return found
    .sort((a, b) => (today.get(a.id) ?? NOT_TODAY) - (today.get(b.id) ?? NOT_TODAY) || a.edge - b.edge || b.uses - a.uses
      || b.rung - a.rung || b.createdAt.localeCompare(a.createdAt) || a.normalized.localeCompare(b.normalized))
    .map((word, rank) => {
      const own = saved.get(word.normalized);
      const entry = starter.get(word.normalized);
      return {
        id: word.id, text: word.text, normalized: word.normalized, mastered: word.mastered, rank,
        meaning: currentStarterMeaning(word.text, own?.meaning?.trim() ?? "") || entry?.definition || practiceMeanings.get(word.id) || "",
        ipa: own?.ipa || entry?.pronunciation || null,
        expressionId: own?.id ?? null,
      };
    });
}

/** The shape the word matcher reads. */
export function asExpression(word: Pick<MyWord, "id" | "text" | "meaning" | "ipa">): Expression {
  return { id: word.id, text: word.text, meaning: word.meaning, ipa: word.ipa, familiarity: "new" };
}

/** Words that may be offered in a text at all. A word without a meaning is
 * left out: neither the model nor the learner could tell which sense is meant. */
export function offerableWords(words: readonly MyWord[]): MyWord[] {
  return words.filter((word) => !word.mastered && word.meaning !== "" && word.text.length <= 60);
}

/**
 * The few words worth naming to the model for these sentences: today's words,
 * then words whose meaning shares something with the text, then the rest in
 * order. A word the text already uses is left out.
 */
export function wordsForText(words: readonly MyWord[], sentences: readonly string[]): MyWord[] {
  const text = sentences.join("\n");
  const used = new Set(matchExpressions(text, words.map(asExpression)).map((match) => match.expression.id));
  const open = words.filter((word) => !used.has(word.id));
  const stems = stemSet(contentWords(text));
  const related = (word: MyWord) => [...stemSet(contentWords(`${word.text} ${word.meaning}`))].filter((stem) => stems.has(stem)).length;
  const first = open.slice(0, MAX_TODAY_WORDS_PER_CHECK);
  const rest = open.slice(MAX_TODAY_WORDS_PER_CHECK).map((word) => ({ word, score: related(word) }))
    .sort((a, b) => b.score - a.score || a.word.rank - b.word.rank).map(({ word }) => word);
  return [...first, ...rest].slice(0, MAX_WORDS_PER_CHECK);
}
