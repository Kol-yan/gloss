import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { defaultMigrationsDir, migrate } from "@/server/db";
import {
  estimateLevel,
  getCurrentWordCheckEntries,
  learnerLevel,
  measuredLearnerLevel,
  pickWordCheckEntries,
  recordChosenLevel,
  recordWordCheckAnswers,
  roundLevels,
  WORD_CHECK_SIZE,
} from "@/server/learning/onboarding/word-check";
import { pickSessionWords, wordEngineCounts } from "@/server/learning/priority";
import { starterSet } from "@/server/learning/starter";
import { createTempDb, insertLearner, type TempDb } from "./helpers/db";

let temp: TempDb | undefined;
afterEach(() => {
  temp?.cleanup();
  temp = undefined;
});

const NOW = new Date("2026-11-04T09:00:00.000Z");

function levelOfWord(learnerId: string, db: DatabaseSync, text: string) {
  return db
    .prepare("SELECT status, source, level, word_check_answer FROM word_progress WHERE learner_id = ? AND normalized = ?")
    .get(learnerId, text.toLowerCase());
}

describe("Word check migrations", () => {
  it("adds the onboarding columns and table to a fresh database", () => {
    temp = createTempDb();
    const learnerColumns = temp.db.prepare("PRAGMA table_info(learners)").all().map((row) => String(row.name));
    expect(learnerColumns).toContain("level");
    const wordColumns = temp.db.prepare("PRAGMA table_info(word_progress)").all().map((row) => String(row.name));
    for (const column of ["level", "word_check_entry"]) expect(wordColumns).toContain(column);
    const tables = temp.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'word_check_entries'")
      .all();
    expect(tables).toHaveLength(1);
    expect(temp.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("applies on a copy of the current schema and keeps existing data", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "glossy-word-check-upgrade-"));
    const oldMigrations = path.join(dir, "m");
    mkdirSync(oldMigrations);
    const source = defaultMigrationsDir();
    // Everything that shipped before this task; the new file is applied later.
    for (const file of readdirSync(source).filter((name) => /^00(0[1-9]|1[01])_.*\.sql$/.test(name))) {
      copyFileSync(path.join(source, file), path.join(oldMigrations, file));
    }
    const db = new DatabaseSync(path.join(dir, "existing.db"));
    db.exec("PRAGMA foreign_keys = ON");
    try {
      migrate(db, oldMigrations);
      const learner = insertLearner(db, "pilot", "Existing");
      const iso = NOW.toISOString();
      db.prepare(
        "INSERT INTO word_progress (expression_id, learner_id, text, normalized, source, status, band, created_at, updated_at) VALUES ('w1', ?, 'bottleneck', 'bottleneck', 'saved', 'ready', 'uncommon', ?, ?)",
      ).run(learner, iso, iso);

      expect(migrate(db, source)).toEqual([
        "0012_onboarding_level.sql",
        "0013_practice_word_progress.sql",
        "0014_practice_exercise_pool.sql",
        "0015_practice_sessions.sql",
        "0016_guest_access.sql",
        "0017_budget_hardening.sql",
        "0018_onboarding_completion.sql",
        "0019_guest_enrollment_source.sql",
      "0020_speech_evidence.sql",
      "0021_practice_pedagogy.sql",
      "0022_practice_output_claims.sql",
        "0023_practice_translations.sql",
        "0024_capture_sentence.sql",
        "0025_words_of_the_day.sql",
        "0026_spoken_word_use.sql",
        "0027_learning_event_journal.sql",
        "0028_model_preferences.sql",
        "0029_provider_keys.sql",
        "0030_local_quota_profile.sql",
        "0031_app_learning_events.sql",
        "0032_learning_journal_per_learner_identity.sql",
        "0033_usage_counter_unpriced_requests.sql",
        "0034_embedded_provider_keys.sql",
        "0035_word_move_undo.sql",
        "0036_grammar_points.sql",
        "0037_model_usage_roles.sql",
        "0038_text_erasure.sql",
        "0039_sentence_results.sql",
        "0040_sentence_key_upgrade.sql",
        "0041_sentence_facts.sql",
        "0042_fix_decisions.sql",
        "0043_practice_exercise_sense_context.sql",
        "0044_practice_quota.sql",
        "0045_check_languages.sql",
        "0046_known_words.sql",
        "0047_dictionary.sql",
        "0048_usage_audio_seconds.sql",
        "0049_past_live_dictation.sql",
        "0050_reservation_outcome.sql",
        "0051_learner_day.sql",
        "0052_private_text.sql",
        "0053_dictation_editing.sql",
        "0054_dictation_history.sql",
      ]);
      expect(db.prepare("SELECT level FROM learners WHERE id = ?").get(learner)).toEqual({ level: null });
      expect(
        db.prepare("SELECT status, level, word_check_entry FROM word_progress WHERE expression_id = 'w1'").get(),
      ).toEqual({ status: "ready", level: null, word_check_entry: null });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pickWordCheckEntries", () => {
  it("serves 24 distinct starter entries across three levels around the default B1 level", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    expect(measuredLearnerLevel(learner, temp.db)).toBeNull();
    expect(learnerLevel(learner, temp.db)).toBe("B1");
    const round = pickWordCheckEntries(learner, { db: temp.db, now: NOW });
    expect(round.level).toBeNull();
    expect(round.entries).toHaveLength(WORD_CHECK_SIZE);
    const byText = starterSet().byText;
    const texts = round.entries.map((entry) => entry.text);
    expect(new Set(texts).size).toBe(WORD_CHECK_SIZE);
    for (const entry of round.entries) {
      expect(byText.has(entry.text.toLowerCase())).toBe(true);
      expect(entry.definition.length).toBeGreaterThan(0);
      expect(["A2", "B1", "B2"]).toContain(entry.level);
    }
    const counts = round.entries.reduce<Record<string, number>>((all, entry) => {
      all[entry.level] = (all[entry.level] ?? 0) + 1;
      return all;
    }, {});
    expect(counts).toEqual({ A2: 4, B1: 12, B2: 8 });
  });

  it("serves the starter pronunciation under ipa for a single-word entry", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    const round = pickWordCheckEntries(learner, { db: temp.db, now: NOW });
    const byText = starterSet().byText;
    const single = round.entries.find((entry) => !entry.text.includes(" "));
    expect(single).toBeDefined();
    const source = byText.get(single!.text.toLowerCase())!;
    expect(source.pronunciation.length).toBeGreaterThan(0);
    expect(single!.ipa).toBe(source.pronunciation);
  });

  it("moves the round with the stored level and clamps at the ends", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    temp.db.prepare("UPDATE learners SET level = 'C1' WHERE id = ?").run(learner);
    const top = pickWordCheckEntries(learner, { db: temp.db, now: NOW });
    expect(top.level).toBe("C1");
    expect(new Set(top.entries.map((entry) => entry.level))).toEqual(new Set(["B2", "C1"]));
    expect(top.entries.filter((entry) => entry.level === "C1")).toHaveLength(18);
    expect(top.entries.filter((entry) => entry.level === "B2")).toHaveLength(6);
  });

  it("is stable for the same day and never repeats an answered word", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    const first = pickWordCheckEntries(learner, { db: temp.db, now: NOW });
    const again = pickWordCheckEntries(learner, { db: temp.db, now: new Date("2026-11-04T20:00:00.000Z") });
    expect(again.entries.map((entry) => entry.id)).toEqual(first.entries.map((entry) => entry.id));

    recordWordCheckAnswers(
      learner,
      first.entries.slice(0, 8).map((entry) => ({ id: entry.id, answer: "use" as const })),
      { db: temp.db, now: NOW },
    );
    const next = pickWordCheckEntries(learner, { db: temp.db, now: new Date("2026-11-06T09:00:00.000Z") });
    expect(next.entries).toHaveLength(WORD_CHECK_SIZE);
    const answered = new Set(first.entries.slice(0, 8).map((entry) => entry.text));
    expect(next.entries.some((entry) => answered.has(entry.text))).toBe(false);
  });

  it("does not serve another learner's round", () => {
    temp = createTempDb();
    const first = insertLearner(temp.db, "pilot", "First");
    const second = insertLearner(temp.db, "pilot", "Second");
    pickWordCheckEntries(first, { db: temp.db, now: NOW });
    const round = pickWordCheckEntries(second, { db: temp.db, now: NOW });
    expect(
      temp.db.prepare("SELECT COUNT(*) AS n FROM word_check_entries WHERE learner_id = ?").get(second),
    ).toEqual({ n: WORD_CHECK_SIZE });
    expect(round.entries).toHaveLength(WORD_CHECK_SIZE);
    expect(
      temp.db
        .prepare(
          "SELECT COUNT(*) AS n FROM word_check_entries a JOIN word_check_entries b ON a.id = b.id WHERE a.learner_id <> b.learner_id",
        )
        .get(),
    ).toEqual({ n: 0 });
  });
});

describe("served round state", () => {
  function setup() {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    const round = pickWordCheckEntries(learner, { db: temp.db, now: NOW });
    return { learner, round, db: temp.db };
  }

  it("returns the round as open, with no answers, before the first POST", () => {
    const { round } = setup();
    expect(round.roundSize).toBe(WORD_CHECK_SIZE);
    expect(round.answered).toBe(0);
    expect(round.completed).toBe(false);
    expect(round.entries.every((entry) => entry.answer === null)).toBe(true);
  });

  it("reads the current round without serving one for a new learner", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    expect(getCurrentWordCheckEntries(learner, { db: temp.db, now: NOW })).toBeNull();
    expect(temp.db.prepare("SELECT COUNT(*) AS count FROM word_check_entries WHERE learner_id = ?").get(learner))
      .toEqual({ count: 0 });

    const round = pickWordCheckEntries(learner, { db: temp.db, now: NOW });
    recordWordCheckAnswers(learner, [{ id: round.entries[0].id, answer: "know_unused" }], { db: temp.db, now: NOW });
    const saved = getCurrentWordCheckEntries(learner, { db: temp.db, now: NOW });
    expect(saved?.entries.map((entry) => entry.id)).toEqual(round.entries.map((entry) => entry.id));
    expect(saved?.answered).toBe(1);
    expect(saved?.entries[0].answer).toBe("know_unused");
    expect(saved?.entries[1].answer).toBeNull();
  });

  it("marks a partial round with the answers given and keeps only open entries open", () => {
    const { learner, round, db } = setup();
    const answered = round.entries.slice(0, 10);
    recordWordCheckAnswers(
      learner,
      answered.map((entry, index): { id: string; answer: "use" | "new" } => ({
        id: entry.id,
        answer: index % 2 ? "use" : "new",
      })),
      { db, now: NOW },
    );

    const again = pickWordCheckEntries(learner, { db, now: new Date("2026-11-04T18:00:00.000Z") });
    expect(again.roundSize).toBe(WORD_CHECK_SIZE);
    expect(again.answered).toBe(10);
    expect(again.completed).toBe(false);
    // The same entries, in the same order, none re-opened.
    expect(again.entries.map((entry) => entry.id)).toEqual(round.entries.map((entry) => entry.id));
    for (const entry of again.entries.slice(0, 10)) {
      expect(entry.answer, entry.text).not.toBeNull();
    }
    // "use" answers stay recorded on the round instead of becoming word rows.
    const used = answered.filter((_, index) => index % 2 === 1);
    for (const entry of used) {
      expect(again.entries.find((candidate) => candidate.id === entry.id)?.answer).toBe("use");
      expect(levelOfWord(learner, db, entry.text)).toBeUndefined();
    }
  });

  it("marks the round completed after every entry is answered and re-serves it", () => {
    const { learner, round, db } = setup();
    recordWordCheckAnswers(
      learner,
      round.entries.map((entry, index) => ({
        id: entry.id,
        answer: (["use", "know_unused", "not_sure", "new"] as const)[index % 4],
      })),
      { db, now: NOW },
    );
    for (const sameDay of ["2026-11-04T10:00:00.000Z", "2026-11-04T23:59:00.000Z"]) {
      const again = pickWordCheckEntries(learner, { db, now: new Date(sameDay) });
      expect(again.completed).toBe(true);
      expect(again.answered).toBe(WORD_CHECK_SIZE);
      expect(again.entries.every((entry) => entry.answer !== null)).toBe(true);
    }
  });

  it("does not re-ask 'use' words the next day either", () => {
    const { learner, round, db } = setup();
    const used = round.entries.slice(0, 6);
    recordWordCheckAnswers(
      learner,
      used.map((entry) => ({ id: entry.id, answer: "use" as const })),
      { db, now: NOW },
    );
    const next = pickWordCheckEntries(learner, { db, now: new Date("2026-11-05T09:00:00.000Z") });
    expect(next.completed).toBe(false);
    const texts = new Set(next.entries.map((entry) => entry.text));
    for (const entry of used) expect(texts.has(entry.text), entry.text).toBe(false);
  });
});

describe("recordChosenLevel", () => {
  it("stores the choice on the learner and the first round follows it", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    expect(recordChosenLevel(learner, "C1", { db: temp.db })).toBe("C1");
    expect(temp.db.prepare("SELECT level FROM learners WHERE id = ?").get(learner)).toEqual({ level: "C1" });

    const round = pickWordCheckEntries(learner, { db: temp.db, now: NOW });
    expect(round.level).toBe("C1");
    expect(round.entries).toHaveLength(WORD_CHECK_SIZE);
    expect(new Set(round.entries.map((entry) => entry.level))).toEqual(new Set(["B2", "C1"]));
    expect(round.entries.filter((entry) => entry.level === "C1")).toHaveLength(18);
  });

  it("keeps a served round frozen while measured level overrides later self-reports", () => {
    temp = createTempDb();
    const newDb = temp.db;
    const learner = insertLearner(newDb);
    recordChosenLevel(learner, "A2", { db: temp.db });
    const first = pickWordCheckEntries(learner, { db: temp.db, now: NOW });
    expect(first.entries.filter((entry) => entry.level === "A2")).toHaveLength(16);

    // A second visit to the Level step mid-round keeps the ids the page holds.
    recordChosenLevel(learner, "C1", { db: temp.db });
    const still = pickWordCheckEntries(learner, { db: temp.db, now: NOW });
    expect(still.entries.map((entry) => entry.id)).toEqual(first.entries.map((entry) => entry.id));
    expect(still.level).toBe("C1");

    // Answers refine the estimate from their own evidence: the explicit C1 is
    // not the result once the learner has answered.
    const result = recordWordCheckAnswers(
      learner,
      first.entries.map((entry) => ({ id: entry.id, answer: "new" as const })),
      { db: temp.db, now: NOW },
    );
    expect(result.level).toBe("A2");
    expect(newDb.prepare("SELECT level FROM learners WHERE id = ?").get(learner)).toEqual({ level: "C1" });
    expect(measuredLearnerLevel(learner, newDb)).toBe("A2");
    expect(learnerLevel(learner, newDb)).toBe("A2");

    // Rechoosing a starting group persists it without changing the measured
    // level used for replenishment and later rounds.
    recordChosenLevel(learner, "B2", { db: newDb });
    expect(newDb.prepare("SELECT level FROM learners WHERE id = ?").get(learner)).toEqual({ level: "B2" });
    expect(learnerLevel(learner, newDb)).toBe("A2");

    const next = pickWordCheckEntries(learner, { db: newDb, now: new Date("2026-11-05T09:00:00.000Z") });
    expect(next.entries.filter((entry) => entry.level === "A2")).toHaveLength(16);
    expect(next.level).toBe("B2");
  });

  it("rejects a level outside the range and a learner that does not exist", () => {
    temp = createTempDb();
    const db = temp.db;
    const learner = insertLearner(db);
    expect(() => recordChosenLevel(learner, "C2" as never, { db })).toThrow();
    expect(() => recordChosenLevel("missing", "B2", { db })).toThrow();
    expect(db.prepare("SELECT level FROM learners WHERE id = ?").get(learner)).toEqual({ level: null });
  });
});

describe("recordWordCheckAnswers", () => {
  function setup() {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    const round = pickWordCheckEntries(learner, { db: temp.db, now: NOW });
    return { learner, round, db: temp.db };
  }

  it("maps answers to My words statuses and keeps 'use' words out of My words", () => {
    const { learner, round, db } = setup();
    const [used, edge, unsure, fresh] = round.entries;
    const result = recordWordCheckAnswers(
      learner,
      [
        { id: used.id, answer: "use" },
        { id: edge.id, answer: "know_unused" },
        { id: unsure.id, answer: "not_sure" },
        { id: fresh.id, answer: "new" },
      ],
      { db, now: NOW },
    );
    expect(result.counts).toEqual({ active: 1, ready: 1, learning: 2 });
    expect(result.answered).toBe(4);
    // "I use it" is known vocabulary: no My words row at all, only the round
    // row keeps the answer for the estimate and for later rounds.
    expect(levelOfWord(learner, db, used.text)).toBeUndefined();
    expect(
      db
        .prepare("SELECT level, word_check_answer FROM word_check_entries WHERE learner_id = ? AND id = ?")
        .get(learner, used.id),
    ).toEqual({ level: used.level, word_check_answer: "use" });
    expect(levelOfWord(learner, db, edge.text)).toMatchObject({ status: "ready", word_check_answer: "know_unused" });
    expect(levelOfWord(learner, db, unsure.text)).toMatchObject({ status: "learning", word_check_answer: "not_sure" });
    expect(levelOfWord(learner, db, fresh.text)).toMatchObject({ status: "learning", word_check_answer: "new" });
    const mappedCounts = wordEngineCounts(learner, { db, now: NOW });
    expect(mappedCounts).toMatchObject({ active: 0, ready: 1, learning: 2 });
    // Only the words that need work reach the session; the "use" word is not
    // ranked at all, and the edge word is what practice starts on.
    const session = pickSessionWords(learner, 8, { db, now: NOW });
    expect(session.map((word) => word.text)).not.toContain(used.text);
    expect(session.some((word) => word.text === edge.text)).toBe(true);
    const afterSessionSelection = wordEngineCounts(learner, { db, now: NOW });
    expect(afterSessionSelection).toMatchObject({ active: 0, ready: 1, learning: 7 });
    expect(afterSessionSelection.learning - mappedCounts.learning).toBe(5);
  });

  it("derives the measured level from durable answers and refines it on a later round", () => {
    const { learner, round, db } = setup();
    // "use" at B2 scores 3, "use" at B1 scores 2 and "use" at A2 scores 1; the
    // mean over the mixed round sits just above 2.0: B2.
    const result = recordWordCheckAnswers(
      learner,
      round.entries.map((entry) => ({ id: entry.id, answer: "use" as const })),
      { db, now: NOW },
    );
    expect(result.level).toBe("B2");
    expect(db.prepare("SELECT level FROM learners WHERE id = ?").get(learner)).toEqual({ level: null });
    expect(measuredLearnerLevel(learner, db)).toBe("B2");
    // The next round uses the measured level while preserving the self-report field.
    const nextDay = new Date("2026-11-05T09:00:00.000Z");
    expect(pickWordCheckEntries(learner, { db, now: nextDay }).level).toBeNull();
    // A second round refines the estimate: "not sure" on every word of the
    // next round pulls the level down, and the profile follows.
    const next = pickWordCheckEntries(learner, { db, now: nextDay });
    const refined = recordWordCheckAnswers(
      learner,
      next.entries.map((entry) => ({ id: entry.id, answer: "not_sure" as const })),
      { db, now: nextDay },
    );
    expect(refined.level).toBe("B1");
    expect(db.prepare("SELECT level FROM learners WHERE id = ?").get(learner)).toEqual({ level: null });
    expect(measuredLearnerLevel(learner, db)).toBe("B1");
    const other = insertLearner(db, "pilot", "Other");
    expect(pickWordCheckEntries(other, { db, now: NOW }).level).toBeNull();
    expect(measuredLearnerLevel(other, db)).toBeNull();
    expect(learnerLevel(other, db)).toBe("B1");
  });

  it("does not charge Word check answers against daily introduction slots", () => {
    const { learner, round, db } = setup();
    recordWordCheckAnswers(
      learner,
      round.entries.map((entry) => ({ id: entry.id, answer: "new" as const })),
      { db, now: NOW },
    );
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND introduced_on IS NOT NULL").get(learner),
    ).toEqual({ n: 0 });

    const session = pickSessionWords(learner, 8, { db, now: NOW });
    const candidates = new Set(
      (db.prepare("SELECT expression_id FROM word_progress WHERE learner_id = ? AND word_check_answer = 'new'").all(learner) as { expression_id: string }[])
        .map((row) => row.expression_id),
    );
    const selectedNew = session.filter((word) => candidates.has(word.expressionId));
    expect(selectedNew).toHaveLength(3);
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND word_check_answer = 'new' AND introduced_on = ?")
        .get(learner, NOW.toISOString().slice(0, 10)),
    ).toEqual({ n: 3 });
  });

  it("is idempotent: the same POST twice gives the same answer and no duplicates", () => {
    const { learner, round, db } = setup();
    const answers = round.entries.slice(0, 12).map((entry, index) => ({
      id: entry.id,
      answer: (["use", "know_unused", "not_sure", "new"] as const)[index % 4],
    }));
    const first = recordWordCheckAnswers(learner, answers, { db, now: NOW });
    const rowsAfterFirst = db
      .prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ?")
      .get(learner);
    const introduced = db
      .prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND introduced_on IS NOT NULL")
      .get(learner);
    const second = recordWordCheckAnswers(learner, answers, {
      db,
      now: new Date("2026-11-04T09:30:00.000Z"),
    });
    expect(second).toEqual(first);
    expect(db.prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ?").get(learner)).toEqual(
      rowsAfterFirst,
    );
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND introduced_on IS NOT NULL").get(learner),
    ).toEqual(introduced);
  });

  it("lets a Back correction from 'use' create the practice word", () => {
    const { learner, round, db } = setup();
    const [target] = round.entries;
    recordWordCheckAnswers(learner, [{ id: target.id, answer: "use" }], { db, now: NOW });
    expect(levelOfWord(learner, db, target.text)).toBeUndefined();
    // Revisiting the card and correcting to "know but don't use" creates the
    // untouched intake row, so the map and the first practice agree.
    recordWordCheckAnswers(learner, [{ id: target.id, answer: "know_unused" }], { db, now: NOW });
    expect(levelOfWord(learner, db, target.text)).toMatchObject({ status: "ready", word_check_answer: "know_unused" });
    expect(
      db.prepare("SELECT word_check_answer FROM word_check_entries WHERE learner_id = ? AND id = ?").get(learner, target.id),
    ).toEqual({ word_check_answer: "know_unused" });
  });

  it("lets a Back correction to 'use' remove only the untouched intake row", () => {
    const { learner, round, db } = setup();
    const [fresh, practiced] = round.entries;
    recordWordCheckAnswers(
      learner,
      [
        { id: fresh.id, answer: "know_unused" },
        { id: practiced.id, answer: "new" },
      ],
      { db, now: NOW },
    );
    expect(levelOfWord(learner, db, fresh.text)).toMatchObject({ status: "ready" });
    // Once the word has practice history it is established: a correction to
    // "use" updates the round row and the estimate but keeps the word row.
    db.prepare("UPDATE word_progress SET answers = 1, last_practiced_at = ? WHERE learner_id = ? AND normalized = ?").run(
      NOW.toISOString(),
      learner,
      practiced.text.toLowerCase(),
    );
    recordWordCheckAnswers(
      learner,
      [
        { id: fresh.id, answer: "use" },
        { id: practiced.id, answer: "use" },
      ],
      { db, now: NOW },
    );
    expect(levelOfWord(learner, db, fresh.text)).toBeUndefined();
    expect(levelOfWord(learner, db, practiced.text)).toMatchObject({ status: "learning", word_check_answer: "new" });
  });

  it("keeps the word row when a saved expression shares its text", () => {
    const { learner, round, db } = setup();
    const [target] = round.entries;
    recordWordCheckAnswers(learner, [{ id: target.id, answer: "know_unused" }], { db, now: NOW });
    expect(levelOfWord(learner, db, target.text)).toMatchObject({ status: "ready" });
    // The learner separately saved the same word: the correction to "use"
    // updates the round row and the estimate but must not delete the
    // saved-linked canonical identity.
    db.prepare(
      "INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at) VALUES (?, ?, ?, 'hash', 1, 'test', 'test', 'ok', ?)",
    ).run(`check-${target.id}`, learner, `req-${target.id}`, NOW.toISOString());
    db.prepare(
      "INSERT INTO suggestions (id, check_run_id, learner_id, start, end, original, replacement, category, reason, meaning) VALUES (?, ?, ?, 0, 1, 'x', ?, 'expression', 'test', ?)",
    ).run(`sug-${target.id}`, `check-${target.id}`, learner, target.text, "a saved meaning");
    db.prepare(
      "INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, created_at) VALUES (?, ?, ?, ?, ?, 'known_unused', ?)",
    ).run(`expr-${target.id}`, learner, `sug-${target.id}`, target.text, "a saved meaning", NOW.toISOString());
    recordWordCheckAnswers(learner, [{ id: target.id, answer: "use" }], { db, now: NOW });
    expect(levelOfWord(learner, db, target.text)).toMatchObject({ status: "ready", word_check_answer: "know_unused" });
    expect(
      db.prepare("SELECT word_check_answer FROM word_check_entries WHERE learner_id = ? AND id = ?").get(learner, target.id),
    ).toEqual({ word_check_answer: "use" });
  });

  it("accepts a single answer and rejects ids this learner was not served", () => {
    const { learner, round, db } = setup();
    expect(recordWordCheckAnswers(learner, [{ id: round.entries[0].id, answer: "new" }], { db, now: NOW }).answered).toBe(1);

    const other = insertLearner(db, "pilot", "Other");
    const otherRound = pickWordCheckEntries(other, { db, now: NOW });
    expect(() =>
      recordWordCheckAnswers(learner, [{ id: otherRound.entries[0].id, answer: "use" }], { db, now: NOW }),
    ).toThrow();
    expect(db.prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ?").get(other)).toEqual({ n: 0 });
    // A bad id rejects the whole request: the good id in the same body is not
    // written.
    expect(() =>
      recordWordCheckAnswers(
        learner,
        [
          { id: round.entries[1].id, answer: "use" },
          { id: "invented", answer: "new" },
        ],
        { db, now: NOW },
      ),
    ).toThrow();
    expect(levelOfWord(learner, db, round.entries[1].text)).toBeUndefined();
    // The same id twice is rejected rather than letting one answer overwrite.
    expect(() =>
      recordWordCheckAnswers(
        learner,
        [
          { id: round.entries[2].id, answer: "use" },
          { id: round.entries[2].id, answer: "new" },
        ],
        { db, now: NOW },
      ),
    ).toThrow();
  });
});

describe("estimateLevel", () => {
  it("records each answer as one line from the word's level", () => {
    expect(estimateLevel([])).toBe("B1");
    // "use" at B2 is C1 evidence, clamped at the top.
    expect(estimateLevel([{ level: "B2", answer: "use" }])).toBe("C1");
    expect(estimateLevel([{ level: "C1", answer: "use" }])).toBe("C1");
    expect(estimateLevel([{ level: "B1", answer: "know_unused" }])).toBe("B1");
    expect(estimateLevel([{ level: "B1", answer: "not_sure" }])).toBe("A2");
    // "new" at C1 is B1 evidence: one level below is still known ground.
    expect(estimateLevel([{ level: "C1", answer: "new" }])).toBe("B1");
    expect(estimateLevel([{ level: "B1", answer: "new" }])).toBe("A2");
  });

  it("clamps to the range and averages a mixed round", () => {
    const all = (level: "A2" | "B1" | "B2" | "C1", answer: "use" | "new") =>
      Array.from({ length: 8 }, () => ({ level, answer }));
    expect(estimateLevel(all("A2", "new"))).toBe("A2");
    expect(estimateLevel(all("C1", "use"))).toBe("C1");
    expect(estimateLevel(all("B2", "use"))).toBe("C1");
    // Eight "use" at C1 (4 each) and sixteen "new" at A2 (-2 each) average to
    // 0: A2. Sixteen "use" at C1 and eight "new" at A2 average to 2: B2.
    expect(estimateLevel([...all("C1", "use"), ...all("A2", "new"), ...all("A2", "new")])).toBe("A2");
    expect(estimateLevel([...all("C1", "use"), ...all("C1", "use"), ...all("A2", "new")])).toBe("B2");
    // A learner who uses the B1 words but does not use the A2 ones averages to
    // 0.5, which rounds down to A2: the estimate never flatters.
    expect(estimateLevel([...all("A2", "new"), ...all("B1", "use")])).toBe("A2");
    expect(estimateLevel([...all("A2", "use"), ...all("B1", "new")])).toBe("A2");
  });

  it("separates a stronger learner from a weaker one on the same words", () => {
    const words = [
      ...Array.from({ length: 8 }, () => ({ level: "A2" as const })),
      ...Array.from({ length: 8 }, () => ({ level: "B1" as const })),
      ...Array.from({ length: 8 }, () => ({ level: "B2" as const })),
    ];
    const stronger = estimateLevel(words.map((word, index) => ({ ...word, answer: index < 16 ? "use" as const : "know_unused" as const })));
    const weaker = estimateLevel(words.map((word) => ({ ...word, answer: "new" as const })));
    expect(["A2", "B1", "B2", "C1"]).toContain(stronger);
    expect(stronger).not.toBe(weaker);
    expect(weaker).toBe("A2");
  });
});

describe("roundLevels", () => {
  it("locks the exact 24-entry mix for every level", () => {
    for (const level of ["A2", "B1", "B2", "C1"] as const) {
      expect(roundLevels(level).reduce((sum, item) => sum + item.share, 0), level).toBe(24);
    }
    expect(roundLevels("B1")).toEqual([
      { level: "A2", share: 4 },
      { level: "B1", share: 12 },
      { level: "B2", share: 8 },
    ]);
    expect(roundLevels("A2")).toEqual([
      { level: "A2", share: 16 },
      { level: "B1", share: 8 },
    ]);
    expect(roundLevels("B2")).toEqual([
      { level: "B1", share: 6 },
      { level: "B2", share: 8 },
      { level: "C1", share: 10 },
    ]);
    expect(roundLevels("C1")).toEqual([
      { level: "B2", share: 6 },
      { level: "C1", share: 18 },
    ]);
  });

  it("gives the two top choices no A2 and at most a quarter below the level", () => {
    for (const level of ["B2", "C1"] as const) {
      const mix = roundLevels(level);
      expect(mix.some((item) => item.level === "A2"), level).toBe(false);
      const below = mix.filter((item) => ["A2", "B1", "B2", "C1"].indexOf(item.level) < ["A2", "B1", "B2", "C1"].indexOf(level));
      expect(below.reduce((sum, item) => sum + item.share, 0), level).toBeLessThanOrEqual(6);
    }
  });
});

describe("word check order and mix", () => {
  function pickFor(choice: "elementary" | "intermediate" | "advanced" | "proficient", learnerId: string | null = null) {
    temp ??= createTempDb();
    const learner = learnerId ?? insertLearner(temp.db, "pilot", `Newcomer ${choice}`);
    recordChosenLevel(learner, choice, { db: temp.db });
    return pickWordCheckEntries(learner, { db: temp.db, now: NOW });
  }

  it("does not walk the level alphabetically: Intermediate and Advanced mix topics and kinds", () => {
    const byText = starterSet().byText;
    for (const choice of ["intermediate", "advanced"] as const) {
      for (let index = 0; index < 10; index += 1) {
        const round = pickFor(choice);
        const texts = round.entries.map((entry) => entry.text);
        expect(texts, choice).not.toEqual([...texts].sort());
        const entries = texts.map((text) => byText.get(text.toLowerCase())!);
        expect(new Set(entries.map((entry) => entry.tags[0])).size, choice).toBeGreaterThanOrEqual(5);
        expect(entries.some((entry) => entry.text.includes(" ")), choice).toBe(true);
        expect(entries.some((entry) => !entry.text.includes(" ")), choice).toBe(true);
        expect(new Set(texts.map((text) => text[0])).size, choice).toBeGreaterThanOrEqual(8);
      }
    }
  });

  it("serves two different learners different rounds with the same level choice", () => {
    const first = pickFor("intermediate", null);
    const second = pickFor("intermediate", null);
    const firstTexts = new Set(first.entries.map((entry) => entry.text));
    const shared = second.entries.filter((entry) => firstTexts.has(entry.text)).length;
    expect(shared).toBeLessThan(WORD_CHECK_SIZE);
    expect(second.entries.map((entry) => entry.text)).not.toEqual(first.entries.map((entry) => entry.text));
  });

  it("gives the Advanced and Proficient choices no A2 entry and at most six below", () => {
    for (const choice of ["advanced", "proficient"] as const) {
      const round = pickFor(choice);
      expect(round.entries, choice).toHaveLength(WORD_CHECK_SIZE);
      expect(round.entries.some((entry) => entry.level === "A2"), choice).toBe(false);
      // Advanced is B2 (below: B1); Proficient is C1 (below: B2).
      const belowLevel = choice === "advanced" ? "B1" : "B2";
      expect(round.entries.filter((entry) => entry.level === belowLevel).length, choice).toBeLessThanOrEqual(6);
    }
  });

  it("serves ten C1 entries for Advanced and keeps Proficient on its C1 mix", () => {
    const countsByLevel = (choice: "advanced" | "proficient") => {
      const round = pickFor(choice);
      expect(round.entries).toHaveLength(WORD_CHECK_SIZE);
      return round.entries.reduce<Record<string, number>>((counts, entry) => {
        counts[entry.level] = (counts[entry.level] ?? 0) + 1;
        return counts;
      }, {});
    };

    expect(countsByLevel("advanced")).toEqual({ B1: 6, B2: 8, C1: 10 });
    expect(countsByLevel("proficient")).toEqual({ B2: 6, C1: 18 });
  });

  it("keeps the quarter for a short round when the levels at and above run out", () => {
    for (const [choice, level, below] of [["advanced", ["B2", "C1"], "B1"], ["proficient", ["C1"], "B2"]] as const) {
      temp ??= createTempDb();
      const learner = insertLearner(temp.db, "pilot", `Exhausted ${choice}`);
      recordChosenLevel(learner, choice, { db: temp.db });
      let n = 0;
      for (const entry of starterSet().entries.filter((e) => (level as readonly string[]).includes(e.level))) {
        n += 1;
        temp.db
          .prepare(
            "INSERT INTO word_progress (expression_id, learner_id, text, normalized, source, status, band, created_at, updated_at) VALUES (?, ?, ?, ?, 'saved', 'ready', 'uncommon', ?, ?)",
          )
          .run(`x${choice}${n}`, learner, entry.text, entry.text.toLowerCase(), NOW.toISOString(), NOW.toISOString());
      }
      const round = pickWordCheckEntries(learner, { db: temp.db, now: NOW });
      const lower = round.entries.filter((entry) => entry.level === below).length;
      expect(lower * 4, choice).toBeLessThanOrEqual(round.entries.length);
    }
  });

  it("interleaves the levels in the served order", () => {
    const round = pickFor("intermediate");
    const levels = round.entries.slice(0, 6).map((entry) => entry.level);
    expect(new Set(levels).size).toBeGreaterThan(1);
  });
});

