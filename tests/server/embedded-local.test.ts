import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEmbeddedLocalSession } from "@/server/auth/embedded-local-session";
import { EMBEDDED_LOCAL_LEARNER_SETTING } from "@/server/auth/embedded-local-state";
import { getQuotaUsage, reserve } from "@/server/budget";
import { isEmbeddedLocalModeActive, type AppConfig } from "@/server/config";
import { preparePracticeSession } from "@/server/practice/sessions";
import { createTempDb, testConfig, type TempDb } from "./helpers/db";

let temp: TempDb;
beforeEach(() => { temp = createTempDb(); });
afterEach(() => temp.cleanup());

const now = new Date("2026-11-20T12:00:00.000Z");

function embeddedConfig(overrides: Record<string, string> = {}): AppConfig {
  return testConfig({
    GLOSSY_EMBEDDED_LOCAL_MODE: "true",
    GLOSSY_PUBLIC_URL: "http://127.0.0.1:43180",
    GUEST_DAILY_PRACTICE_SESSIONS: "0",
    ...overrides,
  });
}

describe("embedded local learner", () => {
  it("keeps one learner per app database and skips guest enrollment", () => {
    const config = embeddedConfig();
    expect(isEmbeddedLocalModeActive(config)).toBe(true);
    const first = createEmbeddedLocalSession({ db: temp.db, config, now });
    const second = createEmbeddedLocalSession({ db: temp.db, config, now: new Date(now.getTime() + 1_000) });

    expect(first.learner).toMatchObject({
      id: second.learner.id, displayName: "You", quotaProfile: "local", fundingSource: "byok",
    });
    expect(temp.db.prepare("SELECT funding_source FROM learners").get()).toEqual({ funding_source: "byok" });
    expect(first.sessionToken).not.toBe(second.sessionToken);
    expect(Number(temp.db.prepare("SELECT COUNT(*) AS n FROM learners").get()?.n)).toBe(1);
    expect(Number(temp.db.prepare("SELECT COUNT(*) AS n FROM guest_enrollments").get()?.n)).toBe(0);
    expect(Number(temp.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n)).toBe(2);
  });

  it("moves a learner saved on operator funding to the app's own keys", () => {
    const config = embeddedConfig();
    // Engines released before this change saved the learner on operator funding.
    const learner = { id: "embedded-learner-from-an-older-engine" };
    temp.db.prepare(
      "INSERT INTO learners (id, display_name, quota_profile, funding_source, created_at) VALUES (?, 'You', 'local', 'hosted', ?)",
    ).run(learner.id, now.toISOString());
    temp.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(EMBEDDED_LOCAL_LEARNER_SETTING, learner.id);

    const again = createEmbeddedLocalSession({ db: temp.db, config, now });

    expect(again.learner).toMatchObject({ id: learner.id, fundingSource: "byok" });
    expect(temp.db.prepare("SELECT funding_source FROM learners WHERE id = ?").get(learner.id))
      .toEqual({ funding_source: "byok" });
  });

  it("removes per-learner, daily practice and operator dollar caps", () => {
    const config = embeddedConfig();
    const { learner } = createEmbeddedLocalSession({ db: temp.db, config, now });
    const deps = { db: temp.db, config, now };

    for (let index = 0; index < 31; index += 1) {
      expect(() => reserve({
        learnerId: learner.id,
        kind: "proofread",
        requestId: `embedded-proofread-${index}`,
        units: 1,
        maxCostMicros: 0,
      }, deps)).not.toThrow();
    }
    expect(getQuotaUsage(learner, deps).proofread).toMatchObject({ unlimited: true });
    // The learner pays its own provider, so the operator's daily ceiling does not apply.
    expect(() => reserve({
      learnerId: learner.id,
      kind: "proofread",
      requestId: "embedded-over-operator-cap",
      units: 1,
      maxCostMicros: config.dailyBudgetMicros + 1,
    }, deps)).not.toThrow();
    expect(preparePracticeSession(learner, { requestId: "embedded-first-practice" }, deps).sessionId).toBeTruthy();
  });

  it("does not activate beyond loopback", () => {
    const config = embeddedConfig({ GLOSSY_PUBLIC_URL: "https://example.com" });
    expect(isEmbeddedLocalModeActive(config)).toBe(false);
    expect(() => createEmbeddedLocalSession({ db: temp.db, config, now })).toThrow(/loopback/);
    expect(Number(temp.db.prepare("SELECT COUNT(*) AS n FROM learners").get()?.n)).toBe(0);
  });
});
