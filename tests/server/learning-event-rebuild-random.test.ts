import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { newId } from "@/server/ids";
import {
  exportLearningJournal,
  importLearningJournal,
  listLearningEvents,
  parseLearningEvent,
  rebuildLearningProgress,
  reduceLearningEvents,
  type LearningEvent,
} from "@/server/learning/events";
import { pickWordCheckEntries, recordWordCheckAnswers } from "@/server/learning/onboarding/word-check";
import {
  markWordKnown,
  pickSessionWords,
  recordPracticeReaction,
  recordPracticeResult,
  recordRealUse,
  recordWordCheckAnswer,
  setWordStatus,
  undoWordMove,
} from "@/server/learning/priority/engine";
import { createTempDb, insertLearner, type TempDb } from "./helpers/db";

const RUNS = 50;
const STEPS = 40;
const START = Date.parse("2026-11-17T23:58:00.000Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const temps: TempDb[] = [];
afterEach(() => {
  while (temps.length) temps.pop()?.cleanup();
});

function fresh(): DatabaseSync {
  const temp = createTempDb();
  temps.push(temp);
  return temp.db;
}

// A small seeded generator, so a failing run can be repeated by its number.
function randomFrom(seed: number): () => number {
  let state = seed + 0x6d2b79f5;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [result[index], result[other]] = [result[other], result[index]];
  }
  return result;
}

function progress(db: DatabaseSync, learnerId: string) {
  return db.prepare("SELECT * FROM word_progress WHERE learner_id = ? ORDER BY expression_id").all(learnerId) as Record<string, unknown>[];
}

function withoutLearner(rows: Record<string, unknown>[]) {
  return rows.map((row) => ({ ...row, learner_id: "" }));
}

function identities(db: DatabaseSync, learnerId: string) {
  return db.prepare("SELECT word_id AS wordId, normalized FROM learning_word_identity WHERE learner_id = ?")
    .all(learnerId) as { wordId: string; normalized: string }[];
}

// Lives through a random stretch of learning with the real engine. Many steps
// share one millisecond, as the steps of one request do.
function learn(db: DatabaseSync, learnerId: string, random: () => number): void {
  let at = START;
  const answered: { wordId: string; eventId: string; correct: boolean }[] = [];
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
  const words = () => progress(db, learnerId).map((row) => String(row.expression_id));
  pickSessionWords(learnerId, 8, { db, now: new Date(at) });
  for (let step = 0; step < STEPS; step += 1) {
    at += pick([0, 0, 0, 1, 2, MINUTE, 90 * MINUTE, DAY, 3 * DAY]);
    const now = new Date(at);
    const deps = { db, now };
    const wordId = pick(words());
    switch (pick(["pick", "answer", "answer", "answer", "answer", "react", "own", "own", "move", "undo", "known", "check", "legacy"])) {
      case "pick":
        pickSessionWords(learnerId, 8, deps);
        break;
      case "answer": {
        const eventId = newId();
        const correct = random() < 0.6;
        recordPracticeResult({
          learnerId, expressionId: wordId, eventId, correct,
          rung: 1 + Math.floor(random() * 6), productive: random() < 0.5, usedHint: random() < 0.2,
          ...(random() < 0.2 ? { reaction: pick(["already_know", "too_easy", "too_hard"] as const) } : {}),
          ...(random() < 0.2 ? { aiVerdict: "almost" as const } : {}),
        }, deps);
        const reacted = db.prepare("SELECT reaction FROM word_practice_events WHERE id = ?").get(eventId) as { reaction: string | null };
        if (reacted.reaction === null) answered.push({ wordId, eventId, correct });
        break;
      }
      case "react": {
        const last = answered.pop();
        if (last) recordPracticeReaction({
          learnerId, expressionId: last.wordId, eventId: last.eventId, correct: last.correct,
          reaction: pick(["already_know", "too_easy", "too_hard", "not_relevant"] as const),
        }, deps);
        break;
      }
      case "own":
        db.prepare(`INSERT OR IGNORE INTO word_use_events (id, learner_id, word_id, kind, document_id, created_at)
          VALUES (?, ?, ?, 'independent_writing', ?, ?)`).run(newId(), learnerId, wordId, `doc-${step}`, now.toISOString());
        if (random() < 0.7) recordRealUse(learnerId, wordId, deps);
        break;
      case "move":
        try { setWordStatus({ learnerId, expressionId: wordId, status: pick(["learning", "ready", "hidden"] as const) }, deps); }
        catch { /* A word in active use cannot be moved by hand. */ }
        break;
      case "undo":
        try { undoWordMove({ learnerId, expressionId: wordId }, deps); }
        catch { /* There was nothing to undo. */ }
        break;
      case "known": {
        const rated = db.prepare(`INSERT OR IGNORE INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
          VALUES (?, ?, 'actively_using', ?, ?)`).run(learnerId, wordId, now.toISOString(), now.toISOString());
        if (Number(rated.changes) === 1) markWordKnown({ learnerId, expressionId: wordId }, deps);
        break;
      }
      case "check": {
        const entries = pickWordCheckEntries(learnerId, deps).entries.slice(0, 3);
        const answers = entries.map((entry) => ({ id: entry.id, answer: pick(["use", "know_unused", "not_sure", "new"] as const) }));
        if (answers.length) recordWordCheckAnswers(learnerId, answers, deps);
        // The learner goes back one card and corrects the answer at once.
        if (answers.length) recordWordCheckAnswers(learnerId, [{ id: answers[0].id, answer: pick(["use", "new", "know_unused"] as const) }], deps);
        break;
      }
      case "legacy":
        recordWordCheckAnswer(learnerId, pick(["bottleneck", "trade-off", "leverage"]), pick(["know_unused", "not_sure", "new"] as const), deps);
        break;
    }
  }
}

describe("rebuilding progress from the journal gives the state that was there", () => {
  it.each(Array.from({ length: RUNS }, (_, run) => run))("run %i: the same words, days, statuses, steps and return dates", (run) => {
    const random = randomFrom(run);
    const db = fresh();
    const learnerId = insertLearner(db, "pilot");
    learn(db, learnerId, random);
    const before = progress(db, learnerId);
    expect(before.some((row) => row.introduced_on !== null)).toBe(true);

    db.prepare("DELETE FROM word_progress WHERE learner_id = ?").run(learnerId);
    const rebuilt = rebuildLearningProgress(db, learnerId);
    expect(progress(db, learnerId)).toEqual(before);

    // The order in which the events are read or arrive changes nothing.
    const events = listLearningEvents(db, learnerId);
    const orders = Array.from({ length: 3 }, () => reduceLearningEvents(shuffled(events, random), identities(db, learnerId)));
    for (const order of orders) expect(order).toEqual(rebuilt);

    const file = exportLearningJournal(db, learnerId);
    const other = fresh();
    const otherLearner = insertLearner(other, "pilot");
    importLearningJournal(other, otherLearner, { ...file, events: shuffled(file.events, random) });
    expect(withoutLearner(progress(other, otherLearner))).toEqual(withoutLearner(before));
  });
});

describe("one learner's steps that used to change in a rebuild", () => {
  it("keeps the return date of a word marked as used while its real uses are still being counted", () => {
    const db = fresh();
    const learnerId = insertLearner(db, "pilot");
    pickSessionWords(learnerId, 1, { db, now: new Date(START) });
    const wordId = String(progress(db, learnerId)[0].expression_id);
    for (const day of [1, 4]) {
      db.prepare(`INSERT INTO word_use_events (id, learner_id, word_id, kind, document_id, created_at)
        VALUES (?, ?, ?, 'independent_writing', ?, ?)`)
        .run(newId(), learnerId, wordId, `doc-${day}`, new Date(START + day * DAY).toISOString());
    }
    const now = new Date(START + 5 * DAY);
    db.prepare(`INSERT INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
      VALUES (?, ?, 'actively_using', ?, ?)`).run(learnerId, wordId, now.toISOString(), now.toISOString());
    markWordKnown({ learnerId, expressionId: wordId }, { db, now });
    const before = progress(db, learnerId);
    expect(before.find((row) => row.expression_id === wordId)).toMatchObject({ status: "active", known_since: now.toISOString() });

    rebuildLearningProgress(db, learnerId);
    expect(progress(db, learnerId)).toEqual(before);
  });

  it("rebuilds after a corrected Word check answer replaced the word", () => {
    const db = fresh();
    const learnerId = insertLearner(db, "pilot");
    const now = new Date(START);
    const [entry] = pickWordCheckEntries(learnerId, { db, now }).entries;
    recordWordCheckAnswers(learnerId, [{ id: entry.id, answer: "new" }], { db, now });
    recordWordCheckAnswers(learnerId, [{ id: entry.id, answer: "know_unused" }], { db, now });
    const before = progress(db, learnerId);
    expect(before).toHaveLength(1);
    db.prepare("DELETE FROM word_progress WHERE learner_id = ?").run(learnerId);
    rebuildLearningProgress(db, learnerId);
    expect(progress(db, learnerId)).toEqual(before);
  });
});

describe("the order of journal events", () => {
  const SHOWN = "2026-11-17T10:00:00.000Z";
  const CREATED = "2026-11-17T10:00:00.007Z";

  function wordWithIntroduction(db: DatabaseSync, learnerId: string) {
    pickSessionWords(learnerId, 1, { db, now: new Date(SHOWN) });
    const seed = listLearningEvents(db, learnerId).find((event) => event.kind === "word_state_seed") as LearningEvent;
    const device = "c".repeat(32);
    const wordId = seed.wordId as string;
    const event = (deviceSeq: number, kind: LearningEvent["kind"], occurredAt: string, payload: LearningEvent["payload"]) =>
      parseLearningEvent({ eventId: `${device}:${deviceSeq}`, deviceId: device, deviceSeq, kind, occurredAt, wordId, payload, replayable: true });
    return { wordId, seed, event };
  }

  it("keeps the introduction day in journals already written with an earlier time than the word itself", () => {
    const db = fresh();
    const { wordId, seed, event } = wordWithIntroduction(db, insertLearner(db, "pilot"));
    const states = reduceLearningEvents([
      event(2, "word_introduced", SHOWN, { introducedOn: "2026-11-17" }),
      event(1, "word_state_seed", CREATED, { ...seed.payload, introducedOn: null }),
    ]);
    expect(states.get(wordId)?.introducedOn).toBe("2026-11-17");
  });

  it("follows the sequence of one device when its clock is set back", () => {
    const db = fresh();
    const { wordId, seed, event } = wordWithIntroduction(db, insertLearner(db, "pilot"));
    const states = reduceLearningEvents([
      event(1, "word_state_seed", CREATED, { ...seed.payload, status: "learning" }),
      event(2, "word_state_seed", SHOWN, { ...seed.payload, status: "hidden" }),
    ]);
    expect(states.get(wordId)?.status).toBe("hidden");
  });

  it("puts events of two devices in order of time, and equal times in one fixed order", () => {
    const db = fresh();
    const learnerId = insertLearner(db, "pilot");
    const { wordId, seed, event } = wordWithIntroduction(db, learnerId);
    const second = "d".repeat(32);
    const other = (occurredAt: string, status: string) => parseLearningEvent({
      ...event(1, "word_state_seed", occurredAt, { ...seed.payload, status }), eventId: `${second}:1`, deviceId: second,
    });
    const first = event(1, "word_state_seed", SHOWN, { ...seed.payload, status: "learning" });
    expect(reduceLearningEvents([other(CREATED, "ready"), first]).get(wordId)?.status).toBe("ready");
    const tie = [first, other(SHOWN, "ready")];
    expect(reduceLearningEvents(tie)).toEqual(reduceLearningEvents([...tie].reverse()));
  });
});
