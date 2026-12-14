// The rewrite task: one per practice session, built from a grammar point and
// the learner's own sentence, and checked by code.
import { plainRuleLine } from "./pattern";
import {
  GRAMMAR_ACTIVE_CORRECT,
  type GrammarRewriteAnswerResponse,
  type GrammarRewriteTask,
} from "@/shared/contracts";
import type { Learner } from "../auth/sessions";
import { getDb, immediate } from "../db";
import type { ServerDeps } from "../deps";
import { ConflictError, NotFoundError } from "../errors";
import { newId } from "../ids";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// A point is not offered again within this time, so a busy day does not repeat
// one sentence. Active points come back as a refresher after two weeks.
export const GRAMMAR_MIN_GAP_HOURS = 12;
export const GRAMMAR_REFRESH_DAYS = 14;

type PointRow = {
  id: string; title: string; rule_line: string; wrong_phrase: string; right_phrase: string;
  example_wrong: string; example_right: string; example_start: number; status: string;
  correct_count: number; last_correct_on: string | null;
};

type TaskRow = {
  id: string; point_id: string; sentence: string; wrong_start: number; wrong_end: number;
  expected: string; status: string;
};

function toTask(row: TaskRow, title: string): GrammarRewriteTask {
  return { id: row.id, sentence: row.sentence, wrongStart: row.wrong_start, wrongEnd: row.wrong_end, title };
}

// The task for one practice session, or null when no point is due. Asking
// again returns the same open task, and a session that already had its
// rewrite gets none.
export function rewriteForSession(
  learner: Learner,
  sessionId: string,
  deps: ServerDeps = {},
): GrammarRewriteTask | null {
  const now = deps.now ?? new Date();
  return immediate((db) => {
    const session = db.prepare("SELECT id FROM practice_sessions WHERE id = ? AND learner_id = ?").get(sessionId, learner.id);
    if (!session) throw new NotFoundError();

    const existing = db.prepare(
      `SELECT t.id, t.point_id, t.sentence, t.wrong_start, t.wrong_end, t.expected, t.status, p.title
       FROM grammar_rewrite_tasks t JOIN grammar_points p ON p.id = t.point_id AND p.learner_id = t.learner_id
       WHERE t.learner_id = ? AND t.session_id = ?`,
    ).get(learner.id, sessionId) as (TaskRow & { title: string }) | undefined;
    if (existing) return existing.status === "issued" ? toTask(existing, existing.title) : null;

    const learningCutoff = new Date(now.getTime() - GRAMMAR_MIN_GAP_HOURS * HOUR_MS).toISOString();
    const refreshCutoff = new Date(now.getTime() - GRAMMAR_REFRESH_DAYS * DAY_MS).toISOString();
    const candidates = db.prepare(
      `SELECT * FROM grammar_points
       WHERE learner_id = ? AND example_wrong IS NOT NULL AND example_right IS NOT NULL AND example_start IS NOT NULL
         AND ((status = 'learning' AND (last_served_at IS NULL OR last_served_at <= ?))
           OR (status = 'active' AND (last_served_at IS NULL OR last_served_at <= ?)))
       ORDER BY CASE status WHEN 'learning' THEN 0 ELSE 1 END, COALESCE(last_served_at, '') ASC, created_at ASC
       LIMIT 20`,
    ).all(learner.id, learningCutoff, refreshCutoff) as PointRow[];
    // The example stores the learner's wrong sentence; the phrase to fix must
    // still be where the edit was (letter case aside: a later example may
    // start a sentence). A rule whose example no longer fits is skipped.
    const fits = (p: PointRow) => {
      const s = Number(p.example_start);
      return p.example_wrong.slice(s, s + p.wrong_phrase.length).toLowerCase() === p.wrong_phrase.toLowerCase();
    };
    const point = candidates.find(fits);
    if (!point) return null;
    const start = Number(point.example_start);
    const end = start + point.wrong_phrase.length;

    const id = newId();
    const iso = now.toISOString();
    db.prepare(
      `INSERT INTO grammar_rewrite_tasks
       (id, learner_id, point_id, session_id, sentence, wrong_start, wrong_end, expected, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?)`,
    ).run(id, learner.id, point.id, sessionId, point.example_wrong, start, end, point.example_right, iso);
    db.prepare("UPDATE grammar_points SET last_served_at = ? WHERE id = ? AND learner_id = ?").run(iso, point.id, learner.id);
    return { id, sentence: point.example_wrong, wrongStart: start, wrongEnd: end, title: point.title };
  }, deps.db ?? getDb());
}

function words(value: string): string {
  return ` ${value.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, " ").trim()} `;
}

// Right when the answer carries the corrected wording and no longer the wrong
// wording. The rest of the sentence may be reworded freely.
export function rewriteIsCorrect(answer: string, wrong: string, right: string): boolean {
  const text = words(answer);
  const wrongWords = words(wrong);
  const rightWords = words(right);
  if (right.trim() && !text.includes(rightWords)) return false;
  if (wrong.trim() && wrongWords !== rightWords && text.includes(wrongWords) && !rightWords.includes(wrongWords)) return false;
  if (wrong.trim() && !right.trim() && text.includes(wrongWords)) return false;
  return true;
}

export function answerRewrite(
  learner: Learner,
  taskId: string,
  answer: string,
  deps: ServerDeps = {},
): GrammarRewriteAnswerResponse {
  const now = deps.now ?? new Date();
  return immediate((db) => {
    const task = db.prepare(
      `SELECT t.id, t.point_id, t.sentence, t.wrong_start, t.wrong_end, t.expected, t.status,
              p.rule_line, p.wrong_phrase, p.right_phrase, p.correct_count, p.last_correct_on, p.status AS point_status
       FROM grammar_rewrite_tasks t JOIN grammar_points p ON p.id = t.point_id AND p.learner_id = t.learner_id
       WHERE t.id = ? AND t.learner_id = ?`,
    ).get(taskId, learner.id) as (TaskRow & {
      rule_line: string; wrong_phrase: string; right_phrase: string; correct_count: number;
      last_correct_on: string | null; point_status: string;
    }) | undefined;
    if (!task) throw new NotFoundError();
    if (task.status !== "issued") throw new ConflictError();

    const correct = rewriteIsCorrect(answer, task.wrong_phrase, task.right_phrase);
    const iso = now.toISOString();
    db.prepare(
      "UPDATE grammar_rewrite_tasks SET status = 'answered', correct = ?, answered_at = ? WHERE id = ? AND learner_id = ?",
    ).run(correct ? 1 : 0, iso, task.id, learner.id);

    if (correct) {
      const today = iso.slice(0, 10);
      // Two right rewrites on the same day show recall of the sentence, not of
      // the rule, so a day counts once.
      if (task.last_correct_on !== today) {
        const count = Number(task.correct_count) + 1;
        db.prepare(
          `UPDATE grammar_points SET correct_count = ?, last_correct_on = ?, updated_at = ?,
             status = CASE WHEN ? >= ? THEN 'active' ELSE status END
           WHERE id = ? AND learner_id = ?`,
        ).run(count, today, iso, count, GRAMMAR_ACTIVE_CORRECT, task.point_id, learner.id);
      }
    }
    const fixedEnd = task.wrong_start + task.right_phrase.length;
    return {
      correct,
      fixed: task.expected,
      fixedStart: task.wrong_start,
      fixedEnd,
      ruleLine: plainRuleLine(task.rule_line, task.wrong_phrase, task.right_phrase),
    };
  }, deps.db ?? getDb());
}

// A skip is a skip: nothing changes in the point's progress.
export function skipRewrite(learner: Learner, taskId: string, deps: ServerDeps = {}): void {
  const now = (deps.now ?? new Date()).toISOString();
  const result = (deps.db ?? getDb()).prepare(
    `UPDATE grammar_rewrite_tasks SET status = 'skipped', answered_at = ?
     WHERE id = ? AND learner_id = ? AND status = 'issued'`,
  ).run(now, taskId, learner.id);
  if (Number(result.changes) === 0) {
    const exists = (deps.db ?? getDb()).prepare("SELECT 1 FROM grammar_rewrite_tasks WHERE id = ? AND learner_id = ?").get(taskId, learner.id);
    if (!exists) throw new NotFoundError();
  }
}
