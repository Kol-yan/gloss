// Lesson composition around the words of the day.
//
// A word of the day that the learner has not used themself today gets one
// own-sentence task in the lesson. Quick tasks (choose, fill in, recall, word
// combinations) come first and own sentences last (see orderByDifficulty), so
// the lesson ends on a free sentence the learner can also say aloud. An answer
// in the lesson is practice, never own use: it cannot make a word active.
//
// Without words of the day, or when the model that scores a free sentence is
// not available, the session keeps the composition it had before this rule.

import type { DatabaseSync } from "node:sqlite";
import type { TodayWord } from "@/shared/contracts";
import type { Learner } from "../auth/sessions";
import { learnerStatus } from "../auth/status";
import type { AppConfig } from "../config";
import { AiDisabledError } from "../errors";
import { wordsOfTheDay } from "../learning/today";
import { resolveProviderAccess, resolveTextRoute, type ProviderAccess } from "../models/access";
import { ModelNotConfiguredError, UnknownModelError } from "../models/errors";
import { PRACTICE_OUTPUT_ROLE } from "../models/roles";
import type { SessionWord, WordStatus } from "./word-source";
import { logPracticeFailure } from "./log";

// The existing free-sentence task: "Write a sentence using <word>."
export const OWN_SENTENCE_TASK_TYPE = "use_in_sentence" as const;

// Replacement order when a word of the day was not among the engine's picks.
// Words of the day are activation words, so they take activation places first.
// Brand-new learning words come last: the engine has already spent a new-word
// place on them.
export const DAILY_WORD_REPLACES_SLOTS = ["activate", "keep", "learn"] as const;

// How many own-sentence tasks fit a lesson of `size` tasks: at most half of it.
export function ownSentenceCapacity(size: number): number {
  const total = Math.max(0, Math.floor(Number.isFinite(size) ? size : 0));
  return total === 0 ? 0 : Math.max(1, Math.floor(total / 2));
}

// The engine's words with each given word of the day included. A word the
// engine already picked keeps its place. A missing one fills a free place, or
// else replaces the engine's lowest-priority pick that is not a word of the
// day, looking at the slots in DAILY_WORD_REPLACES_SLOTS order.
export function includeWordsOfTheDay(
  picked: readonly SessionWord[],
  daily: readonly SessionWord[],
  size: number,
): SessionWord[] {
  const dailyIds = new Set(daily.map((word) => word.expressionId));
  const words = [...picked];
  for (const word of daily) {
    if (words.some((current) => current.expressionId === word.expressionId)) continue;
    if (words.length < size) {
      words.push(word);
      continue;
    }
    for (const slot of DAILY_WORD_REPLACES_SLOTS) {
      const index = words.findLastIndex((current) => current.slot === slot && !dailyIds.has(current.expressionId));
      if (index >= 0) {
        words[index] = word;
        break;
      }
    }
  }
  return words;
}

export interface LessonPlan {
  words: SessionWord[];
  // Ids of the words that get an own-sentence task, in the daily list's order.
  ownSentence: string[];
}

// The most words of the day that fit the lesson, in their list order.
export function planLesson(picked: readonly SessionWord[], daily: readonly SessionWord[], size: number): LessonPlan {
  for (let count = daily.length; count > 0; count -= 1) {
    const chosen = daily.slice(0, count);
    const words = includeWordsOfTheDay(picked, chosen, size);
    const present = chosen.filter((word) => words.some((current) => current.expressionId === word.expressionId));
    if (present.length === count && count <= ownSentenceCapacity(words.length)) {
      return { words, ownSentence: chosen.map((word) => word.expressionId) };
    }
  }
  return { words: [...picked], ownSentence: [] };
}

export interface LessonWordsOfTheDay {
  // True when the daily rule shapes this lesson: there are words of the day
  // and their free sentences can be scored.
  applies: boolean;
  // Words of the day that get an own-sentence task now.
  words: SessionWord[];
}

const NOT_APPLIED: LessonWordsOfTheDay = { applies: false, words: [] };

// Today's list read through the words-of-the-day service, then narrowed to the
// words the learner has not used today and that are not already reserved by an
// unfinished session. An answered lesson task is practice, not a real use.
export function readLessonWordsOfTheDay(
  tx: DatabaseSync,
  learner: Learner,
  now: Date,
  config: AppConfig,
  providerAccess?: ProviderAccess,
): LessonWordsOfTheDay {
  if (!learnerStatus(learner, { db: tx, config, now }).aiEnabled) return NOT_APPLIED;
  try {
    const access = resolveProviderAccess(learner.id, providerAccess, tx);
    resolveTextRoute(access, config, PRACTICE_OUTPUT_ROLE.tier);
  } catch (error) {
    logPracticeFailure("daily_lesson_route", error);
    if (error instanceof AiDisabledError || error instanceof ModelNotConfiguredError || error instanceof UnknownModelError) {
      return NOT_APPLIED;
    }
    throw error;
  }
  const today = wordsOfTheDay(learner, { db: tx, now });
  if (today.words.length === 0) return NOT_APPLIED;
  const waiting = new Set((tx.prepare(
    `SELECT i.expression_id FROM practice_session_items i
     JOIN practice_sessions s ON s.id = i.session_id AND s.learner_id = i.learner_id
     WHERE i.learner_id = ? AND s.status IN ('preparing', 'ready')
       AND i.status IN ('pending', 'generating', 'ready', 'issued')`,
  ).all(learner.id) as Array<{ expression_id: string }>).map((row) => row.expression_id));
  const words = today.words
    .filter((word) => !word.usedToday && !waiting.has(word.id))
    .flatMap((word) => {
      const session = sessionWordFor(tx, learner.id, word);
      return session ? [session] : [];
    });
  return { applies: true, words };
}

function sessionWordFor(tx: DatabaseSync, learnerId: string, word: TodayWord): SessionWord | null {
  const row = tx.prepare(
    "SELECT text, status, rung, band FROM word_progress WHERE learner_id = ? AND expression_id = ?",
  ).get(learnerId, word.id) as { text: string; status: string; rung: number; band: string } | undefined;
  if (!row || (row.status !== "learning" && row.status !== "ready")) return null;
  const rung = Math.min(6, Math.max(1, Math.trunc(Number(row.rung) || 1))) as SessionWord["startRung"];
  const frequency = row.band === "core" || row.band === "common" || row.band === "uncommon" || row.band === "rare"
    ? row.band
    : "rare";
  return {
    expressionId: word.id,
    text: row.text,
    slot: "activate",
    status: row.status as WordStatus,
    startRung: rung,
    frequency,
    reason: word.reason,
  };
}
