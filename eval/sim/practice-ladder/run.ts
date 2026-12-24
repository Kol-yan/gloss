// Which task a word gets from meeting to meeting, and which hints the starter
// words have.
//
// Rounds are planned by the production code on an isolated in-memory database;
// the answers follow a fixed script. Only the rotation of recall tasks on the top
// rungs differs between runs. No server, model, network or real learner data is
// involved.

import type { DatabaseSync } from "node:sqlite";
import { getConfig } from "@/server/config";
import { openDatabase } from "@/server/db";
import { newId } from "@/server/ids";
import { recordPracticeResult } from "@/server/learning/priority";
import { DAY_MS } from "@/server/learning/priority/settings";
import { starterSet } from "@/server/learning/starter";
import { buildPracticeHintSteps, practiceHintLeaks, type PracticeHintData } from "@/server/practice/hints";
import { preparePracticeSession } from "@/server/practice/sessions";

const START = new Date("2026-12-01T09:00:00.000Z");
// Every word is due again, and no weekly limit on showing it applies.
const DAYS_BETWEEN = 40;

export type Familiarity = "unknown" | "seen_in_context" | "know_not_using";
export type Answer = "right" | "wrong" | "hint" | "almost";

export interface Meeting { taskType: string; rung: number }

interface PlannedItem { id: string; ordinal: number; task_type: string; exercise_json: string | null }

function planned(item: PlannedItem): string {
  const stored = item.exercise_json ? JSON.parse(item.exercise_json) as { plannedTaskType?: string } : {};
  return stored.plannedTaskType ?? item.task_type;
}

function answer(db: DatabaseSync, learnerId: string, expressionId: string, item: PlannedItem, taskType: string, given: Answer, now: Date) {
  const correct = given !== "wrong";
  db.prepare(`UPDATE practice_session_items SET status = 'answered', exercise_json = ?, answer_correct = ?, answered_at = ? WHERE id = ?`)
    .run(JSON.stringify({ taskType }), Number(correct), now.toISOString(), item.id);
  recordPracticeResult({
    learnerId, expressionId, rung: 1, productive: false, correct, usedHint: given === "hint",
    hintLevel: given === "hint" ? 1 : 0, eventId: item.id, taskType: item.task_type as never,
    aiVerdict: given === "almost" ? "almost" : null,
  }, { db, now });
}

// The tasks of one starter word over its meetings. The learner says how well
// they knew it right after the first one, as the practice screen asks.
export function followWord(input: { familiarity: Familiarity; answers: readonly Answer[]; text?: string; ordinal?: number }): Meeting[] {
  const db = openDatabase(":memory:");
  const learnerId = newId();
  try {
    db.prepare("INSERT INTO learners (id, display_name, quota_profile, created_at) VALUES (?, 'Simulated', 'pilot', ?)")
      .run(learnerId, START.toISOString());
    // Without a model there are no free-answer tasks: this is the plain ladder.
    const config = { ...getConfig(), aiEnabled: false };
    const texts = ["improve", "bottleneck", "mitigate"].filter((text) => text !== input.text);
    const text = input.text ?? texts[input.ordinal ?? 0];
    const words = (input.text ? [text] : texts).map((word, index) => {
      const entry = starterSet().byText.get(word)!;
      const id = newId();
      // Added by the learner, so that every round takes it.
      db.prepare(`INSERT INTO word_progress (expression_id, learner_id, text, normalized, source, status, band, rung, level, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'added', 'learning', 'common', 1, ?, ?, ?)`)
        .run(id, learnerId, entry.text, entry.text, entry.level, new Date(START.getTime() + index).toISOString(), START.toISOString());
      return { id, text: entry.text };
    });
    const followed = words.find((word) => word.text === text)!;
    const meetings: Meeting[] = [];
    for (const [index, given] of input.answers.entries()) {
      const now = new Date(START.getTime() + index * DAYS_BETWEEN * DAY_MS);
      const round = preparePracticeSession(
        { id: learnerId, displayName: "Simulated", quotaProfile: "pilot" } as Parameters<typeof preparePracticeSession>[0],
        { requestId: newId(), size: 8 }, { db, now, config },
      );
      for (const word of words) {
        const item = db.prepare(`SELECT id, ordinal, task_type, exercise_json FROM practice_session_items
          WHERE session_id = ? AND expression_id = ?`).get(round.sessionId, word.id) as unknown as PlannedItem | undefined;
        if (!item) throw new Error(`${word.text} is missing from round ${index + 1}`);
        const taskType = planned(item);
        if (word === followed) {
          const { rung } = db.prepare("SELECT rung FROM word_progress WHERE expression_id = ?").get(word.id) as { rung: number };
          meetings.push({ taskType, rung });
        }
        answer(db, learnerId, word.id, item, taskType, given, now);
        if (index === 0) {
          const ratedAt = new Date(now.getTime() + 1000).toISOString();
          db.prepare(`INSERT INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
            VALUES (?, ?, ?, ?, ?)`).run(learnerId, word.id, input.familiarity, ratedAt, ratedAt);
        }
      }
      db.prepare("UPDATE practice_sessions SET status = 'finished' WHERE id = ?").run(round.sessionId);
      // A round without the word: the same word never comes in four rounds running.
      db.prepare(`INSERT INTO practice_sessions (id, learner_id, request_id, status, requested_size, total, created_at)
        VALUES (?, ?, ?, 'finished', 8, 0, ?)`).run(newId(), learnerId, newId(), new Date(now.getTime() + DAY_MS).toISOString());
    }
    return meetings;
  } finally {
    db.close();
  }
}

const GAP = "___";

// The four kinds of task where the learner writes the word. The entry's own
// example as the task sentence is the hardest case: the hint may not repeat it.
export function typedHintData(text: string): Record<"meaning" | "gap", PracticeHintData> {
  const entry = starterSet().byText.get(text)!;
  const base = {
    expression: entry.text, answer: entry.text, acceptedAnswers: [entry.text], meaning: entry.definition,
    question: entry.definition, origin: entry.origin ?? null, morphology: entry.morphology,
    collocations: entry.collocations, confusables: entry.confusables ?? [], translation: null, clue: null,
    gapExample: entry.example,
  };
  const at = entry.example.toLowerCase().indexOf(entry.text.toLowerCase());
  const sentence = at < 0 ? entry.example : `${entry.example.slice(0, at)}${GAP}${entry.example.slice(at + entry.text.length)}`;
  return { meaning: { ...base, sentence: "" }, gap: { ...base, sentence } };
}

export function countHints(): Record<"meaning" | "gap", { steps: number[]; leaks: string[] }> {
  const result = { meaning: { steps: [0, 0, 0, 0], leaks: [] as string[] }, gap: { steps: [0, 0, 0, 0], leaks: [] as string[] } };
  for (const text of starterSet().byText.keys()) {
    const data = typedHintData(text);
    for (const kind of ["meaning", "gap"] as const) {
      const steps = buildPracticeHintSteps(data[kind]);
      result[kind].steps[steps.length] += 1;
      if (steps.some((step) => practiceHintLeaks(step, data[kind]))) result[kind].leaks.push(text);
    }
  }
  return result;
}

const SCRIPTS: { name: string; answers: Answer[] }[] = [
  { name: "always right", answers: Array<Answer>(7).fill("right") },
  { name: "always wrong", answers: Array<Answer>(7).fill("wrong") },
  { name: "wrong at the fourth meeting", answers: ["right", "right", "right", "wrong", "right", "right", "right"] },
];

function main(): void {
  console.log("Hints without a model-written clue, over all starter words\n");
  console.log("| Task | No hint | One | Two | Three | Leaks |\n|---|---|---|---|---|---|");
  for (const [kind, { steps, leaks }] of Object.entries(countHints())) {
    console.log(`| ${kind === "meaning" ? "from the meaning" : "gap in the entry's own example"} | ${steps.join(" | ")} | ${leaks.length} |`);
  }
  for (const { name, answers } of SCRIPTS) {
    console.log(`\nAnswers: ${name}\n\n| Learner said | Word | ${answers.map((_, index) => index + 1).join(" | ")} |`);
    console.log(`|---|---|${answers.map(() => "---").join("|")}|`);
    for (const familiarity of ["unknown", "seen_in_context", "know_not_using"] as const) {
      for (const ordinal of [0, 1, 2]) {
        const cells = followWord({ familiarity, answers, ordinal }).map((meeting) => `${meeting.taskType} (${meeting.rung})`);
        console.log(`| ${familiarity} | ${ordinal + 1} | ${cells.join(" | ")} |`);
      }
    }
  }
}

if (process.argv[1]?.endsWith("run.ts")) main();
