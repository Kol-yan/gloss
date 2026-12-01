// A word counts towards Active only when the learner typed or dictated it
// themselves. Help from a gloss suggestion (Accept, Apply, saving the word
// from an accepted suggestion, or a Mac card) is recorded as assisted use and
// must never be counted as own use. Every test here drives the real recording
// code and the real word engine on a scratch database; no model is involved.
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Learner } from "@/server/auth/sessions";
import { readIndependentUseEvents } from "@/server/learning/journal";
import { pickSessionWords } from "@/server/learning/priority";
import {
  recordAppLearningEvents,
  recordDictationWordUses,
  recordSpeechEvidence,
  recordWriting,
} from "@/server/learning/service";
import { createExpression } from "@/server/practice/expressions";
import { decideSuggestion } from "@/server/proofread/decisions";
import { createTempDb, insertLearner, type TempDb } from "./helpers/db";

let temp: TempDb | undefined;
afterEach(() => {
  temp?.cleanup();
  temp = undefined;
});

const WORD_ID = "expr";
const SENTENCE = "The bottleneck slows us down.";
// More than the three-day gap apart, each on its own UTC day.
const DAY_ONE = new Date("2026-11-01T09:00:00.000Z");
const DAY_TWO = new Date("2026-11-05T09:00:00.000Z");
const DAY_THREE = new Date("2026-11-09T09:00:00.000Z");
const LATER = new Date("2026-11-12T09:00:00.000Z");

function learnerRow(id: string): Learner {
  return { id, displayName: "Learner", quotaProfile: "pilot" };
}

function setup() {
  temp = createTempDb();
  const learnerId = insertLearner(temp.db);
  const db = temp.db;
  db.prepare(
    `INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
     VALUES ('run-saved', ?, 'request-saved', 'h', 1, 'openrouter', 'model', 'ok', '2026-10-01')`,
  ).run(learnerId);
  addSuggestion(db, learnerId, "sug-saved", "bottleneck", "accepted");
  db.prepare(
    `INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, next_practice_at, created_at)
     VALUES (?, ?, 'sug-saved', 'bottleneck', 'A narrow point.', 'new', NULL, '2026-10-01T00:00:00.000Z')`,
  ).run(WORD_ID, learnerId);
  return { db, learnerId, learner: learnerRow(learnerId) };
}

function addSuggestion(db: DatabaseSync, learnerId: string, id: string, replacement: string, status: string) {
  db.prepare(
    `INSERT INTO suggestions (id, check_run_id, learner_id, "start", "end", original, replacement, category, reason, meaning_change, meaning, status)
     VALUES (?, 'run-saved', ?, 0, 4, 'x', ?, 'expression', 'A fit.', 0, 'A meaning.', ?)`,
  ).run(id, learnerId, replacement, status);
}

function progress(db: DatabaseSync, learnerId: string, now: Date) {
  // The word engine reads the own-use journal when it builds a session.
  pickSessionWords(learnerId, 8, { db, now });
  return db.prepare(
    "SELECT status, real_use_count, real_use_documents, real_use_days FROM word_progress WHERE learner_id = ? AND expression_id = ?",
  ).get(learnerId, WORD_ID);
}

// Speech is reported through two tables for one spoken document; callers count
// a document once, so the proof counts distinct documents too.
function ownDocuments(db: DatabaseSync, learnerId: string): string[] {
  return [...new Set(readIndependentUseEvents(db, learnerId).map((event) => `${event.kind}:${event.documentId}`))].sort();
}

function evidenceKinds(db: DatabaseSync, learnerId: string): string[] {
  return (db.prepare("SELECT kind FROM evidence_events WHERE learner_id = ? ORDER BY created_at, rowid").all(learnerId) as { kind: string }[])
    .map((row) => row.kind);
}

// Each helper below is one way the word reaches the learner's text with help.
const assistedSources: { name: string; run: (ctx: ReturnType<typeof setup>, at: Date, n: number) => void }[] = [
  {
    name: "Accept of a suggestion whose replacement holds the word",
    run: ({ db, learnerId, learner }, at, n) => {
      addSuggestion(db, learnerId, `accept-${n}`, SENTENCE, "pending");
      decideSuggestion(learner, `accept-${n}`, "accepted", { db, now: at });
    },
  },
  {
    name: "saving the word from an accepted suggestion",
    run: ({ db, learnerId, learner }, at, n) => {
      addSuggestion(db, learnerId, `save-${n}`, "bottleneck", "accepted");
      createExpression(learner, { suggestionId: `save-${n}`, familiarity: "new" }, { db, now: at });
    },
  },
  {
    name: "Apply: writing evidence where the word sits inside an assisted range",
    run: ({ db, learner }, at, n) => {
      const range = { start: SENTENCE.indexOf("bottleneck"), end: SENTENCE.indexOf("bottleneck") + "bottleneck".length };
      recordWriting(learner, { text: SENTENCE, documentId: `apply-${n}`, assistedRanges: [range] }, { db, now: at });
    },
  },
  {
    name: "Mac card: an assisted_use event",
    run: ({ db, learner }, at, n) => {
      recordAppLearningEvents(
        learner,
        { events: [{ wordId: WORD_ID, kind: "assisted_use", day: at.toISOString().slice(0, 10), programKind: n % 2 ? "mail" : "chat" }] },
        { db, now: at },
      );
    },
  },
  {
    name: "Mac: an own_word_wrong event",
    run: ({ db, learner }, at) => {
      recordAppLearningEvents(
        learner,
        { events: [{ wordId: WORD_ID, kind: "own_word_wrong", day: at.toISOString().slice(0, 10), programKind: "browser" }] },
        { db, now: at },
      );
    },
  },
];

describe("assisted use is not own use", () => {
  for (const source of assistedSources) {
    it(`${source.name} records no own use and never moves the word towards Active`, () => {
      const ctx = setup();
      const days = [DAY_ONE, DAY_TWO, DAY_THREE];
      days.forEach((at, index) => source.run(ctx, at, index));
      expect(readIndependentUseEvents(ctx.db, ctx.learnerId)).toEqual([]);
      // Three spaced days of help, and still nothing counts.
      expect(progress(ctx.db, ctx.learnerId, LATER)).toEqual({
        status: "learning", real_use_count: 0, real_use_documents: 0, real_use_days: 0,
      });
    });
  }

  it("keeps a saved-from-suggestion word and an accepted suggestion as assisted history rows", () => {
    const ctx = setup();
    assistedSources[0].run(ctx, DAY_ONE, 0);
    expect(evidenceKinds(ctx.db, ctx.learnerId)).toEqual(["assisted_use"]);
  });

  it("does not let help stand in for the second spaced own use", () => {
    const ctx = setup();
    recordWriting(ctx.learner, { text: SENTENCE, documentId: "typed-one", assistedRanges: [] }, { db: ctx.db, now: DAY_ONE });
    assistedSources[0].run(ctx, DAY_TWO, 0);
    assistedSources[2].run(ctx, DAY_THREE, 0);
    assistedSources[3].run(ctx, DAY_THREE, 1);
    expect(progress(ctx.db, ctx.learnerId, LATER)).toEqual({
      status: "ready", real_use_count: 1, real_use_documents: 1, real_use_days: 1,
    });
  });
});

describe("typed and dictated words are own use", () => {
  it("counts a typed word: two spaced documents make the word Active", () => {
    const ctx = setup();
    recordWriting(ctx.learner, { text: SENTENCE, documentId: "typed-one", assistedRanges: [] }, { db: ctx.db, now: DAY_ONE });
    expect(readIndependentUseEvents(ctx.db, ctx.learnerId)).toHaveLength(1);
    expect(progress(ctx.db, ctx.learnerId, DAY_ONE)).toMatchObject({ status: "ready", real_use_count: 1 });
    recordWriting(ctx.learner, { text: SENTENCE, documentId: "typed-two", assistedRanges: [] }, { db: ctx.db, now: DAY_TWO });
    expect(progress(ctx.db, ctx.learnerId, LATER)).toEqual({
      status: "active", real_use_count: 2, real_use_documents: 2, real_use_days: 2,
    });
  });

  it("counts a typed word next to an assisted one in the same text, and only the typed one", () => {
    const ctx = setup();
    // Two other saved words: "delay" is typed, "bottleneck" is applied from a suggestion.
    addSuggestion(ctx.db, ctx.learnerId, "sug-delay", "delay", "accepted");
    ctx.db.prepare(
      `INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, next_practice_at, created_at)
       VALUES ('delay-id', ?, 'sug-delay', 'delay', 'A wait.', 'new', NULL, '2026-10-01T00:00:00.000Z')`,
    ).run(ctx.learnerId);
    const text = "The delay and the bottleneck.";
    const start = text.indexOf("bottleneck");
    const result = recordWriting(
      ctx.learner,
      { text, documentId: "mixed", assistedRanges: [{ start, end: start + "bottleneck".length }] },
      { db: ctx.db, now: DAY_ONE },
    );
    expect(result.expressionIds).toEqual(["delay-id"]);
  });

  it("counts a dictated word on the same path as a typed one", () => {
    const ctx = setup();
    recordWriting(ctx.learner, { text: SENTENCE, documentId: "typed-one", assistedRanges: [] }, { db: ctx.db, now: DAY_ONE });
    const speech = {
      rawText: "The bottleneck in our work means we need more time.",
      finalText: "The bottleneck in our work means we need more time.",
      documentId: "speech:one",
    };
    recordDictationWordUses(ctx.learner, speech, { db: ctx.db, now: DAY_TWO });
    recordSpeechEvidence(ctx.learner, speech, { db: ctx.db, now: DAY_TWO });
    expect(ownDocuments(ctx.db, ctx.learnerId)).toEqual(["independent_speaking:speech:one", "independent_writing:typed-one"]);
    expect(progress(ctx.db, ctx.learnerId, LATER)).toMatchObject({ status: "active", real_use_count: 2 });
  });

  it("keeps a dictated word as one speech document when the same word is also accepted as help", () => {
    const ctx = setup();
    const speech = {
      rawText: "The bottleneck in our work means we need more time.",
      finalText: "The bottleneck in our work means we need more time.",
      documentId: "speech:one",
    };
    recordDictationWordUses(ctx.learner, speech, { db: ctx.db, now: DAY_ONE });
    recordSpeechEvidence(ctx.learner, speech, { db: ctx.db, now: DAY_ONE });
    assistedSources[0].run(ctx, DAY_ONE, 0);
    expect(ownDocuments(ctx.db, ctx.learnerId)).toEqual(["independent_speaking:speech:one"]);
  });

  it("counts a Mac independent_writing event and dedupes it per day and program", () => {
    const ctx = setup();
    const event = { wordId: WORD_ID, kind: "independent_writing", day: "2026-11-01", programKind: "mail" } as const;
    recordAppLearningEvents(ctx.learner, { events: [event, event] }, { db: ctx.db, now: DAY_ONE });
    recordAppLearningEvents(ctx.learner, { events: [{ ...event, day: "2026-11-05" }] }, { db: ctx.db, now: DAY_TWO });
    expect(readIndependentUseEvents(ctx.db, ctx.learnerId)).toHaveLength(2);
    expect(progress(ctx.db, ctx.learnerId, LATER)).toMatchObject({ status: "active", real_use_count: 2 });
  });
});
