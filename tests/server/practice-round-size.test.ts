import { describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { login, installApp, db, seedExpression } from "./helpers/app";
import { minutesForWords, roundSizeNote, SECONDS_PER_WORD, todayPracticePlan } from "@/server/practice/round-size";
import { finishPracticeSession, practiceSessionReadiness, preparePracticeSession } from "@/server/practice/sessions";

installApp();

function seedDueWord(learnerId: string, text: string) {
  const { expressionId } = seedExpression(learnerId, { text, meaning: `meaning of ${text}` });
  db().prepare("UPDATE expressions SET familiarity = 'known_unused' WHERE id = ?").run(expressionId);
  return expressionId;
}

describe("honest round size", () => {
  it("turns words into minutes the way the first practice promises: 8 words, about 6 minutes", () => {
    expect(SECONDS_PER_WORD).toBe(45);
    expect(minutesForWords(8)).toBe(6);
    expect(minutesForWords(3)).toBe(2);
    expect(minutesForWords(1)).toBe(1);
    expect(minutesForWords(0)).toBe(0);
  });

  it("explains a short round and stays silent for a full or empty one", () => {
    const learner = login();
    const now = new Date();
    expect(roundSizeNote(db(), learner.learner.id, 8, now)).toBeNull();
    expect(roundSizeNote(db(), learner.learner.id, 0, now)).toBeNull();
    expect(roundSizeNote(db(), learner.learner.id, 3, now)).toBe("The rest are not due yet.");

    // A brand-new word that is not in any round waits behind the daily pace.
    const id = seedDueWord(learner.learner.id, "fresh");
    db().prepare(`INSERT INTO word_progress
      (expression_id, learner_id, text, normalized, source, status, band, rung, created_at, updated_at)
      VALUES (?, ?, 'fresh', 'fresh', 'saved', 'learning', 'core', 1, ?, ?)`)
      .run(id, learner.learner.id, now.toISOString(), now.toISOString());
    expect(roundSizeNote(db(), learner.learner.id, 3, now)).toBe("New words come 3 a day.");
  });

  it("puts the reason on a short round's readiness and nothing on a full one", () => {
    const learner = login();
    seedDueWord(learner.learner.id, "careful");
    seedDueWord(learner.learner.id, "steady");
    const short = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 2 });
    expect(short.total).toBe(2);
    // Starter words wait behind the daily pace of new words.
    expect(practiceSessionReadiness(learner.learner.id, short.sessionId).note).toBe("New words come 3 a day.");
    // With no new word waiting, the round is short because the rest is not due.
    db().prepare("DELETE FROM word_progress WHERE learner_id = ? AND source = 'starter'").run(learner.learner.id);
    expect(practiceSessionReadiness(learner.learner.id, short.sessionId).note).toBe("The rest are not due yet.");
  });

  it("tells the finished round how big the next one is and why", () => {
    const learner = login();
    for (const text of ["careful", "steady", "swift"]) seedDueWord(learner.learner.id, text);
    const first = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    db().prepare(`UPDATE practice_session_items SET status = 'answered', answer_correct = 1, answered_at = ?
      WHERE learner_id = ? AND session_id = ?`).run(new Date().toISOString(), learner.learner.id, first.sessionId);
    const summary = finishPracticeSession(learner.learner.id, first.sessionId);
    expect(summary.nextRoundAvailable).toBe(true);
    expect(summary.nextRoundSize).toBeGreaterThan(0);
    expect(summary.nextRoundSize).toBeLessThan(8);
    expect(summary.nextRoundNote).toBe("New words come 3 a day.");
  });

  it("reports today's words and minutes for Home from the open round or the next round", () => {
    const learner = login();
    seedDueWord(learner.learner.id, "careful");
    seedDueWord(learner.learner.id, "steady");
    const before = todayPracticePlan(learner.learner.id);
    expect(before).not.toBeNull();
    expect(before!.minutes).toBe(minutesForWords(before!.words));
    const readiness = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 2 });
    const open = todayPracticePlan(learner.learner.id);
    expect(open?.words).toBe(readiness.total);
    expect(open?.minutes).toBe(minutesForWords(readiness.total));
  });
});
