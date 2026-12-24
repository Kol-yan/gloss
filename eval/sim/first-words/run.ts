// The first words five invented learners meet in practice.
//
// Every learner goes through the production path on an isolated in-memory
// database: choose a level, answer the Word check, practise once a day. Answers
// come from a fixed rule, so a run always prints the same result. No server,
// model, network or real learner data is involved.

import { openDatabase } from "@/server/db";
import {
  learnerLevel,
  pickWordCheckEntries,
  recordChosenLevel,
  recordWordCheckAnswers,
  seededHash,
  type WordCheckAnswer,
} from "@/server/learning/onboarding/word-check";
import { pickSessionWords, recordPracticeResult } from "@/server/learning/priority";
import { DAY_MS, SESSION_MAX_SIZE } from "@/server/learning/priority/settings";
import { starterEntry } from "@/server/learning/starter";
import type { CefrLevel } from "@/server/learning/starter/entries";

const START = new Date("2026-12-01T09:00:00.000Z");
const FIRST_WORDS = 15;
const LEVELS: readonly CefrLevel[] = ["A2", "B1", "B2", "C1"];

// Chances of "use", "know_unused" and "not_sure" (the rest is "new") for a word
// at a distance from the learner's true level: one below, at it, one above, two.
const ANSWER_CHANCES = [
  [0.85, 0.13, 0.02],
  [0.35, 0.45, 0.15],
  [0.08, 0.27, 0.3],
  [0.02, 0.08, 0.25],
] as const;

export interface Persona {
  name: string;
  level: CefrLevel;
  // Answers "I use it" almost everywhere, whatever the word.
  usesAll?: boolean;
}

export const PERSONAS: readonly Persona[] = [
  { name: "A2", level: "A2" },
  { name: "B1", level: "B1" },
  { name: "B2", level: "B2" },
  { name: "C1", level: "C1" },
  { name: "I use it", level: "B2", usesAll: true },
];

export function answerFor(persona: Persona, learnerId: string, text: string, level: CefrLevel): WordCheckAnswer {
  const roll = (seededHash(`${learnerId}:answer`, text) % 1000) / 1000;
  if (persona.usesAll) return roll < 0.95 ? "use" : "know_unused";
  const distance = LEVELS.indexOf(level) - LEVELS.indexOf(persona.level);
  const [use, unused, unsure] = ANSWER_CHANCES[Math.min(3, Math.max(0, distance + 1))];
  if (roll < use) return "use";
  if (roll < use + unused) return "know_unused";
  return roll < use + unused + unsure ? "not_sure" : "new";
}

export interface PersonaRun {
  measured: CefrLevel;
  words: { text: string; level: CefrLevel | null }[];
}

export function runPersona(
  persona: Persona,
  options: { learnerId?: string; practiceBeforeCheck?: boolean; words?: number } = {},
): PersonaRun {
  const learnerId = options.learnerId ?? `first-words-${persona.name}`;
  const wanted = options.words ?? FIRST_WORDS;
  const db = openDatabase(":memory:");
  try {
    db.prepare("INSERT INTO learners (id, display_name, quota_profile, created_at) VALUES (?, 'Simulated', 'pilot', ?)")
      .run(learnerId, START.toISOString());
    // A round opened before the Word check adds words at the default level.
    if (options.practiceBeforeCheck) {
      pickSessionWords(learnerId, SESSION_MAX_SIZE, { db, now: new Date(START.getTime() - DAY_MS) });
    }
    recordChosenLevel(learnerId, persona.level, { db, now: START });
    const round = pickWordCheckEntries(learnerId, { db, now: START });
    recordWordCheckAnswers(
      learnerId,
      round.entries.map(({ id, text, level }) => ({ id, answer: answerFor(persona, learnerId, text, level) })),
      { db, now: START },
    );
    const seen = new Map<string, CefrLevel | null>();
    for (let day = 0; day < 30 && seen.size < wanted; day += 1) {
      const now = new Date(START.getTime() + day * DAY_MS);
      for (const word of pickSessionWords(learnerId, SESSION_MAX_SIZE, { db, now })) {
        if (!seen.has(word.text)) seen.set(word.text, starterEntry(word.text)?.level ?? null);
        recordPracticeResult(
          { learnerId, expressionId: word.expressionId, rung: word.startRung, productive: false, correct: true, usedHint: false },
          { db, now },
        );
      }
    }
    return {
      measured: learnerLevel(learnerId, db),
      words: [...seen].slice(0, wanted).map(([text, level]) => ({ text, level })),
    };
  } finally {
    db.close();
  }
}

function main(): void {
  for (const practiceBeforeCheck of [false, true]) {
    console.log(practiceBeforeCheck ? "\nA round was opened before the Word check\n" : "Word check first\n");
    console.log(`| Learner | Measured | First ${FIRST_WORDS} words |`);
    console.log("|---|---|---|");
    for (const persona of PERSONAS) {
      const { measured, words } = runPersona(persona, { practiceBeforeCheck });
      console.log(`| ${persona.name} | ${measured} | ${words.map(({ text, level }) => `${text} (${level})`).join(", ")} |`);
    }
  }

  const people = 60;
  console.log(`\nMeasured level for ${people} learners of each kind\n`);
  for (const persona of PERSONAS) {
    const counts: Record<string, number> = {};
    for (let index = 0; index < people; index += 1) {
      const { measured } = runPersona(persona, { learnerId: `person-${persona.name}-${index}`, words: 0 });
      counts[measured] = (counts[measured] ?? 0) + 1;
    }
    console.log(`${persona.name}: ${LEVELS.filter((level) => counts[level]).map((level) => `${level} ${counts[level]}`).join(", ")}`);
  }
}

if (process.argv[1]?.endsWith("run.ts")) main();
