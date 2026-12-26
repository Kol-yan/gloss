// Mistake tracking: every accepted correction is stored as an event; the same
// edit three times in 14 days adds a grammar point to practice. "Not for me"
// hides a point, and it returns only when the mistake comes back three more
// times after that.
import {
  MISTAKE_REPEAT_COUNT,
  MISTAKE_WINDOW_DAYS,
  GRAMMAR_ACTIVE_CORRECT,
  type GrammarNotice,
  type GrammarPoint,
  type RecordMistakeRequest,
} from "@/shared/contracts";
import type { Learner } from "../auth/sessions";
import { getDb, immediate } from "../db";
import type { ServerDeps } from "../deps";
import { NotFoundError } from "../errors";
import { mustHoldBack } from "../privacy/secret-filter";
import { newId } from "../ids";
import { mistakePattern, plainRuleLine, ruleLineFrom } from "./pattern";

const DAY_MS = 24 * 60 * 60 * 1000;
// The learner's sentence is kept only this long.
const CONTEXT_KEEP_DAYS = 30;

export function recordMistake(
  learner: Learner,
  input: RecordMistakeRequest,
  deps: ServerDeps = {},
): { repeated: GrammarNotice | null } {
  const now = deps.now ?? new Date();
  const pattern = mistakePattern(input.original, input.replacement);
  // The offset must point at the edit inside the sentence, or the example is
  // dropped: a wrong example would teach the wrong thing.
  const aligned = input.context.slice(input.spanStart, input.spanStart + input.original.length) === input.original;
  if (!pattern) return { repeated: null };
  // A sentence with a key or a card number is not kept, not even as an example.
  if (mustHoldBack(learner.id, [input.context, input.original, input.replacement], deps.db)) return { repeated: null };

  return immediate((db) => {
    const iso = now.toISOString();
    const inserted = db.prepare(
      `INSERT OR IGNORE INTO mistake_events
       (id, learner_id, pattern_key, source_ref, original, replacement, reason, context, span_start, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId(), learner.id, pattern.key, input.suggestionId, input.original, input.replacement,
      input.reason, aligned ? input.context : null, aligned ? input.spanStart : null, iso,
    );
    db.prepare(
      "UPDATE mistake_events SET context = NULL, span_start = NULL WHERE learner_id = ? AND created_at < ? AND context IS NOT NULL",
    ).run(learner.id, new Date(now.getTime() - CONTEXT_KEEP_DAYS * DAY_MS).toISOString());
    if (Number(inserted.changes) === 0) return { repeated: null };

    const point = db.prepare(
      "SELECT id, title, status, hidden_at FROM grammar_points WHERE learner_id = ? AND pattern_key = ?",
    ).get(learner.id, pattern.key) as { id: string; title: string; status: string; hidden_at: string | null } | undefined;

    const windowStart = new Date(now.getTime() - MISTAKE_WINDOW_DAYS * DAY_MS).toISOString();
    const repeats = Number((db.prepare(
      `SELECT COUNT(*) AS n FROM mistake_events
       WHERE learner_id = ? AND pattern_key = ? AND created_at >= ? AND created_at <= ?
         AND (? IS NULL OR created_at > ?)`,
    ).get(learner.id, pattern.key, windowStart, iso, point?.hidden_at ?? null, point?.hidden_at ?? null) as { n: number }).n);

    const example = aligned
      ? {
        wrong: input.context,
        right: input.context.slice(0, input.spanStart) + input.replacement + input.context.slice(input.spanStart + input.original.length),
        start: input.spanStart,
      }
      : null;

    if (!point) {
      if (repeats < MISTAKE_REPEAT_COUNT) return { repeated: null };
      const id = newId();
      db.prepare(
        `INSERT INTO grammar_points
         (id, learner_id, pattern_key, title, rule_line, wrong_phrase, right_phrase,
          example_wrong, example_right, example_start, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'learning', ?, ?)`,
      ).run(
        id, learner.id, pattern.key, pattern.title, ruleLineFrom(input.reason, pattern), pattern.wrong, pattern.right,
        example?.wrong ?? null, example?.right ?? null, example?.start ?? null, iso, iso,
      );
      return { repeated: { pointId: id, title: pattern.title } };
    }

    if (point.status === "hidden") {
      if (repeats < MISTAKE_REPEAT_COUNT) return { repeated: null };
      db.prepare(
        `UPDATE grammar_points SET status = 'learning', hidden_at = NULL, correct_count = 0, last_correct_on = NULL,
           example_wrong = COALESCE(?, example_wrong), example_right = COALESCE(?, example_right),
           example_start = COALESCE(?, example_start), updated_at = ?
         WHERE id = ? AND learner_id = ?`,
      ).run(example?.wrong ?? null, example?.right ?? null, example?.start ?? null, iso, point.id, learner.id);
      return { repeated: { pointId: point.id, title: point.title } };
    }

    // A known point keeps the freshest example from the learner's writing.
    if (example) {
      db.prepare(
        `UPDATE grammar_points SET example_wrong = ?, example_right = ?, example_start = ?, updated_at = ?
         WHERE id = ? AND learner_id = ?`,
      ).run(example.wrong, example.right, example.start, iso, point.id, learner.id);
    }
    return { repeated: null };
  }, deps.db ?? getDb());
}

// An Undo takes the accepted correction back, so it no longer counts.
export function forgetMistake(learner: Learner, suggestionId: string, deps: ServerDeps = {}): void {
  (deps.db ?? getDb())
    .prepare("DELETE FROM mistake_events WHERE learner_id = ? AND source_ref = ?")
    .run(learner.id, suggestionId);
}

export function listGrammarPoints(learner: Learner, deps: ServerDeps = {}): GrammarPoint[] {
  const rows = (deps.db ?? getDb()).prepare(
    `SELECT id, title, rule_line, wrong_phrase, right_phrase, status, correct_count FROM grammar_points
     WHERE learner_id = ? AND status <> 'hidden'
     ORDER BY CASE status WHEN 'learning' THEN 0 ELSE 1 END, created_at DESC, id`,
  ).all(learner.id) as Array<{ id: string; title: string; rule_line: string; wrong_phrase: string; right_phrase: string; status: "learning" | "active"; correct_count: number }>;
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    ruleLine: plainRuleLine(row.rule_line, row.wrong_phrase, row.right_phrase),
    status: row.status,
    correct: Math.min(Number(row.correct_count), GRAMMAR_ACTIVE_CORRECT),
    required: GRAMMAR_ACTIVE_CORRECT,
  }));
}

// "Not for me".
export function hideGrammarPoint(learner: Learner, pointId: string, deps: ServerDeps = {}): void {
  const now = (deps.now ?? new Date()).toISOString();
  const result = (deps.db ?? getDb()).prepare(
    `UPDATE grammar_points SET status = 'hidden', hidden_at = ?, updated_at = ?
     WHERE id = ? AND learner_id = ?`,
  ).run(now, now, pointId, learner.id);
  if (Number(result.changes) === 0) throw new NotFoundError();
}
