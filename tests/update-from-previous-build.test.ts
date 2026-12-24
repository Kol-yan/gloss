import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Learner } from "@/server/auth/sessions";
import { closeDb, defaultMigrationsDir, getDb } from "@/server/db";
import { listGrammarPoints } from "@/server/grammar/mistakes";
import { hasCompletedOnboarding } from "@/server/learning/onboarding/completion";
import { learnerLevel } from "@/server/learning/onboarding/word-check";
import { listWords } from "@/server/learning/words";
import { listStoredKeys } from "@/server/models/key-store";
import { readModelPreferences } from "@/server/models/settings";
import { readCheckLanguages } from "@/server/proofread/check-languages";
import { SERVER_VERSION } from "@/server/version";

// A database written by the previous build itself (see previous-build/record.ts),
// updated the way the Mac app does it: this build opens the file.
const SQL = readFileSync(path.join(import.meta.dirname, "fixtures/previous-build/data.sql"), "utf8");
const NOW = new Date("2026-11-10T10:00:00.000Z");

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "gloss-update-"));
  file = path.join(dir, "glossy.db");
  const db = new DatabaseSync(file);
  db.exec(SQL);
  db.close();
  vi.stubEnv("GLOSSY_DATABASE_PATH", file);
  vi.stubEnv("GLOSSY_PUBLIC_URL", "http://127.0.0.1:43180");
  vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
});

afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const migrations = (db: DatabaseSync) => db.prepare("SELECT name FROM schema_migrations ORDER BY name").all().map((row) => String(row.name));

function readAs(db: DatabaseSync, table: string, columns: string) {
  return db.prepare(`SELECT ${columns} FROM ${table} ORDER BY 1`).all();
}

const HISTORY: [string, string][] = [
  ["expressions", "id, text, meaning, created_at"],
  ["word_practice_events", "id, expression_id, rung, productive, correct, used_hint, created_at"],
  ["practice_sessions", "id, status, total, created_at"],
  ["practice_word_familiarity", "expression_id, rating, updated_at"],
  ["learning_events", "event_id, kind, occurred_at, word_id"],
  ["learner_provider_keys", "provider, label, address, models, added_at"],
  ["learner_model_preferences", "learner_id, preferences_json"],
  ["learners", "id, display_name, level, translation_language, check_languages, onboarding_completed_at"],
  ["fix_decisions", "decision_key, revision, created_at"],
  ["sessions", "token_hash, learner_id, expires_at"],
];

it("keeps settings, words, practice history and keys when this build opens the previous build's data", () => {
  const previous = new DatabaseSync(file);
  const before = HISTORY.map(([table, columns]) => readAs(previous, table, columns));
  previous.close();
  for (const rows of before) expect(rows.length).toBeGreaterThan(0);

  const db = getDb();
  expect(migrations(db)).toEqual(readdirSync(defaultMigrationsDir()).filter((name) => name.endsWith(".sql")).sort());
  expect(HISTORY.map(([table, columns]) => readAs(db, table, columns))).toEqual(before);
  expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

  // What the screens of this build make of it.
  const id = String(db.prepare("SELECT id FROM learners").get()?.id);
  const learner: Learner = { id, displayName: "You", quotaProfile: "local", fundingSource: "byok" };
  expect(hasCompletedOnboarding(id)).toBe(true);
  expect(learnerLevel(id)).toBe("B2");
  expect(readCheckLanguages(id)).toEqual(["en", "fr"]);
  expect(readModelPreferences(id).tasks.writing).toEqual({
    primary: { provider: "custom", model: "house-model" },
    fallback: { provider: "openrouter", model: "openai/gpt-oss-120b" },
  });
  expect(listStoredKeys(id)).toMatchObject([{ provider: "custom", label: "House", address: "https://models.example/v1", models: ["house-model"] }]);
  const words = listWords(learner, { now: NOW }).words;
  expect(Object.fromEntries(words.map((word) => [word.expression.text, [word.expression.meaning, word.status]]))).toEqual({
    "break the ice": ["start a friendly talk", "learning"],
    // "I use it" in practice counts since migration 0046.
    "by and large": ["in general", "ready"],
  });
  expect(listWords(learner, { now: NOW }, { search: "", sort: "recent", status: "hidden" }).words.map((word) => word.expression.text)).toEqual(["touch base"]);
  expect(listGrammarPoints(learner)).toHaveLength(1);
});

it("copies the data before the update, and the copy opens as it was", () => {
  const previous = new DatabaseSync(file);
  const applied = migrations(previous);
  // The copy leaves out dismissed sentences (docs/restore-a-backup.md).
  const copied = HISTORY.filter(([table]) => table !== "fix_decisions");
  const before = copied.map(([table, columns]) => readAs(previous, table, columns));
  previous.close();

  const pending = migrations(getDb()).length - applied.length;
  const copies = readdirSync(dir).filter((name) => name.startsWith("glossy-before-"));
  // Data recorded from a build with the same schema needs no copy.
  expect(copies).toEqual(pending ? [`glossy-before-${SERVER_VERSION}-${applied.at(-1)!.slice(0, 4)}.db`] : []);
  for (const name of copies) {
    const copy = new DatabaseSync(path.join(dir, name), { readOnly: true });
    try {
      expect(migrations(copy)).toEqual(applied);
      expect(copied.map(([table, columns]) => readAs(copy, table, columns))).toEqual(before);
      expect(copy.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } finally {
      copy.close();
    }
  }
});
