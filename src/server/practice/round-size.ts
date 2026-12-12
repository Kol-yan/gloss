import type { DatabaseSync } from "node:sqlite";
import { getDb, immediate } from "../db";
import { BRAND_NEW_PER_DAY, SESSION_MAX_SIZE } from "../learning/priority/settings";
import { newWordsHeldBack } from "../learning/priority/engine";
import { previewNextRound } from "./word-source";

// One task takes the learner about this long. 8 words come to about 6 minutes,
// the figure the first practice already promises.
export const SECONDS_PER_WORD = 45;

export function minutesForWords(words: number): number {
  return words <= 0 ? 0 : Math.max(1, Math.round((words * SECONDS_PER_WORD) / 60));
}

// Why a round holds fewer words than the most it can: one short sentence the
// screen shows after the word count. New words come at a fixed number a day;
// any other short round simply has fewer words due. `heldBack` comes from the
// preview that sized the round; without it the words still waiting are read.
export function roundSizeNote(
  db: DatabaseSync,
  learnerId: string,
  size: number,
  now: Date,
  heldBack?: boolean,
): string | null {
  if (size <= 0 || size >= SESSION_MAX_SIZE) return null;
  const newWordsWait = heldBack ?? newWordsHeldBack(db, learnerId, now);
  return newWordsWait ? `New words come ${BRAND_NEW_PER_DAY} a day.` : "The rest are not due yet.";
}

export interface TodayPlan {
  words: number;
  minutes: number;
  note: string | null;
}

// What the learner can practise now, for Home: the unfinished tasks of the open
// round, or else the words the next round would take. Nothing is changed.
export function todayPracticePlan(
  learnerId: string,
  deps: { db?: DatabaseSync; now?: Date } = {},
): TodayPlan | null {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  let heldBack: boolean | undefined;
  const words = immediate((tx) => {
    const open = tx.prepare(
      `SELECT COUNT(*) AS n FROM practice_session_items AS item
       JOIN practice_sessions AS session ON session.id = item.session_id AND session.learner_id = item.learner_id
       WHERE item.learner_id = ? AND session.status IN ('preparing', 'ready')
         AND item.status IN ('pending', 'generating', 'ready', 'issued')`,
    ).get(learnerId) as { n: number };
    if (Number(open.n) > 0) return Number(open.n);
    const preview = previewNextRound(learnerId, { db: tx, now });
    heldBack = preview.newWordsHeldBack;
    return preview.size;
  }, db);
  if (words <= 0) return null;
  return { words, minutes: minutesForWords(words), note: roundSizeNote(db, learnerId, words, now, heldBack) };
}
