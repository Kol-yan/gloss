import { describe, expect, it, vi } from "vitest";
import { WordsResponse } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { GET as wordsRoute } from "@/app/api/words/route";
import { recordChosenLevel } from "@/server/learning/onboarding/word-check";
import { normalizeWord } from "@/server/learning/priority/intake";
import { stem } from "@/server/learning/priority/next-up";
import { readOwnStems, readOwnTexts } from "@/server/learning/priority/own-text";
import { newId } from "@/server/ids";
import { db, installApp, login, seedExpression, seedSpokenTask } from "./helpers/app";

installApp();

const DAY_MS = 24 * 60 * 60 * 1000;

function get(query = "") {
  return wordsRoute(new Request(`http://localhost/api/words${query}`));
}

function seedProgress(
  learnerId: string,
  over: { text: string; status?: string; band?: string; answers?: number; correct?: number; introducedOn?: string | null },
) {
  const iso = new Date().toISOString();
  db().prepare(
    `INSERT INTO word_progress
       (expression_id, learner_id, text, normalized, source, status, band, rung,
        answers, correct_answers, introduced_on, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'starter', ?, ?, 1, ?, ?, ?, ?, ?)`,
  ).run(
    newId(), learnerId, over.text, normalizeWord(over.text), over.status ?? "learning", over.band ?? "common",
    over.answers ?? 0, over.correct ?? 0, over.introducedOn ?? null, iso, iso,
  );
}

function seedCheck(learnerId: string, original: string, at: number, provider = "meta") {
  const iso = new Date(at).toISOString();
  const runId = newId();
  db().prepare(
    `INSERT INTO check_runs
       (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
     VALUES (?, ?, ?, 'h', 10, ?, 'm', 'ok', ?)`,
  ).run(runId, learnerId, newId(), provider, iso);
  db().prepare(
    `INSERT INTO suggestions
       (id, check_run_id, learner_id, "start", "end", original, replacement, category, reason,
        meaning_change, status)
     VALUES (?, ?, ?, 0, 4, ?, 'r', 'style', 'r', 0, 'pending')`,
  ).run(newId(), runId, learnerId, original);
}

describe("own texts for the fit signal", () => {
  it("reads only this learner's recent texts from the local database", () => {
    const learner = login("pilot").learner.id;
    const other = login("judge").learner.id;
    const now = new Date();
    seedCheck(learner, "Our deadline slipped because of a bottleneck.", now.getTime() - 2 * DAY_MS);
    seedCheck(learner, "An ancient sentence about harvests.", now.getTime() - 30 * DAY_MS);
    seedCheck(other, "A private sentence about volcanoes.", now.getTime() - DAY_MS);
    const texts = readOwnTexts(db(), learner, now);
    expect(texts).toContain("Our deadline slipped because of a bottleneck.");
    expect(texts.join(" ")).not.toMatch(/harvests|volcanoes/);
    const stems = readOwnStems(db(), learner, now);
    expect(stems.has("bottleneck")).toBe(true);
    expect(stems.has("volcano")).toBe(false);
  });

  it("also reads the sentence around an accepted correction, and several checks together", () => {
    const learner = login("pilot").learner.id;
    const now = new Date();
    seedCheck(learner, "We reviewed the quarterly budget together.", now.getTime() - DAY_MS);
    seedCheck(learner, "The meticulous plan helped.", now.getTime() - 2 * DAY_MS);
    db().prepare(
      `INSERT INTO mistake_events (id, learner_id, pattern_key, source_ref, original, replacement, reason, context, span_start, created_at)
       VALUES (?, ?, 'a>b', 'ref-1', 'a', 'b', 'r', ?, 0, ?)`,
    ).run(newId(), learner, "My itinerary changed because of the weather.", new Date(now.getTime() - DAY_MS).toISOString());
    const stems = readOwnStems(db(), learner, now);
    for (const word of ["quarterly", "meticulous", "itinerary"]) expect(stems.has(stem(word))).toBe(true);
  });

  it("makes no network call", async () => {
    const { fetchMock } = await import("./helpers/app");
    fetchMock.mockClear();
    const learner = login("pilot").learner.id;
    seedCheck(learner, "Another local sentence about budgets.", Date.now() - DAY_MS);
    await get();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("GET /api/words: next up", () => {
  it("lists at most three words with one reason and a label each, edge words first", async () => {
    const learner = login("pilot").learner.id;
    seedProgress(learner, { text: "reluctant", status: "ready", band: "uncommon", answers: 1, correct: 1 });
    seedProgress(learner, { text: "thrive", band: "core" });
    seedProgress(learner, { text: "obsolete", band: "rare" });
    seedProgress(learner, { text: "banana", band: "common" });
    seedProgress(learner, { text: "finished", status: "active", band: "core" });
    seedProgress(learner, { text: "gone", status: "hidden", band: "core" });

    const response = await get();
    expect(response.status).toBe(200);
    const body = WordsResponse.parse(await response.json());
    const list = body.nextUp;
    expect(list?.words).toHaveLength(3);
    expect(list?.words[0]).toMatchObject({ text: "reluctant", label: "not_used_yet", reason: "You understand it. Time to use it." });
    const texts = list?.words.map((word) => word.text) ?? [];
    expect(texts).not.toContain("finished");
    expect(texts).not.toContain("gone");
    // The same meaning the row in the list shows.
    for (const word of list?.words ?? []) {
      expect(word.meaning ?? "").toBe(body.words.find((item) => item.expression.id === word.id)?.expression.meaning);
    }
    for (const word of list?.words ?? []) {
      expect(word.reason.length).toBeGreaterThan(0);
      expect(word.activeProgress.requiredUses).toBe(2);
    }
    expect(list?.newLeft).toBe(3);
  });

  it("does not read web-page sentences, capture suggestions or practice answers as own writing", async () => {
    const learner = login("pilot").learner.id;
    seedProgress(learner, { text: "gridlock", band: "uncommon" });
    seedProgress(learner, { text: "bottleneck", band: "uncommon" });
    seedProgress(learner, { text: "budgets", band: "uncommon" });
    const seeded = seedExpression(learner, { text: "traffic jam" });
    db().prepare("UPDATE expressions SET source_sentence = ? WHERE learner_id = ?")
      .run("Our road trip ended in gridlock again.", learner);
    seedCheck(learner, "capture of bottleneck", Date.now() - DAY_MS, "capture");
    const exerciseId = seedSpokenTask(learner, seeded.expressionId, { status: "answered" });
    db().prepare("UPDATE practice_session_items SET submitted_answer = ?, answered_at = ? WHERE id = ?")
      .run("Budgets are tight.", new Date().toISOString(), exerciseId);
    const stems = readOwnStems(db(), learner, new Date());
    expect([...stems].some((s) => /gridlock|bottleneck|budget/.test(s))).toBe(false);
    const body = WordsResponse.parse(await (await get()).json());
    for (const word of body.nextUp?.words ?? []) expect(word.reason).not.toMatch(/own writing/);
  });

  it("still counts a passage a real check flagged", () => {
    const learner = login("pilot").learner.id;
    seedCheck(learner, "The gridlock was awful.", Date.now() - DAY_MS);
    expect(readOwnStems(db(), learner, new Date()).has("gridlock")).toBe(true);
  });

  it("counts the daily limit of brand-new words", async () => {
    const learner = login("pilot").learner.id;
    const today = new Date().toISOString().slice(0, 10);
    seedProgress(learner, { text: "freshone", introducedOn: today });
    seedProgress(learner, { text: "freshtwo", introducedOn: today });
    const body = WordsResponse.parse(await (await get()).json());
    expect(body.nextUp?.newLeft).toBe(1);
  });

  it("is left out when the list is searched or filtered", async () => {
    const learner = login("pilot").learner.id;
    seedProgress(learner, { text: "reluctant", status: "ready", band: "uncommon" });
    const searched = WordsResponse.parse(await (await get("?search=relu")).json());
    expect(searched.nextUp).toBeUndefined();
    const filtered = WordsResponse.parse(await (await get("?status=ready")).json());
    expect(filtered.nextUp).toBeUndefined();
  });
});

describe("base phrases in Next up", () => {
  it("leaves out phrases below the learner's level and keeps the ones they saved", async () => {
    const learner = login("pilot").learner.id;
    recordChosenLevel(learner, "B2", { db: db() });
    for (const text of ["of course", "wait for", "how much", "all right", "in the long run"]) seedProgress(learner, { text });
    seedExpression(learner, { text: "how many", meaning: "used to ask about a number" });
    const body = WordsResponse.parse(await (await get()).json());
    const offered = body.nextUp?.words.map((word) => word.text) ?? [];
    expect(offered).toEqual(expect.arrayContaining(["in the long run", "how many"]));
    for (const base of ["of course", "wait for", "how much", "all right"]) expect(offered).not.toContain(base);
  });
});
