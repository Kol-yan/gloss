// Records the database of an earlier build for tests/update-from-previous-build.test.ts.
//
// The server code comes from the folder this runs in, so run it inside a
// checkout of the earlier build, with its packages installed. docs/releasing.md
// says when. All data is made up; the output is the SQL text of the database.
//
//   npx tsx <this repository>/tests/fixtures/previous-build/record.ts <output.sql>
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const from = (file: string) => import(pathToFileURL(path.resolve("src/server", file)).href);
const output = process.argv[2];
if (!output) throw new Error("Name the SQL file to write");

const at = (day: number) => new Date(Date.UTC(2026, 10, day, 10));
const dir = mkdtempSync(path.join(tmpdir(), "gloss-previous-build-"));

async function record() {
  const { openDatabase } = await from("db/index.ts");
  const { loadConfig } = await from("config.ts");
  const { createEmbeddedLocalSession } = await from("auth/embedded-local-session.ts");
  const { saveModelPreferences, defaultModelPreferences } = await from("models/settings.ts");
  const { saveCheckLanguages } = await from("proofread/check-languages.ts");
  const { saveProviderKey } = await from("models/key-store.ts");
  const { recordChosenLevel } = await from("learning/onboarding/word-check.ts");
  const { recordMistake } = await from("grammar/mistakes.ts");
  const { dismissFix } = await from("sentence-cache/decisions.ts");

  const file = path.join(dir, "glossy.db");
  const db = openDatabase(file);
  const config = loadConfig({ GLOSSY_PUBLIC_URL: "http://127.0.0.1:43180", GLOSSY_EMBEDDED_LOCAL_MODE: "true", GLOSSY_DATABASE_PATH: file });
  const { learner } = createEmbeddedLocalSession({ db, config, now: at(1) });
  const run = (sql: string, ...values: (string | number)[]) => db.prepare(sql).run(...values);

  // Settings.
  recordChosenLevel(learner.id, "B2", { db, now: at(1), translationLanguage: "de" });
  run("UPDATE learners SET onboarding_completed_at = ? WHERE id = ?", at(1).toISOString(), learner.id);
  saveCheckLanguages(learner.id, ["en", "fr"], db);
  const models = defaultModelPreferences();
  models.tasks.writing = {
    primary: { provider: "custom", model: "house-model" },
    fallback: { provider: "openrouter", model: "openai/gpt-oss-120b" },
  };
  saveModelPreferences(learner.id, models, { db, now: at(1) });
  // The Mac app keeps the key itself in the Keychain; the database knows the rest.
  saveProviderKey(learner.id, "custom", "not-a-real-key", { label: "House", address: "https://models.example/v1", models: ["house-model"] },
    { db, now: at(1), embeddedLocalMode: true });

  // Three saved words: being learned, called known in practice, and hidden.
  const words: [string, string, string, string, number, number][] = [
    ["w1", "break the ice", "start a friendly talk", "learning", 1, 4],
    ["w2", "by and large", "in general", "learning", 1, 2],
    ["w3", "touch base", "talk briefly", "hidden", 1, 0],
  ];
  run(`INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
       VALUES ('c1', ?, 'r1', 'made-up-hash', 9, 'custom', 'house-model', 'ok', ?)`, learner.id, at(2).toISOString());
  for (const [id, text, meaning, status, rung, answers] of words) {
    run(`INSERT INTO suggestions (id, learner_id, check_run_id, "start", "end", original, replacement, category, reason, meaning, status)
         VALUES (?, ?, 'c1', 0, 4, 'talk', ?, 'expression', 'More natural.', ?, 'accepted')`, `s-${id}`, learner.id, text, meaning);
    run(`INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, created_at)
         VALUES (?, ?, ?, ?, ?, 'new', ?)`, id, learner.id, `s-${id}`, text, meaning, at(2).toISOString());
    run(`INSERT INTO word_progress (expression_id, learner_id, text, normalized, source, status, rung, answers, last_practiced_at, next_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'saved', ?, ?, ?, ?, ?, ?, ?)`,
    id, learner.id, text, text, status, rung, answers, at(5).toISOString(), at(8).toISOString(), at(2).toISOString(), at(5).toISOString());
  }
  run(`INSERT INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
       VALUES (?, 'w2', 'actively_using', ?, ?)`, learner.id, at(2).toISOString(), at(6).toISOString());

  // "I use it" in practice takes a word out of learning.
  run("UPDATE word_progress SET status = 'ready', known_since = ? WHERE expression_id = 'w2'", at(6).toISOString());

  // Practice history: one finished round and its answers.
  run(`INSERT INTO practice_sessions (id, learner_id, request_id, status, requested_size, total, created_at)
       VALUES ('round-1', ?, 'round-request-1', 'finished', 3, 3, ?)`, learner.id, at(5).toISOString());
  for (const [id, word, correct, hint] of [["p1", "w1", 0, 0], ["p2", "w1", 1, 1], ["p3", "w2", 1, 0]] as const) {
    run(`INSERT INTO word_practice_events (id, learner_id, expression_id, rung, productive, correct, used_hint, created_at)
         VALUES (?, ?, ?, 2, 1, ?, ?, ?)`, id, learner.id, word, correct, hint, at(5).toISOString());
  }

  // Rows of features that later builds no longer have: a spoken practice task
  // with its answer, a result of the sentence detector and an invite.
  run(`INSERT INTO practice_tasks (id, learner_id, expression_id, kind, cue, situation, hint, request_id, model, created_at)
       VALUES ('task-1', ?, 'w1', 'voice', 'hidden', 'You meet a new team.', 'break the ...', 'task-request-1', 'house-model', ?)`,
  learner.id, at(4).toISOString());
  run(`INSERT INTO attempts (id, learner_id, task_id, status, answer, raw_transcript, audio_seconds, created_at, evaluated_at)
       VALUES ('attempt-1', ?, 'task-1', 'evaluated', 'I told a joke to break the ice.', 'I told a joke to break the ice', 3.5, ?, ?)`,
  learner.id, at(4).toISOString(), at(4).toISOString());
  run(`INSERT INTO evaluations (attempt_id, learner_id, verdict, task_completed, target_used, meaning_correct, form_correct, message, model, rubric_version, created_at)
       VALUES ('attempt-1', ?, 'used_well', 1, 1, 1, 1, 'Clear and natural.', 'house-model', 1, ?)`, learner.id, at(4).toISOString());
  run(`INSERT INTO detect_runs (id, learner_id, request_id, fingerprint, provider, model, status, response_json, created_at)
       VALUES ('d1', ?, 'detect-request-1', 'made-up-fingerprint', 'custom', 'house-model', 'ok', '{}', ?)`, learner.id, at(3).toISOString());
  run(`INSERT INTO invites (token_hash, label, quota_profile, max_uses, uses, created_at)
       VALUES (?, 'Made-up invite', 'pilot', 1, 1, ?)`, "b".repeat(64), at(1).toISOString());
  run("INSERT INTO invite_redemptions (token_hash, learner_id, redeemed_at) VALUES (?, ?, ?)", "b".repeat(64), learner.id, at(1).toISOString());

  // Grammar from repeated mistakes, and a fix the person turned down.
  const sentence = "Yesterday I goed home.";
  for (const day of [3, 4, 5]) {
    recordMistake(learner, { suggestionId: `m${day}`, original: "goed", replacement: "went", reason: "Use the past tense.",
      context: sentence, spanStart: sentence.indexOf("goed") }, { db, now: at(day) });
  }
  dismissFix(learner.id, "a".repeat(64), 0, db, at(6));
  db.close();
  writeFileSync(output, execFileSync("sqlite3", [file, ".dump"], { encoding: "utf8" }));
}

record().finally(() => rmSync(dir, { recursive: true, force: true }));
