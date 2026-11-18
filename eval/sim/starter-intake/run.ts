// The daily starter intake for four learner profiles over fourteen UTC days.
//
// This simulator calls the production pickSessionWords path, so the numbers it
// prints reflect the intake code in this checkout. It uses an isolated
// in-memory SQLite database with the real migrations, creates synthetic learners
// and credits one finished learning day after each intake: the starter rows
// added that day move to Ready, which lets the normal
// REPLENISH_LEARNING_BELOW path keep adding words the next day. No server,
// model, network, real learner data or file output is involved.

import { openDatabase } from "@/server/db";
import { pickSessionWords } from "@/server/learning/priority";
import {
  DAY_MS,
  SESSION_MAX_SIZE,
  STARTER_INTAKE_MAX_BELOW_LEVEL_SHARE,
} from "@/server/learning/priority/settings";
import { starterSet } from "@/server/learning/starter";
import type { CefrLevel } from "@/server/learning/starter/entries";

const START_DAY = new Date("2026-11-17T00:00:00.000Z");
const DAYS = 14;

// Values measured before task S by the parent session: a production
// pickSessionWords run on the unchanged commit below, with the same four
// profiles, start day and fourteen-day drain loop. They are fixed reference
// numbers, not recomputed here.
const BASELINE = {
  source: "parent run of production pickSessionWords",
  commit: "5f3cff34d70e02c7381f664142d79fda18781bfe",
  startDay: "2026-11-17",
  days: DAYS,
  values: {
    beginner: { below: 0, total: 70 },
    intermediate: { below: 35, total: 70 },
    advanced: { below: 53, total: 70 },
    intermediateRu: { below: 35, total: 70 },
  },
} as const;

interface Profile {
  id: keyof typeof BASELINE.values;
  name: string;
  level: CefrLevel;
  translationLanguage: string | null;
}

const PROFILES: readonly Profile[] = [
  { id: "beginner", name: "Beginner", level: "A2", translationLanguage: null },
  { id: "intermediate", name: "Intermediate", level: "B1", translationLanguage: null },
  { id: "advanced", name: "Advanced", level: "B2", translationLanguage: null },
  { id: "intermediateRu", name: "Intermediate-RU", level: "B1", translationLanguage: "ru" },
];

const LEVEL_RANK: Record<CefrLevel, number> = { A2: 0, B1: 1, B2: 2, C1: 3 };

interface IntakeRow {
  text: string;
  level: string | null;
}

interface ProfileResult {
  profile: Profile;
  total: number;
  below: number;
}

function isBelowLevel(row: IntakeRow, learnerLevel: CefrLevel): boolean {
  const level = row.level ?? starterSet().byText.get(row.text.toLowerCase().replace(/\s+/g, " ").trim())?.level;
  if (level !== "A2" && level !== "B1" && level !== "B2" && level !== "C1") return false;
  return LEVEL_RANK[level] < LEVEL_RANK[learnerLevel];
}

function runProfile(profile: Profile): ProfileResult {
  const db = openDatabase(":memory:");
  try {
    const learnerId = `sim-starter-${profile.id}`;
    db.prepare(
      `INSERT INTO learners
         (id, display_name, quota_profile, funding_source, created_at, level, translation_language)
       VALUES (?, ?, 'pilot', 'hosted', ?, ?, ?)`,
    ).run(
      learnerId,
      `Starter intake ${profile.name}`,
      START_DAY.toISOString(),
      profile.level,
      profile.translationLanguage,
    );

    let total = 0;
    let below = 0;
    for (let offset = 0; offset < DAYS; offset += 1) {
      const now = new Date(START_DAY.getTime() + offset * DAY_MS);
      const dayStart = now.toISOString();
      const nextDayStart = new Date(now.getTime() + DAY_MS).toISOString();

      // The real selector runs the whole prepare pipeline: saved-word
      // materialisation, real-use sync, starter replenishment and selection.
      pickSessionWords(learnerId, SESSION_MAX_SIZE, { db, now });

      const added = db.prepare(
        `SELECT text, level FROM word_progress
         WHERE learner_id = ? AND source = 'starter' AND created_at >= ? AND created_at < ?`,
      ).all(learnerId, dayStart, nextDayStart) as unknown as IntakeRow[];

      total += added.length;
      below += added.filter((row) => isBelowLevel(row, profile.level)).length;

      // A finished learning day: only the synthetic starter rows added on this
      // day move to Ready. The next call then sees fewer Learning words and the
      // production REPLENISH_LEARNING_BELOW path can add another batch.
      db.prepare(
        `UPDATE word_progress SET status = 'ready', updated_at = ?
         WHERE learner_id = ? AND source = 'starter' AND status = 'learning'
           AND created_at >= ? AND created_at < ?`,
      ).run(nextDayStart, learnerId, dayStart, nextDayStart);
    }

    return { profile, total, below };
  } finally {
    db.close();
  }
}

function share(below: number, total: number): string {
  if (total === 0) return `${below}/${total} (n/a)`;
  return `${below}/${total} (${((below / total) * 100).toFixed(1)}%)`;
}

function main(): void {
  console.log("Starter intake simulation: four profiles, fourteen UTC days");
  console.log(`Start day: ${BASELINE.startDay} UTC`);
  console.log(
    `Baseline source: ${BASELINE.source} on commit ${BASELINE.commit} ` +
      `(${BASELINE.startDay}, ${BASELINE.days} days, same drain loop)`,
  );
  console.log("Baseline values are fixed from that commit; After values are live from this checkout.");
  console.log("");
  console.log("| Profile | Level | Translation | Before (baseline) | After (live) |");
  console.log("|---|---|---|---|---|");

  for (const profile of PROFILES) {
    const result = runProfile(profile);
    if (result.total === 0) throw new Error(`${profile.name} received no starter entries`);
    if (
      (profile.id === "intermediate" || profile.id === "advanced")
      && result.below / result.total > STARTER_INTAKE_MAX_BELOW_LEVEL_SHARE
    ) {
      throw new Error(`${profile.name} exceeded the configured below-level share`);
    }
    const baseline = BASELINE.values[profile.id];
    console.log(
      `| ${profile.name} | ${profile.level} | ${profile.translationLanguage ?? "none"} | ` +
        `${share(baseline.below, baseline.total)} | ${share(result.below, result.total)} |`,
    );
  }

  console.log("");
  console.log(
    "Expected after task S: Intermediate and Advanced at most 10%. " +
      "This run does not decide acceptance; it only prints the live intake.",
  );
}

main();
