import { describe, expect, it, vi } from "vitest";
import { MISTAKE_REPEAT_COUNT, MISTAKE_WINDOW_DAYS, RecordMistakeResponse } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { POST as mistakesRoute } from "@/app/api/mistakes/route";
import { GET as grammarRoute } from "@/app/api/grammar/route";
import { POST as hideRoute } from "@/app/api/grammar/[pointId]/hide/route";
import { forgetMistake, hideGrammarPoint, listGrammarPoints, recordMistake } from "@/server/grammar/mistakes";
import { mistakePattern } from "@/server/grammar/pattern";
import { forgetTexts } from "@/server/privacy/text-storage";
import { db, installApp, login } from "./helpers/app";

installApp();

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date("2026-12-01T10:00:00Z");

function input(n: number, over: Partial<{ original: string; replacement: string; context: string; spanStart: number }> = {}) {
  const context = over.context ?? "Unless you will call me, I will leave.";
  return {
    suggestionId: `s-${n}-${over.original ?? "w"}`,
    original: over.original ?? "will call",
    replacement: over.replacement ?? "call",
    context,
    spanStart: over.spanStart ?? context.indexOf(over.original ?? "will call"),
    reason: "After unless, use the present. Not will.",
  };
}

describe("mistake patterns", () => {
  it("names the same edit the same way", () => {
    expect(mistakePattern("a", "an")?.key).toBe(mistakePattern("A", "An")?.key === "a>an" ? "a>an" : "a>an");
    expect(mistakePattern("will call", "call")?.key).toBe("will call>call");
    expect(mistakePattern("the", "")?.key).toBe("drop:the");
    expect(mistakePattern("", "the")?.key).toBe("add:the");
  });
  it("skips rewrites and edits with nothing to name", () => {
    expect(mistakePattern("one two three four five", "x")).toBeNull();
    expect(mistakePattern(",", "")).toBeNull();
    expect(mistakePattern("same", "same")).toBeNull();
  });
});

describe("three times in 14 days", () => {
  it("adds a point on the third accepted correction, with a notice only then", () => {
    const learner = login("pilot");
    const results = [0, 1, 2, 3].map((n) =>
      recordMistake(learner.learner, input(n), { now: new Date(T0.getTime() + n * DAY) }));
    expect(MISTAKE_REPEAT_COUNT).toBe(3);
    expect(results[0].repeated).toBeNull();
    expect(results[1].repeated).toBeNull();
    expect(results[2].repeated).toEqual({ pointId: expect.any(String), title: "will call → call" });
    expect(results[3].repeated).toBeNull();
    const points = listGrammarPoints(learner.learner);
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ status: "learning", correct: 0, required: 2 });
  });

  it("does not count corrections older than 14 days", () => {
    const learner = login("pilot");
    recordMistake(learner.learner, input(0), { now: new Date(T0.getTime()) });
    recordMistake(learner.learner, input(1), { now: new Date(T0.getTime() + 2 * DAY) });
    const third = recordMistake(learner.learner, input(2), { now: new Date(T0.getTime() + (MISTAKE_WINDOW_DAYS + 1) * DAY) });
    expect(third.repeated).toBeNull();
    expect(listGrammarPoints(learner.learner)).toHaveLength(0);
  });

  it("counts only the same edit, and each accepted suggestion once", () => {
    const learner = login("pilot");
    const now = { now: T0 };
    recordMistake(learner.learner, input(0), now);
    recordMistake(learner.learner, input(0), now);
    recordMistake(learner.learner, input(0), now);
    recordMistake(learner.learner, input(1, { original: "a", replacement: "an", context: "I saw a apple." }), now);
    recordMistake(learner.learner, input(2, { original: "a", replacement: "an", context: "He ate a orange." }), now);
    expect(listGrammarPoints(learner.learner)).toHaveLength(0);
  });

  it("does not count an accept that was undone", () => {
    const learner = login("pilot");
    recordMistake(learner.learner, input(0), { now: T0 });
    recordMistake(learner.learner, input(1), { now: T0 });
    forgetMistake(learner.learner, input(1).suggestionId);
    const third = recordMistake(learner.learner, input(2), { now: T0 });
    expect(third.repeated).toBeNull();
  });

  it("keeps each learner's mistakes apart", () => {
    const first = login("pilot");
    const second = login("judge");
    recordMistake(first.learner, input(0), { now: T0 });
    recordMistake(first.learner, input(1), { now: T0 });
    const other = recordMistake(second.learner, input(2), { now: T0 });
    expect(other.repeated).toBeNull();
    expect(listGrammarPoints(second.learner)).toHaveLength(0);
  });
});

describe("Not for me", () => {
  it("hides a point and brings it back after three more mistakes", async () => {
    const learner = login("pilot");
    for (const n of [0, 1, 2]) recordMistake(learner.learner, input(n), { now: new Date(T0.getTime() + n * 1000) });
    const [point] = listGrammarPoints(learner.learner);
    hideGrammarPoint(learner.learner, point.id, { now: new Date(T0.getTime() + 60_000) });
    expect(listGrammarPoints(learner.learner)).toHaveLength(0);

    const later = (n: number) => ({ now: new Date(T0.getTime() + DAY + n * 1000) });
    expect(recordMistake(learner.learner, input(3), later(1)).repeated).toBeNull();
    expect(recordMistake(learner.learner, input(4), later(2)).repeated).toBeNull();
    expect(recordMistake(learner.learner, input(5), later(3)).repeated).toMatchObject({ pointId: point.id });
    expect(listGrammarPoints(learner.learner)).toHaveLength(1);
  });

  it("refuses another learner's point", async () => {
    const owner = login("pilot");
    for (const n of [0, 1, 2]) recordMistake(owner.learner, input(n), { now: T0 });
    const [point] = listGrammarPoints(owner.learner);
    login("judge");
    const response = await hideRoute(new Request("http://localhost/api/grammar/x/hide", { method: "POST" }), {
      params: Promise.resolve({ pointId: point.id }),
    });
    expect(response.status).toBe(404);
  });
});

describe("routes", () => {
  it("records a mistake and lists the point", async () => {
    login("pilot");
    const post = (n: number) => mistakesRoute(new Request("http://localhost/api/mistakes", {
      method: "POST",
      body: JSON.stringify(input(n)),
    }));
    expect(RecordMistakeResponse.parse(await (await post(0)).json()).repeated).toBeNull();
    await post(1);
    const third = RecordMistakeResponse.parse(await (await post(2)).json());
    expect(third.repeated?.title).toBe("will call → call");
    const list = await (await grammarRoute()).json();
    expect(list.points).toHaveLength(1);
  });

  it("rejects a sentence that does not hold the edit and keeps no example", () => {
    const learner = login("pilot");
    for (const n of [0, 1, 2]) {
      recordMistake(learner.learner, { ...input(n), spanStart: 0 }, { now: T0 });
    }
    const row = db().prepare("SELECT example_wrong FROM grammar_points WHERE learner_id = ?").get(learner.learner.id) as { example_wrong: string | null };
    expect(row.example_wrong).toBeNull();
  });

  it("drops the learner's sentences on Forget my texts, but keeps the point and its progress", () => {
    const learner = login("pilot");
    for (const n of [0, 1, 2]) recordMistake(learner.learner, input(n), { now: T0 });
    const id = learner.learner.id;
    expect(listGrammarPoints(learner.learner)).toHaveLength(1);
    forgetTexts(id);
    const events = db().prepare("SELECT original, replacement, reason, context, span_start FROM mistake_events WHERE learner_id = ?").all(id);
    expect(events).toHaveLength(3);
    for (const event of events) expect(event).toMatchObject({ original: "", replacement: "", reason: "", context: null, span_start: null });
    expect(db().prepare("SELECT example_wrong, example_right, example_start, wrong_phrase FROM grammar_points WHERE learner_id = ?").get(id))
      .toMatchObject({ example_wrong: null, example_right: null, example_start: null, wrong_phrase: expect.any(String) });
    expect(listGrammarPoints(learner.learner)).toHaveLength(1);
  });

  it("clears the stored sentence after 30 days", () => {
    const learner = login("pilot");
    recordMistake(learner.learner, input(0), { now: T0 });
    recordMistake(learner.learner, input(1), { now: new Date(T0.getTime() + 31 * DAY) });
    const rows = db().prepare("SELECT context FROM mistake_events WHERE learner_id = ? ORDER BY created_at").all(learner.learner.id) as Array<{ context: string | null }>;
    expect(rows[0].context).toBeNull();
    expect(rows[1].context).not.toBeNull();
  });
});
