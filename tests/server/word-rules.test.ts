import { describe, expect, it } from "vitest";
import {
  applyRealUse,
  nextRungDown,
  nextRungUp,
  recordAnswer,
} from "@/server/learning/priority/rules";
import type { AnswerInput } from "@/server/learning/priority/rules";
import type { StoredWord } from "@/server/learning/priority/types";
import { MISS_RETURN_MINUTES } from "@/server/learning/priority/settings";

const NOW = new Date("2026-11-04T09:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function word(overrides: Partial<StoredWord> = {}): StoredWord {
  return {
    expressionId: "w1",
    learnerId: "learner",
    text: "bottleneck",
    normalized: "bottleneck",
    source: "saved",
    status: "learning",
    band: "common",
    rung: 1,
    productiveAnswers: 0,
    realUseCount: 0,
    realUseDocuments: 0,
    realUseDays: 0,
    realUseLastAt: null,
    wordCheckAnswer: null,
    consecutiveErrors: 0,
    answers: 0,
    correctAnswers: 0,
    deepKnown: 0,
    bland: 0,
    lastPracticedAt: null,
    nextAt: null,
    introducedOn: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  };
}

function answer(overrides: Partial<AnswerInput> = {}): AnswerInput {
  return { expressionId: "w1", rung: 1, productive: false, correct: true, usedHint: false, ...overrides };
}

function daysLater(days: number): Date {
  return new Date(NOW.getTime() + days * DAY_MS);
}

describe("practice ladder", () => {
  it("moves one rung up and down, bounded to 1..6", () => {
    expect(nextRungUp(1)).toBe(2);
    expect(nextRungUp(5)).toBe(6);
    expect(nextRungUp(6)).toBe(6);
    expect(nextRungDown(3)).toBe(2);
    expect(nextRungDown(1)).toBe(1);
    expect(nextRungUp(Number.NaN)).toBe(1);
  });

  it("a correct answer moves a word to Ready without activating it", () => {
    const result = recordAnswer(answer({ rung: 1, productive: true }), word(), NOW);
    expect(result).toMatchObject({ status: "ready", nextRung: 2 });
    expect(result.status).not.toBe("active");
  });

  it("practice never activates a word, even with old productive or real-use counts", () => {
    const result = recordAnswer(
      answer({ rung: 4, productive: true }),
      word({ status: "ready", rung: 4, productiveAnswers: 20, realUseCount: 10, realUseDays: 5 }),
      NOW,
      0,
    );
    expect(result.status).toBe("ready");
  });

  it("keeps a wrong answer in Learning and brings it back within the hour", () => {
    const result = recordAnswer(answer({ correct: false }), word(), NOW);
    expect(result.status).toBe("learning");
    expect(result.nextRung).toBe(1);
    expect(result.comesBackAt).toBe(new Date(NOW.getTime() + MISS_RETURN_MINUTES * 60_000).toISOString());
  });
});

describe("spaced practice intervals", () => {
  it("uses the configured interval after the preceding unhinted successes", () => {
    const expectedDays = [1, 3, 7, 14, 14];
    for (const [successStreak, days] of expectedDays.entries()) {
      const result = recordAnswer(
        answer({ correct: true }),
        word({ status: "ready", successStreak }),
        NOW,
        0,
      );
      expect(result.comesBackAt).toBe(daysLater(days).toISOString());
    }
  });

  it("brings an almost right answer back tomorrow whatever the streak", () => {
    const result = recordAnswer({
      expressionId: "w1", rung: 4, productive: true, correct: true, usedHint: false, aiVerdict: "almost",
    }, word({ rung: 4, successStreak: 2 }), NOW);
    expect(result.comesBackAt).toBe(daysLater(1).toISOString());
  });

  it("resets to one day after a hinted answer and to minutes after an error", () => {
    const hinted = recordAnswer(answer({ usedHint: true }), word({ status: "ready", successStreak: 4 }), NOW, 0);
    expect(hinted.comesBackAt).toBe(daysLater(1).toISOString());
    const missed = recordAnswer(answer({ correct: false }), word({ status: "ready", successStreak: 4 }), NOW, 1);
    expect(missed.comesBackAt).toBe(new Date(NOW.getTime() + MISS_RETURN_MINUTES * 60_000).toISOString());
  });

  it("a miss with a reaction keeps the one-day wait", () => {
    const result = recordAnswer(answer({ correct: false, reaction: "too_hard" }), word({ status: "ready" }), NOW, 1);
    expect(result.comesBackAt).toBe(daysLater(1).toISOString());
  });

  it("keeps successful Active checks on a fixed 14-day interval", () => {
    const result = recordAnswer(
      answer({ rung: 4, productive: true }),
      word({ status: "active", rung: 4, successStreak: 0, productiveAnswers: 30 }),
      NOW,
      0,
    );
    expect(result.status).toBe("active");
    expect(result.comesBackAt).toBe(daysLater(14).toISOString());
  });

  it("schedules hinted Active checks one day later and wrong ones within the hour", () => {
    for (const [input, expected] of [
      [answer({ correct: false }), new Date(NOW.getTime() + MISS_RETURN_MINUTES * 60_000).toISOString()],
      [answer({ usedHint: true }), daysLater(1).toISOString()],
    ] as const) {
      const result = recordAnswer(
        input,
        word({ status: "active", rung: 4, successStreak: 4 }),
        NOW,
        input.correct ? 0 : 1,
      );
      expect(result.status).toBe("active");
      expect(result.comesBackAt).toBe(expected);
    }
  });

  it("does not let a reaction advance the success interval", () => {
    const result = recordAnswer(
      answer({ reaction: "already_know" }),
      word({ successStreak: 4 }),
      NOW,
      0,
    );
    expect(result.status).toBe("ready");
    expect(result.comesBackAt).toBe(daysLater(1).toISOString());
  });
});

describe("independent real use", () => {
  it("keeps the first use Ready and ignores a same-day repeat", () => {
    const first = applyRealUse(word(), NOW);
    expect(first).toMatchObject({
      status: "ready",
      active: false,
      accepted: true,
      realUseCount: 1,
      realUseDays: 1,
      realUseLastAt: NOW.toISOString(),
    });

    const sameDay = applyRealUse(
      word({ realUseCount: 1, realUseDays: 1, realUseLastAt: NOW.toISOString() }),
      new Date(NOW.getTime() + 12 * 60 * 60 * 1000),
    );
    expect(sameDay).toMatchObject({ accepted: false, status: "learning", realUseCount: 1, realUseDays: 1 });
  });

  it("requires a different day and at least three full days before activation", () => {
    const first = word({ realUseCount: 1, realUseDays: 1, realUseLastAt: NOW.toISOString() });
    const twoDays = applyRealUse(first, daysLater(2));
    expect(twoDays).toMatchObject({ accepted: false, active: false, realUseCount: 1, realUseDays: 1 });

    const threeDays = applyRealUse(first, daysLater(3));
    expect(threeDays).toMatchObject({
      status: "active",
      active: true,
      accepted: true,
      realUseCount: 2,
      realUseDays: 2,
      realUseLastAt: daysLater(3).toISOString(),
    });
  });

  it("does not count a later use without a prior timestamp", () => {
    const result = applyRealUse(word({ realUseCount: 1, realUseDays: 1 }), daysLater(7));
    expect(result).toMatchObject({ accepted: false, active: false, realUseCount: 1, realUseDays: 1 });
  });

  it("does not resurrect a hidden word", () => {
    const result = applyRealUse(word({ status: "hidden" }), NOW);
    expect(result).toMatchObject({ status: "hidden", active: false, accepted: false, realUseCount: 0 });
  });
});

describe("two errors and self-reports", () => {
  it("moves Ready to Learning and Active to Ready after two consecutive errors", () => {
    const ready = recordAnswer(
      answer({ rung: 2, correct: false }),
      word({ status: "ready", rung: 2, consecutiveErrors: 1 }),
      NOW,
      2,
    );
    expect(ready).toMatchObject({ status: "learning", nextRung: 1 });

    const active = recordAnswer(
      answer({ rung: 4, correct: false }),
      word({ status: "active", rung: 4, realUseCount: 2, realUseDays: 2, consecutiveErrors: 1 }),
      NOW,
      2,
    );
    expect(active).toMatchObject({ status: "ready", nextRung: 3 });
  });

  it("already know makes a non-active word Ready, never Active", () => {
    const result = recordAnswer(answer({ reaction: "already_know" }), word(), NOW, 0);
    expect(result.status).toBe("ready");
    expect(result.nextRung).toBe(2);
  });

  it("not relevant hides a word and a hidden word stays hidden", () => {
    const result = recordAnswer(answer({ reaction: "not_relevant" }), word({ status: "ready" }), NOW, 0);
    expect(result.status).toBe("hidden");
    const later = recordAnswer(answer({ reaction: "too_easy" }), word({ status: "hidden" }), NOW, 0);
    expect(later.status).toBe("hidden");
  });

  it("too hard moves down one rung, while too easy only marks Ready", () => {
    const hard = recordAnswer(
      answer({ rung: 3, correct: false, reaction: "too_hard" }),
      word({ status: "ready", rung: 3 }),
      NOW,
      1,
    );
    expect(hard).toMatchObject({ status: "ready", nextRung: 2, comesBackAt: daysLater(1).toISOString() });

    const easy = recordAnswer(answer({ reaction: "too_easy" }), word(), NOW, 0);
    expect(easy).toMatchObject({ status: "ready", nextRung: 2 });
  });
});
