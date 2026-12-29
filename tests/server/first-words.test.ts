import { DatabaseSync } from "node:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PERSONAS, runPersona } from "../../eval/sim/first-words/run";
import type { Learner } from "@/server/auth/sessions";
import { defaultMigrationsDir, migrate } from "@/server/db";
import {
  learnerLevel,
  pickWordCheckEntries,
  recordChosenLevel,
  recordWordCheckAnswers,
  usefulnessOrder,
  wordCheckNeeds,
} from "@/server/learning/onboarding/word-check";
import { listLearningEvents, rebuildLearningProgress } from "@/server/learning/events";
import { normalizeWord, pickSessionWords, recordPracticeResult, setWordStatus, undoWordMove } from "@/server/learning/priority";
import { markWordKnown, newWordsHeldBack, previewNextRound, recordPracticeReaction } from "@/server/learning/priority/engine";
import { KNOWN_CHECK_DAYS } from "@/server/learning/priority/settings";
import { starterEntry, starterSet } from "@/server/learning/starter";
import { PREVIOUS_DEFINITIONS } from "@/server/learning/starter/previous-definitions";
import { wordsOfTheDay } from "@/server/learning/today";
import { listWords } from "@/server/learning/words";
import { createTempDb, insertLearner, type TempDb } from "./helpers/db";

let temp: TempDb | undefined;
afterEach(() => {
  temp?.cleanup();
  temp = undefined;
});

// Whole word lists for many simulated learners: other builds may share the machine.
vi.setConfig({ testTimeout: 30_000 });

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-10T09:00:00.000Z");
const later = (days: number) => new Date(NOW.getTime() + days * DAY_MS);
const RANK = { A2: 0, B1: 1, B2: 2, C1: 3 } as const;
const BASIC = ["how much", "how many", "of course", "all right", "wait for", "talk about", "find out", "go on"];

function person(id: string): Learner {
  return { id, displayName: "Learner", quotaProfile: "pilot" };
}

// A starter word the way an earlier version stored it, with its old level.
function addStarter(db: DatabaseSync, learnerId: string, text: string, level = "B1"): string {
  const id = `${learnerId}-${text}`;
  const at = later(-3).toISOString();
  db.prepare(`INSERT INTO word_progress
    (expression_id, learner_id, text, normalized, source, status, band, rung, level, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'starter', 'learning', 'core', 1, ?, ?, ?)`)
    .run(id, learnerId, text, normalizeWord(text), level, at, at);
  return id;
}

function addSaved(db: DatabaseSync, learnerId: string, text: string, meaning: string): string {
  const id = `saved-${text}`;
  const at = later(-3).toISOString();
  db.prepare(`INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
    VALUES (?, ?, ?, 'h', 1, 'capture', 'none', 'ok', ?)`).run(`run-${id}`, learnerId, `request-${id}`, at);
  db.prepare(`INSERT INTO suggestions
    (id, check_run_id, learner_id, start, end, original, replacement, category, reason, meaning, meaning_change, status)
    VALUES (?, ?, ?, 0, 1, 'x', ?, 'expression', 'A fit.', ?, 0, 'accepted')`).run(`sug-${id}`, `run-${id}`, learnerId, text, meaning);
  db.prepare(`INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, created_at)
    VALUES (?, ?, ?, ?, ?, 'new', ?)`).run(id, learnerId, `sug-${id}`, text, meaning, at);
  return id;
}

function rate(db: DatabaseSync, learnerId: string, id: string, rating: string, at: Date): void {
  db.prepare(`INSERT INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
    VALUES (?, ?, ?, ?, ?)`).run(learnerId, id, rating, at.toISOString(), at.toISOString());
}

function answer(db: DatabaseSync, learnerId: string, expressionId: string, correct: boolean, now: Date, eventId?: string) {
  return recordPracticeResult(
    { learnerId, expressionId, rung: 2, productive: false, correct, usedHint: false, eventId },
    { db, now },
  );
}

function row(db: DatabaseSync, id: string) {
  return db.prepare("SELECT status, next_at, known_since, answers FROM word_progress WHERE expression_id = ?").get(id) as {
    status: string; next_at: string | null; known_since: string | null; answers: number;
  };
}

// Ten C1 words of a B2 round with six "I use it", the rest at the edge.
function finishWordCheckAtB2(db: DatabaseSync, learnerId: string): void {
  recordChosenLevel(learnerId, "B2", { db, now: NOW });
  const { entries } = pickWordCheckEntries(learnerId, { db, now: NOW });
  let c1 = 0;
  recordWordCheckAnswers(learnerId, entries.map(({ id, level }) => ({
    id, answer: level === "C1" ? ((c1 += 1) <= 6 ? "use" as const : "new" as const) : "know_unused" as const,
  })), { db, now: NOW });
}

describe("words below the level", () => {
  it("stops basic starter words after a Word check at B2 and fills the round with words of the level", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    for (const text of BASIC) addStarter(temp.db, learner, text);
    // An unknown level counts as B1; the basic words are below that too.
    finishWordCheckAtB2(temp.db, learner);
    expect(learnerLevel(learner, temp.db)).toBe("B2");

    for (let day = 0; day < 10; day += 1) {
      for (const word of pickSessionWords(learner, 8, { db: temp.db, now: later(day) })) {
        expect(BASIC).not.toContain(word.text);
        answer(temp.db, learner, word.expressionId, true, later(day));
      }
    }
    // The stale rows neither block new words nor promise a later round.
    const added = temp.db.prepare("SELECT text FROM word_progress WHERE learner_id = ? AND source = 'starter' AND created_at >= ?")
      .all(learner, NOW.toISOString()) as { text: string }[];
    expect(added.length).toBeGreaterThan(10);
    for (const { text } of added) expect(starterEntry(text)?.level, text).toBe("B2");
    // Nothing was deleted; the words are only out of the lists.
    expect(temp.db.prepare("SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND level = 'B1' AND answers = 0 AND source = 'starter'")
      .get(learner)).toEqual({ n: BASIC.length });
    const listed = listWords(person(learner), { db: temp.db, now: NOW }).words.map((word) => word.expression.text);
    for (const text of BASIC) expect(listed).not.toContain(text);
    const own = wordsOfTheDay(person(learner), { db: temp.db, now: later(11) }).ownWords.map((word) => word.text);
    for (const text of BASIC) expect(own).not.toContain(text);
  });

  it("keeps words the learner started, saved, marked, rated or moved, at any level", () => {
    temp = createTempDb();
    const { db } = temp;
    const learner = insertLearner(db);
    recordChosenLevel(learner, "C1", { db, now: NOW });
    const { entries } = pickWordCheckEntries(learner, { db, now: NOW });
    recordWordCheckAnswers(learner, entries.map(({ id }) => ({ id, answer: "use" as const })), { db, now: NOW });
    const started = addStarter(db, learner, "of course");
    answer(db, learner, started, true, later(-2));
    addStarter(db, learner, "how much");
    addSaved(db, learner, "how much", "asking about price or amount");
    const moved = addStarter(db, learner, "find out");
    setWordStatus({ learnerId: learner, expressionId: moved, status: "hidden" }, { db, now: later(-2) });
    setWordStatus({ learnerId: learner, expressionId: moved, status: "learning" }, { db, now: later(-2) });
    const rated = addStarter(db, learner, "go on");
    rate(db, learner, rated, "know_not_using", later(-2));
    const marked = addStarter(db, learner, "wait for");
    db.prepare("UPDATE word_progress SET source = 'word_check', word_check_answer = 'not_sure' WHERE expression_id = ?").run(marked);
    addStarter(db, learner, "how many");

    const listed = listWords(person(learner), { db, now: NOW }).words.map((word) => word.expression.text);
    expect(listed).toEqual(expect.arrayContaining(["of course", "how much", "find out", "go on", "wait for"]));
    expect(listed).not.toContain("how many");
    const seen = new Set<string>();
    for (let day = 0; day < 8; day += 1) {
      for (const word of pickSessionWords(learner, 8, { db, now: later(day) })) {
        seen.add(word.text);
        answer(db, learner, word.expressionId, true, later(day));
      }
    }
    expect([...seen]).toEqual(expect.arrayContaining(["of course", "how much", "find out", "go on", "wait for"]));
    expect(seen).not.toContain("how many");
  });

  it("does not promise a round or new words because of stale words", () => {
    temp = createTempDb();
    const { db } = temp;
    const learner = insertLearner(db);
    recordChosenLevel(learner, "C1", { db, now: NOW });
    // Every entry the intake could add is already stored, so only stale words are left.
    for (const entry of starterSet().entries) if (entry.level === "C1") {
      const id = addStarter(db, learner, entry.text, "C1");
      db.prepare("UPDATE word_progress SET status = 'hidden' WHERE expression_id = ?").run(id);
    }
    addStarter(db, learner, "how many");
    expect(pickSessionWords(learner, 8, { db, now: NOW })).toEqual([]);
    expect(newWordsHeldBack(db, learner, NOW)).toBe(false);
    expect(previewNextRound(learner, { db, now: NOW })).toMatchObject({ available: false, nextAt: null });
  });

  it("brings the word back when the level goes down", () => {
    temp = createTempDb();
    const learner = insertLearner(temp.db);
    addStarter(temp.db, learner, "make sure");
    recordChosenLevel(learner, "B2", { db: temp.db, now: NOW });
    expect(pickSessionWords(learner, 8, { db: temp.db, now: NOW }).map((word) => word.text)).not.toContain("make sure");
    recordChosenLevel(learner, "B1", { db: temp.db, now: NOW });
    const seen = [0, 1, 2, 3, 4].flatMap((day) => pickSessionWords(learner, 8, { db: temp!.db, now: later(day) }).map((word) => {
      answer(temp!.db, learner, word.expressionId, true, later(day));
      return word.text;
    }));
    expect(seen).toContain("make sure");
  });
});

describe("the order of first words", () => {
  // Plays several people's first weeks: over 5 s on a busy machine.
  it("differs between two people of one level and repeats for one person", { timeout: 20_000 }, () => {
    for (const persona of PERSONAS) {
      const run = (learnerId: string) => runPersona(persona, { learnerId }).words.map((word) => word.text);
      const first = run("person-one");
      expect(run("person-one"), persona.name).toEqual(first);
      const second = run("person-two");
      expect(second, persona.name).not.toEqual(first);
      expect(second.filter((text) => first.includes(text)).length, persona.name).toBeLessThan(first.length);
    }
  });

  it("puts common words first, mixes topics, and follows the Word check answers", () => {
    temp = createTempDb();
    const { db } = temp;
    // The order and the Word check depend on the id: a random one now and then
    // draws a check without any "work" word, which changes nothing.
    const learner = "first-words-learner";
    db.prepare("INSERT INTO learners (id, display_name, quota_profile, created_at) VALUES (?, 'Test learner', 'pilot', ?)")
      .run(learner, NOW.toISOString());
    const b2 = starterSet().entries.filter((entry) => entry.level === "B2");
    const order = usefulnessOrder(b2, learner);
    expect(new Set(order.slice(0, 15).map((entry) => entry.tags[0])).size).toBeGreaterThanOrEqual(5);
    // By the corpus "procrastinate" is a rare word, so it waits.
    expect(order.findIndex((entry) => entry.text === "procrastinate")).toBeGreaterThan(b2.length / 2);

    recordChosenLevel(learner, "B2", { db, now: NOW });
    const { entries } = pickWordCheckEntries(learner, { db, now: NOW });
    const topic = (text: string) => starterEntry(text)!.tags[0];
    recordWordCheckAnswers(learner, entries.map(({ id, text }) => ({
      id, answer: topic(text) === "work" ? "know_unused" as const : "use" as const,
    })), { db, now: NOW });
    const guided = usefulnessOrder(b2, learner, wordCheckNeeds(learner, db));
    const places = (list: typeof b2) => list.flatMap((entry, index) => entry.tags[0] === "work" ? [index] : []);
    const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
    expect(sum(places(guided))).toBeLessThan(sum(places(order)));
  });

  it("never offers a starter word below the measured level to any simulated learner", () => {
    for (const persona of PERSONAS) {
      for (const practiceBeforeCheck of [false, true]) {
        const { measured, words } = runPersona(persona, { practiceBeforeCheck });
        expect(measured, persona.name).toBe(persona.usesAll ? "C1" : persona.level);
        for (const { text, level } of words) {
          if (RANK[measured] >= RANK.B2) expect(BASIC).not.toContain(text);
          if (RANK[measured] >= RANK.B2) expect(RANK[level!], text).toBeGreaterThanOrEqual(RANK.B1);
        }
      }
    }
  });
});

describe("I use it in practice", () => {
  function setup() {
    temp = createTempDb();
    const { db } = temp;
    const learner = insertLearner(db);
    const id = addStarter(db, learner, "make sure");
    answer(db, learner, id, true, NOW, "first-answer");
    rate(db, learner, id, "actively_using", NOW);
    markWordKnown({ learnerId: learner, expressionId: id }, { db, now: NOW });
    return { db, learner, id };
  }
  const offered = (db: DatabaseSync, learner: string, id: string, now: Date) =>
    pickSessionWords(learner, 8, { db, now }).find((word) => word.expressionId === id);

  it("takes the word out until a rare check, and a correct check plans the next one", () => {
    const { db, learner, id } = setup();
    expect(row(db, id)).toMatchObject({ status: "ready", known_since: NOW.toISOString(), next_at: later(KNOWN_CHECK_DAYS).toISOString() });
    for (const day of [1, 7, KNOWN_CHECK_DAYS - 1]) expect(offered(db, learner, id, later(day))).toBeUndefined();
    expect(wordsOfTheDay(person(learner), { db, now: later(1) }).words.map((word) => word.id)).not.toContain(id);
    expect(listWords(person(learner), { db, now: later(31) }).nextUp?.words.map((word) => word.text)).not.toContain("make sure");

    const check = offered(db, learner, id, later(KNOWN_CHECK_DAYS));
    expect(check).toMatchObject({ slot: "keep" });
    expect(check?.reason).toContain("You said you already use this word.");
    answer(db, learner, id, true, later(KNOWN_CHECK_DAYS));
    expect(row(db, id)).toMatchObject({ status: "ready", next_at: later(2 * KNOWN_CHECK_DAYS).toISOString(), answers: 2 });
  });

  it("returns the word to learning after an error in the check", () => {
    const { db, learner, id } = setup();
    answer(db, learner, id, false, later(KNOWN_CHECK_DAYS));
    const back = row(db, id);
    expect(back).toMatchObject({ status: "learning", known_since: null });
    expect(offered(db, learner, id, new Date(Date.parse(back.next_at!) + 1000))).toMatchObject({ slot: "learn" });
  });

  it("follows a later reaction or a move by hand, and undo restores it", () => {
    const { db, learner, id } = setup();
    const react = (reaction: "too_easy" | "too_hard", eventId: string, at: Date) => recordPracticeReaction(
      { learnerId: learner, expressionId: id, eventId, reaction, correct: true }, { db, now: at });
    react("too_easy", "first-answer", NOW);
    expect(row(db, id)).toMatchObject({ known_since: NOW.toISOString(), next_at: later(KNOWN_CHECK_DAYS).toISOString() });

    setWordStatus({ learnerId: learner, expressionId: id, status: "learning" }, { db, now: later(1) });
    expect(row(db, id)).toMatchObject({ status: "learning", known_since: null });
    undoWordMove({ learnerId: learner, expressionId: id }, { db, now: later(1) });
    expect(row(db, id)).toMatchObject({ status: "ready", known_since: NOW.toISOString(), next_at: later(KNOWN_CHECK_DAYS).toISOString() });

    answer(db, learner, id, true, later(30), "second-answer");
    react("too_hard", "second-answer", later(30));
    expect(row(db, id)).toMatchObject({ status: "learning", known_since: null });
  });

  it("rebuilds the same state from the journal", () => {
    for (const check of [null, true, false]) {
      const { db, learner, id } = setup();
      if (check !== null) answer(db, learner, id, check, later(KNOWN_CHECK_DAYS));
      const before = db.prepare("SELECT * FROM word_progress WHERE expression_id = ?").get(id);
      expect(listLearningEvents(db, learner).some((event) => event.kind === "practice_familiarity")).toBe(true);
      rebuildLearningProgress(db, learner);
      expect(db.prepare("SELECT * FROM word_progress WHERE expression_id = ?").get(id)).toEqual(before);
      temp?.cleanup();
      temp = undefined;
    }
  });
});

describe("data from earlier versions", () => {
  it("retires words already marked I use it and keeps every answer", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "glossy-known-words-"));
    const oldMigrations = path.join(dir, "migrations");
    mkdirSync(oldMigrations);
    for (const file of readdirSync(defaultMigrationsDir())) {
      if (file < "0046") copyFileSync(path.join(defaultMigrationsDir(), file), path.join(oldMigrations, file));
    }
    const db = new DatabaseSync(path.join(dir, "old.db"));
    try {
      db.exec("PRAGMA foreign_keys = ON");
      migrate(db, oldMigrations);
      const learner = insertLearner(db);
      const insertEvent = db.prepare(`INSERT INTO word_practice_events
        (id, learner_id, expression_id, rung, productive, correct, used_hint, created_at) VALUES (?, ?, ?, 1, 0, ?, 0, ?)`);
      const seed = (text: string, rating: string, laterAnswers: boolean[]) => {
        const id = addStarter(db, learner, text);
        db.prepare("UPDATE word_progress SET answers = 1, last_practiced_at = ?, next_at = ? WHERE expression_id = ?")
          .run(later(-2).toISOString(), later(-1).toISOString(), id);
        insertEvent.run(`${id}-first`, learner, id, 0, later(-2).toISOString());
        rate(db, learner, id, rating, later(-2));
        laterAnswers.forEach((correct, index) => {
          insertEvent.run(`${id}-${index}`, learner, id, Number(correct), later(-1).toISOString());
          db.prepare("UPDATE word_progress SET last_practiced_at = ? WHERE expression_id = ?").run(later(-1).toISOString(), id);
        });
        return id;
      };
      const known = seed("how much", "actively_using", []);
      const checked = seed("how many", "actively_using", [true]);
      const missed = seed("of course", "actively_using", [false]);
      const other = seed("wait for", "know_not_using", []);
      const alias = addSaved(db, learner, "How much", "my own words");
      const history = () => [
        db.prepare("SELECT * FROM word_practice_events ORDER BY id").all(),
        db.prepare("SELECT * FROM practice_word_familiarity ORDER BY expression_id").all(),
        db.prepare("SELECT * FROM learning_events ORDER BY event_id").all(),
      ];
      const before = history();
      const untouched = row.bind(null, db);

      expect(migrate(db)).toEqual(["0046_known_words.sql", "0047_dictionary.sql", "0048_usage_audio_seconds.sql", "0049_past_live_dictation.sql", "0050_reservation_outcome.sql", "0051_learner_day.sql", "0052_private_text.sql", "0053_dictation_editing.sql", "0054_dictation_history.sql"]);

      expect(history()).toEqual(before);
      expect(untouched(known)).toEqual({ status: "ready", known_since: later(-2).toISOString(), next_at: later(28).toISOString(), answers: 1 });
      expect(untouched(checked)).toMatchObject({ status: "ready", next_at: later(29).toISOString() });
      for (const id of [missed, other]) {
        expect(untouched(id)).toMatchObject({ status: "learning", known_since: null, next_at: later(-1).toISOString() });
      }
      expect(db.prepare("SELECT next_practice_at, meaning FROM expressions WHERE id = ?").get(alias))
        .toEqual({ next_practice_at: later(28).toISOString(), meaning: "my own words" });
      const texts = pickSessionWords(learner, 8, { db, now: NOW }).map((word) => word.text);
      expect(texts).not.toContain("how much");
      expect(texts).not.toContain("how many");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("updates a copied starter meaning and leaves the learner's own meaning alone", () => {
    temp = createTempDb();
    const { db } = temp;
    const learner = insertLearner(db);
    const copied = addSaved(db, learner, "look after", "take care of someone");
    const own = addSaved(db, learner, "pick up", "learn a skill without lessons");
    const meanings = () => new Map(listWords(person(learner), { db, now: NOW }).words
      .map((word) => [word.expression.text, word.expression.meaning]));
    const expected = "take care of someone or something";
    expect(meanings().get("look after")).toBe(expected);
    pickSessionWords(learner, 8, { db, now: NOW });
    const stored = (id: string) => db.prepare("SELECT meaning FROM expressions WHERE id = ?").get(id)?.meaning;
    expect(stored(copied)).toBe(expected);
    expect(stored(own)).toBe("learn a skill without lessons");
    expect(meanings().get("pick up")).toBe("learn a skill without lessons");
  });

  it("gives a learner who already has the words every corrected definition, with progress and own wording kept", () => {
    temp = createTempDb();
    const { db } = temp;
    const learner = insertLearner(db);
    const saved = Object.entries(PREVIOUS_DEFINITIONS).flatMap(([text, olds]) => olds.map((old) => ({ text, old })))
      .filter(({ text }, at, all) => all.findIndex((other) => other.text === text) === at);
    const copied = saved.map(({ text, old }) => ({ text, id: addSaved(db, learner, text, old) }));
    const own = addSaved(db, learner, "of course not", "my own words");
    const edited = "a small number of things, for me";
    db.prepare("UPDATE expressions SET meaning = ? WHERE id = ?").run(edited, "saved-a few");
    pickSessionWords(learner, 8, { db, now: NOW });
    for (const { id } of copied.slice(0, 20)) answer(db, learner, id, true, NOW);
    const progress = () => [
      db.prepare("SELECT * FROM word_progress ORDER BY expression_id").all(),
      db.prepare("SELECT * FROM word_practice_events ORDER BY id").all(),
    ];
    // The way the words lay in the database before the definitions changed.
    for (const { text, old } of saved) {
      if (text !== "a few") db.prepare("UPDATE expressions SET meaning = ? WHERE id = ?").run(old, `saved-${text}`);
    }
    const before = progress();
    const shown = new Map(listWords(person(learner), { db, now: NOW }).words
      .map((word) => [word.expression.text, word.expression.meaning]));
    pickSessionWords(learner, 8, { db, now: NOW });
    const stored = (id: string) => db.prepare("SELECT meaning FROM expressions WHERE id = ?").get(id)?.meaning;
    for (const { text, id } of copied) {
      const expected = text === "a few" ? edited : starterEntry(text)!.definition;
      expect(stored(id), text).toBe(expected);
      if (shown.has(text)) expect(shown.get(text), text).toBe(expected);
    }
    expect(stored(own)).toBe("my own words");
    expect(progress()).toEqual(before);
  });
});
