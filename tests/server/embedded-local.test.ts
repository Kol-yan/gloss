import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEmbeddedLocalSession } from "@/server/auth/embedded-local-session";
import { getQuotaUsage, reserve } from "@/server/budget";
import { isEmbeddedLocalModeActive, type AppConfig } from "@/server/config";
import { BudgetExhaustedError } from "@/server/errors";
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

    expect(first.learner).toMatchObject({ id: second.learner.id, displayName: "You", quotaProfile: "local" });
    expect(first.sessionToken).not.toBe(second.sessionToken);
    expect(Number(temp.db.prepare("SELECT COUNT(*) AS n FROM learners").get()?.n)).toBe(1);
    expect(Number(temp.db.prepare("SELECT COUNT(*) AS n FROM guest_enrollments").get()?.n)).toBe(0);
    expect(Number(temp.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n)).toBe(2);
  });

  it("removes per-learner and daily practice caps while keeping the shared budget path", () => {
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
    expect(() => reserve({
      learnerId: learner.id,
      kind: "proofread",
      requestId: "embedded-over-shared-cap",
      units: 1,
      maxCostMicros: config.dailyBudgetMicros + 1,
    }, deps)).toThrow(BudgetExhaustedError);
    expect(preparePracticeSession(learner, { requestId: "embedded-first-practice" }, deps).sessionId).toBeTruthy();
    expect(config.dailyBudgetMicros).toBe(5_000_000);
  });

  it("does not activate beyond loopback", () => {
    const config = embeddedConfig({ GLOSSY_PUBLIC_URL: "https://example.com" });
    expect(isEmbeddedLocalModeActive(config)).toBe(false);
    expect(() => createEmbeddedLocalSession({ db: temp.db, config, now })).toThrow(/loopback/);
    expect(Number(temp.db.prepare("SELECT COUNT(*) AS n FROM learners").get()?.n)).toBe(0);
  });
});
