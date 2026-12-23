import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { preparePracticeSession } from "@/server/practice/sessions";
import { QuotaExceededError } from "@/server/errors";
import { createTempDb, insertLearner, testConfig, type TempDb } from "./helpers/db";

let temp: TempDb;
beforeEach(() => { temp = createTempDb(); });
afterEach(() => temp.cleanup());
const now = new Date("2026-11-04T23:59:59.000Z");
const config = testConfig();

describe("guest practice allowance", () => {
  it("claims at most three sessions, replays without spending, and resets at UTC midnight", () => {
    const id = insertLearner(temp.db, "guest");
    const learner = { id, displayName: "Guest", quotaProfile: "guest" as const };
    const deps = { db: temp.db, now, config };
    const requestId = crypto.randomUUID();
    const first = preparePracticeSession(learner, { requestId }, deps);
    expect(preparePracticeSession(learner, { requestId }, deps).sessionId).toBe(first.sessionId);
    for (let i = 0; i < 2; i++) preparePracticeSession(learner, { requestId: crypto.randomUUID() }, deps);
    expect(() => preparePracticeSession(learner, { requestId: crypto.randomUUID() }, deps)).toThrow(QuotaExceededError);
    expect(preparePracticeSession(learner, { requestId: crypto.randomUUID() }, {
      ...deps, now: new Date("2026-11-05T00:00:00.000Z"),
    }).sessionId).toBeTruthy();
  });

  it("still refuses a new round with a chosen word once the allowance is spent, but replays without spending", () => {
    const id = insertLearner(temp.db, "guest");
    const learner = { id, displayName: "Guest", quotaProfile: "guest" as const };
    const deps = { db: temp.db, now, config };
    const requestId = crypto.randomUUID();
    const first = preparePracticeSession(learner, { requestId }, deps);
    let latest = first;
    for (let i = 0; i < 2; i++) latest = preparePracticeSession(learner, { requestId: crypto.randomUUID() }, deps);
    const foreignId = crypto.randomUUID();
    // A plain new round is refused once the allowance is spent; offering a
    // foreign word cannot spend it either, and only continues the open round.
    expect(() => preparePracticeSession(learner, { requestId: crypto.randomUUID() }, deps))
      .toThrow(QuotaExceededError);
    const sessionsBefore = Number((temp.db.prepare("SELECT COUNT(*) AS n FROM practice_sessions WHERE learner_id = ?")
      .get(id) as { n: number }).n);
    expect(sessionsBefore).toBe(3);
    const continued = preparePracticeSession(learner, { requestId: crypto.randomUUID(), expressionId: foreignId }, deps);
    expect([first.sessionId, latest.sessionId]).toContain(continued.sessionId);
    expect(Number((temp.db.prepare("SELECT COUNT(*) AS n FROM practice_sessions WHERE learner_id = ?")
      .get(id) as { n: number }).n)).toBe(3);
    expect(preparePracticeSession(learner, { requestId, expressionId: foreignId }, deps).sessionId)
      .toBe(first.sessionId);
  });
});
