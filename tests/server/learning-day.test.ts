import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Learner } from "@/server/auth/sessions";
import { dayStart, learningDay, shiftDay } from "@/server/learning/day";
import { newId } from "@/server/ids";
import { getCurrentWordCheckEntries, pickWordCheckEntries } from "@/server/learning/onboarding/word-check";
import { pickSessionWords } from "@/server/learning/priority/engine";
import { recordAppLearningEvents } from "@/server/learning/service";
import { recordOwnUse, wordsOfTheDay } from "@/server/learning/today";
import { dayLabel, nextPracticeLabel } from "@/server/practice/labels";
import { practiceReturnText } from "@/server/practice/sessions";
import { createTempDb, insertLearner, type TempDb } from "./helpers/db";

const LOS_ANGELES = "America/Los_Angeles";
const TOKYO = "Asia/Tokyo";

let temp: TempDb;
let learner: Learner;
const at = (iso: string) => new Date(iso);
const zone = (name: string) => vi.stubEnv("TZ", name);

beforeEach(() => {
  temp = createTempDb();
  const id = insertLearner(temp.db);
  learner = { id, displayName: "Learner", quotaProfile: "local", fundingSource: "hosted" } as Learner;
});
afterEach(() => {
  vi.unstubAllEnvs();
  temp.cleanup();
});

const today = (iso: string) => learningDay(temp.db, learner.id, at(iso));
const introduced = (day: string) => Number(temp.db.prepare("SELECT COUNT(*) AS n FROM word_progress WHERE introduced_on = ?").get(day)?.n);

function saveWords(...texts: string[]) {
  temp.db.prepare(`INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
    VALUES ('run', ?, 'request', 'h', 1, 'openrouter', 'model', 'ok', '2026-12-01')`).run(learner.id);
  for (const text of texts) {
    temp.db.prepare(`INSERT INTO suggestions (id, check_run_id, learner_id, start, end, original, replacement, category, reason,
      meaning, meaning_change, status) VALUES (?, 'run', ?, 0, 1, 'x', ?, 'expression', 'A fit.', 'A meaning.', 0, 'accepted')`)
      .run(`s-${text}`, learner.id, text);
    temp.db.prepare(`INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, created_at)
      VALUES (?, ?, ?, ?, 'A meaning.', 'new', '2026-12-01T10:00:00.000Z')`).run(newId(), learner.id, `s-${text}`, text);
  }
}

describe("the start of a day", () => {
  it.each([
    [LOS_ANGELES, "2026-12-25", "2026-12-25T08:00:00.000Z"],
    [TOKYO, "2026-12-25", "2026-12-24T15:00:00.000Z"],
    ["Asia/Kolkata", "2026-12-25", "2026-12-24T18:30:00.000Z"],
    // The clock changes at midnight here: the day begins at 01:00.
    ["America/Santiago", "2026-09-06", "2026-09-06T04:00:00.000Z"],
  ])("is midnight in %s on %s", (name, day, iso) => {
    expect(dayStart(day, name).toISOString()).toBe(iso);
  });

  it.each([["2026-03-08", 23], ["2026-11-01", 25], ["2026-12-25", 24]])("gives %s in New York %i hours", (day, hours) => {
    const length = dayStart(shiftDay(day, 1), "America/New_York").getTime() - dayStart(day, "America/New_York").getTime();
    expect(length / 3_600_000).toBe(hours);
  });
});

describe("the learning day", () => {
  it("begins at the person's midnight, not in the afternoon", () => {
    zone(LOS_ANGELES);
    expect(today("2026-12-25T23:59:00.000Z").day).toBe("2026-12-25");
    expect(today("2026-12-26T00:30:00.000Z").day).toBe("2026-12-25");
    expect(today("2026-12-26T07:59:59.999Z").day).toBe("2026-12-25");
    expect(today("2026-12-26T08:00:00.000Z")).toMatchObject({ day: "2026-12-26", start: at("2026-12-26T08:00:00.000Z") });
  });

  it("does not repeat a day after flying west", () => {
    zone(TOKYO);
    expect(today("2026-12-26T01:00:00.000Z").day).toBe("2026-12-26");
    zone(LOS_ANGELES);
    // Still the 25th on the wall. The 26th goes on, with everything done in it.
    expect(today("2026-12-26T02:00:00.000Z")).toMatchObject({
      day: "2026-12-26", start: at("2026-12-25T15:00:00.000Z"), end: at("2026-12-27T08:00:00.000Z"),
    });
    expect(today("2026-12-26T20:00:00.000Z")).toMatchObject({ day: "2026-12-26", start: at("2026-12-25T15:00:00.000Z") });
    expect(today("2026-12-27T08:00:00.000Z").day).toBe("2026-12-27");
  });

  it("does not count the morning twice after flying east", () => {
    zone(LOS_ANGELES);
    expect(today("2026-12-25T20:00:00.000Z").day).toBe("2026-12-25");
    zone(TOKYO);
    const landed = "2026-12-25T21:00:00.000Z";
    expect(today(landed)).toMatchObject({ day: "2026-12-26", start: at(landed) });
    expect(today("2026-12-26T02:00:00.000Z").start).toEqual(at(landed));
    expect(today("2026-12-26T15:00:00.000Z")).toMatchObject({ day: "2026-12-27", start: at("2026-12-26T15:00:00.000Z") });
  });

  it("recovers from a clock that was set far ahead", () => {
    zone(LOS_ANGELES);
    today("2031-01-01T20:00:00.000Z");
    expect(today("2026-12-25T20:00:00.000Z").day).toBe("2026-12-25");
    zone(TOKYO);
    expect(today("2026-12-25T20:00:00.000Z").day).toBe("2026-12-26");
  });
});

describe("what a day holds", () => {
  it("keeps the words of the day and their use through the evening", () => {
    zone(LOS_ANGELES);
    saveWords("break the ice", "by and large");
    wordsOfTheDay(learner, { db: temp.db, now: at("2026-12-25T18:00:00.000Z") });
    temp.db.exec("UPDATE word_progress SET status = 'ready', answers = 3, correct_answers = 3");
    temp.db.exec("DELETE FROM daily_word_days");
    const morning = wordsOfTheDay(learner, { db: temp.db, now: at("2026-12-25T18:00:00.000Z") });
    expect(morning.words.length).toBeGreaterThan(0);
    const used = morning.words[0]!.id;
    recordOwnUse(learner, { documentId: newId(), wordIds: [used] }, { db: temp.db, now: at("2026-12-25T19:00:00.000Z") });

    const evening = wordsOfTheDay(learner, { db: temp.db, now: at("2026-12-26T05:00:00.000Z") });
    expect(evening.words.map((word) => word.id)).toEqual(morning.words.map((word) => word.id));
    expect(evening.words[0]).toMatchObject({ id: used, usedToday: true });
    const next = wordsOfTheDay(learner, { db: temp.db, now: at("2026-12-26T18:00:00.000Z") });
    expect(next.words.some((word) => word.usedToday)).toBe(false);
  });

  it("gives the day's new words once, also after a move to another zone", () => {
    zone(TOKYO);
    saveWords("one thing", "two things", "three things", "four things", "five things", "six things", "seven things",
      "eight things", "nine things", "ten things");
    pickSessionWords(learner.id, 8, { db: temp.db, now: at("2026-12-26T01:00:00.000Z") });
    const first = introduced("2026-12-26");
    expect(first).toBeGreaterThan(0);
    zone(LOS_ANGELES);
    pickSessionWords(learner.id, 8, { db: temp.db, now: at("2026-12-26T02:00:00.000Z") });
    expect(introduced("2026-12-25")).toBe(0);
    expect(introduced("2026-12-26")).toBe(first);
  });

  it("counts a use in the evening and one the next morning on their own days", () => {
    zone(LOS_ANGELES);
    saveWords("break the ice");
    const words = wordsOfTheDay(learner, { db: temp.db, now: at("2026-12-26T17:00:00.000Z") });
    const event = (occurredAt: string) => ({ wordId: words.ownWords[0]!.id, kind: "independent_writing" as const,
      day: occurredAt.slice(0, 10), occurredAt, programKind: "mail" as const });
    // Both moments are the 26th in UTC; here they are the 25th and the 26th.
    recordAppLearningEvents(learner, { events: [event("2026-12-26T02:00:00.000Z"), event("2026-12-26T16:30:00.000Z")] },
      { db: temp.db, now: at("2026-12-26T17:00:00.000Z") });
    recordAppLearningEvents(learner, { events: [event("2026-12-26T16:40:00.000Z")] },
      { db: temp.db, now: at("2026-12-26T17:00:00.000Z") });
    expect(temp.db.prepare("SELECT created_at FROM word_use_events ORDER BY created_at").all()).toEqual([
      { created_at: "2026-12-26T02:00:00.000Z" }, { created_at: "2026-12-26T16:30:00.000Z" },
    ]);
  });

  it("keeps a round of Word check open until midnight", () => {
    zone(LOS_ANGELES);
    const round = pickWordCheckEntries(learner.id, { db: temp.db, now: at("2026-12-25T23:00:00.000Z") });
    const later = getCurrentWordCheckEntries(learner.id, { db: temp.db, now: at("2026-12-26T01:00:00.000Z") });
    expect(later?.entries.map((entry) => entry.id)).toEqual(round.entries.map((entry) => entry.id));
    expect(getCurrentWordCheckEntries(learner.id, { db: temp.db, now: at("2026-12-26T09:00:00.000Z") })).toBeNull();
  });

  it("names days by the person's calendar", () => {
    zone(LOS_ANGELES);
    const evening = at("2026-12-26T01:00:00.000Z");
    expect(dayLabel(at("2026-12-25T18:00:00.000Z"), evening)).toBe("Today");
    expect(dayLabel(at("2026-01-01T02:00:00.000Z"), evening)).toBe("31 Dec 2025");
    expect(nextPracticeLabel(at("2026-12-26T18:00:00.000Z"), evening)).toBe("Tomorrow");
    expect(practiceReturnText("2026-12-26T18:00:00.000Z", evening)).toBe("tomorrow");
  });
});
