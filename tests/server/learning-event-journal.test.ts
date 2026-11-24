import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { defaultMigrationsDir, migrate, openDatabase } from "@/server/db";
import { newId } from "@/server/ids";
import {
  appendLearningEvent,
  appendWordProgressSeed,
  exportLearningJournal,
  importLearningJournal,
  listLearningEvents,
  parseLearningEvent,
  rebuildLearningProgress,
  reduceLearningEvents,
  readLearningJournalFile,
  writeLearningJournalFile,
} from "@/server/learning/events";
import { insertIndependentUse } from "@/server/learning/journal";
import { pickWordCheckEntries, recordChosenLevel, recordWordCheckAnswers } from "@/server/learning/onboarding/word-check";
import {
  pickSessionWords,
  recordPracticeReaction,
  recordPracticeResult,
  recordRealUse,
  recordWordCheckAnswer as recordLegacyWordCheckAnswer,
  wordEngineCounts,
} from "@/server/learning/priority/engine";
import { createTempDb, insertLearner, type TempDb } from "./helpers/db";

const MIGRATION_FILE = "0027_learning_event_journal.sql";
const DEVICE_MIGRATION_FILE = "0032_learning_journal_per_learner_identity.sql";
const AT = "2026-11-17T09:00:00.000Z";
const DAY = "2026-11-17";

type JournalRow = {
  event_id: string;
  learner_id: string;
  device_id: string;
  device_seq: number;
  kind: string;
  occurred_at: string;
  word_id: string | null;
  payload_json: string;
  replayable: number;
};

let temp: TempDb | undefined;
afterEach(() => {
  temp?.cleanup();
  temp = undefined;
});

function fresh(): TempDb {
  temp = createTempDb();
  return temp;
}

function settingValue(db: DatabaseSync, key: string): string {
  return (db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string }).value;
}

function learnerIdentity(db: DatabaseSync, learnerId: string): { deviceId: string; sequence: number } {
  return db.prepare("SELECT learning_device_id AS deviceId, learning_event_sequence AS sequence FROM learners WHERE id = ?")
    .get(learnerId) as { deviceId: string; sequence: number };
}

function journal(db: DatabaseSync): JournalRow[] {
  return db.prepare("SELECT * FROM learning_events ORDER BY device_seq").all() as JournalRow[];
}

function snapshot(db: DatabaseSync) {
  return {
    settings: db.prepare("SELECT key, value FROM settings ORDER BY key").all(),
    migrations: db.prepare("SELECT name, applied_at FROM schema_migrations ORDER BY name").all(),
    identities: db.prepare("SELECT * FROM learning_word_identity ORDER BY learner_id, word_id").all(),
    journal: journal(db),
  };
}

// Inserts a word the way the app does: a suggestion, the expression, then its
// practice state. The expression insert journals word_added, the progress
// insert journals word_state_seed.
function addWord(db: DatabaseSync, learnerId: string, text: string, wordId = newId()): string {
  const checkRunId = newId();
  const suggestionId = newId();
  db.prepare(`INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
    VALUES (?, ?, ?, 'hash', 1, 'test', 'test', 'ok', ?)`).run(checkRunId, learnerId, newId(), AT);
  db.prepare(`INSERT INTO suggestions (id, check_run_id, learner_id, start, end, original, replacement, category, reason, meaning)
    VALUES (?, ?, ?, 0, 1, 'x', ?, 'expression', 'test', 'a meaning')`).run(suggestionId, checkRunId, learnerId, text);
  db.prepare(`INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, created_at)
    VALUES (?, ?, ?, ?, 'a meaning', 'new', ?)`).run(wordId, learnerId, suggestionId, text, AT);
  db.prepare(`INSERT INTO word_progress
    (expression_id, learner_id, text, normalized, source, status, band, rung, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'saved', 'learning', 'common', 1, ?, ?)`).run(wordId, learnerId, text, text, AT, AT);
  return wordId;
}

// Drives every trigger the migration creates. Returns the ids the assertions need.
function exerciseTriggers(db: DatabaseSync) {
  const learnerId = insertLearner(db, "pilot");
  const wordId = addWord(db, learnerId, "resolve");

  // word_edited: a change to meaning, sourceSentence or familiarity.
  db.prepare("UPDATE expressions SET meaning = ? WHERE id = ?").run("find a solution", wordId);

  // evidence and own_use (independent writing journals as own_use).
  const evidenceId = newId();
  db.prepare(`INSERT INTO evidence_events (id, learner_id, expression_id, kind, verdict, cue, hint_used, transcript_edited, created_at)
    VALUES (?, ?, ?, 'written_attempt', 'almost', 'shown', 0, 0, ?)`).run(evidenceId, learnerId, wordId, AT);
  db.prepare(`INSERT INTO evidence_events (id, learner_id, expression_id, kind, document_id, created_at)
    VALUES (?, ?, ?, 'independent_writing', 'doc-evidence', ?)`).run(newId(), learnerId, wordId, AT);
  db.prepare(`INSERT INTO word_use_events (id, learner_id, word_id, kind, document_id, created_at)
    VALUES (?, ?, ?, 'independent_writing', 'doc-use', ?)`).run(newId(), learnerId, wordId, AT);

  // practice_answer, then word_hidden through a later reaction update.
  const answerId = newId();
  db.prepare(`INSERT INTO word_practice_events
    (id, learner_id, expression_id, rung, productive, correct, used_hint, created_at, task_type, hint_level, response_ms, ai_verdict)
    VALUES (?, ?, ?, 2, 0, 1, 0, ?, 'definition_match', 0, 1200, 'pass')`).run(answerId, learnerId, wordId, AT);
  db.prepare("UPDATE word_practice_events SET reaction = 'not_relevant' WHERE id = ?").run(answerId);

  // An answer inserted with a reaction journals the answer and the reaction.
  const reactedId = newId();
  db.prepare(`INSERT INTO word_practice_events
    (id, learner_id, expression_id, rung, productive, correct, used_hint, reaction, created_at, task_type, hint_level, response_ms, ai_verdict)
    VALUES (?, ?, ?, 2, 0, 1, 0, 'too_easy', ?, 'definition_match', 0, 900, 'pass')`).run(reactedId, learnerId, wordId, AT);

  // A row's reaction is journaled once; changing it later adds no event.
  db.prepare("UPDATE word_practice_events SET reaction = 'already_know' WHERE id = ?").run(answerId);

  db.prepare(`INSERT INTO daily_words (learner_id, day, word_id, position, reason, created_at)
    VALUES (?, ?, ?, 1, 'due soon', ?)`).run(learnerId, DAY, wordId, AT);
  db.prepare(`INSERT INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
    VALUES (?, ?, 'seen_in_context', ?, ?)`).run(learnerId, wordId, AT, AT);

  return { learnerId, wordId, evidenceId, answerId, reactedId };
}

// Linked source rows: the event id, device and sequence on the source row must
// point at the journal row with the same learner, device and sequence.
function sourceLinks(db: DatabaseSync, table: string, event: string, device: string, seq: string) {
  return db.prepare(`SELECT s.learner_id AS learner_id, s.${event} AS event_id, s.${device} AS device_id, s.${seq} AS device_seq,
      j.learner_id AS journal_learner_id, j.device_id AS journal_device_id, j.device_seq AS journal_device_seq
    FROM ${table} s LEFT JOIN learning_events j ON j.event_id = s.${event}
    WHERE s.${event} <> ''`).all();
}

function countByKind(rows: JournalRow[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.kind] = (counts[row.kind] ?? 0) + 1;
  return counts;
}

describe("learning event journal (migration 0027)", () => {
  it("gives each learner its own random device id", () => {
    const db = fresh().db;
    const other = createTempDb();
    try {
      const first = insertLearner(db, "pilot", "First learner");
      const second = insertLearner(db, "pilot", "Second learner");
      const firstOther = insertLearner(other.db, "pilot", "Other database learner");
      expect(learnerIdentity(db, first).deviceId).toMatch(/^[0-9a-f]{32}$/);
      expect(learnerIdentity(db, first).deviceId).not.toBe(learnerIdentity(db, second).deviceId);
      expect(learnerIdentity(db, first).deviceId).not.toBe(learnerIdentity(other.db, firstOther).deviceId);
    } finally {
      other.cleanup();
    }
  });

  it("keeps a separate journal sequence for each learner in one database", () => {
    const db = fresh().db;
    const first = insertLearner(db, "pilot", "First learner");
    const second = insertLearner(db, "pilot", "Second learner");
    const firstA = appendLearningEvent(db, first, {
      kind: "level_selected", occurredAt: AT, payload: { level: "B1" },
    });
    const firstB = appendLearningEvent(db, first, {
      kind: "level_selected", occurredAt: AT, payload: { level: "B2" },
    });
    const secondA = appendLearningEvent(db, second, {
      kind: "level_selected", occurredAt: AT, payload: { level: "B1" },
    });
    const secondB = appendLearningEvent(db, second, {
      kind: "level_selected", occurredAt: AT, payload: { level: "B2" },
    });

    expect(firstA.deviceId).not.toBe(secondA.deviceId);
    expect([firstA.deviceSeq, firstB.deviceSeq]).toEqual([1, 2]);
    expect([secondA.deviceSeq, secondB.deviceSeq]).toEqual([1, 2]);
    expect(learnerIdentity(db, first)).toMatchObject({ deviceId: firstA.deviceId, sequence: 2 });
    expect(learnerIdentity(db, second)).toMatchObject({ deviceId: secondA.deviceId, sequence: 2 });

    // Trigger-written events also use the identity of the learner that owns them.
    addWord(db, first, "resolve");
    addWord(db, second, "bottle");
    const rows = journal(db);
    for (const learnerId of [first, second]) {
      const deviceId = learnerIdentity(db, learnerId).deviceId;
      expect(new Set(rows.filter((row) => row.learner_id === learnerId).map((row) => row.device_id)))
        .toEqual(new Set([deviceId]));
    }
  });

  it("keeps the legacy journal exportable and importable after the per-learner identity migration", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "glossy-journal-device-migration-"));
    const legacyMigrations = path.join(dir, "legacy-migrations");
    const source = defaultMigrationsDir();
    // Build the schema as it existed before the per-learner identity migration.
    mkdirSync(legacyMigrations);
    for (const file of readdirSync(source).filter((name) => Number.parseInt(name.slice(0, 4), 10) <= 31)) {
      copyFileSync(path.join(source, file), path.join(legacyMigrations, file));
    }
    const db = new DatabaseSync(path.join(dir, "legacy.db"));
    db.exec("PRAGMA foreign_keys = ON");
    try {
      migrate(db, legacyMigrations);
      const first = insertLearner(db, "pilot", "First learner");
      const second = insertLearner(db, "pilot", "Second learner");
      const legacyDevice = settingValue(db, "learning_device_id");
      const insert = db.prepare(`INSERT INTO learning_events
        (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      insert.run(`${legacyDevice}:1`, first, legacyDevice, 1, "word_added", AT, "word-one",
        JSON.stringify({ expressionId: "word-one", familiarity: "new" }), 0);
      insert.run(`${legacyDevice}:2`, second, legacyDevice, 2, "level_selected", AT, null,
        JSON.stringify({ level: "B1" }), 0);
      const firstBefore = exportLearningJournal(db, first, new Date(AT));
      const secondBefore = exportLearningJournal(db, second, new Date(AT));

      expect(migrate(db, source)).toContain(DEVICE_MIGRATION_FILE);

      // Existing events keep their original identity and text.
      expect(exportLearningJournal(db, first, new Date(AT))).toEqual(firstBefore);
      expect(exportLearningJournal(db, second, new Date(AT))).toEqual(secondBefore);
      const rows = journal(db);
      expect(rows.map((row) => row.device_id)).toEqual([legacyDevice, legacyDevice]);
      expect(rows.map((row) => row.payload_json)).toEqual(
        firstBefore.events.concat(secondBefore.events).map((event) => JSON.stringify(event.payload)),
      );

      // The old file still round-trips through disk and imports without loss.
      const filePath = path.join(dir, "legacy-journal.json");
      writeLearningJournalFile(filePath, firstBefore);
      expect(readLearningJournalFile(filePath)).toEqual(firstBefore);
      const destination = createTempDb();
      try {
        const destinationLearner = insertLearner(destination.db, "pilot", "Destination learner");
        expect(importLearningJournal(destination.db, destinationLearner, firstBefore))
          .toEqual({ imported: firstBefore.events.length, alreadyPresent: 0 });
        expect(listLearningEvents(destination.db, destinationLearner)).toEqual(firstBefore.events);
      } finally {
        destination.cleanup();
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("journals each trigger-backed change with the expected kind, word, learner and replay flag", () => {
    const db = fresh().db;
    const ids = exerciseTriggers(db);
    const rows = journal(db);

    // Every trigger-backed kind appears. level_selected, word_check_answer and
    // real_use_sync have no trigger in this migration and are not covered here.
    expect(countByKind(rows)).toEqual({
      evidence: 1,
      own_use: 2,
      practice_answer: 2,
      practice_reaction: 1,
      word_hidden: 1,
      word_added: 1,
      word_edited: 1,
      word_of_day: 1,
      practice_familiarity: 1,
      word_state_seed: 1,
    });
    expect(rows.filter((row) => row.learner_id !== ids.learnerId || row.word_id !== ids.wordId)).toEqual([]);

    const expectedReplay: Record<string, number> = {
      evidence: 0,
      own_use: 1,
      practice_answer: 1,
      practice_reaction: 1,
      word_hidden: 1,
      word_added: 0,
      word_edited: 0,
      word_of_day: 0,
      practice_familiarity: 0,
      word_state_seed: 1,
    };
    for (const row of rows) expect(row.replayable, row.kind).toBe(expectedReplay[row.kind]);

    const payloads = (kind: string) =>
      rows.filter((row) => row.kind === kind).map((row) => JSON.parse(row.payload_json) as Record<string, unknown>);

    expect(payloads("evidence")).toEqual([
      expect.objectContaining({ sourceEventId: ids.evidenceId, evidenceKind: "written_attempt", verdict: "almost" }),
    ]);
    expect(payloads("own_use")).toEqual(expect.arrayContaining([
      expect.objectContaining({ evidenceKind: "independent_writing", documentId: "doc-evidence" }),
      expect.objectContaining({ useKind: "independent_writing", documentId: "doc-use" }),
    ]));
    expect(payloads("practice_answer")).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceEventId: ids.answerId, rung: 2, correct: 1 }),
      expect.objectContaining({ sourceEventId: ids.reactedId, rung: 2, correct: 1 }),
    ]));
    expect(payloads("word_hidden")).toEqual([
      expect.objectContaining({ sourcePracticeEventId: ids.answerId, reaction: "not_relevant", simultaneous: 0 }),
    ]);
    expect(payloads("practice_reaction")).toEqual([
      expect.objectContaining({ sourcePracticeEventId: ids.reactedId, reaction: "too_easy", simultaneous: 1 }),
    ]);
    expect(payloads("word_added")).toEqual([expect.objectContaining({ expressionId: ids.wordId, familiarity: "new" })]);
    expect(payloads("word_edited")).toEqual([
      expect.objectContaining({ expressionId: ids.wordId, meaningChanged: 1, sourceSentenceChanged: 0, familiarityChanged: 0 }),
    ]);
    expect(payloads("word_state_seed")).toEqual([
      expect.objectContaining({ source: "saved", status: "learning", rung: 1 }),
    ]);
    expect(payloads("word_of_day")).toEqual([expect.objectContaining({ day: DAY, position: 1, wordId: ids.wordId })]);
    expect(payloads("practice_familiarity")).toEqual([expect.objectContaining({ rating: "seen_in_context" })]);

    expect(rows.find((row) => row.kind === "evidence")?.occurred_at).toBe(AT);
  });

  it("gives every journal event a device id, a positive sequence and an event id built from them", () => {
    const db = fresh().db;
    const ids = exerciseTriggers(db);
    const device = learnerIdentity(db, ids.learnerId).deviceId;
    const rows = journal(db);

    expect(rows).toHaveLength(12);
    for (const row of rows) {
      expect(row.device_id).toBe(device);
      expect(Number.isInteger(row.device_seq)).toBe(true);
      expect(row.device_seq).toBeGreaterThan(0);
      expect(row.event_id).toBe(`${row.device_id}:${row.device_seq}`);
    }
    // Each trigger takes the next number, so the sequence has no gaps and the
    // stored counter equals the last one used.
    expect(rows.map((row) => row.device_seq)).toEqual(rows.map((_, index) => index + 1));
    expect(learnerIdentity(db, ids.learnerId).sequence).toBe(12);
  });

  it("links every source row to the journal event it produced, on the same device and learner", () => {
    const db = fresh().db;
    exerciseTriggers(db);
    const journalRows = journal(db);

    const links = [
      { table: "evidence_events", event: "learning_event_id", device: "device_id", seq: "device_seq", expected: 2 },
      { table: "word_use_events", event: "learning_event_id", device: "device_id", seq: "device_seq", expected: 1 },
      { table: "word_practice_events", event: "learning_event_id", device: "device_id", seq: "device_seq", expected: 2 },
      { table: "word_practice_events", event: "reaction_event_id", device: "reaction_device_id", seq: "reaction_device_seq", expected: 2 },
      { table: "daily_words", event: "learning_event_id", device: "device_id", seq: "device_seq", expected: 1 },
    ] as const;

    for (const link of links) {
      const rows = sourceLinks(db, link.table, link.event, link.device, link.seq);
      expect(rows, `${link.table}.${link.event}`).toHaveLength(link.expected);
      for (const row of rows) {
        expect(row).toMatchObject({
          journal_learner_id: row.learner_id,
          journal_device_id: row.device_id,
          journal_device_seq: row.device_seq,
        });
      }
    }

    // Each linked journal row is reached from exactly one source row. The four
    // kinds from tables with no link columns are the only unlinked ones.
    const linkedEvents = links.flatMap((link) =>
      sourceLinks(db, link.table, link.event, link.device, link.seq).map((row) => row.event_id),
    );
    expect(new Set(linkedEvents).size).toBe(linkedEvents.length);
    const unlinkedKinds = journalRows
      .filter((row) => !linkedEvents.includes(row.event_id))
      .map((row) => row.kind)
      .sort();
    expect(unlinkedKinds).toEqual(["practice_familiarity", "word_added", "word_edited", "word_state_seed"]);
  });

  it("rejects journal rows that break the device, sequence or event id contract", () => {
    const db = fresh().db;
    const ids = exerciseTriggers(db);
    const device = learnerIdentity(db, ids.learnerId).deviceId;
    const before = journal(db);
    const insert = db.prepare(`INSERT INTO learning_events
      (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
      VALUES (?, ?, ?, ?, 'word_added', ?, NULL, '{}', 0)`);

    // A sequence number already used on this device cannot be reused.
    expect(() => insert.run(`${device}:1`, ids.learnerId, device, 1, AT)).toThrow(/UNIQUE constraint failed/);
    // The event id must be the device id and the sequence joined by a colon.
    expect(() => insert.run(`${device}:99`, ids.learnerId, device, 13, AT)).toThrow(/CHECK constraint failed/);
    expect(() => insert.run(`${device}:0`, ids.learnerId, device, 0, AT)).toThrow(/CHECK constraint failed/);
    expect(() => insert.run(":1", ids.learnerId, "", 1, AT)).toThrow(/CHECK constraint failed/);

    // Two devices may both use sequence 1 because identity is the pair.
    const secondDevice = "b".repeat(32);
    insert.run(`${secondDevice}:1`, ids.learnerId, secondDevice, 1, AT);
    expect(journal(db).filter((row) => row.device_seq === 1)).toHaveLength(2);

    expect(journal(db).filter((row) => row.device_id === device)).toEqual(before);
  });

  it("records explicit level, Word check and real-use sync events with the same identity contract", () => {
    const db = fresh().db;
    const learnerId = insertLearner(db, "pilot");
    recordChosenLevel(learnerId, "B2", { db, now: new Date(AT) });
    const round = pickWordCheckEntries(learnerId, { db, now: new Date(AT) });
    recordWordCheckAnswers(learnerId, [{ id: round.entries[0].id, answer: "new" }], { db, now: new Date(AT) });
    recordLegacyWordCheckAnswer(learnerId, "legacy-only word", "new", { db, now: new Date(AT) });
    const wordId = addWord(db, learnerId, "resolve");
    db.prepare(`INSERT INTO word_use_events (id, learner_id, word_id, kind, document_id, created_at)
      VALUES (?, ?, ?, 'independent_writing', 'real-use-doc', ?)`).run(newId(), learnerId, wordId, AT);
    recordRealUse(learnerId, wordId, { db, now: new Date(AT) });

    const rows = journal(db).filter((row) => ["level_selected", "word_check_answer", "real_use_sync"].includes(row.kind));
    expect(rows.map((row) => row.kind).sort()).toEqual([
      "level_selected", "real_use_sync", "word_check_answer", "word_check_answer",
    ]);
    for (const row of rows) {
      expect(row.device_id).toMatch(/^[0-9a-f]{32}$/);
      expect(row.device_seq).toBeGreaterThan(0);
      expect(row.event_id).toBe(`${row.device_id}:${row.device_seq}`);
    }
    expect(new Set(rows.map((row) => `${row.device_id}:${row.device_seq}`)).size).toBe(rows.length);
  });

  it("journals a scheduler introduction with the device identity contract", () => {
    const db = fresh().db;
    const learnerId = insertLearner(db, "pilot");
    const wordId = addWord(db, learnerId, "resolve");

    expect(pickSessionWords(learnerId, 8, { db, now: new Date(AT) }).some((word) => word.expressionId === wordId)).toBe(true);

    const row = journal(db).find((event) => event.kind === "word_introduced");
    expect(row).toMatchObject({ learner_id: learnerId, word_id: wordId, replayable: 1, occurred_at: AT });
    expect(row?.device_id).toMatch(/^[0-9a-f]{32}$/);
    expect(row?.device_seq).toBeGreaterThan(0);
    expect(row?.event_id).toBe(`${row?.device_id}:${row?.device_seq}`);
    expect(JSON.parse(row?.payload_json ?? "{}")).toEqual({ introducedOn: DAY });
  });

  it("replays shuffled and duplicated events deterministically across an interleaved second device", () => {
    const db = fresh().db;
    const learnerId = insertLearner(db, "pilot");
    const wordId = addWord(db, learnerId, "resolve");
    const answerPayload = {
      sourceEventId: newId(), rung: 1, productive: true, correct: true, usedHint: false, aiVerdict: "pass",
    };
    const first = appendLearningEvent(db, learnerId, {
      kind: "practice_answer", occurredAt: "2026-11-17T10:00:00.000Z", wordId,
      replayable: true, payload: answerPayload,
    });
    const secondDevice = parseLearningEvent({
      eventId: `${"b".repeat(32)}:1`, deviceId: "b".repeat(32), deviceSeq: 1,
      kind: "practice_answer", occurredAt: "2026-11-17T11:00:00.000Z", wordId,
      replayable: true, payload: answerPayload,
    });
    const last = appendLearningEvent(db, learnerId, {
      kind: "practice_answer", occurredAt: "2026-11-17T12:00:00.000Z", wordId,
      replayable: true, payload: answerPayload,
    });
    const events = listLearningEvents(db, learnerId);

    const expected = reduceLearningEvents([...events, secondDevice], [{ wordId, normalized: "resolve" }]);
    const shuffled = reduceLearningEvents([last, secondDevice, ...events.slice().reverse(), first], [{ wordId, normalized: "resolve" }]);
    expect(shuffled).toEqual(expected);
    expect(shuffled.get(wordId)?.answers).toBe(3);
    expect(shuffled.get(wordId)?.rung).toBe(expected.get(wordId)?.rung);
    expect(shuffled.get(wordId)?.nextAt).toBe(expected.get(wordId)?.nextAt);
  });

  it("changes no journal rows or settings when migrations run again", () => {
    const fixture = fresh();
    exerciseTriggers(fixture.db);
    const before = snapshot(fixture.db);

    expect(migrate(fixture.db)).toEqual([]);
    expect(snapshot(fixture.db)).toEqual(before);

    const reopened = openDatabase(fixture.path);
    try {
      expect(migrate(reopened)).toEqual([]);
      expect(snapshot(reopened)).toEqual(before);
    } finally {
      reopened.close();
    }
  });

  it("refuses a second run of the migration file and leaves the journal and settings as they were", () => {
    const db = fresh().db;
    exerciseTriggers(db);
    const before = snapshot(db);
    const sql = readFileSync(path.join(defaultMigrationsDir(), MIGRATION_FILE), "utf8");

    expect(() => db.exec(sql)).toThrow(/already exists/);
    expect(snapshot(db)).toEqual(before);
  });

  it("writes an export file and imports by event id idempotently", () => {
    const source = fresh();
    const sourceIds = exerciseTriggers(source.db);
    const exported = exportLearningJournal(source.db, sourceIds.learnerId, new Date(AT));
    const filePath = path.join(source.dir, "learning-journal.json");
    writeLearningJournalFile(filePath, exported);
      expect(readFileSync(filePath, "utf8")).toContain('"formatVersion": 2');
    expect(readLearningJournalFile(filePath)).toEqual(exported);

    const destination = createTempDb();
    try {
      const learnerId = insertLearner(destination.db, "pilot");
      const localDevice = learnerIdentity(destination.db, learnerId).deviceId;
      const localEvent = parseLearningEvent({
        eventId: `${localDevice}:50`, deviceId: localDevice, deviceSeq: 50,
        kind: "level_selected", occurredAt: AT, wordId: null, payload: { level: "B1" }, replayable: false,
      });
      const mergedFile = { ...exported, events: [...exported.events, localEvent] };
      const first = importLearningJournal(destination.db, learnerId, mergedFile);
      expect(first).toEqual({ imported: mergedFile.events.length, alreadyPresent: 0 });
      const nextLocalEvent = appendLearningEvent(destination.db, learnerId, {
        kind: "level_selected", occurredAt: "2026-11-17T10:00:00.000Z", payload: { level: "B2" },
      });
      expect(nextLocalEvent.deviceSeq).toBe(51);
      const beforeRepeat = {
        journal: journal(destination.db),
        settings: destination.db.prepare("SELECT key, value FROM settings ORDER BY key").all(),
        progress: destination.db.prepare("SELECT * FROM word_progress ORDER BY learner_id, expression_id").all(),
      };
      const second = importLearningJournal(destination.db, learnerId, mergedFile);
      expect(second).toEqual({ imported: 0, alreadyPresent: mergedFile.events.length });
      expect({
        journal: journal(destination.db),
        settings: destination.db.prepare("SELECT key, value FROM settings ORDER BY key").all(),
        progress: destination.db.prepare("SELECT * FROM word_progress ORDER BY learner_id, expression_id").all(),
      }).toEqual(beforeRepeat);

      const conflicting = structuredClone(mergedFile);
      conflicting.events[0].payload = { ...conflicting.events[0].payload, changed: true };
      expect(() => importLearningJournal(destination.db, learnerId, conflicting)).toThrow();
      expect({
        journal: journal(destination.db),
        settings: destination.db.prepare("SELECT key, value FROM settings ORDER BY key").all(),
        progress: destination.db.prepare("SELECT * FROM word_progress ORDER BY learner_id, expression_id").all(),
      }).toEqual(beforeRepeat);
    } finally {
      destination.cleanup();
    }
  });

  it("keeps imported own-use history visible to the normal engine read", () => {
    const source = fresh();
    const learnerId = insertLearner(source.db, "pilot");
    const wordId = addWord(source.db, learnerId, "resolve");
    insertIndependentUse(source.db, {
      learnerId,
      expressionIds: [wordId],
      kind: "independent_writing",
      documentId: "writing-one",
      createdAt: "2026-11-17T10:00:00.000Z",
    });
    insertIndependentUse(source.db, {
      learnerId,
      expressionIds: [wordId],
      kind: "independent_writing",
      documentId: "writing-two",
      createdAt: "2026-11-20T10:00:00.000Z",
    });
    recordRealUse(learnerId, wordId, { db: source.db, now: new Date("2026-11-21T10:00:00.000Z") });
    const exported = exportLearningJournal(source.db, learnerId, new Date("2026-11-21T10:00:00.000Z"));

    const destination = createTempDb();
    try {
      const destinationLearner = insertLearner(destination.db, "pilot");
      addWord(destination.db, destinationLearner, "resolve", wordId);
      importLearningJournal(destination.db, destinationLearner, exported);

      wordEngineCounts(destinationLearner, { db: destination.db, now: new Date("2026-11-22T10:00:00.000Z") });
      const progress = destination.db.prepare(`SELECT status, real_use_count, real_use_documents, real_use_days
        FROM word_progress WHERE learner_id = ? AND expression_id = ?`).get(destinationLearner, wordId);
      expect(progress).toEqual({ status: "active", real_use_count: 2, real_use_documents: 2, real_use_days: 2 });
    } finally {
      destination.cleanup();
    }
  });

  it("uses imported unhinted answers when scheduling the next ordinary answer", () => {
    const source = fresh();
    const learnerId = insertLearner(source.db, "pilot");
    const wordId = addWord(source.db, learnerId, "resolve");
    recordPracticeResult({ learnerId, expressionId: wordId, rung: 1, productive: false, correct: true, usedHint: false },
      { db: source.db, now: new Date("2026-11-17T10:00:00.000Z") });
    recordPracticeResult({ learnerId, expressionId: wordId, rung: 2, productive: false, correct: true, usedHint: false },
      { db: source.db, now: new Date("2026-11-18T10:00:00.000Z") });
    const exported = exportLearningJournal(source.db, learnerId, new Date("2026-11-18T10:00:00.000Z"));

    const destination = createTempDb();
    try {
      const destinationLearner = insertLearner(destination.db, "pilot");
      addWord(destination.db, destinationLearner, "resolve", wordId);
      importLearningJournal(destination.db, destinationLearner, exported);

      const result = recordPracticeResult({
        learnerId: destinationLearner,
        expressionId: wordId,
        rung: 3,
        productive: false,
        correct: true,
        usedHint: false,
      }, { db: destination.db, now: new Date("2026-11-19T10:00:00.000Z") });
      expect(result.comesBackAt).toBe("2026-11-26T10:00:00.000Z");
    } finally {
      destination.cleanup();
    }
  });

  it("restores words, progress and practice history when a journal imports into an empty learner", () => {
    const source = fresh();
    const learnerId = insertLearner(source.db, "pilot");
    const firstWordId = addWord(source.db, learnerId, "resolve");
    const secondWordId = addWord(source.db, learnerId, "bottle");
    recordPracticeResult({ learnerId, expressionId: firstWordId, rung: 1, productive: false, correct: true, usedHint: false },
      { db: source.db, now: new Date("2026-11-17T10:00:00.000Z") });
    recordPracticeResult({ learnerId, expressionId: firstWordId, rung: 2, productive: false, correct: true, usedHint: false },
      { db: source.db, now: new Date("2026-11-18T10:00:00.000Z") });
    recordPracticeResult({ learnerId, expressionId: secondWordId, rung: 1, productive: false, correct: false, usedHint: false },
      { db: source.db, now: new Date("2026-11-18T11:00:00.000Z") });

    const exported = exportLearningJournal(source.db, learnerId, new Date("2026-11-18T12:00:00.000Z"));
    const expectedIdentities = [
      { wordId: firstWordId, text: "resolve", normalized: "resolve" },
      { wordId: secondWordId, text: "bottle", normalized: "bottle" },
    ];
    // A v2 journal carries word identities so an empty learner can recreate
    // word_progress rows; the cast keeps this test compiling before that ships.
    const journalIdentities = (exported as unknown as {
      identities: { wordId: string; text: string; normalized: string }[];
    }).identities;
    expect(journalIdentities).toEqual(expect.arrayContaining(expectedIdentities));
    expect(journalIdentities).toHaveLength(expectedIdentities.length);

    const destination = createTempDb();
    try {
      // Nothing is pre-created: the imported journal alone must restore the words.
      const destinationLearner = insertLearner(destination.db, "pilot");
      expect(importLearningJournal(destination.db, destinationLearner, exported))
        .toEqual({ imported: exported.events.length, alreadyPresent: 0 });

      const progressColumns = `expression_id, text, normalized, source, status, band, rung,
        productive_answers, real_use_count, real_use_documents, real_use_days, real_use_last_at,
        consecutive_errors, answers, correct_answers, deep_known, bland, introduced_on,
        last_practiced_at, next_at, word_check_answer, level, created_at, updated_at`;
      const sourceProgress = source.db.prepare(`SELECT ${progressColumns} FROM word_progress
        WHERE learner_id = ? ORDER BY normalized`).all(learnerId);
      const destinationProgress = destination.db.prepare(`SELECT ${progressColumns} FROM word_progress
        WHERE learner_id = ? ORDER BY normalized`).all(destinationLearner);
      expect(destinationProgress).toEqual(sourceProgress);
      expect(destinationProgress).toHaveLength(2);
      expect(listLearningEvents(destination.db, destinationLearner))
        .toEqual(listLearningEvents(source.db, learnerId));
    } finally {
      destination.cleanup();
    }
  });

  it("rejects a version 1 journal on an empty learner without importing partial history", () => {
    const source = fresh();
    const learnerId = insertLearner(source.db, "pilot");
    const wordId = addWord(source.db, learnerId, "resolve");
    recordPracticeResult({ learnerId, expressionId: wordId, rung: 1, productive: false, correct: true, usedHint: false },
      { db: source.db, now: new Date("2026-11-17T10:00:00.000Z") });
    const exported = exportLearningJournal(source.db, learnerId, new Date("2026-11-18T12:00:00.000Z"));
    const legacyJournal = {
      formatVersion: 1 as const,
      exportedAt: exported.exportedAt,
      events: exported.events,
    };

    const destination = createTempDb();
    try {
      const destinationLearner = insertLearner(destination.db, "pilot");
      expect(() => importLearningJournal(destination.db, destinationLearner, legacyJournal)).toThrow();
      expect(listLearningEvents(destination.db, destinationLearner)).toEqual([]);
      expect(destination.db.prepare("SELECT COUNT(*) AS count FROM word_progress WHERE learner_id = ?")
        .get(destinationLearner)).toEqual({ count: 0 });
    } finally {
      destination.cleanup();
    }
  });

  it.each(["already_know", "too_easy", "not_relevant", "too_hard"] as const)(
    "rebuilds an answer with the simultaneous %s reaction exactly",
    (reaction) => {
      const db = fresh().db;
      const learnerId = insertLearner(db, "pilot");
      const wordId = addWord(db, learnerId, "resolve");
      db.prepare("UPDATE word_progress SET status = 'ready', rung = 2 WHERE learner_id = ? AND expression_id = ?")
        .run(learnerId, wordId);
      appendWordProgressSeed(db, learnerId, wordId, "2026-11-17T09:30:00.000Z");

      recordPracticeResult({
        learnerId,
        expressionId: wordId,
        rung: 2,
        productive: false,
        correct: true,
        usedHint: false,
        reaction,
      }, { db, now: new Date("2026-11-17T10:00:00.000Z") });
      const before = db.prepare(`SELECT source, status, band, rung, productive_answers, real_use_count,
          real_use_documents, real_use_days, real_use_last_at, consecutive_errors, answers, correct_answers,
          deep_known, bland, introduced_on, last_practiced_at, next_at, word_check_answer, level, created_at, updated_at
        FROM word_progress WHERE learner_id = ? AND expression_id = ?`).get(learnerId, wordId);

      rebuildLearningProgress(db, learnerId);
      const after = db.prepare(`SELECT source, status, band, rung, productive_answers, real_use_count,
          real_use_documents, real_use_days, real_use_last_at, consecutive_errors, answers, correct_answers,
          deep_known, bland, introduced_on, last_practiced_at, next_at, word_check_answer, level, created_at, updated_at
        FROM word_progress WHERE learner_id = ? AND expression_id = ?`).get(learnerId, wordId);
      expect(after).toEqual(before);
    },
  );

  it("replays a reaction added later as a separate transition", () => {
    const db = fresh().db;
    const learnerId = insertLearner(db, "pilot");
    const wordId = addWord(db, learnerId, "resolve");
    db.prepare("UPDATE word_progress SET status = 'ready', rung = 2 WHERE learner_id = ? AND expression_id = ?")
      .run(learnerId, wordId);
    appendWordProgressSeed(db, learnerId, wordId, "2026-11-17T09:30:00.000Z");
    const answer = recordPracticeResult({
      learnerId, expressionId: wordId, rung: 2, productive: false, correct: true, usedHint: false,
    }, { db, now: new Date("2026-11-17T10:00:00.000Z") });
    const eventId = (db.prepare("SELECT id FROM word_practice_events WHERE learner_id = ? AND expression_id = ?")
      .get(learnerId, wordId) as { id: string }).id;
    recordPracticeReaction({ learnerId, expressionId: wordId, eventId, reaction: "too_hard", correct: true },
      { db, now: new Date("2026-11-18T10:00:00.000Z") });
    const before = db.prepare(`SELECT status, rung, answers, correct_answers, bland, next_at, last_practiced_at, updated_at
      FROM word_progress WHERE learner_id = ? AND expression_id = ?`).get(learnerId, wordId);

    rebuildLearningProgress(db, learnerId);
    const after = db.prepare(`SELECT status, rung, answers, correct_answers, bland, next_at, last_practiced_at, updated_at
      FROM word_progress WHERE learner_id = ? AND expression_id = ?`).get(learnerId, wordId);
    expect(after).toEqual(before);
    expect(answer.nextRung).toBe(3);
  });
});
