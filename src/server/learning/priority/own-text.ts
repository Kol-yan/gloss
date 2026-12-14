// The person's own recent writing, read only from this device's database, for
// the "fits what you write" signal of Next up. Passages of their own
// writing that a check flagged, and the sentence around each accepted
// correction, count. Dictated text is never stored, so it cannot count here. Not counted: sentences a word was saved
// from (they come from web pages), the synthetic suggestion a saved word gets
// (provider 'capture'), and practice answers (they are written to use a given
// word, so they would always "prove" that word). Only the set of word stems
// leaves this module; the texts are not copied, logged or sent anywhere.

import type { DatabaseSync } from "node:sqlite";
import { DAY_MS, NEXT_UP_TEXT_CHARS, NEXT_UP_TEXT_DAYS, NEXT_UP_TEXT_LIMIT } from "./settings";
import { contentWords, stemSet } from "./next-up";

export function readOwnTexts(db: DatabaseSync, learnerId: string, now: Date): string[] {
  const since = new Date(now.getTime() - NEXT_UP_TEXT_DAYS * DAY_MS).toISOString();
  const limit = NEXT_UP_TEXT_LIMIT;
  const texts: string[] = [];
  const add = (rows: unknown) => {
    for (const row of rows as Array<{ text: string | null }>) {
      if (typeof row.text === "string" && row.text.trim()) texts.push(row.text.slice(0, NEXT_UP_TEXT_CHARS));
    }
  };
  add(db.prepare(`SELECT s.original AS text FROM suggestions s
    JOIN check_runs r ON r.id = s.check_run_id AND r.learner_id = s.learner_id
    WHERE s.learner_id = ? AND r.created_at >= ? AND r.provider <> 'capture'
    ORDER BY r.created_at DESC LIMIT ?`).all(learnerId, since, limit));
  // The learner's own sentence around an accepted correction (kept on this
  // device for 30 days by the grammar points).
  add(db.prepare(`SELECT context AS text FROM mistake_events
    WHERE learner_id = ? AND created_at >= ? AND context IS NOT NULL
    ORDER BY created_at DESC LIMIT ?`).all(learnerId, since, limit));
  return texts;
}

export function readOwnStems(db: DatabaseSync, learnerId: string, now: Date): Set<string> {
  return stemSet(readOwnTexts(db, learnerId, now).flatMap(contentWords));
}
