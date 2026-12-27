import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  connection: async () => {},
}));

import { GET } from "@/app/api/health/route";
import { closeDb, getDb } from "@/server/db";

let dir: string;
let previous = new Map<string, string | undefined>();
const ENV_KEYS = [
  "GLOSSY_DATABASE_PATH",
  "GLOSSY_EMBEDDED_LOCAL_MODE",
  "GLOSSY_EMBEDDED_LOCAL_SECRET",
  "GLOSSY_PUBLIC_URL",
];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "glossy-health-"));
  previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
});

afterEach(() => {
  closeDb();
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("GET /api/health", () => {
  it("opens the database, applies migrations and reports only ok", async () => {
    process.env.GLOSSY_DATABASE_PATH = path.join(dir, "sub", "health.db");
    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: true });
    const applied = getDb().prepare("SELECT name FROM schema_migrations ORDER BY name").all();
    expect(applied.map((row) => row.name)).toEqual([
      "0001_init.sql",
      "0002_practice.sql",
      "0003_stale_work.sql",
      "0004_task_generation_claims.sql",
      "0005_byok_funding.sql",
      "0006_word_pronunciation.sql",
      "0007_check_run_routing.sql",
      "0008_sentence_detection.sql",
      "0009_writing_evidence.sql",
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
  });

  it("answers 503 without details when the database cannot be opened", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const blocker = path.join(dir, "not-a-directory");
    writeFileSync(blocker, "x");
    process.env.GLOSSY_DATABASE_PATH = path.join(blocker, "health.db");

    const response = await GET();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false });
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0][0])).not.toContain(blocker);
  });

  it("proves embedded-engine health with an HMAC over the fresh challenge", async () => {
    const secret = "test-only-engine-secret";
    const challenge = "0123456789abcdef".repeat(4);
    process.env.GLOSSY_DATABASE_PATH = path.join(dir, "embedded.db");
    process.env.GLOSSY_EMBEDDED_LOCAL_MODE = "true";
    process.env.GLOSSY_EMBEDDED_LOCAL_SECRET = secret;
    process.env.GLOSSY_PUBLIC_URL = "http://127.0.0.1:43180";

    const response = await GET(new Request(`http://127.0.0.1:43180/api/health?challenge=${challenge}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      proof: createHmac("sha256", secret).update(challenge).digest("base64"),
    });
  });
});
