import { describe, expect, it, vi } from "vitest";
import { WordsResponse } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { GET as wordsRoute } from "@/app/api/words/route";
import {
  pickWordCheckEntries,
  recordWordCheckAnswers,
} from "@/server/learning/onboarding/word-check";
import { normalizeWord } from "@/server/learning/priority/intake";
import { newId } from "@/server/ids";
import { db, installApp, login, seedExpression, session } from "./helpers/app";

installApp();

const NOW = new Date("2026-11-04T09:00:00.000Z");

function get() {
  return wordsRoute();
}

function seedProgress(
  learnerId: string,
  over: {
    text: string;
    source?: string;
    status?: string;
    answers?: number;
  },
) {
  const iso = NOW.toISOString();
  db().prepare(
    `INSERT INTO word_progress
       (expression_id, learner_id, text, normalized, source, status, band, rung,
        answers, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'common', 1, ?, ?, ?)`,
  ).run(
    newId(),
    learnerId,
    over.text,
    normalizeWord(over.text),
    over.source ?? "starter",
    over.status ?? "learning",
    over.answers ?? 0,
    iso,
    iso,
  );
}

function rowCounts(learnerId: string) {
  const progress = db()
    .prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ?")
    .get(learnerId) as unknown as { n: number };
  const expressions = db()
    .prepare("SELECT COUNT(*) AS n FROM expressions WHERE learner_id = ?")
    .get(learnerId) as unknown as { n: number };
  return { progress: progress.n, expressions: expressions.n };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT = Date.now() - 10 * DAY_MS;

function seedUse(
  learnerId: string,
  expressionId: string,
  kind: "independent_writing" | "independent_speaking",
  documentId: string,
  at: number,
) {
  db().prepare(
    `INSERT INTO evidence_events
       (id, learner_id, expression_id, kind, created_at, document_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(newId(), learnerId, expressionId, kind, new Date(at).toISOString(), documentId);
}

describe("GET /api/words", () => {
  it("combines saved expressions with word check progress", async () => {
    const learner = login("pilot").learner.id;
    seedExpression(learner, { text: "resolve", meaning: "to find a solution" });
    const round = pickWordCheckEntries(learner, { db: db(), now: NOW });
    const [edge] = round.entries;
    recordWordCheckAnswers(learner, [{ id: edge.id, answer: "know_unused" }], { db: db(), now: NOW });

    const response = await get();
    expect(response.status).toBe(200);
    const body = WordsResponse.parse(await response.json());
    const texts = body.words.map((word) => word.expression.text);
    expect(texts).toContain("resolve");
    expect(texts).toContain(edge.text);
    const edgeWord = body.words.find((word) => word.expression.text === edge.text);
    expect(edgeWord).toMatchObject({ status: "ready", source: "word_check", expressionId: null });
    const saved = body.words.find((word) => word.expression.text === "resolve");
    expect(saved).toMatchObject({ source: "saved" });
    expect(saved?.expressionId).toBeTruthy();
    expect(saved?.expression.meaning).toBe("to find a solution");
  });

  it("shows each word once, preferring the saved expression", async () => {
    const learner = login("pilot").learner.id;
    const round = pickWordCheckEntries(learner, { db: db(), now: NOW });
    const [target] = round.entries;
    recordWordCheckAnswers(learner, [{ id: target.id, answer: "new" }], { db: db(), now: NOW });
    // The learner later saves the same word with different casing: one entry,
    // with the saved meaning and identity.
    seedExpression(learner, { text: ` ${target.text.toUpperCase()} `, meaning: "saved meaning" });

    const body = WordsResponse.parse(await (await get()).json());
    const matches = body.words.filter(
      (word) => normalizeWord(word.expression.text) === normalizeWord(target.text),
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ source: "word_check" });
    expect(matches[0].expression.meaning).toBe("saved meaning");
    expect(matches[0].expressionId).toBeTruthy();
  });

  it("never invents active for a saved word the learner already uses", async () => {
    const learner = login("pilot").learner.id;
    const seeded = seedExpression(learner, { text: "chat", meaning: "to talk" });
    db().prepare("UPDATE expressions SET familiarity = 'used' WHERE id = ?").run(seeded.expressionId);

    const body = WordsResponse.parse(await (await get()).json());
    expect(body.words).toHaveLength(1);
    expect(body.words[0]).toMatchObject({ status: "learning", source: "saved" });
  });

  it("keeps hidden words out of My words", async () => {
    const learner = login("pilot").learner.id;
    seedExpression(learner, { text: "visible", meaning: "seen" });
    seedProgress(learner, { text: "buried", status: "hidden" });
    // A saved word the learner hid stays hidden even though the saved
    // expression is still there.
    const hidden = seedExpression(learner, { text: "tucked away", meaning: "hidden" });
    db().prepare(
      `INSERT INTO word_progress
         (expression_id, learner_id, text, normalized, source, status, band, rung, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'word_check', 'hidden', 'common', 1, ?, ?)`,
    ).run(
      newId(), learner, "tucked away", normalizeWord("tucked away"),
      NOW.toISOString(), NOW.toISOString(),
    );
    void hidden;

    const body = WordsResponse.parse(await (await get()).json());
    const texts = body.words.map((word) => word.expression.text);
    expect(texts).toContain("visible");
    expect(texts).not.toContain("buried");
    expect(texts).not.toContain("tucked away");
  });

  it("isolates learners and never mutates on read", async () => {
    const learner = login("pilot").learner.id;
    seedExpression(learner, { text: "resolve", meaning: "to find a solution" });
    seedProgress(learner, { text: "starter word" });
    const before = rowCounts(learner);

    const body = WordsResponse.parse(await (await get()).json());
    expect(body.words).toHaveLength(2);
    expect(rowCounts(learner)).toEqual(before);

    const other = login("pilot").learner.id;
    const alone = WordsResponse.parse(await (await get()).json());
    expect(alone.words).toHaveLength(0);
    expect(rowCounts(other)).toEqual({ progress: 0, expressions: 0 });
  });

  it("shows accepted spaced independent uses, not raw journal events", async () => {
    const learner = login("pilot").learner.id;
    const saved = seedExpression(learner, { text: "resolve", meaning: "to find a solution" });
    seedUse(learner, saved.expressionId, "independent_writing", "doc-1", RECENT);
    // The same day and one day short of the gap do not count.
    seedUse(learner, saved.expressionId, "independent_speaking", "doc-2", RECENT + 2 * DAY_MS);
    seedUse(learner, saved.expressionId, "independent_writing", "doc-3", RECENT + 3 * DAY_MS);

    const body = WordsResponse.parse(await (await get()).json());
    expect(body.words).toHaveLength(1);
    expect(body.words[0]).toMatchObject({ activeProgress: { acceptedUses: 2, requiredUses: 2 } });
  });

  it("counts speech and writing once per document and shares the word identity", async () => {
    const learner = login("pilot").learner.id;
    const saved = seedExpression(learner, { text: "resolve", meaning: "to find a solution" });
    seedUse(learner, saved.expressionId, "independent_writing", "doc-1", RECENT);
    seedUse(learner, saved.expressionId, "independent_speaking", "speech:one", RECENT);

    const sameDay = WordsResponse.parse(await (await get()).json());
    expect(sameDay.words[0].activeProgress).toEqual({ acceptedUses: 1, requiredUses: 2 });

    seedUse(learner, saved.expressionId, "independent_speaking", "speech:two", RECENT + 3 * DAY_MS);
    const later = WordsResponse.parse(await (await get()).json());
    expect(later.words[0].activeProgress).toEqual({ acceptedUses: 2, requiredUses: 2 });
  });

  it("caps progress at the two accepted uses even after more spaced use", async () => {
    const learner = login("pilot").learner.id;
    const saved = seedExpression(learner, { text: "resolve", meaning: "to find a solution" });
    for (let index = 0; index < 4; index += 1) {
      seedUse(learner, saved.expressionId, "independent_writing", `doc-${index}`, RECENT + index * 3 * DAY_MS);
    }

    const body = WordsResponse.parse(await (await get()).json());
    expect(body.words[0].activeProgress).toEqual({ acceptedUses: 2, requiredUses: 2 });
  });

  it("ignores an unreadable journal timestamp instead of failing the list", async () => {
    const learner = login("pilot").learner.id;
    const saved = seedExpression(learner, { text: "resolve", meaning: "to find a solution" });
    db().prepare(
      `INSERT INTO evidence_events
         (id, learner_id, expression_id, kind, created_at, document_id)
       VALUES (?, ?, ?, 'independent_writing', '0000-not-a-date', 'doc-bad')`,
    ).run(newId(), learner, saved.expressionId);
    seedUse(learner, saved.expressionId, "independent_speaking", "speech:one", RECENT);

    const body = WordsResponse.parse(await (await get()).json());
    expect(body.words[0].activeProgress).toEqual({ acceptedUses: 1, requiredUses: 2 });
  });

  it("does not let practice attempts or hidden words create active progress", async () => {
    const learner = login("pilot").learner.id;
    const saved = seedExpression(learner, { text: "resolve", meaning: "to find a solution" });
    db().prepare(
      `INSERT INTO evidence_events (id, learner_id, expression_id, kind, verdict, created_at)
       VALUES (?, ?, ?, 'written_attempt', 'used_well', ?)`,
    ).run(newId(), learner, saved.expressionId, new Date(RECENT).toISOString());
    seedProgress(learner, { text: "buried", status: "hidden" });

    const body = WordsResponse.parse(await (await get()).json());
    expect(body.words).toHaveLength(1);
    expect(body.words[0]).toMatchObject({ status: "learning", activeProgress: { acceptedUses: 0, requiredUses: 2 } });
  });

  it("requires a session", async () => {
    login("pilot");
    session.cookie = undefined;
    expect((await get()).status).toBe(401);
  });
});
