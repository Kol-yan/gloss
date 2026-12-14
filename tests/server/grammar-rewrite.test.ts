import { describe, expect, it, vi } from "vitest";
import { GRAMMAR_ACTIVE_CORRECT } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { GET as sessionGrammarRoute } from "@/app/api/practice/sessions/[sessionId]/grammar/route";
import { POST as answerRoute } from "@/app/api/practice/grammar/[taskId]/answer/route";
import { listGrammarPoints, hideGrammarPoint, recordMistake } from "@/server/grammar/mistakes";
import { answerRewrite, rewriteForSession, rewriteIsCorrect, skipRewrite } from "@/server/grammar/rewrite";
import { newId } from "@/server/ids";
import { db, installApp, login } from "./helpers/app";

installApp();

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date("2026-12-01T10:00:00Z");

function learnerWithPoint() {
  const login1 = login("pilot");
  const context = "Unless you will call me, I will leave.";
  for (const n of [0, 1, 2]) {
    recordMistake(login1.learner, {
      suggestionId: `s${n}`, original: "will call", replacement: "call",
      context, spanStart: context.indexOf("will call"), reason: "After unless, use the present. Not will.",
    }, { now: new Date(T0.getTime() + n * 1000) });
  }
  return login1.learner;
}

function session(learnerId: string): string {
  const id = newId();
  db().prepare(
    `INSERT INTO practice_sessions (id, learner_id, request_id, status, requested_size, total, created_at)
     VALUES (?, ?, ?, 'ready', 3, 3, ?)`,
  ).run(id, learnerId, newId(), T0.toISOString());
  return id;
}

describe("rewrite check", () => {
  it("accepts the fixed wording and rejects the wrong one", () => {
    expect(rewriteIsCorrect("Unless you call me, I will leave.", "will call", "call")).toBe(true);
    expect(rewriteIsCorrect("If you do not phone, I go.", "will call", "call")).toBe(false);
    expect(rewriteIsCorrect("Unless you will call me, I will leave.", "will call", "call")).toBe(false);
    expect(rewriteIsCorrect("I ate an apple.", "a", "an")).toBe(true);
    expect(rewriteIsCorrect("I ate the apple today.", "the", "")).toBe(false);
  });
});

describe("one rewrite per session", () => {
  it("serves one task per session and none again after it is answered", () => {
    const learner = learnerWithPoint();
    const first = session(learner.id);
    const now = { now: new Date(T0.getTime() + DAY) };
    const task = rewriteForSession(learner, first, now);
    expect(task).toMatchObject({ sentence: "Unless you will call me, I will leave.", wrongStart: 11, wrongEnd: 20 });
    expect(rewriteForSession(learner, first, now)?.id).toBe(task?.id);
    answerRewrite(learner, task!.id, "Unless you call me, I will leave.", now);
    expect(rewriteForSession(learner, first, now)).toBeNull();
  });

  it("does not offer the same point twice in one half day, and not another learner's", () => {
    const learner = learnerWithPoint();
    const now = { now: new Date(T0.getTime() + DAY) };
    expect(rewriteForSession(learner, session(learner.id), now)).not.toBeNull();
    expect(rewriteForSession(learner, session(learner.id), { now: new Date(now.now.getTime() + 60_000) })).toBeNull();
    const other = login("judge").learner;
    expect(rewriteForSession(other, session(other.id), now)).toBeNull();
  });

  it("returns nothing for a session of another learner", async () => {
    const learner = learnerWithPoint();
    const mine = session(learner.id);
    login("judge");
    const response = await sessionGrammarRoute(new Request("http://localhost/x"), { params: Promise.resolve({ sessionId: mine }) });
    expect(response.status).toBe(404);
  });

  it("keeps serving after a later example starts with a capital letter", () => {
    const { learner } = login("pilot");
    const edits: Array<[string, string, string]> = [
      ["a orange", "a", "an"], ["a apple", "a", "an"], ["a hour", "a", "an"], ["A orange", "A", "An"],
    ];
    edits.forEach(([context, original, replacement], n) => {
      recordMistake(learner, {
        suggestionId: `c${n}`, original, replacement, context, spanStart: 0,
        reason: "Use an before a vowel sound.",
      }, { now: new Date(T0.getTime() + n * 1000) });
    });
    const task = rewriteForSession(learner, session(learner.id), { now: new Date(T0.getTime() + 3 * DAY) });
    expect(task).not.toBeNull();
    expect(task?.sentence.slice(task.wrongStart, task.wrongEnd).toLowerCase()).toBe("a");
  });

  it("serves nothing for a hidden point", () => {
    const learner = learnerWithPoint();
    hideGrammarPoint(learner, listGrammarPoints(learner)[0].id);
    expect(rewriteForSession(learner, session(learner.id), { now: new Date(T0.getTime() + DAY) })).toBeNull();
  });
});

describe("progress", () => {
  it("counts right rewrites on different days and turns the point Active", () => {
    const learner = learnerWithPoint();
    for (let day = 1; day <= GRAMMAR_ACTIVE_CORRECT; day += 1) {
      const now = { now: new Date(T0.getTime() + day * DAY) };
      const task = rewriteForSession(learner, session(learner.id), now);
      const result = answerRewrite(learner, task!.id, "Unless you call me, I will leave.", now);
      expect(result).toMatchObject({ correct: true, fixed: "Unless you call me, I will leave.", fixedStart: 11, fixedEnd: 15 });
      expect(listGrammarPoints(learner)[0].correct).toBe(day);
    }
    expect(listGrammarPoints(learner)[0].status).toBe("active");
  });

  it("does not count a wrong answer or a skip as progress or as a miss", () => {
    const learner = learnerWithPoint();
    const now = { now: new Date(T0.getTime() + DAY) };
    const task = rewriteForSession(learner, session(learner.id), now);
    const wrong = answerRewrite(learner, task!.id, "Unless you will call me, I will leave.", now);
    expect(wrong.correct).toBe(false);
    expect(listGrammarPoints(learner)[0]).toMatchObject({ correct: 0, status: "learning" });

    const next = rewriteForSession(learner, session(learner.id), { now: new Date(T0.getTime() + 2 * DAY) });
    skipRewrite(learner, next!.id);
    const row = db().prepare("SELECT status, correct FROM grammar_rewrite_tasks WHERE id = ?").get(next!.id) as { status: string; correct: number | null };
    expect(row).toEqual({ status: "skipped", correct: null });
    expect(listGrammarPoints(learner)[0].correct).toBe(0);
  });

  it("answers through the route once", async () => {
    const learner = learnerWithPoint();
    const task = rewriteForSession(learner, session(learner.id), { now: new Date(T0.getTime() + DAY) });
    const call = () => answerRoute(new Request("http://localhost/x", { method: "POST", body: JSON.stringify({ answer: "Unless you call me, I will leave." }) }), { params: Promise.resolve({ taskId: task!.id }) });
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(409);
  });
});

describe("the rule line reads as a rule", () => {
  it("replaces a question-shaped reason with an instruction, for new and stored points", () => {
    const user = login("pilot").learner;
    const context = "I will recieve the parcel soon.";
    for (const n of [0, 1, 2]) {
      recordMistake(user, {
        suggestionId: `q${n}`, original: "recieve", replacement: "receive",
        context, spanStart: context.indexOf("recieve"), reason: "Did you mean to spell \u201crecieve\u201d this way?",
      }, { now: new Date(T0.getTime() + n * 1000) });
    }
    const [point] = listGrammarPoints(user);
    expect(point.ruleLine).toBe('Write "receive", not "recieve".');
    expect(point.ruleLine).not.toMatch(/\?$/);

    // A point stored before this fix still reads as a rule on the way out.
    db().prepare("UPDATE grammar_points SET rule_line = ? WHERE learner_id = ?")
      .run("Did you mean to spell recieve this way?", user.id);
    expect(listGrammarPoints(user)[0].ruleLine).toBe('Write "receive", not "recieve".');
  });
});
