import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usageSummary } from "../../desktop/src/ai-view";
import { defaultMigrationsDir, migrate } from "@/server/db/migrate";
import { learningDay } from "@/server/learning/day";
import { buildUsageView } from "@/server/models/screen";

let dir: string;
let db: DatabaseSync;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "gloss-past-dictation-"));
  db = new DatabaseSync(":memory:");
  for (const file of readdirSync(defaultMigrationsDir()).filter((name) => name < "0048")) {
    cpSync(path.join(defaultMigrationsDir(), file), path.join(dir, file));
  }
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, dir);
  db.exec(`INSERT INTO learners (id, display_name, quota_profile, funding_source, created_at) VALUES
    ('mine', 'Mine', 'local', 'byok', '2026-11-01T00:00:00.000Z'),
    ('hosted', 'Hosted', 'judge', 'hosted', '2026-11-01T00:00:00.000Z')`);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

let next = 0;
// A session of `blocks` ten-second reservations.
function session(learner: string, day: string, blocks: number, status: "settled" | "unknown") {
  next += 1;
  for (let block = 0; block < blocks; block += 1) {
    db.prepare(`INSERT INTO usage_reservations
      (id, learner_id, kind, request_id, units, max_cost_micros, actual_cost_micros, status, created_at, funding_source, role)
      VALUES (?, ?, 'asrSeconds', ?, 10, 0, ?, ?, ?, ?, 'dictation_stream_asr')`)
      .run(`r${next}-${block}`, learner, `speech-stream:s${next}:block:${block}`, status === "settled" ? 0 : null, status,
        `${day}T10:00:0${block}.000Z`, learner === "hosted" ? "hosted" : "byok");
  }
}

it("brings past live sessions into Usage as a count, with no made-up seconds or price", () => {
  session("mine", "2026-12-03", 3, "settled");
  session("mine", "2026-12-03", 1, "unknown");
  session("mine", "2026-12-04", 11, "settled");
  session("hosted", "2026-12-04", 1, "settled");
  // Testing a live key reserved a block under the same role.
  db.exec(`INSERT INTO usage_reservations (id, learner_id, kind, request_id, units, max_cost_micros, actual_cost_micros, status,
      created_at, funding_source, role) VALUES ('key', 'mine', 'asrSeconds', 'speech-stream:key-check-1:block:0', 1, 0, 0,
      'settled', '2026-12-04T11:00:00.000Z', 'byok', 'dictation_stream_asr')`);
  db.exec(`INSERT INTO model_usage_daily (learner_id, day, provider, task, requests, input_tokens, cache_read_tokens,
      output_tokens, audio_seconds, cost_micros, price_unknown, price_estimated, unpriced_requests) VALUES
    ('mine', '2026-12-03', 'groq', 'dictation', 2, 0, 0, 0, 7.5, 900, 0, 0, 0),
    ('hosted', '2026-12-04', 'meta', 'dictation', 2, 0, 0, 0, 7.5, 375, 0, 0, 0)`);
  db.exec(`INSERT INTO model_usage_role_daily (learner_id, day, provider, model, task, role, requests, answers,
      measured_responses, fallback_switches, input_tokens, cache_read_tokens, output_tokens, reasoning_tokens) VALUES
    ('mine', '2026-12-03', 'groq', 'whisper-large-v3', 'dictation', 'dictation_asr', 2, 2, 0, 0, 0, 0, 0, 0)`);
  const ledger = () => db.prepare("SELECT * FROM usage_reservations ORDER BY id").all();
  const before = ledger();

  expect(migrate(db).slice(0, 2)).toEqual(["0048_usage_audio_seconds.sql", "0049_past_live_dictation.sql"]);

  expect(ledger()).toEqual(before.map((row) => ({ ...row, unbilled: null })));
  expect(db.prepare(`SELECT learner_id, day, provider, requests, audio_seconds, cost_micros, unpriced_requests, price_unknown
    FROM model_usage_daily ORDER BY learner_id, day, provider`).all()).toEqual([
    { learner_id: "hosted", day: "2026-12-04", provider: "meta", requests: 3, audio_seconds: null, cost_micros: 375, unpriced_requests: 1, price_unknown: 1 },
    { learner_id: "mine", day: "2026-12-03", provider: "groq", requests: 2, audio_seconds: 7.5, cost_micros: 900, unpriced_requests: 0, price_unknown: 0 },
    { learner_id: "mine", day: "2026-12-03", provider: "unknown", requests: 2, audio_seconds: null, cost_micros: 0, unpriced_requests: 2, price_unknown: 1 },
    { learner_id: "mine", day: "2026-12-04", provider: "unknown", requests: 1, audio_seconds: null, cost_micros: 0, unpriced_requests: 1, price_unknown: 1 },
  ]);
  const view = buildUsageView("mine", new Date("2026-12-20T00:00:00.000Z"), db);
  expect(view.operations).toMatchObject([
    { roleName: "Live dictation", providerName: "Unknown provider", requests: 3, answers: 2, audioSeconds: 0, audioUnknownRequests: 3 },
    { roleName: "Dictation speech", providerName: "Groq", requests: 2, audioSeconds: 0, audioUnknownRequests: 2 },
  ]);
  expect(usageSummary(view)).toMatchObject({ total: "<$0.01", missing: "3 of 5 requests came without a price.", tasks: [{ name: "Dictation", cost: "<$0.01", requests: 5 }] });
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it("does nothing for a person who never dictated", () => {
  migrate(db);
  expect(buildUsageView("mine", new Date("2026-12-20T00:00:00.000Z"), db).rows).toEqual([]);
});

it("carries the last UTC day of learning over, so the update does not repeat it", () => {
  db.exec(`INSERT INTO daily_word_days (learner_id, day, created_at) VALUES
    ('mine', '2026-12-24', '2026-12-24T10:00:00.000Z'), ('mine', '2026-12-26', '2026-12-26T01:00:00.000Z')`);
  migrate(db);
  expect(db.prepare("SELECT * FROM learner_days").all()).toEqual([
    { learner_id: "mine", day: "2026-12-26", started_at: "2026-12-26T00:00:00.000Z", time_zone: "UTC" },
  ]);
  vi.stubEnv("TZ", "America/Los_Angeles");
  // Five in the afternoon on the 25th, after the UTC day had already changed.
  expect(learningDay(db, "mine", new Date("2026-12-26T01:30:00.000Z")).day).toBe("2026-12-26");
  expect(learningDay(db, "mine", new Date("2026-12-27T09:00:00.000Z")).day).toBe("2026-12-27");
  vi.unstubAllEnvs();
});
