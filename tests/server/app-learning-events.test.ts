import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { POST as writingRoute } from "@/app/api/expressions/writing/route";
import { GET as todayRoute } from "@/app/api/words/today/route";
import { WritingEvidenceResponse } from "@/shared/contracts";
import { exportLearningJournal, importLearningJournal, listLearningEvents } from "@/server/learning/events";
import { readIndependentUseEvents } from "@/server/learning/journal";
import { db, installApp, login, postJson, seedExpression } from "./helpers/app";

installApp();
const DAY = "2026-11-10";
const FIELD_TEXT = "uniquefieldtextthatshouldneverbestored";
const LEGACY_DAY_START = `${DAY}T00:00:00.000Z`;
const NOON = `${DAY}T12:00:00.000Z`;

afterEach(() => vi.restoreAllMocks());

async function ownWordIds(learnerId: string, texts: string[]): Promise<string[]> {
  const ids = texts.map((text) => seedExpression(learnerId, { text }).expressionId);
  const response = await todayRoute();
  expect(response.status).toBe(200);
  return ids;
}

function appEvent(wordId: string, kind: string, programKind = "browser", day = DAY, occurredAt?: string) {
  return { wordId, kind, day, programKind, ...(occurredAt ? { occurredAt } : {}) };
}

function storedEvents(learnerId: string) {
  return db().prepare(
    `SELECT word_id, kind, program_kind, document_id, created_at
     FROM word_use_events WHERE learner_id = ? ORDER BY created_at, kind, program_kind`,
  ).all(learnerId) as unknown as {
    word_id: string; kind: string; program_kind: string | null; document_id: string; created_at: string;
  }[];
}

describe("POST /api/expressions/writing app events", () => {
  it("requires a learner session", async () => {
    expect((await postJson(writingRoute, { events: [appEvent("word", "independent_writing")] })).status).toBe(401);
  });

  it("counts Mac writing at 08:00 UTC immediately in words of the day and progress", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${DAY}T08:00:00.000Z`));
    try {
      const { learner } = login();
      const { expressionId: wordId } = seedExpression(learner.id, { text: "bottleneck" });
      db().prepare("UPDATE expressions SET familiarity = 'known_unused' WHERE id = ?").run(wordId);

      const beforeResponse = await todayRoute();
      expect(beforeResponse.status).toBe(200);
      const before = await beforeResponse.json();
      expect(before.words.map((word: { id: string }) => word.id)).toContain(wordId);

      const occurredAt = `${DAY}T08:00:00.000Z`;
      const response = await postJson(writingRoute, {
        events: [appEvent(wordId, "independent_writing", "documents", DAY, occurredAt)],
      });
      expect(response.status).toBe(200);
      expect(storedEvents(learner.id).map((event) => event.created_at)).toEqual([occurredAt]);
      expect(listLearningEvents(db(), learner.id)
        .filter((event) => event.kind === "own_use" && event.wordId === wordId)
        .map((event) => event.occurredAt)).toEqual([occurredAt]);

      const after = await (await todayRoute()).json();
      const progress = db().prepare(
        "SELECT real_use_count, real_use_days FROM word_progress WHERE learner_id = ? AND expression_id = ?",
      ).get(learner.id, wordId) as { real_use_count: number; real_use_days: number };
      expect({
        usedToday: after.words.find((word: { id: string }) => word.id === wordId)?.usedToday,
        realUseCount: progress.real_use_count,
        realUseDays: progress.real_use_days,
      }).toEqual({ usedToday: true, realUseCount: 1, realUseDays: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("records legacy day-only events at UTC day start without field text", async () => {
    const { learner } = login();
    const [first, second] = await ownWordIds(learner.id, ["bottleneck", "reluctant"]);
    const events = [
      appEvent(first, "independent_writing", "browser"),
      appEvent(first, "assisted_use", "mail"),
      appEvent(second, "own_word_wrong", "chat"),
    ];
    expect(JSON.stringify(events)).not.toContain(FIELD_TEXT);

    const response = await postJson(writingRoute, { events });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ recorded: events });
    expect(storedEvents(learner.id)).toEqual([
      { word_id: first, kind: "assisted_use", program_kind: "mail", document_id: `app:${DAY}:mail`, created_at: LEGACY_DAY_START },
      { word_id: first, kind: "independent_writing", program_kind: "browser", document_id: `app:${DAY}:browser`, created_at: LEGACY_DAY_START },
      { word_id: second, kind: "own_word_wrong", program_kind: "chat", document_id: `app:${DAY}:chat`, created_at: LEGACY_DAY_START },
    ]);
    const wordRows = JSON.stringify(storedEvents(learner.id));
    const journalRows = JSON.stringify(listLearningEvents(db(), learner.id));
    expect(wordRows).not.toContain("bottleneck");
    expect(wordRows).not.toContain(FIELD_TEXT);
    expect(journalRows).not.toContain(FIELD_TEXT);
  });

  it("rejects extra fields and any field text in the request", async () => {
    const { learner } = login();
    const [wordId] = await ownWordIds(learner.id, ["bottleneck"]);
    const badBodies = [
      { events: [{ ...appEvent(wordId, "independent_writing"), text: FIELD_TEXT }] },
      { events: [{ ...appEvent(wordId, "independent_writing"), documentId: crypto.randomUUID() }] },
      { events: [appEvent(wordId, "independent_writing")], text: FIELD_TEXT },
      { events: [{ ...appEvent(wordId, "independent_writing"), kind: "written_attempt" }] },
      { events: [{ ...appEvent(wordId, "independent_writing"), day: "2026-02-30" }] },
      { events: [{ ...appEvent(wordId, "independent_writing"), occurredAt: "2026-11-11T08:00:00.000Z" }] },
      { events: [appEvent(wordId, "independent_writing", "terminal")] },
    ];
    for (const body of badBodies) {
      const response = await postJson(writingRoute, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(storedEvents(learner.id)).toEqual([]);
  });

  it("ignores hidden and foreign word ids and scopes every write to the signed-in learner", async () => {
    const first = login();
    const [foreignWord] = await ownWordIds(first.learner.id, ["foreignword"]);
    const second = login();
    const [ownWord, hiddenWord] = await ownWordIds(second.learner.id, ["ownword", "hiddenword"]);
    db().prepare("UPDATE word_progress SET status = 'hidden' WHERE learner_id = ? AND expression_id = ?")
      .run(second.learner.id, hiddenWord);

    const response = await postJson(writingRoute, { events: [
      appEvent(ownWord, "independent_writing"),
      appEvent(hiddenWord, "independent_writing"),
      appEvent(foreignWord, "independent_writing"),
    ] });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ recorded: [appEvent(ownWord, "independent_writing")] });
    expect(storedEvents(second.learner.id).map((row) => row.word_id)).toEqual([ownWord]);
    expect(storedEvents(first.learner.id)).toEqual([]);
  });

  it("deduplicates one word, kind, day and program while keeping other programs and days", async () => {
    const { learner } = login();
    const [wordId] = await ownWordIds(learner.id, ["bottleneck"]);
    const event = appEvent(wordId, "independent_writing", "browser");
    const response = await postJson(writingRoute, { events: [
      event,
      { ...event },
      appEvent(wordId, "independent_writing", "mail"),
      appEvent(wordId, "independent_writing", "browser", "2026-11-11"),
    ] });
    expect(response.status).toBe(200);
    expect((await response.json()).recorded).toHaveLength(3);
    expect(storedEvents(learner.id).map((row) => row.document_id)).toEqual([
      `app:${DAY}:browser`, `app:${DAY}:mail`, `app:2026-11-11:browser`,
    ]);
    await postJson(writingRoute, { events: [event] });
    expect(storedEvents(learner.id)).toHaveLength(3);
  });

  it("does not count assisted use or a wrong own word as independent use", async () => {
    const { learner } = login();
    const [wordId] = await ownWordIds(learner.id, ["bottleneck"]);
    const day = new Date().toISOString().slice(0, 10);
    const response = await postJson(writingRoute, { events: [
      appEvent(wordId, "assisted_use", "mail", day),
      appEvent(wordId, "own_word_wrong", "chat", day),
    ] });
    expect(response.status).toBe(200);
    expect(readIndependentUseEvents(db(), learner.id)).toEqual([]);
    expect(db().prepare(
      "SELECT real_use_count, real_use_days FROM word_progress WHERE learner_id = ? AND expression_id = ?",
    ).get(learner.id, wordId)).toEqual({ real_use_count: 0, real_use_days: 0 });
  });

  it("journals the new kinds and keeps existing exports and imports valid", async () => {
    const { learner } = login();
    const [wordId] = await ownWordIds(learner.id, ["bottleneck"]);
    await postJson(writingRoute, { events: [appEvent(wordId, "assisted_use", "documents")] });

    const events = listLearningEvents(db(), learner.id);
    const assisted = events.find((event) => event.payload.evidenceKind === "assisted_use");
    expect(assisted).toMatchObject({
      kind: "evidence",
      wordId,
      occurredAt: LEGACY_DAY_START,
      payload: {
        evidenceKind: "assisted_use",
        documentId: `app:${DAY}:documents`,
        programKind: "documents",
      },
    });

    const exported = exportLearningJournal(db(), learner.id, new Date(NOON));
    expect(exported.events.some((event) => event.payload.evidenceKind === "assisted_use")).toBe(true);
    expect(importLearningJournal(db(), learner.id, exported)).toEqual({
      imported: 0,
      alreadyPresent: exported.events.length,
    });
  });

  it("keeps the legacy extension body and marks browser writes without marking dictation", async () => {
    const { learner } = login();
    const [wordId] = await ownWordIds(learner.id, ["bottleneck"]);
    const response = await postJson(writingRoute, {
      documentId: crypto.randomUUID(),
      text: "A bottleneck in review.",
      assistedRanges: [],
    });
    expect(response.status).toBe(200);
    expect(WritingEvidenceResponse.parse(await response.json()).expressionIds).toEqual([wordId]);
    expect(db().prepare(
      "SELECT program_kind FROM evidence_events WHERE learner_id = ? AND expression_id = ?",
    ).get(learner.id, wordId)).toEqual({ program_kind: "browser" });

    // The dictation path inserts speech use without a program of its own.
    db().prepare(
      `INSERT INTO word_use_events (id, learner_id, word_id, kind, document_id, created_at)
       VALUES (?, ?, ?, 'independent_speaking', ?, ?)`,
    ).run(crypto.randomUUID(), learner.id, wordId, crypto.randomUUID(), NOON);
    expect(db().prepare(
      "SELECT program_kind FROM word_use_events WHERE learner_id = ? AND kind = 'independent_speaking'",
    ).get(learner.id)).toEqual({ program_kind: null });
  });
});
