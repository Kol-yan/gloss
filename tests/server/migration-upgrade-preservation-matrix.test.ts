import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { expect, it } from "vitest";
import { defaultMigrationsDir, openDatabase } from "@/server/db";

const MIGRATIONS_DIR = defaultMigrationsDir();
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith(".sql")).sort();
const PREFIXES = MIGRATIONS.map((migration, index) => ({ label: migration.slice(0, 4), count: index + 1 }));
const DAY = "2026-12-25";
const AT = `${DAY}T10:00:00.000Z`;
const FAMILIARITY_AT = "2026-12-20T10:00:00.000Z";
const NEXT_PRACTICE_AT = "2027-01-19T10:00:00.000Z";

type TableSnapshot = { table: string; columns: string[]; where?: string };
type Snapshot = TableSnapshot & { rows: SQLOutputValue[][] };
type ColumnInfo = { name: string; notnull: number; dflt_value: string | null };

const TABLE_SNAPSHOTS: TableSnapshot[] = [
  { table: "learners", columns: ["id", "display_name", "quota_profile", "funding_source", "level", "translation_language", "check_languages", "keep_secrets_from_ai"] },
  { table: "settings", columns: ["key", "value"], where: "key = 'ai_enabled'" },
  { table: "learner_model_preferences", columns: ["learner_id", "preferences_json", "updated_at"] },
  { table: "learner_provider_keys", columns: ["learner_id", "provider", "sealed", "label", "address", "models", "added_at"] },
  { table: "learner_provider_options", columns: ["learner_id", "provider", "name"] },
  { table: "expressions", columns: ["id", "learner_id", "suggestion_id", "text", "meaning", "familiarity", "source_sentence"] },
  { table: "word_progress", columns: ["expression_id", "learner_id", "text", "normalized", "source", "band", "productive_answers", "real_use_count", "answers", "correct_answers", "created_at", "updated_at"] },
  { table: "word_practice_events", columns: ["id", "learner_id", "expression_id", "rung", "productive", "correct", "used_hint", "created_at", "task_type", "ai_verdict"] },
  { table: "practice_word_familiarity", columns: ["learner_id", "expression_id", "rating", "first_seen_at", "updated_at"] },
  { table: "practice_sessions", columns: ["id", "learner_id", "status", "total", "created_at", "summary_json"] },
  { table: "practice_session_items", columns: ["id", "learner_id", "session_id", "expression_id", "status", "submitted_answer", "answer_correct", "task_type"] },
  { table: "dictionary_words", columns: ["learner_id", "word_key", "word", "created_at"] },
  { table: "usage_reservations", columns: ["id", "learner_id", "request_id", "units", "max_cost_micros", "actual_cost_micros", "status", "created_at", "settled_at", "funding_source", "role", "reported_cost_micros", "unbilled"] },
  { table: "model_usage_daily", columns: ["learner_id", "day", "provider", "task", "requests", "input_tokens", "cache_read_tokens", "output_tokens", "audio_seconds", "cost_micros", "unpriced_requests", "price_unknown", "price_estimated"], where: "task = 'writing'" },
  { table: "model_usage_role_daily", columns: ["learner_id", "day", "provider", "model", "task", "role", "requests", "answers", "measured_responses", "fallback_switches", "input_tokens", "cache_read_tokens", "output_tokens", "reasoning_tokens", "audio_seconds", "audio_unknown_requests"], where: "task = 'writing'" },
];

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function tableColumns(db: DatabaseSync, table: string): ColumnInfo[] {
  return db.prepare(`PRAGMA table_info(${quote(table)})`).all() as ColumnInfo[];
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function insertRow(db: DatabaseSync, table: string, values: Record<string, SQLInputValue>): void {
  if (!hasTable(db, table)) return;
  const schema = tableColumns(db, table);
  const available = new Set(schema.map((column) => column.name));
  const entries = Object.entries(values).filter(([name]) => available.has(name));
  const supplied = new Set(entries.map(([name]) => name));
  const missing = schema.filter((column) => column.notnull && column.dflt_value === null && !supplied.has(column.name));
  if (missing.length > 0) throw new Error(`Fixture for ${table} is missing required columns: ${missing.map((column) => column.name).join(", ")}`);
  if (entries.length === 0) return;
  const names = entries.map(([name]) => quote(name)).join(", ");
  const placeholders = entries.map(() => "?").join(", ");
  db.prepare(`INSERT INTO ${quote(table)} (${names}) VALUES (${placeholders})`).run(...entries.map(([, value]) => value));
}

function readRows(db: DatabaseSync, table: string, selected: string[], where?: string): SQLOutputValue[][] {
  const available = new Set(tableColumns(db, table).map((column) => column.name));
  const missing = selected.filter((name) => !available.has(name));
  if (missing.length > 0) throw new Error(`Upgraded ${table} is missing snapshotted columns: ${missing.join(", ")}`);
  const selection = selected.map(quote).join(", ");
  const filter = where === undefined ? "" : ` WHERE ${where}`;
  const order = selected.map(quote).join(", ");
  const rows = db.prepare(`SELECT ${selection} FROM ${quote(table)}${filter} ORDER BY ${order}`).all();
  return rows.map((row) => selected.map((name) => row[name]));
}

function capture(db: DatabaseSync): Snapshot[] {
  const result: Snapshot[] = [];
  for (const spec of TABLE_SNAPSHOTS) {
    if (!hasTable(db, spec.table)) continue;
    const available = new Set(tableColumns(db, spec.table).map((column) => column.name));
    const selected = spec.columns.filter((name) => available.has(name));
    expect(selected.length, `fixture columns for ${spec.table}`).toBeGreaterThan(0);
    const rows = readRows(db, spec.table, selected, spec.where);
    expect(rows.length, `fixture rows for ${spec.table}`).toBeGreaterThan(0);
    result.push({ ...spec, columns: selected, rows });
  }
  return result;
}

function compare(db: DatabaseSync, snapshots: Snapshot[], label: string): void {
  for (const snapshot of snapshots) {
    expect(readRows(db, snapshot.table, snapshot.columns, snapshot.where), `${label}: ${snapshot.table}`).toEqual(snapshot.rows);
  }
}

function createHistoricalDatabase(count: number): { root: string; file: string; applied: Set<string> } {
  const root = mkdtempSync(path.join(tmpdir(), "gloss-migration-prefix-"));
  const migrationsDir = path.join(root, "historical-migrations");
  try {
    mkdirSync(migrationsDir);
    const applied = new Set(MIGRATIONS.slice(0, count));
    for (const migration of applied) {
      copyFileSync(path.join(MIGRATIONS_DIR, migration), path.join(migrationsDir, migration));
    }
    const file = path.join(root, "learner.sqlite");
    const db = openDatabase(file, { migrationsDir });
    try {
      seedHistoricalRows(db, applied);
    } finally {
      db.close();
    }
    return { root, file, applied };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function seedHistoricalRows(db: DatabaseSync, applied: Set<string>): void {
  const has = (name: string) => applied.has(name);
  const knownAtStart = has("0046_known_words.sql");
  insertRow(db, "learners", {
    id: "learner-matrix", display_name: "Matrix learner", quota_profile: "pilot",
    created_at: "2026-01-01T00:00:00.000Z", funding_source: "byok", level: "B2",
    translation_language: "fr", check_languages: "en,fr", keep_secrets_from_ai: 0,
  });
  insertRow(db, "settings", { key: "ai_enabled", value: "false" });
  insertRow(db, "check_runs", {
    id: "check-matrix", learner_id: "learner-matrix", request_id: "request-matrix", text_hash: "fixture-hash",
    text_length: 24, provider: "meta", model: "muse-text-1.0", status: "success", latency_ms: 120, created_at: AT,
  });
  insertRow(db, "suggestions", {
    id: "suggestion-matrix", check_run_id: "check-matrix", learner_id: "learner-matrix", start: 0, end: 7,
    original: "a phrase", replacement: "the phrase", category: "expression", reason: "A saved expression",
    meaning_change: 0, status: "accepted", decided_at: AT, meaning: "a phrase to remember",
  });
  insertRow(db, "expressions", {
    id: "expression-matrix", learner_id: "learner-matrix", suggestion_id: "suggestion-matrix",
    text: "break the ice", meaning: "start a friendly talk", familiarity: "new",
    next_practice_at: knownAtStart ? NEXT_PRACTICE_AT : null, created_at: AT, source_sentence: "We broke the ice at lunch.",
  });
  insertRow(db, "word_progress", {
    expression_id: "expression-matrix", learner_id: "learner-matrix", text: "break the ice", normalized: "break the ice",
    source: "saved", status: knownAtStart ? "ready" : "learning", band: "common", rung: knownAtStart ? 2 : 1,
    productive_answers: 3, real_use_count: 2, consecutive_errors: 0, answers: 4, correct_answers: 3,
    deep_known: 1, bland: 0, introduced_on: DAY, last_practiced_at: "2026-12-19T10:00:00.000Z",
    next_at: knownAtStart ? NEXT_PRACTICE_AT : "2026-12-21T10:00:00.000Z",
    created_at: "2026-12-01T10:00:00.000Z", updated_at: AT, real_use_documents: 1, real_use_days: 1,
    real_use_last_at: "2026-12-18T10:00:00.000Z", word_check_answer: "use", level: "B2",
    known_since: knownAtStart ? FAMILIARITY_AT : null,
  });
  insertRow(db, "word_practice_events", {
    id: "word-practice-matrix", learner_id: "learner-matrix", expression_id: "expression-matrix",
    rung: 1, productive: 0, correct: 1, used_hint: 0, reaction: null,
    created_at: "2026-12-19T10:00:00.000Z", task_type: "use_in_sentence", hint_level: 1, response_ms: 860, ai_verdict: "pass",
  });
  insertRow(db, "practice_word_familiarity", {
    learner_id: "learner-matrix", expression_id: "expression-matrix", rating: "actively_using",
    first_seen_at: "2026-12-18T10:00:00.000Z", updated_at: FAMILIARITY_AT,
  });
  insertRow(db, "practice_sessions", {
    id: "practice-session-matrix", learner_id: "learner-matrix", request_id: "practice-request-matrix",
    status: "finished", requested_size: 1, total: 1, created_at: AT, started_at: AT, finished_at: AT,
    summary_json: "{\"correct\":1}",
  });
  insertRow(db, "practice_session_items", {
    id: "practice-item-matrix", learner_id: "learner-matrix", session_id: "practice-session-matrix", ordinal: 0,
    expression_id: "expression-matrix", word_text: "break the ice", meaning: "start a friendly talk", slot: "learn",
    word_status: "learning", start_rung: 1, frequency: "common", why: "Return to a saved expression",
    status: "answered", submitted_answer: "We broke the ice.", answer_correct: 1, answered_at: AT,
    task_type: "use_in_sentence", hint_level: 2, response_ms: 730,
  });
  insertRow(db, "dictionary_words", { learner_id: "learner-matrix", word_key: "bonjour", word: "Bonjour", created_at: AT });

  insertRow(db, "learner_model_preferences", {
    learner_id: "learner-matrix", preferences_json: "{\"matrix\":\"preserved\"}", updated_at: AT,
  });
  insertRow(db, "learner_provider_keys", {
    learner_id: "learner-matrix", provider: "custom", sealed: "sealed-fixture", label: "Matrix provider",
    address: "https://provider.example/v1", models: "[\"matrix-model\"]", added_at: AT,
  });
  insertRow(db, "learner_provider_options", { learner_id: "learner-matrix", provider: "custom", name: "zero_data_retention" });

  insertRow(db, "usage_reservations", {
    id: "proofread-reservation", learner_id: "learner-matrix", kind: "proofread", request_id: "request-matrix",
    units: 1, max_cost_micros: 500, actual_cost_micros: 240, status: "settled", created_at: AT,
    settled_at: AT, funding_source: "byok", role: "writing", reported_cost_micros: 240, unbilled: "not_sent",
  });
  if (has("0017_budget_hardening.sql")) {
    insertRow(db, "usage_reservations", {
      id: "practice-reservation", learner_id: "learner-matrix", kind: has("0044_practice_quota.sql") ? "practice" : "detect",
      request_id: "practice-pool-matrix", units: 1, max_cost_micros: 700, actual_cost_micros: 350,
      status: "settled", created_at: AT, settled_at: AT, funding_source: "hosted", role: "practice_pool",
      reported_cost_micros: 350,
    });
    insertRow(db, "usage_reservations", {
      id: "dictation-reservation", learner_id: "learner-matrix", kind: "asrSeconds",
      request_id: "speech-stream:matrix-session:block:0", units: 10, max_cost_micros: 800,
      actual_cost_micros: 400, status: "settled", created_at: AT, settled_at: AT,
      funding_source: "hosted", role: "dictation_stream_asr", reported_cost_micros: 400,
    });
    insertRow(db, "usage_reservations", {
      id: "dictation-key-check-reservation", learner_id: "learner-matrix", kind: "asrSeconds",
      request_id: "speech-stream:key-check-matrix:block:0", units: 10, max_cost_micros: 800,
      actual_cost_micros: 400, status: "settled", created_at: AT, settled_at: AT,
      funding_source: "byok", role: "dictation_stream_asr", reported_cost_micros: 400,
    });
  }
  insertRow(db, "model_usage_daily", {
    learner_id: "learner-matrix", day: DAY, provider: "meta", task: "writing", requests: 3,
    input_tokens: 12, cache_read_tokens: 2, output_tokens: 5, audio_seconds: 0, cost_micros: 350,
    unpriced_requests: 0, price_unknown: 0, price_estimated: 0,
  });
  insertRow(db, "model_usage_role_daily", {
    learner_id: "learner-matrix", day: DAY, provider: "meta", model: "muse-text-1.0", task: "writing", role: "writing",
    requests: 3, answers: 3, measured_responses: 3, fallback_switches: 0, input_tokens: 12,
    cache_read_tokens: 2, output_tokens: 5, reasoning_tokens: 1, audio_seconds: 0, audio_unknown_requests: 0,
  });
}

// Check the fields that migrations intentionally add or change separately from
// the before-and-after snapshots of fields that must keep their old values.
function assertMigratedState(db: DatabaseSync, applied: Set<string>, label: string): void {
  const reservation = db.prepare(
    "SELECT kind, funding_source, role, reported_cost_micros, unbilled FROM usage_reservations WHERE id = 'proofread-reservation'",
  ).get();
  expect(reservation, `${label}: usage record`).toEqual({
    kind: "proofread", funding_source: applied.has("0005_byok_funding.sql") ? "byok" : "hosted",
    role: applied.has("0017_budget_hardening.sql") ? "writing" : "unknown",
    reported_cost_micros: applied.has("0017_budget_hardening.sql") ? 240 : null,
    unbilled: applied.has("0050_reservation_outcome.sql") ? "not_sent" : null,
  });

  if (applied.has("0010_word_engine.sql")) {
    const familiar = applied.has("0021_practice_pedagogy.sql");
    const progress = db.prepare(
      "SELECT status, rung, next_at, known_since FROM word_progress WHERE expression_id = 'expression-matrix'",
    ).get();
    expect(progress, `${label}: 0046 known-word transformation`).toEqual({
      status: familiar ? "ready" : "learning", rung: familiar ? 2 : 1,
      next_at: familiar ? NEXT_PRACTICE_AT : "2026-12-21T10:00:00.000Z",
      known_since: familiar ? FAMILIARITY_AT : null,
    });
    const word = db.prepare("SELECT next_practice_at FROM expressions WHERE id = 'expression-matrix'").get();
    expect(word?.next_practice_at).toBe(familiar ? NEXT_PRACTICE_AT : null);
  }

  if (applied.has("0017_budget_hardening.sql")) {
    const practice = db.prepare("SELECT kind FROM usage_reservations WHERE id = 'practice-reservation'").get();
    expect(practice?.kind, `${label}: 0044 practice reservation mapping`).toBe("practice");
  }
}

function assertCurrentDictationMigration(db: DatabaseSync, label: string): void {
  expect(readRows(db, "model_usage_daily", ["provider", "requests", "audio_seconds", "unpriced_requests", "price_unknown"], "task = 'dictation'"), `${label}: 0049 excludes the BYOK key-check`).toEqual([["meta", 1, null, 1, 1]]);
  expect(readRows(db, "model_usage_role_daily", ["provider", "model", "role", "requests", "answers", "audio_unknown_requests"], "task = 'dictation'"), `${label}: inferred live dictation`).toEqual([["meta", "muse-voice-transcribe-1.0", "dictation_stream_asr", 1, 1, 1]]);
}

it.each(PREFIXES)("preserves SQLite learner data from migration prefix $label", ({ count, label }) => {
  const historical = createHistoricalDatabase(count);
  try {
    const old = new DatabaseSync(historical.file, { readOnly: true });
    let snapshots: Snapshot[];
    try {
      snapshots = capture(old);
    } finally {
      old.close();
    }

    const current = openDatabase(historical.file, { migrationsDir: MIGRATIONS_DIR });
    try {
      const applied = current.prepare("SELECT name FROM schema_migrations ORDER BY name").all() as Array<{ name: string }>;
      expect(applied.map((row) => String(row.name)), `prefix ${label}: current migrations`).toEqual(MIGRATIONS);
      compare(current, snapshots, `prefix ${label}`);
      assertMigratedState(current, historical.applied, `prefix ${label}`);
      expect(current.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(current.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

      if (historical.applied.has("0017_budget_hardening.sql") && !historical.applied.has("0049_past_live_dictation.sql")) {
        assertCurrentDictationMigration(current, `prefix ${label}`);
      }
    } finally {
      current.close();
    }
  } finally {
    rmSync(historical.root, { recursive: true, force: true });
  }
});

it("keeps the synthetic Dec 25 0049 usage totals from the earlier migration body", () => {
  const index = MIGRATIONS.indexOf("0049_past_live_dictation.sql");
  expect(index).toBeGreaterThanOrEqual(0);
  const historical = createHistoricalDatabase(index + 1);
  try {
    const seed = new DatabaseSync(historical.file);
    try {
      // The Dec 25 body used this same schema but counted a BYOK key check,
      // leaving an additional unknown-provider usage aggregate in the file.
      for (const provider of ["meta", "unknown"]) {
        insertRow(seed, "model_usage_daily", {
          learner_id: "learner-matrix", day: DAY, provider, task: "dictation", requests: 1,
          input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, audio_seconds: null,
          cost_micros: 0, unpriced_requests: 1, price_unknown: 1, price_estimated: 0,
        });
        insertRow(seed, "model_usage_role_daily", {
          learner_id: "learner-matrix", day: DAY, provider,
          model: provider === "meta" ? "muse-voice-transcribe-1.0" : "unknown", task: "dictation",
          role: "dictation_stream_asr", requests: 1, answers: 1, measured_responses: 0,
          fallback_switches: 0, input_tokens: 0, cache_read_tokens: 0, output_tokens: 0,
          reasoning_tokens: 0, audio_seconds: 0, audio_unknown_requests: 1,
        });
      }
    } finally {
      seed.close();
    }

    const old = new DatabaseSync(historical.file, { readOnly: true });
    let oldDaily: SQLOutputValue[][];
    let oldRoles: SQLOutputValue[][];
    try {
      oldDaily = readRows(old, "model_usage_daily", ["provider", "requests", "audio_seconds", "unpriced_requests", "price_unknown"], "task = 'dictation'");
      oldRoles = readRows(old, "model_usage_role_daily", ["provider", "model", "requests", "answers", "audio_unknown_requests"], "task = 'dictation'");
    } finally {
      old.close();
    }
    expect(oldDaily).toEqual([["meta", 1, null, 1, 1], ["unknown", 1, null, 1, 1]]);
    expect(oldRoles).toEqual([
      ["meta", "muse-voice-transcribe-1.0", 1, 1, 1],
      ["unknown", "unknown", 1, 1, 1],
    ]);

    const current = openDatabase(historical.file, { migrationsDir: MIGRATIONS_DIR });
    try {
      expect(readRows(current, "model_usage_daily", ["provider", "requests", "audio_seconds", "unpriced_requests", "price_unknown"], "task = 'dictation'")).toEqual(oldDaily);
      expect(readRows(current, "model_usage_role_daily", ["provider", "model", "requests", "answers", "audio_unknown_requests"], "task = 'dictation'")).toEqual(oldRoles);
      expect(current.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } finally {
      current.close();
    }
  } finally {
    rmSync(historical.root, { recursive: true, force: true });
  }
});
