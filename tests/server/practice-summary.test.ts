import { describe, expect, it } from "vitest";
import { createTempDb, insertLearner, type TempDb } from "./helpers/db";
import { finishPracticeSession } from "@/server/practice/sessions";
import { newId } from "@/server/ids";

let temp: TempDb;
const NOW = new Date("2026-06-10T10:00:00.000Z");

function seedWord(
  learnerId: string,
  text: string,
  status: "learning" | "ready" | "active" | "hidden",
  nextAt: string | null = null,
): string {
  const expressionId = newId();
  temp.db
    .prepare(
      `INSERT INTO word_progress
        (expression_id, learner_id, text, normalized, source, status, next_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'added', ?, ?, ?, ?)`,
    )
    .run(
      expressionId,
      learnerId,
      text,
      text.toLocaleLowerCase(),
      status,
      nextAt,
      NOW.toISOString(),
      NOW.toISOString(),
    );
  return expressionId;
}

function seedSession(learnerId: string, total: number): string {
  const sessionId = newId();
  temp.db
    .prepare(
      `INSERT INTO practice_sessions
        (id, learner_id, request_id, status, requested_size, total, created_at, started_at)
       VALUES (?, ?, ?, 'ready', ?, ?, ?, ?)`,
    )
    .run(
      sessionId,
      learnerId,
      newId(),
      total,
      total,
      NOW.toISOString(),
      new Date(NOW.getTime() - 5 * 60 * 1000).toISOString(),
    );
  return sessionId;
}

function seedItem(
  learnerId: string,
  sessionId: string,
  ordinal: number,
  expressionId: string,
  word: string,
  wordStatus: string,
  opts: { correct?: boolean | null; unavailable?: boolean } = {},
): string {
  const itemId = newId();
  const answerJson =
    opts.correct === null && !opts.unavailable
      ? null
      : JSON.stringify({ aiVerdict: opts.unavailable ? "unavailable" : null });
  temp.db
    .prepare(
      `INSERT INTO practice_session_items
        (id, learner_id, session_id, ordinal, expression_id, word_text, meaning,
         slot, word_status, start_rung, frequency, why, status, task_type,
         answer_correct, answer_json, output_evaluation_json, answered_at)
       VALUES (?, ?, ?, ?, ?, ?, 'meaning', 'learn', ?, 1, 'core', 'reason',
         'answered', 'meaning_recognition', ?, ?, ?, ?)`,
    )
    .run(
      itemId,
      learnerId,
      sessionId,
      ordinal,
      expressionId,
      word,
      wordStatus,
      opts.correct === undefined || opts.correct === null ? null : Number(opts.correct),
      answerJson,
      opts.unavailable ? JSON.stringify({ verdict: "unavailable" }) : null,
      NOW.toISOString(),
    );
  if (opts.unavailable) {
    temp.db
      .prepare(
        `INSERT INTO word_practice_events
          (id, learner_id, expression_id, rung, productive, correct, used_hint, created_at, ai_verdict)
         VALUES (?, ?, ?, 4, 0, 0, 0, ?, 'unavailable')`,
      )
      .run(itemId, learnerId, expressionId, NOW.toISOString());
  }
  return itemId;
}

describe("practice summary words", () => {
  it("lists answered words in ordinal order with schedule and status movement", () => {
    temp = createTempDb();
    try {
      const learnerId = insertLearner(temp.db);
      const first = seedWord(learnerId, "bottleneck", "ready", "2026-06-12T10:00:00.000Z");
      const second = seedWord(learnerId, "resolve", "learning", "2026-06-11T10:00:00.000Z");
      const sessionId = seedSession(learnerId, 2);
      // Insert out of order to prove ordinal ordering in the response.
      seedItem(learnerId, sessionId, 1, second, "resolve", "learning", { correct: true });
      seedItem(learnerId, sessionId, 0, first, "bottleneck", "learning", { correct: true });

      const finish = finishPracticeSession(learnerId, sessionId, { db: temp.db, now: NOW });
      expect(finish.words).toHaveLength(2);
      expect(finish.words!.map((entry) => entry.word)).toEqual(["bottleneck", "resolve"]);
      expect(finish.words![0]).toMatchObject({
        beforeStatus: "learning",
        status: "ready",
        checked: true,
      });
      expect(finish.words![0].comesBackText).toBe("in 2 days");
      expect(finish.words![1].comesBackText).toBe("tomorrow");
    } finally {
      temp.cleanup();
    }
  });

  it("marks unavailable words unchecked without schedule or status change", () => {
    temp = createTempDb();
    try {
      const learnerId = insertLearner(temp.db);
      const expressionId = seedWord(learnerId, "bottleneck", "learning", null);
      const sessionId = seedSession(learnerId, 1);
      seedItem(learnerId, sessionId, 0, expressionId, "bottleneck", "learning", {
        correct: false,
        unavailable: true,
      });

      const finish = finishPracticeSession(learnerId, sessionId, { db: temp.db, now: NOW });
      expect(finish.words).toHaveLength(1);
      expect(finish.words![0]).toMatchObject({
        word: "bottleneck",
        beforeStatus: "learning",
        status: "learning",
        comesBackText: "No schedule change",
        checked: false,
      });
    } finally {
      temp.cleanup();
    }
  });

  it("counts answers the model could not check apart, so a round of only those is not a result", () => {
    temp = createTempDb();
    try {
      const learnerId = insertLearner(temp.db);
      const first = seedWord(learnerId, "bottleneck", "learning", null);
      const second = seedWord(learnerId, "resolve", "learning", null);
      const sessionId = seedSession(learnerId, 2);
      seedItem(learnerId, sessionId, 0, first, "bottleneck", "learning", { correct: false, unavailable: true });
      seedItem(learnerId, sessionId, 1, second, "resolve", "learning", { correct: false, unavailable: true });
      const finish = finishPracticeSession(learnerId, sessionId, { db: temp.db, now: NOW });
      expect(finish).toMatchObject({ answered: 0, correct: 0, unchecked: 2 });
    } finally {
      temp.cleanup();
    }
  });

  it("reports hidden words as hidden from practice and same-day returns as later today", () => {
    temp = createTempDb();
    try {
      const learnerId = insertLearner(temp.db);
      const hidden = seedWord(learnerId, "bottleneck", "hidden", "2026-06-12T10:00:00.000Z");
      const today = seedWord(learnerId, "resolve", "ready", "2026-06-10T18:00:00.000Z");
      const sessionId = seedSession(learnerId, 2);
      seedItem(learnerId, sessionId, 0, hidden, "bottleneck", "ready", { correct: true });
      seedItem(learnerId, sessionId, 1, today, "resolve", "learning", { correct: true });

      const finish = finishPracticeSession(learnerId, sessionId, { db: temp.db, now: NOW });
      expect(finish.words).toHaveLength(2);
      expect(finish.words![0]).toMatchObject({
        word: "bottleneck",
        beforeStatus: "ready",
        status: "hidden",
        comesBackText: "Hidden from practice",
        note: "Hidden from practice",
        checked: true,
      });
      expect(finish.words![1]).toMatchObject({
        word: "resolve",
        comesBackText: "later today",
        checked: true,
      });
    } finally {
      temp.cleanup();
    }
  });

  it("excludes unanswered words, isolates learners and replays the snapshot", () => {
    temp = createTempDb();
    try {
      const learnerId = insertLearner(temp.db);
      const otherId = insertLearner(temp.db);
      const answered = seedWord(learnerId, "bottleneck", "ready", "2026-06-12T10:00:00.000Z");
      const pending = seedWord(learnerId, "resolve", "learning", null);
      const foreign = seedWord(otherId, "bottleneck", "active", null);
      const sessionId = seedSession(learnerId, 2);
      seedItem(learnerId, sessionId, 0, answered, "bottleneck", "learning", { correct: true });
      const pendingId = newId();
      temp.db
        .prepare(
          `INSERT INTO practice_session_items
            (id, learner_id, session_id, ordinal, expression_id, word_text, meaning,
             slot, word_status, start_rung, frequency, why, status, task_type)
           VALUES (?, ?, ?, 1, ?, ?, 'meaning', 'learn', 'learning', 1, 'core', 'reason',
             'issued', 'meaning_recognition')`,
        )
        .run(pendingId, learnerId, sessionId, pending, "resolve");
      const foreignSession = seedSession(otherId, 1);
      seedItem(otherId, foreignSession, 0, foreign, "bottleneck", "learning", { correct: true });

      const first = finishPracticeSession(learnerId, sessionId, { db: temp.db, now: NOW });
      expect(first.words!.map((entry) => entry.word)).toEqual(["bottleneck"]);
      // Status moved on after the snapshot; a replay must return the stored words.
      temp.db
        .prepare("UPDATE word_progress SET status = 'active' WHERE expression_id = ?")
        .run(answered);
      const replay = finishPracticeSession(learnerId, sessionId, { db: temp.db, now: NOW });
      expect(replay).toEqual(first);
    } finally {
      temp.cleanup();
    }
  });
});

describe("tools invitation after the first finished round", () => {
  function seedCheckRun(learnerId: string, client: string | null): void {
    temp.db
      .prepare(
        `INSERT INTO check_runs
          (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at, client)
         VALUES (?, ?, ?, 'h', 10, 'p', 'm', 'done', ?, ?)`,
      )
      .run(newId(), learnerId, newId(), NOW.toISOString(), client);
  }

  function finishFirstRound(learnerId: string): boolean | undefined {
    const expressionId = seedWord(learnerId, "bottleneck", "learning", null);
    const sessionId = seedSession(learnerId, 1);
    seedItem(learnerId, sessionId, 0, expressionId, "bottleneck", "learning", { correct: true });
    return finishPracticeSession(learnerId, sessionId, { db: temp.db, now: NOW }).showToolsInvitation;
  }

  it("is offered to a learner who has not used the extension or the desktop app", () => {
    temp = createTempDb();
    try {
      const learnerId = insertLearner(temp.db);
      seedCheckRun(learnerId, "web");
      expect(finishFirstRound(learnerId)).toBe(true);
    } finally {
      temp.cleanup();
    }
  });

  it.each(["extension", "desktop"])("is not offered to a learner who already checks writing with the %s", (client) => {
    temp = createTempDb();
    try {
      const learnerId = insertLearner(temp.db);
      seedCheckRun(learnerId, client);
      expect(finishFirstRound(learnerId)).toBe(false);
    } finally {
      temp.cleanup();
    }
  });
});
