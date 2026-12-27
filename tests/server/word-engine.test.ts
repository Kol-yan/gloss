import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { defaultMigrationsDir, migrate } from "@/server/db";
import { pickWordCheckEntries, recordChosenLevel, recordWordCheckAnswers } from "@/server/learning/onboarding/word-check";
import { starterSet } from "@/server/learning/starter";
import { estimateBand } from "@/server/learning/priority/intake";
import {
  normalizeWord,
  pickSessionWords,
  recordPracticeResult,
  recordUnscoredPracticeAttempt,
  recordRealUse,
  recordWordCheckAnswer,
  seedStarterWords,
  wordEngineCounts,
} from "@/server/learning/priority";
import { recordPracticeReaction } from "@/server/learning/priority/engine";
import { recordDictationWordUses, recordSpeechEvidence, recordWriting } from "@/server/learning/service";
import { recordOwnUse } from "@/server/learning/today";
import { finishPracticeSession, preparePracticeSession } from "@/server/practice/sessions";
import type { Learner } from "@/server/auth/sessions";
import { createTempDb, insertLearner, type TempDb } from "./helpers/db";

let temp: TempDb | undefined;
afterEach(() => {
  temp?.cleanup();
  temp = undefined;
});

const NOW = new Date("2026-11-04T09:00:00.000Z");

function learnerRow(id: string): Learner {
  return { id, displayName: "Learner", quotaProfile: "pilot" };
}

// A saved expression the engine can work with, created the way the editor
// does: a suggestion plus an expression row.
function addExpression(
  db: DatabaseSync,
  learnerId: string,
  id: string,
  text: string,
  familiarity = "new",
  createdAt = "2026-11-01T00:00:00.000Z",
  nextPracticeAt: string | null = null,
) {
  db.prepare(
    `INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
     VALUES (?, ?, ?, 'h', 1, 'openrouter', 'model', 'ok', '2026-11-01')`,
  ).run(`run-${id}`, learnerId, `request-${id}`);
  db.prepare(
    `INSERT INTO suggestions (id, check_run_id, learner_id, start, end, original, replacement, category, reason, meaning, meaning_change, status)
     VALUES (?, ?, ?, 0, 1, 'x', ?, 'expression', 'A fit.', 'A meaning.', 0, 'accepted')`,
  ).run(`sug-${id}`, `run-${id}`, learnerId, text);
  db.prepare(
    `INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, next_practice_at, created_at)
     VALUES (?, ?, ?, ?, 'A meaning.', ?, ?, ?)`,
  ).run(id, learnerId, `sug-${id}`, text, familiarity, nextPracticeAt, createdAt);
}

function addSession(
  db: DatabaseSync,
  learnerId: string,
  id: string,
  createdAt: string,
  status: "preparing" | "ready" | "failed" | "finished" | "empty",
  expressionId?: string,
  itemStatus: "pending" | "generating" | "ready" | "issued" | "answered" | "failed" = "answered",
  answerCorrect: number | null = null,
) {
  const total = expressionId ? 1 : 0;
  db.prepare(`INSERT INTO practice_sessions
    (id, learner_id, request_id, status, requested_size, total, created_at, finished_at)
    VALUES (?, ?, ?, ?, 1, ?, ?, ?)`)
    .run(id, learnerId, `request-${id}`, status, total, createdAt, status === "finished" ? createdAt : null);
  if (!expressionId) return;
  const word = db.prepare("SELECT text, status, band, rung FROM word_progress WHERE learner_id = ? AND expression_id = ?")
    .get(learnerId, expressionId) as { text: string; status: string; band: string; rung: number };
  const slot = word.status === "ready" ? "activate" : word.status === "active" ? "keep" : "learn";
  db.prepare(`INSERT INTO practice_session_items
    (id, learner_id, session_id, ordinal, expression_id, word_text, meaning, slot, word_status,
     start_rung, frequency, why, status, answer_correct)
    VALUES (?, ?, ?, 0, ?, ?, 'A meaning.', ?, ?, ?, ?, 'A reason.', ?, ?)`)
    .run(`item-${id}`, learnerId, id, expressionId, word.text, slot, word.status, word.rung, word.band, itemStatus, answerCorrect);
}

function setLevel(db: DatabaseSync, learnerId: string, level: "A2" | "B1" | "B2" | "C1") {
  db.prepare("UPDATE learners SET level = ? WHERE id = ?").run(level, learnerId);
}

describe("word engine migrations", () => {
  it("preserves existing word-use rows and allows spoken evidence", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "glossy-word-spoken-migration-"));
    const before = path.join(dir, "before");
    mkdirSync(before);
    const source = defaultMigrationsDir();
    for (const file of readdirSync(source).filter((name) => /^00(?:0[1-9]|1[0-9]|2[0-5])_.*\.sql$/.test(name))) {
      copyFileSync(path.join(source, file), path.join(before, file));
    }
    const db = new DatabaseSync(path.join(dir, "existing.db"));
    db.exec("PRAGMA foreign_keys = ON");
    try {
      migrate(db, before);
      const learnerId = insertLearner(db, "pilot", "Existing");
      addExpression(db, learnerId, "expression", "bottleneck");
      const learner = learnerRow(learnerId);
      const wordId = "expression";
      db.prepare(`INSERT INTO word_progress
        (expression_id, learner_id, text, normalized, source, status, band, rung, created_at, updated_at)
        VALUES (?, ?, 'bottleneck', 'bottleneck', 'saved', 'learning', 'uncommon', 1, '2026-11-01', '2026-11-01')`)
        .run(wordId, learnerId);
      // Write the row the way the pre-0026 runtime did: no journal columns and
      // no program kind yet. The later migration must keep it intact.
      db.prepare(`INSERT INTO word_use_events (id, learner_id, word_id, kind, document_id, created_at)
        VALUES (?, ?, ?, 'independent_writing', ?, ?)`)
        .run(crypto.randomUUID(), learnerId, wordId, crypto.randomUUID(), "2026-11-01T09:00:00.000Z");

      expect(migrate(db, source)).toEqual([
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
      expect(db.prepare("SELECT kind FROM word_use_events WHERE learner_id = ?").all(learnerId)).toEqual([
        { kind: "independent_writing" },
      ]);
      recordOwnUse(learner, { documentId: crypto.randomUUID(), wordIds: [wordId] }, {
        db,
        now: new Date("2026-11-01T09:00:00.000Z"),
      });
      expect(db.prepare("SELECT kind FROM word_use_events WHERE learner_id = ?").all(learnerId)).toEqual([
        { kind: "independent_writing" },
        { kind: "independent_writing" },
      ]);
      expect(recordDictationWordUses(learner, {
        rawText: "We found the bottleneck in our plan.",
        finalText: "We found the bottleneck in our plan.",
        documentId: "speech:migration",
      }, { db, now: new Date("2026-11-10T09:00:00.000Z") })).toEqual([
        { word: "bottleneck", useCount: 2 },
      ]);
      expect(db.prepare("SELECT kind FROM word_use_events WHERE learner_id = ? ORDER BY kind").all(learnerId)).toEqual([
        { kind: "independent_speaking" },
        { kind: "independent_writing" },
        { kind: "independent_writing" },
      ]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds the word tables to a fresh database", () => {
    temp = createTempDb();
    const tables = temp.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'word_%' ORDER BY name")
      .all()
      .map((row) => String(row.name));
    expect(tables).toEqual(["word_check_entries", "word_move_undo", "word_practice_events", "word_progress", "word_use_events"]);
    const columns = temp.db
      .prepare("PRAGMA table_info(word_progress)")
      .all()
      .map((row) => String(row.name));
    for (const column of [
      "status", "rung", "productive_answers", "real_use_count",
      "real_use_documents", "real_use_days", "real_use_last_at", "word_check_answer",
      "consecutive_errors", "band",
    ]) {
      expect(columns).toContain(column);
    }
    expect(temp.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("applies on a copy of the current schema and keeps existing data", () => {    const dir = mkdtempSync(path.join(tmpdir(), "glossy-word-upgrade-"));
    const oldMigrations = path.join(dir, "m");
    mkdirSync(oldMigrations);
    const source = defaultMigrationsDir();
    for (const file of readdirSync(source).filter((name) => /^000[1-9]_.*\.sql$/.test(name))) {
      copyFileSync(path.join(source, file), path.join(oldMigrations, file));
    }
    const db = new DatabaseSync(path.join(dir, "existing.db"));
    db.exec("PRAGMA foreign_keys = ON");
    try {
      migrate(db, oldMigrations);
      insertLearner(db, "pilot", "Existing");
      const learner = String(db.prepare("SELECT id FROM learners").get()?.id);
      db.exec(`INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
        VALUES ('run', '${learner}', 'request', 'h', 1, 'openrouter', 'model', 'ok', '2026-11-01')`);
      db.exec(`INSERT INTO suggestions (id, check_run_id, learner_id, start, end, original, replacement, category, reason, meaning, meaning_change, status)
        VALUES ('sug', 'run', '${learner}', 0, 1, 'x', 'bottleneck', 'expression', 'A fit.', 'A delay.', 0, 'accepted')`);
      db.exec(`INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, created_at)
        VALUES ('expression', '${learner}', 'sug', 'bottleneck', 'A delay.', 'new', '2026-11-01')`);
      const before = db.prepare("SELECT * FROM expressions WHERE id = 'expression'").get();

      expect(migrate(db, source)).toEqual([
        "0010_word_engine.sql",
        "0011_word_real_use.sql",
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
      expect(db.prepare("SELECT * FROM expressions WHERE id = 'expression'").get()).toMatchObject(before as object);
      expect(db.prepare("SELECT source_sentence FROM expressions WHERE id = 'expression'").get())
        .toEqual({ source_sentence: null });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

      // The saved expression is picked up on the next session.
      const picked = pickSessionWords(learner, 8, { db, now: NOW });
      expect(picked.map((word) => word.text)).toContain("bottleneck");

      // Deleting the learner removes the engine rows with it.
      db.exec(`DELETE FROM learners WHERE id = '${learner}'`);
      expect(db.prepare("SELECT COUNT(*) AS n FROM word_progress").get()).toEqual({ n: 0 });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts independent writing recorded before the engine tables existed", () => {
    // Upgrading a real database applies 0010 and 0011 to a schema in which the
    // learner already wrote the word. The old evidence rows must reach the
    // engine without a new document being written.
    const dir = mkdtempSync(path.join(tmpdir(), "glossy-word-old-writing-"));
    const oldMigrations = path.join(dir, "m");
    mkdirSync(oldMigrations);
    const source = defaultMigrationsDir();
    for (const file of readdirSync(source).filter((name) => /^000[1-9]_.*\.sql$/.test(name))) {
      copyFileSync(path.join(source, file), path.join(oldMigrations, file));
    }
    // A copy of the real 0010: the table as it shipped in this branch.
    copyFileSync(path.join(source, "0010_word_engine.sql"), path.join(oldMigrations, "0010_word_engine.sql"));
    const db = new DatabaseSync(path.join(dir, "existing.db"));
    db.exec("PRAGMA foreign_keys = ON");
    try {
      migrate(db, oldMigrations);
      insertLearner(db, "pilot", "Existing");
      const learner = String(db.prepare("SELECT id FROM learners").get()?.id);
      const iso = NOW.toISOString();
      db.exec(`INSERT INTO learners (id, display_name, quota_profile, created_at) VALUES ('old', 'Old', 'pilot', '${iso}')`);
      db.exec(`INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
        VALUES ('run', 'old', 'request', 'h', 1, 'openrouter', 'model', 'ok', '${iso}')`);
      db.exec(`INSERT INTO suggestions (id, check_run_id, learner_id, start, end, original, replacement, category, reason, meaning, meaning_change, status)
        VALUES ('sug', 'run', 'old', 0, 1, 'x', 'bottleneck', 'expression', 'A fit.', 'A delay.', 0, 'accepted')`);
      db.exec(`INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, created_at)
        VALUES ('expression', 'old', 'sug', 'bottleneck', 'A delay.', 'new', '${iso}')`);
      for (const [index, [documentId, createdAt]] of [
        ["before-one", "2026-11-01T09:00:00.000Z"],
        ["before-two", NOW.toISOString()],
      ].entries()) {
        db.exec(`INSERT INTO evidence_events (id, learner_id, expression_id, kind, document_id, created_at)
          VALUES ('e${index}', 'old', 'expression', 'independent_writing', '${documentId}', '${createdAt}')`);
      }

      expect(migrate(db, source)).toEqual([
        "0011_word_real_use.sql",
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
      const picked = pickSessionWords("old", 8, { db, now: NOW });
      expect(picked.some((word) => word.expressionId === "expression")).toBe(false);
      expect(
        db.prepare("SELECT status, real_use_count, real_use_days, next_at FROM word_progress WHERE expression_id = 'expression'").get(),
      ).toEqual({
        status: "active",
        real_use_count: 2,
        real_use_days: 2,
        next_at: "2026-11-18T09:00:00.000Z",
      });
      expect(learner).toBeTruthy();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves existing evidence through the speech migration", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "glossy-speech-migration-"));
    const oldMigrations = path.join(dir, "m");
    mkdirSync(oldMigrations);
    const source = defaultMigrationsDir();
    for (const file of readdirSync(source).filter((name) => /^00(?:0[1-9]|1[0-9])_.*\.sql$/.test(name))) {
      copyFileSync(path.join(source, file), path.join(oldMigrations, file));
    }
    const db = new DatabaseSync(path.join(dir, "existing.db"));
    db.exec("PRAGMA foreign_keys = ON");
    try {
      migrate(db, oldMigrations);
      const learner = insertLearner(db);
      const iso = NOW.toISOString();
      db.prepare(
        `INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
         VALUES ('run', ?, 'request', 'h', 1, 'openrouter', 'model', 'ok', ?)`,
      ).run(learner, iso);
      db.prepare(
        `INSERT INTO suggestions (id, check_run_id, learner_id, start, end, original, replacement, category, reason, meaning, meaning_change, status)
         VALUES ('sug', 'run', ?, 0, 1, 'x', 'bottleneck', 'expression', 'A fit.', 'A delay.', 0, 'accepted')`,
      ).run(learner);
      db.prepare(
        `INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, created_at)
         VALUES ('expression', ?, 'sug', 'bottleneck', 'A delay.', 'new', ?)`,
      ).run(learner, iso);
      const insert = db.prepare(
        `INSERT INTO evidence_events
           (id, learner_id, expression_id, attempt_id, kind, verdict, cue, hint_used, transcript_edited, created_at, document_id)
         VALUES (?, ?, 'expression', NULL, ?, ?, NULL, 0, 0, ?, ?)`,
      );
      insert.run("writing", learner, "independent_writing", null, iso, "writing-doc");
      insert.run("assisted", learner, "assisted_use", null, iso, null);
      insert.run("written", learner, "written_attempt", "used_well", iso, null);

      expect(migrate(db, source)).toContain("0020_speech_evidence.sql");
      expect(
        db.prepare("SELECT id, kind, document_id FROM evidence_events WHERE learner_id = ? ORDER BY id").all(learner),
      ).toEqual([
        { id: "assisted", kind: "assisted_use", document_id: null },
        { id: "writing", kind: "independent_writing", document_id: "writing-doc" },
        { id: "written", kind: "written_attempt", document_id: null },
      ]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      const indexes = db.prepare("PRAGMA index_list('evidence_events')").all() as { name: string }[];
      expect(indexes.map((index) => index.name)).toEqual(expect.arrayContaining([
        "independent_writing_document_idx",
        "independent_speaking_document_idx",
      ]));

      const speak = db.prepare(
        `INSERT OR IGNORE INTO evidence_events
           (id, learner_id, expression_id, kind, created_at, document_id)
         VALUES (?, ?, 'expression', 'independent_speaking', ?, ?)`,
      );
      expect(Number(speak.run("speaking", learner, iso, "speech:one").changes)).toBe(1);
      expect(Number(speak.run("speaking-replay", learner, iso, "speech:one").changes)).toBe(0);
      expect(() => db.prepare(
        `INSERT INTO evidence_events (id, learner_id, expression_id, kind, verdict, created_at, document_id)
         VALUES ('bad-verdict', ?, 'expression', 'independent_speaking', 'used_well', ?, 'speech:two')`,
      ).run(learner, iso)).toThrow();
      expect(() => db.prepare(
        `INSERT INTO evidence_events (id, learner_id, expression_id, kind, created_at)
         VALUES ('no-document', ?, 'expression', 'independent_speaking', ?)`,
      ).run(learner, iso)).toThrow();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pickSessionWords", () => {
  it("returns the track B shape and hides active words that are not due", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    setLevel(temp.db, learner, "A2");
    seedStarterWords(learner, "A2", { db: temp.db, now: NOW });
    const picked = pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    expect(picked.length).toBeGreaterThan(0);
    for (const word of picked) {
      expect(Object.keys(word).sort()).toEqual([
        "expressionId", "frequency", "reason", "slot", "startRung", "status", "text",
      ]);
      expect(["activate", "learn", "keep"]).toContain(word.slot);
      expect(["learning", "ready", "active", "hidden"]).toContain(word.status);
      expect(word.startRung).toBeGreaterThanOrEqual(1);
      expect(word.startRung).toBeLessThanOrEqual(6);
      expect(word.reason.length).toBeLessThanOrEqual(250);
      expect(word.reason).not.toMatch(/\d/);
    }
  });

  it("starts an Advanced guest with available B2 starter words after a full Word check", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    recordChosenLevel(learner, "B2", { db: temp.db, now: NOW });
    const round = pickWordCheckEntries(learner, { db: temp.db, now: NOW });
    recordWordCheckAnswers(
      learner,
      round.entries.map(({ id }) => ({ id, answer: "know_unused" as const })),
      { db: temp.db, now: NOW },
    );

    const firstSession = pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    const starterRows = temp.db.prepare(
      "SELECT text, level FROM word_progress WHERE learner_id = ? AND source = 'starter' ORDER BY created_at, rowid",
    ).all(learner) as { text: string; level: string | null }[];

    expect(firstSession.length).toBeGreaterThan(0);
    expect(starterRows.length).toBeGreaterThan(0);
    expect(starterRows.every(({ level }) => level === "B2")).toBe(true);
  });

  it("learns three brand-new words and no more, then works on started ones", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    setLevel(temp.db, learner, "A2");
    seedStarterWords(learner, "A2", { db: temp.db, now: NOW });
    const first = pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    const newWords = first.filter((word) => word.slot === "learn");
    expect(newWords).toHaveLength(3);

    for (const word of newWords) {
      recordPracticeResult(
        { learnerId: learner, expressionId: word.expressionId, rung: 1, productive: false, correct: true, usedHint: false },
        { db: temp.db, now: NOW },
      );
    }

    const later = pickSessionWords(learner, 8, { db: temp.db, now: new Date("2026-11-04T10:00:00Z") });
    const untouched = new Set(
      temp.db
        .prepare(
          "SELECT expression_id FROM word_progress WHERE learner_id = ? AND answers = 0 AND status = 'learning'",
        )
        .all(learner!)
        .map((row) => String(row.expression_id)),
    );
    // No session ever starts a word that has never been answered after the
    // day's three places: the next 8 words are all work the learner has begun.
    expect(later.every((word) => !untouched.has(word.expressionId))).toBe(true);
  });

  it("starts three brand-new words on an all-new first day", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    const picked = pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    expect(picked.filter((word) => word.slot === "learn")).toHaveLength(3);
    expect(temp.db.prepare(
      "SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND source = 'starter' AND introduced_on = ?",
    ).get(learner, NOW.toISOString().slice(0, 10))).toEqual({ n: 3 });
  });

  it("keeps each learner's starter identities separate", () => {
    temp = createTempDb();
    const first = insertLearner(temp.db, "pilot", "First");
    const second = insertLearner(temp.db, "pilot", "Second");
    const firstPicked = pickSessionWords(first, 8, { db: temp.db, now: NOW });
    const secondPicked = pickSessionWords(second, 8, { db: temp.db, now: NOW });
    expect(firstPicked.length).toBeGreaterThan(0);
    expect(secondPicked.length).toBeGreaterThan(0);
    expect(new Set(firstPicked.map((word) => word.expressionId))).not.toEqual(
      new Set(secondPicked.map((word) => word.expressionId)),
    );
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ?").get(first)?.n)
      .toBeGreaterThan(0);
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ?").get(second)?.n)
      .toBeGreaterThan(0);
  });

  it("replenishes at most five starters per learner per day and respects the learning target", () => {
    temp = createTempDb();
    const first = insertLearner(temp.db, "pilot", "First");
    const second = insertLearner(temp.db, "pilot", "Second");
    pickSessionWords(first, 1, { db: temp.db, now: NOW });
    pickSessionWords(first, 1, { db: temp.db, now: NOW });
    pickSessionWords(second, 1, { db: temp.db, now: NOW });
    expect(temp.db.prepare(
      "SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND source = 'starter' AND created_at LIKE '2026-11-04%'",
    ).get(first)).toEqual({ n: 5 });
    expect(temp.db.prepare(
      "SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND source = 'starter' AND created_at LIKE '2026-11-04%'",
    ).get(second)).toEqual({ n: 5 });

    const full = insertLearner(temp.db, "pilot", "Full learning list");
    for (let index = 0; index < 8; index++) addExpression(temp.db, full, `full-${index}`, `full word ${index}`);
    pickSessionWords(full, 1, { db: temp.db, now: NOW });
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND source = 'starter'").get(full))
      .toEqual({ n: 0 });
  });

  it("continues one level above, never below, when the learner's level runs out", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db, "pilot", "Advanced learner");
    temp.db.prepare("UPDATE learners SET level = 'B2' WHERE id = ?").run(learner);

    const insertExisting = temp.db.prepare(
      `INSERT INTO word_progress
         (expression_id, learner_id, text, normalized, source, status, band, rung, level, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'starter', 'ready', ?, 2, ?, ?, ?)`,
    );
    const older = "2026-10-01T00:00:00.000Z";
    starterSet().entries.filter((entry) => entry.level === "B2").forEach((entry, index) => {
      insertExisting.run(
        `advanced-existing-${index}`,
        learner,
        entry.text,
        normalizeWord(entry.text),
        entry.band,
        entry.level,
        older,
        older,
      );
    });

    pickSessionWords(learner, 1, { db: temp.db, now: NOW });
    const added = temp.db.prepare(
      `SELECT level FROM word_progress
       WHERE learner_id = ? AND source = 'starter' AND created_at >= '2026-11-04T00:00:00.000Z'`,
    ).all(learner) as { level: string }[];

    expect(added).toHaveLength(5);
    expect(new Set(added.map((row) => row.level))).toEqual(new Set(["C1"]));
  });

  it("pauses replenishment after a weak finished session", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "weak-word", "weak word");
    recordPracticeResult(
      { learnerId: learner, expressionId: "weak-word", rung: 1, productive: false, correct: true, usedHint: false },
      { db: temp.db, now: NOW },
    );
    addSession(temp.db, learner, "weak-session", NOW.toISOString(), "finished", "weak-word", "answered", 0);
    pickSessionWords(learner, 1, { db: temp.db, now: NOW });
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND source = 'starter'").get(learner))
      .toEqual({ n: 0 });
  });

  it("does not treat unavailable evaluations as weak accuracy for starter replenishment", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    recordWordCheckAnswer(learner, "carry out", "know_unused", { db: temp.db, now: NOW });
    const expressionId = String(temp.db.prepare("SELECT expression_id FROM word_progress WHERE learner_id = ?")
      .get(learner)?.expression_id);
    for (let index = 0; index < 4; index++) {
      recordUnscoredPracticeAttempt({
        learnerId: learner,
        expressionId,
        rung: 4,
        productive: false,
        correct: false,
        usedHint: false,
        taskType: "define_in_own_words",
        hintLevel: 0,
        aiVerdict: "unavailable",
      }, { db: temp.db, now: new Date(NOW.getTime() + index * 24 * 60 * 60 * 1000) });
    }

    const picked = pickSessionWords(learner, 8, { db: temp.db, now: new Date(NOW.getTime() + 4 * 24 * 60 * 60 * 1000) });

    expect(picked).toHaveLength(4);
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND source = 'starter'")
      .get(learner)).toEqual({ n: 5 });
  });

  it("does not count an unavailable item in the latest finished session accuracy", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "unavailable-word", "carry out", "known_unused");
    recordUnscoredPracticeAttempt({
      learnerId: learner,
      expressionId: "unavailable-word",
      rung: 4,
      productive: false,
      correct: false,
      usedHint: false,
      eventId: "item-outage-session",
      taskType: "define_in_own_words",
      hintLevel: 0,
      aiVerdict: "unavailable",
    }, { db: temp.db, now: NOW });
    addSession(temp.db, learner, "outage-session", NOW.toISOString(), "finished", "unavailable-word", "answered", 0);

    pickSessionWords(learner, 8, { db: temp.db, now: NOW });

    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND source = 'starter'")
      .get(learner)).toEqual({ n: 5 });
  });

  it.each([
    ["output_evaluation_json", { verdict: "unavailable" }],
    ["answer_json", { aiVerdict: "unavailable", correct: false }],
  ] as const)("ignores legacy unavailable items stored in %s without journal rows", (field, verdict) => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    recordWordCheckAnswer(learner, "carry out", "know_unused", { db: temp.db, now: NOW });
    const expressionId = String(temp.db.prepare("SELECT expression_id FROM word_progress WHERE learner_id = ?")
      .get(learner)?.expression_id);
    const sessionId = "11111111-1111-4111-8111-111111111111";
    addSession(temp.db, learner, sessionId, "2026-11-03T09:00:00.000Z", "finished", expressionId, "answered", 0);
    temp.db.prepare(`UPDATE practice_session_items SET ${field} = ? WHERE id = ? AND learner_id = ?`)
      .run(JSON.stringify(verdict), `item-${sessionId}`, learner);

    const picked = pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    const starterRows = temp.db.prepare(
      "SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND source = 'starter'",
    ).get(learner);
    const finish = finishPracticeSession(learner, sessionId, { db: temp.db, now: NOW });

    expect(picked).toHaveLength(4);
    expect(starterRows).toEqual({ n: 5 });
    expect(finish).toMatchObject({ answered: 0, correct: 0, total: 1 });
  });

  it("keeps multiple matching saved ready words outside the daily starter budget", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "saved-on-time", "on time", "known_unused");
    addExpression(temp.db, learner, "saved-at-home", "at home", "known_unused");

    pickSessionWords(learner, 8, { db: temp.db, now: NOW });

    expect(temp.db.prepare(
      "SELECT source, band FROM word_progress WHERE learner_id = ? AND normalized = 'on time'",
    ).get(learner)).toEqual({ source: "saved", band: "core" });
    expect(temp.db.prepare(
      "SELECT source, band FROM word_progress WHERE learner_id = ? AND normalized = 'at home'",
    ).get(learner)).toEqual({ source: "saved", band: "core" });
    expect(temp.db.prepare(
      "SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND source = 'starter' AND created_at LIKE '2026-11-04%'",
    ).get(learner)).toEqual({ n: 5 });
  });

  it("preserves a saved expression's future schedule when first materialized", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    const future = "2026-11-10T09:00:00.000Z";
    addExpression(temp.db, learner, "future-saved", "unfamiliar phrase", "new", NOW.toISOString(), future);

    expect(pickSessionWords(learner, 8, { db: temp.db, now: NOW }).some((word) => word.expressionId === "future-saved"))
      .toBe(false);
    expect(temp.db.prepare(
      "SELECT next_at FROM word_progress WHERE learner_id = ? AND expression_id = 'future-saved'",
    ).get(learner)).toEqual({ next_at: future });
    expect(temp.db.prepare(
      "SELECT next_practice_at FROM expressions WHERE learner_id = ? AND id = 'future-saved'",
    ).get(learner)).toEqual({ next_practice_at: future });
  });

  it("offers words after an all-use Word Check without reoffering answered words", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    const round = pickWordCheckEntries(learner, { db: temp.db, now: NOW });
    recordWordCheckAnswers(
      learner,
      round.entries.map(({ id }) => ({ id, answer: "use" as const })),
      { db: temp.db, now: NOW },
    );
    const picked = pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    const answered = new Set(round.entries.map((entry) => normalizeWord(entry.text)));
    expect(picked.filter((word) => word.slot === "learn")).toHaveLength(3);
    expect(picked.every((word) => !answered.has(normalizeWord(word.text)))).toBe(true);
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND source = 'starter'").get(learner))
      .toEqual({ n: 5 });
  });

  it("skips a word after two daily reservations and releases a three-session streak after a break", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    setLevel(temp.db, learner, "A2");
    seedStarterWords(learner, "A2", { db: temp.db, now: NOW });
    const target = temp.db.prepare("SELECT expression_id FROM word_progress WHERE learner_id = ? LIMIT 1")
      .get(learner)?.expression_id as string;
    expect(target).toBeTypeOf("string");
    temp.db.prepare("UPDATE word_progress SET status = 'ready', answers = 1, next_at = ? WHERE learner_id = ? AND expression_id = ?")
      .run("2026-11-03T00:00:00.000Z", learner, target);

    const beforeToday = ["2026-11-01", "2026-11-02", "2026-11-03"];
    beforeToday.forEach((day, index) => addSession(
      temp!.db, learner, `streak-${index}`, `${day}T09:00:00.000Z`, "finished", target,
    ));
    const fourth = pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    expect(fourth.some((word) => word.expressionId === target)).toBe(false);

    addSession(temp.db, learner, "empty-break", NOW.toISOString(), "empty");
    const fifth = pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    expect(fifth.some((word) => word.expressionId === target)).toBe(true);
  });

  it("does not reserve the same word to two preparing sessions or resurface it before nextAt", () => {
    temp = createTempDb();
    const learnerId = insertLearner(temp.db);
    const learner = learnerRow(learnerId);
    const first = preparePracticeSession(learner, { requestId: "prepare-one", size: 1 }, { db: temp.db, now: NOW });
    const firstItem = temp.db.prepare(
      "SELECT id, expression_id FROM practice_session_items WHERE learner_id = ? AND session_id = ?",
    ).get(learnerId, first.sessionId) as { id: string; expression_id: string };
    const second = preparePracticeSession(learner, { requestId: "prepare-two", size: 1 }, { db: temp.db, now: NOW });
    const secondItem = temp.db.prepare(
      "SELECT id, expression_id FROM practice_session_items WHERE learner_id = ? AND session_id = ?",
    ).get(learnerId, second.sessionId) as { id: string; expression_id: string };
    expect(secondItem.expression_id).not.toBe(firstItem.expression_id);

    recordPracticeResult({
      learnerId,
      expressionId: firstItem.expression_id,
      rung: 1,
      productive: false,
      correct: true,
      usedHint: false,
    }, { db: temp.db, now: NOW });
    temp.db.prepare("UPDATE practice_session_items SET status = 'answered', answer_correct = 1, answered_at = ? WHERE id = ? AND learner_id = ?")
      .run(NOW.toISOString(), firstItem.id, learnerId);
    temp.db.prepare("UPDATE practice_sessions SET status = 'finished', finished_at = ? WHERE id = ? AND learner_id = ?")
      .run(NOW.toISOString(), first.sessionId, learnerId);

    const third = preparePracticeSession(learner, { requestId: "prepare-three", size: 1 }, { db: temp.db, now: NOW });
    const thirdItem = temp.db.prepare(
      "SELECT expression_id FROM practice_session_items WHERE learner_id = ? AND session_id = ?",
    ).get(learnerId, third.sessionId) as { expression_id: string };
    expect(thirdItem.expression_id).not.toBe(firstItem.expression_id);
  });

  it("caps reservations at two shows per learner word per UTC day", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    setLevel(temp.db, learner, "A2");
    seedStarterWords(learner, "A2", { db: temp.db, now: NOW });
    const target = temp.db.prepare("SELECT expression_id FROM word_progress WHERE learner_id = ? LIMIT 1")
      .get(learner)?.expression_id as string;
    expect(target).toBeTypeOf("string");
    temp.db.prepare("UPDATE word_progress SET status = 'ready', answers = 1, next_at = ? WHERE learner_id = ? AND expression_id = ?")
      .run("2026-11-03T00:00:00.000Z", learner, target);
    addSession(temp.db, learner, "daily-show-one", NOW.toISOString(), "finished", target);
    addSession(temp.db, learner, "daily-show-two", "2026-11-04T10:00:00.000Z", "preparing", target, "pending");

    const picked = pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    expect(picked.some((word) => word.expressionId === target)).toBe(false);
  });

  it("is deterministic", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    setLevel(temp.db, learner, "A2");
    seedStarterWords(learner, "A2", { db: temp.db, now: NOW });
    const a = pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    const again = temp.db
      .prepare("SELECT introduced_on FROM word_progress WHERE learner_id = ? AND introduced_on IS NOT NULL")
      .all(learner);
    temp.db
      .prepare("UPDATE word_progress SET introduced_on = NULL WHERE learner_id = ?")
      .run(learner);
    const b = pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    expect(a).toEqual(b);
    expect(again.length).toBeGreaterThan(0);
  });
});

describe("recordPracticeResult", () => {
  it("stores an answer and returns the new status, rung and comeback", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "expr", "bottleneck");
    const result = recordPracticeResult(
      { learnerId: learner, expressionId: "expr", rung: 1, productive: false, correct: true, usedHint: false },
      { db: temp.db, now: NOW },
    );
    expect(result.status).toBe("ready");
    expect(result.nextRung).toBe(2);
    expect(result.comesBackAt).toBe("2026-11-05T09:00:00.000Z");
    const row = temp.db.prepare("SELECT * FROM word_progress WHERE expression_id = 'expr'").get();
    expect(row).toMatchObject({ status: "ready", answers: 1, correct_answers: 1 });
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM word_practice_events WHERE learner_id = ?").get(learner)).toEqual({ n: 1 });
  });

  it("resets the error streak after a step down, so a third error needs two fresh ones", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "expr", "bottleneck");
    recordPracticeResult(
      { learnerId: learner, expressionId: "expr", rung: 2, productive: true, correct: true, usedHint: false },
      { db: temp.db, now: NOW },
    );
    const once = recordPracticeResult(
      { learnerId: learner, expressionId: "expr", rung: 2, productive: true, correct: false, usedHint: false },
      { db: temp.db, now: NOW },
    );
    expect(once.status).toBe("ready");
    const twice = recordPracticeResult(
      { learnerId: learner, expressionId: "expr", rung: 1, productive: false, correct: false, usedHint: false },
      { db: temp.db, now: NOW },
    );
    expect(twice.status).toBe("learning");
    expect(temp.db.prepare("SELECT consecutive_errors FROM word_progress WHERE expression_id = 'expr'").get()).toEqual({
      consecutive_errors: 0,
    });
  });

  it("derives expanding comeback gaps from trailing unhinted successes and resets on a hint", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "streak-word", "streak word");

    const first = recordPracticeResult(
      { learnerId: learner, expressionId: "streak-word", rung: 1, productive: false, correct: true, usedHint: false },
      { db: temp.db, now: new Date("2026-11-04T09:00:00.000Z") },
    );
    const second = recordPracticeResult(
      { learnerId: learner, expressionId: "streak-word", rung: 2, productive: false, correct: true, usedHint: false },
      { db: temp.db, now: new Date("2026-11-05T09:00:00.000Z") },
    );
    const hinted = recordPracticeResult(
      { learnerId: learner, expressionId: "streak-word", rung: 3, productive: false, correct: true, usedHint: true },
      { db: temp.db, now: new Date("2026-11-08T09:00:00.000Z") },
    );
    const afterHint = recordPracticeResult(
      { learnerId: learner, expressionId: "streak-word", rung: 3, productive: false, correct: true, usedHint: false },
      { db: temp.db, now: new Date("2026-11-09T09:00:00.000Z") },
    );

    expect(first.comesBackAt).toBe("2026-11-05T09:00:00.000Z");
    expect(second.comesBackAt).toBe("2026-11-08T09:00:00.000Z");
    expect(hinted.comesBackAt).toBe("2026-11-09T09:00:00.000Z");
    expect(afterHint.comesBackAt).toBe("2026-11-10T09:00:00.000Z");
  });

  it("hides a word on Not relevant and keeps it out of the next session", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "expr", "bottleneck");
    const result = recordPracticeResult(
      { learnerId: learner, expressionId: "expr", rung: 1, productive: false, correct: true, usedHint: false, reaction: "not_relevant" },
      { db: temp.db, now: NOW },
    );
    expect(result.status).toBe("hidden");
    expect(pickSessionWords(learner, 8, { db: temp.db, now: NOW }).some((word) => word.expressionId === "expr")).toBe(false);
    expect(temp.db.prepare("SELECT answers, correct_answers, productive_answers FROM word_progress WHERE expression_id = 'expr'").get())
      .toEqual({ answers: 0, correct_answers: 0, productive_answers: 0 });
  });

  it("annotates a prior answer event without recounting it or un-hiding a late word", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "expr", "bottleneck");
    recordPracticeResult(
      { learnerId: learner, expressionId: "expr", rung: 4, productive: true, correct: true, usedHint: false, eventId: "prior-answer" },
      { db: temp.db, now: NOW },
    );
    recordPracticeResult(
      { learnerId: learner, expressionId: "expr", rung: 4, productive: false, correct: true, usedHint: true, reaction: "not_relevant", eventId: "hide-event" },
      { db: temp.db, now: NOW },
    );
    const lateReaction = recordPracticeReaction(
      { learnerId: learner, expressionId: "expr", eventId: "prior-answer", reaction: "too_easy", correct: true },
      { db: temp.db, now: NOW },
    );

    expect(lateReaction.status).toBe("hidden");
    expect(temp.db.prepare("SELECT status, answers, correct_answers, productive_answers, bland FROM word_progress WHERE expression_id = 'expr'").get())
      .toEqual({ status: "hidden", answers: 1, correct_answers: 1, productive_answers: 1, bland: 0 });
    expect(temp.db.prepare("SELECT reaction FROM word_practice_events WHERE id = 'prior-answer'").get())
      .toEqual({ reaction: "too_easy" });
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM word_practice_events WHERE learner_id = ?").get(learner))
      .toEqual({ n: 2 });
  });

  it("does not accept an expression id from another learner", () => {
    temp = createTempDb();
    const mine = insertLearner(temp.db, "pilot", "Mine");
    const other = insertLearner(temp.db, "pilot", "Other");
    addExpression(temp.db, other, "expr", "bottleneck");
    expect(() =>
      recordPracticeResult(
        { learnerId: mine, expressionId: "expr", rung: 1, productive: false, correct: true, usedHint: false },
        { db: temp!.db, now: NOW },
      ),
    ).toThrow();
  });
});

describe("real use", () => {
  it("reads existing independent-writing evidence and activates after two documents", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "expr", "bottleneck");
    for (const [documentId, at] of [
      ["document-one", new Date("2026-11-01T09:00:00.000Z")],
      ["document-two", NOW],
    ] as const) {
      recordWriting(
        learnerRow(learner),
        { text: "The bottleneck slows us down.", documentId, assistedRanges: [] },
        { db: temp.db, now: at },
      );
    }
    // The first session after the writing is enough: no recordRealUse call.
    pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    expect(
      temp.db
        .prepare("SELECT status, real_use_count, real_use_documents, real_use_days FROM word_progress WHERE expression_id = 'expr'")
        .get(),
    ).toEqual({ status: "active", real_use_count: 2, real_use_documents: 2, real_use_days: 2 });
  });

  it("reads dictated evidence on the same path as writing", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "expr", "bottleneck");
    recordWriting(
      learnerRow(learner),
      { text: "The bottleneck slows us down.", documentId: "writing-one", assistedRanges: [] },
      { db: temp.db, now: new Date("2026-11-01T09:00:00.000Z") },
    );
    const speech = {
      rawText: "The bottleneck in our work means we need more time.",
      finalText: "The bottleneck in our work means we need more time.",
      documentId: "speech:one",
    };
    recordDictationWordUses(learnerRow(learner), speech, { db: temp.db, now: NOW });
    recordSpeechEvidence(learnerRow(learner), speech, { db: temp.db, now: NOW });
    pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    expect(
      temp.db
        .prepare("SELECT status, real_use_count, real_use_documents, real_use_days FROM word_progress WHERE expression_id = 'expr'")
        .get(),
    ).toEqual({ status: "active", real_use_count: 2, real_use_documents: 2, real_use_days: 2 });
  });

  it("does not let a speech document collide with a writing document", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "expr", "bottleneck");
    recordWriting(
      learnerRow(learner),
      { text: "The bottleneck slows us down.", documentId: "shared-document", assistedRanges: [] },
      { db: temp.db, now: new Date("2026-10-01T09:00:00.000Z") },
    );
    const speech = {
      rawText: "The bottleneck in our work means we need more time.",
      finalText: "The bottleneck in our work means we need more time.",
      documentId: "speech:one",
    };
    recordDictationWordUses(learnerRow(learner), speech, { db: temp.db, now: NOW });
    recordSpeechEvidence(learnerRow(learner), speech, { db: temp.db, now: NOW });
    pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    // Separate writing and speech document ids survive the migration into
    // the same own-use journal across spaced UTC days.
    expect(temp.db.prepare(
      "SELECT status, real_use_count, real_use_documents, real_use_days FROM word_progress WHERE expression_id = 'expr'",
    ).get()).toEqual({ status: "active", real_use_count: 2, real_use_documents: 2, real_use_days: 2 });
  });

  it("keeps two same-day writing documents Ready until spaced evidence arrives", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "expr", "bottleneck");
    for (const documentId of ["same-day-one", "same-day-two"]) {
      recordWriting(
        learnerRow(learner),
        { text: "The bottleneck slows us down.", documentId, assistedRanges: [] },
        { db: temp.db, now: NOW },
      );
    }
    pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    expect(temp.db.prepare(
      "SELECT status, real_use_count, real_use_documents, real_use_days FROM word_progress WHERE expression_id = 'expr'",
    ).get()).toEqual({ status: "ready", real_use_count: 1, real_use_documents: 2, real_use_days: 1 });
  });

  it("counts a document once even when the Learning tab reports it twice", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "expr", "bottleneck");
    for (let index = 0; index < 2; index++) {
      recordWriting(
        learnerRow(learner),
        { text: "The bottleneck slows us down.", documentId: "same-document", assistedRanges: [] },
        { db: temp.db, now: NOW },
      );
    }
    pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    expect(
      temp.db
        .prepare("SELECT real_use_count, real_use_documents FROM word_progress WHERE expression_id = 'expr'")
        .get(),
    ).toEqual({ real_use_count: 1, real_use_documents: 1 });
  });

  it("a bare recordRealUse call cannot create independent use", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "expr", "bottleneck");
    expect(recordRealUse(learner, "expr", { db: temp.db, now: NOW })).toEqual({ status: "learning", active: false });
    const counts = wordEngineCounts(learner, { db: temp.db, now: NOW });
    expect(counts.active).toBe(0);
  });

  it("reconciles legacy Active status only with verified spaced documents", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "legacy-active", "bottleneck");
    temp.db.prepare("INSERT INTO word_progress (expression_id, learner_id, text, normalized, source, status, band, rung, created_at, updated_at) VALUES ('legacy-active', ?, 'bottleneck', 'bottleneck', 'saved', 'active', 'common', 3, ?, ?)")
      .run(learner, NOW.toISOString(), NOW.toISOString());
    expect(wordEngineCounts(learner, { db: temp.db, now: NOW })).toMatchObject({ active: 0, ready: 1 });
  });
});

describe("Word check answers", () => {
  it("keeps known words out of My words and stores the rest with the right status", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    const used = recordWordCheckAnswer(learner, "bottleneck", "use", { db: temp.db, now: NOW });
    expect(used).toEqual({ added: false, status: "active" });
    expect(wordEngineCounts(learner, { db: temp.db, now: NOW })).toMatchObject({ learning: 0, ready: 0 });
    expect(recordWordCheckAnswer(learner, "negotiate", "know_unused", { db: temp.db, now: NOW })).toEqual({
      added: true,
      status: "ready",
    });
    expect(recordWordCheckAnswer(learner, "meticulous", "new", { db: temp.db, now: NOW })).toEqual({
      added: true,
      status: "learning",
    });
    // Answering again does not duplicate a row.
    recordWordCheckAnswer(learner, "negotiate", "not_sure", { db: temp.db, now: NOW });
    expect(
      temp.db.prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND normalized = 'negotiate'").get(learner),
    ).toEqual({ n: 1 });
    // A half-known word stays Ready to activate.
    expect(temp.db.prepare("SELECT status, deep_known FROM word_progress WHERE normalized = 'negotiate'").get()).toEqual({
      status: "ready",
      deep_known: 1,
    });
  });

  it("counts Word check new answers against the three brand-new places", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    for (let index = 0; index < 9; index++) {
      recordWordCheckAnswer(learner, `newword${index}`, "new", { db: temp.db, now: NOW });
    }
    const first = pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    for (const word of first.filter((item) => item.slot === "learn")) {
      recordPracticeResult(
        { learnerId: learner, expressionId: word.expressionId, rung: 1, productive: false, correct: true, usedHint: false },
        { db: temp.db, now: NOW },
      );
    }
    const second = pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    const met = new Set(
      [...first, ...second.filter((word) => word.status === "learning")].map((word) => word.expressionId),
    );
    expect(met.size).toBeLessThanOrEqual(3);
  });
});

describe("answers and the productive counter", () => {
  it("keeps unavailable evaluations out of success streaks and return scheduling", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "streak-word", "bottleneck");
    const day = 24 * 60 * 60 * 1000;
    for (let index = 0; index < 3; index++) {
      recordPracticeResult({
        learnerId: learner,
        expressionId: "streak-word",
        rung: 4,
        productive: true,
        correct: true,
        usedHint: false,
      }, { db: temp.db, now: new Date(NOW.getTime() + index * 10 * day) });
    }
    const outageAt = new Date(NOW.getTime() + 29 * day);
    recordUnscoredPracticeAttempt({
      learnerId: learner,
      expressionId: "streak-word",
      rung: 4,
      productive: false,
      correct: false,
      usedHint: false,
      taskType: "define_in_own_words",
      hintLevel: 0,
      aiVerdict: "unavailable",
    }, { db: temp.db, now: outageAt });
    const nextAt = new Date(NOW.getTime() + 30 * day);

    const result = recordPracticeResult({
      learnerId: learner,
      expressionId: "streak-word",
      rung: 4,
      productive: true,
      correct: true,
      usedHint: false,
    }, { db: temp.db, now: nextAt });

    expect((Date.parse(result.comesBackAt) - nextAt.getTime()) / day).toBe(14);
  });
  it("practice success does not activate a word and later errors retain reporting credit", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "expr", "bottleneck");
    for (let index = 0; index < 3; index++) {
      recordPracticeResult(
        { learnerId: learner, expressionId: "expr", rung: 4, productive: true, correct: true, usedHint: false },
        { db: temp.db, now: NOW },
      );
    }
    expect(temp.db.prepare("SELECT status, productive_answers FROM word_progress WHERE expression_id = 'expr'").get()).toEqual({
      status: "ready",
      productive_answers: 3,
    });
    for (let index = 0; index < 3; index++) {
      recordPracticeResult(
        { learnerId: learner, expressionId: "expr", rung: 4, productive: false, correct: false, usedHint: false },
        { db: temp.db, now: NOW },
      );
    }
    const afterErrors = temp.db
      .prepare("SELECT status, productive_answers FROM word_progress WHERE expression_id = 'expr'")
      .get() as unknown as { status: string; productive_answers: number };
    expect(afterErrors.status).not.toBe("active");
    expect(afterErrors.productive_answers).toBe(3);
  });

  it("hinted correct answers are assisted work: no rung, no productive credit, not Active", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "expr", "bottleneck");
    for (let index = 0; index < 3; index++) {
      recordPracticeResult(
        { learnerId: learner, expressionId: "expr", rung: 1, productive: true, correct: true, usedHint: true },
        { db: temp.db, now: NOW },
      );
    }
    expect(
      temp.db.prepare("SELECT status, rung, productive_answers FROM word_progress WHERE expression_id = 'expr'").get(),
    ).toEqual({ status: "ready", rung: 1, productive_answers: 0 });
  });
});

describe("saved expression frequency refresh", () => {
  it("uses the current base-form band when an existing saved row has a stale band", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "reluctant", "reluctant", "known_unused", NOW.toISOString());
    temp.db.prepare(
      `INSERT INTO word_progress
         (expression_id, learner_id, text, normalized, source, status, band, rung, created_at, updated_at)
       VALUES ('reluctant', ?, 'reluctant', 'reluctant', 'saved', 'ready', 'rare', 2, ?, ?)`,
    ).run(learner, NOW.toISOString(), NOW.toISOString());

    const picked = pickSessionWords(learner, 8, { db: temp.db, now: NOW });
    expect(picked).toContainEqual(expect.objectContaining({ text: "reluctant", frequency: "uncommon" }));
  });
});

describe("saved expressions that match a starter entry", () => {
  it("keeps curated band with saved provenance when the saved row materializes first", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "saved-before-starter", "on time", "known_unused", NOW.toISOString());

    pickSessionWords(learner, 8, { db: temp.db, now: NOW });

    expect(temp.db.prepare(
      "SELECT expression_id, source, status, band FROM word_progress WHERE learner_id = ? AND normalized = 'on time'",
    ).get(learner)).toEqual({
      expression_id: "saved-before-starter",
      source: "saved",
      status: "ready",
      band: "core",
    });
  });

  it("reuses the starter row instead of failing the unique key", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    setLevel(temp.db, learner, "A2");
    seedStarterWords(learner, "A2", { db: temp.db, now: NOW });
    const entry = temp.db
      .prepare("SELECT text FROM word_progress WHERE learner_id = ? LIMIT 1")
      .get(learner) as unknown as { text: string };
    addExpression(temp.db, learner, "saved-after-starter", entry.text);
    const first = recordPracticeResult(
      { learnerId: learner, expressionId: "saved-after-starter", rung: 1, productive: false, correct: true, usedHint: false },
      { db: temp.db, now: NOW },
    );
    expect(first.status).toBe("ready");
    expect(
      temp.db
        .prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND normalized = ?")
        .get(learner, normalizeWord(entry.text)),
    ).toEqual({ n: 1 });
    // A second answer through the same saved id also works.
    expect(() =>
      recordPracticeResult(
        { learnerId: learner, expressionId: "saved-after-starter", rung: 1, productive: false, correct: true, usedHint: false },
        { db: temp!.db, now: NOW },
      ),
    ).not.toThrow();
  });

  it("uses corpus frequency for a saved copy when its starter band differs", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addExpression(temp.db, learner, "saved-a-bit", "a bit", "new", NOW.toISOString());

    pickSessionWords(learner, 8, { db: temp.db, now: NOW });

    expect(starterSet().byText.get("a bit")?.band).toBe("core");
    expect(estimateBand("a bit")).toBe("common");
    expect(temp.db.prepare(
      "SELECT source, band FROM word_progress WHERE learner_id = ? AND normalized = 'a bit'",
    ).get(learner)).toEqual({ source: "saved", band: "common" });
  });

  it("keeps a starter identity stable after a session reference exists and a saved alias appears", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    setLevel(temp.db, learner, "A2");
    seedStarterWords(learner, "A2", { db: temp.db, now: NOW });
    const starter = temp.db.prepare("SELECT expression_id, text, source, band FROM word_progress WHERE learner_id = ? LIMIT 1")
      .get(learner) as unknown as { expression_id: string; text: string; source: string; band: string };
    const d = temp.db;
    temp.db.prepare(`INSERT INTO practice_sessions (id, learner_id, request_id, status, requested_size, total, created_at)
      VALUES ('session-ref', ?, 'request-ref', 'preparing', 1, 1, ?)`)
      .run(learner, NOW.toISOString());
    temp.db.prepare(`INSERT INTO practice_session_items
      (id, learner_id, session_id, ordinal, expression_id, word_text, meaning, slot, word_status,
       start_rung, frequency, why, status)
      VALUES ('item-ref', ?, 'session-ref', 0, ?, ?, 'A meaning.', 'learn', 'learning', 1, 'common', 'A reason.', 'pending')`)
      .run(learner, starter.expression_id, starter.text);
    recordPracticeResult(
      { learnerId: learner, expressionId: starter.expression_id, rung: 1, productive: false, correct: true, usedHint: false },
      { db: d, now: NOW },
    );
    const beforeAlias = temp.db.prepare(
      "SELECT expression_id, source, status, band, rung, answers FROM word_progress WHERE learner_id = ? AND normalized = ?",
    ).get(learner, normalizeWord(starter.text));
    addExpression(temp.db, learner, "saved-alias", starter.text, "new", NOW.toISOString());
    recordPracticeResult(
      { learnerId: learner, expressionId: "saved-alias", rung: 2, productive: false, correct: true, usedHint: false },
      { db: d, now: NOW },
    );
    expect(temp.db.prepare("SELECT expression_id FROM practice_session_items WHERE id = 'item-ref'").get())
      .toEqual({ expression_id: starter.expression_id });
    expect(temp.db.prepare(
      "SELECT expression_id, source, status, band, rung, answers FROM word_progress WHERE learner_id = ? AND normalized = ?",
    ).get(learner, normalizeWord(starter.text))).toMatchObject({
      expression_id: starter.expression_id,
      source: "starter",
      status: "ready",
      band: starter.band,
      rung: 3,
      answers: 2,
    });
    expect(beforeAlias).toMatchObject({ source: "starter", band: starter.band, answers: 1 });
    const aliasSchedule = temp.db.prepare(
      "SELECT next_practice_at FROM expressions WHERE id = 'saved-alias' AND learner_id = ?",
    ).get(learner) as { next_practice_at: string | null };
    const wordSchedule = temp.db.prepare(
      "SELECT next_at FROM word_progress WHERE learner_id = ? AND expression_id = ?",
    ).get(learner, starter.expression_id) as { next_at: string | null };
    expect(aliasSchedule.next_practice_at).toBe(wordSchedule.next_at);
  });

  it("derives saved provenance per learner without changing the curated band order", () => {
    temp = createTempDb();
    const first = insertLearner(temp.db, "pilot", "Saved learner");
    const second = insertLearner(temp.db, "pilot", "Other learner");
    setLevel(temp.db, first, "A2");
    seedStarterWords(first, "A2", { db: temp.db, now: NOW });
    setLevel(temp.db, second, "A2");
    seedStarterWords(second, "A2", { db: temp.db, now: NOW });
    const baseline = pickSessionWords(second, 1, { db: temp.db, now: NOW });
    const target = temp.db.prepare(
      "SELECT text, band FROM word_progress WHERE learner_id = ? AND text != ? ORDER BY text LIMIT 1",
    ).get(first, baseline[0].text) as { text: string; band: string };
    addExpression(temp.db, first, "saved-priority", target.text, "new", NOW.toISOString());

    const prioritized = pickSessionWords(first, 1, { db: temp.db, now: NOW });
    const unaffected = pickSessionWords(second, 1, { db: temp.db, now: NOW });
    expect(prioritized[0].text).toBe(target.text);
    expect(unaffected).toEqual(baseline);
    expect(temp.db.prepare(
      "SELECT source, band FROM word_progress WHERE learner_id = ? AND normalized = ?",
    ).get(first, normalizeWord(target.text))).toEqual({ source: "starter", band: target.band });
    expect(temp.db.prepare(
      "SELECT COUNT(*) AS n FROM expressions WHERE learner_id = ? AND text = ?",
    ).get(second, target.text)).toEqual({ n: 0 });
  });
});

describe("saved text equal to a starter entry and real use", () => {
  // The Learning tab records writing evidence under the expression the matcher
  // found, which is the saved id. The word row keeps the canonical id, while
  // provenance and frequency band remain independent facts.
  function aliasSetup(practiceFirst: boolean) {
    const db = createTempDb();
    const learner = insertLearner(db.db);
    const starter = { expression_id: "starter-word-on-time" };
    db.db.prepare(`INSERT INTO word_progress
      (expression_id, learner_id, text, normalized, source, status, band, rung, level, created_at, updated_at)
      VALUES (?, ?, 'on time', 'on time', 'starter', 'learning', 'core', 1, 'A2', ?, ?)`)
      .run(starter.expression_id, learner, NOW.toISOString(), NOW.toISOString());
    if (practiceFirst) {
      recordPracticeResult(
        { learnerId: learner, expressionId: starter.expression_id, rung: 1, productive: false, correct: true, usedHint: false },
        { db: db.db, now: NOW },
      );
    }
    addExpression(db.db, learner, "saved-on-time", "on time", "new", NOW.toISOString());
    return { db, learner, starter: starter.expression_id };
  }

  function wordRow(db: DatabaseSync, learner: string) {
    return db
      .prepare(
        "SELECT status, real_use_count, real_use_documents FROM word_progress WHERE learner_id = ? AND normalized = 'on time'",
      )
      .get(learner);
  }

  for (const practiceFirst of [false, true]) {
    it(`counts writing evidence under the saved id (${practiceFirst ? "with" : "without"} practice events)`, () => {
      const { db, learner } = aliasSetup(practiceFirst);
      for (const [documentId, at] of [
        ["writing-one", new Date("2026-11-01T09:00:00.000Z")],
        ["writing-two", NOW],
        ["writing-two", NOW],
      ] as const) {
        recordWriting(
          learnerRow(learner),
          { text: "We arrived on time.", documentId, assistedRanges: [] },
          { db: db.db, now: at },
        );
      }
      pickSessionWords(learner, 8, { db: db.db, now: NOW });
      expect(wordRow(db.db, learner)).toEqual({ status: "active", real_use_count: 2, real_use_documents: 2 });
      // An answer through the saved id keeps the same counts.
      recordPracticeResult(
        { learnerId: learner, expressionId: "saved-on-time", rung: 1, productive: false, correct: false, usedHint: false },
        { db: db.db, now: NOW },
      );
      expect(wordRow(db.db, learner)).toEqual({ status: "active", real_use_count: 2, real_use_documents: 2 });
      db.cleanup();
    });
  }

  it("counts evidence under the starter id when it arrives before the saved expression", () => {
    const { db, learner } = aliasSetup(false);
    // Evidence rows point at an expression, so the starter text is also saved
    // as an expression row: the writing matcher only finds saved expressions.
    addExpression(db.db, learner, "saved-on-time-two", "on time", "new", NOW.toISOString());
    // The evidence arrives before the engine creates the word row, so it can
    // only point at the expression id.
    db.db
      .prepare(
        `INSERT INTO evidence_events (id, learner_id, expression_id, kind, created_at, document_id)
         VALUES ('ev-one', ?, 'saved-on-time-two', 'independent_writing', ?, 'starter-doc')`,
      )
      .run(learner, "2026-11-01T09:00:00.000Z");
    recordWriting(
      learnerRow(learner),
      { text: "We arrived on time.", documentId: "saved-doc", assistedRanges: [] },
      { db: db.db, now: NOW },
    );
    pickSessionWords(learner, 8, { db: db.db, now: NOW });
    expect(wordRow(db.db, learner)).toEqual({ status: "active", real_use_count: 2, real_use_documents: 2 });
    db.cleanup();
  });

  it("does not double count one document reported under both ids", () => {
    const { db, learner } = aliasSetup(false);
    addExpression(db.db, learner, "starter-on-time", "On time");
    for (const expressionId of ["saved-on-time", "starter-on-time"]) {
      db.db
        .prepare(
          `INSERT INTO evidence_events (id, learner_id, expression_id, kind, created_at, document_id)
           VALUES (?, ?, ?, 'independent_writing', ?, 'one-document')`,
        )
        .run(`ev-${expressionId}`, learner, expressionId, NOW.toISOString());
    }
    pickSessionWords(learner, 8, { db: db.db, now: NOW });
    expect(wordRow(db.db, learner)).toEqual({ status: "ready", real_use_count: 1, real_use_documents: 1 });
    db.cleanup();
  });
});
