import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({ id: 0, networkAttempts: 0, exerciseOutputs: 0 }));
vi.mock("@/server/ids", () => ({
  newId: () => `00000000-0000-4000-8000-${(++harness.id).toString(16).padStart(12, "0")}`,
}));

// Only generated exercise content is replaced. Selection, session snapshots,
// issuance, answer checking, reveal protection and persisted progress are real.
// This deliberately excludes pool cache fallback and provider quality/cost.
vi.mock("@/server/practice/exercise-pool", () => ({
  takePoolExercise: async (learnerId: string, expressionId: string, rung: 1 | 2 | 3 | 4,
    deps: { db: DatabaseSync }) => {
    const word = deps.db.prepare("SELECT text FROM word_progress WHERE learner_id = ? AND expression_id = ?")
      .get(learnerId, expressionId) as { text: string };
    const saved = deps.db.prepare("SELECT meaning FROM expressions WHERE learner_id = ? AND id = ?")
      .get(learnerId, expressionId) as { meaning: string } | undefined;
    const { starterEntry } = await import("@/server/learning/starter");
    const meaning = saved?.meaning ?? starterEntry(word.text)?.definition;
    if (!meaning) throw new Error("Missing fixture meaning");
    harness.exerciseOutputs++;
    return {
      id: expressionId, expressionId, rung,
      sentence: rung === 1 ? `Here is ${word.text}.` : rung === 3 ? "___" : "",
      prompt: rung === 1 ? "Choose the meaning." : meaning,
      options: rung === 4 ? null : [rung === 1 ? meaning : word.text, "wrong option alpha", "wrong option beta", "wrong option gamma"],
      answer: rung === 1 ? meaning : word.text,
      hint: "First letter", example: `Example: ${word.text}.`,
    };
  },
}));

import { openDatabase } from "@/server/db";
import { loadConfig } from "@/server/config";
import type { Learner } from "@/server/auth/sessions";
import { newId } from "@/server/ids";
import { starterSet, starterEntry } from "@/server/learning/starter";
import type { CefrLevel, StarterEntry, StarterTag } from "@/server/learning/starter/entries";
import { recordChosenLevel, pickWordCheckEntries, recordWordCheckAnswers, learnerLevel, levelRank,
  type WordCheckAnswer } from "@/server/learning/onboarding/word-check";
import { pickSessionWords, recordPracticeResult, recordRealUse } from "@/server/learning/priority/engine";
import { recordWriting } from "@/server/learning/service";
import { priorityScore, pickWords } from "@/server/learning/priority/scheduler";
import type { StoredWord } from "@/server/learning/priority/types";
import { preparePracticeSession, continuePracticePreparation, nextPracticeExercise, submitPracticeAnswer,
  getPracticeHint, finishPracticeSession } from "@/server/practice/sessions";

const OUT = "eval/sim/word-priority/results";
const START = new Date("2026-11-05T12:00:00.000Z");
const DAY = 86_400_000;
const SEED = 20261105;
const config = loadConfig({ AI_ENABLED: "false" });
const probabilities = {
  learning: [0.68, 0.50, 0.43, 0.28],
  ready: [0.94, 0.86, 0.76, 0.61],
  active: [0.99, 0.97, 0.94, 0.88],
};
const hintProbabilities = { learning: 0.12, ready: 0.06, active: 0.02 };

type Persona = { id: string; level: CefrLevel; interests: StarterTag[]; saved: string[] };
const personas: Persona[] = [
  { id: "engineer", level: "B2", interests: ["technology", "work"],
    saved: ["set up", "up to date", "keep track of", "get the hang of", "carry out", "point out", "deployment pipeline", "backward compatible"] },
  { id: "marketing", level: "B2", interests: ["communication", "money", "work"],
    saved: ["bring up", "deal with", "take over", "stand for", "put on hold", "on the same page", "brand awareness", "conversion rate"] },
  { id: "researcher", level: "C1", interests: ["study", "communication"],
    saved: ["take into account", "in general", "carry out", "point out", "take advantage of", "in the long run", "causal inference", "replication study"] },
  { id: "beginner", level: "B1", interests: ["daily", "travel", "people"],
    saved: ["on time", "right now", "at home", "in advance", "get along with", "get rid of", "boarding pass", "grocery list"] },
];
type WordRow = {
  expression_id: string; text: string; normalized: string; source: string; status: "learning" | "ready" | "active" | "hidden";
  band: string; rung: number; answers: number; productive_answers: number; correct_answers: number;
  consecutive_errors: number; real_use_count: number; next_at: string | null; introduced_on: string | null;
  word_check_answer: string | null;
};
type AnswerRow = {
  scenario: string; persona: string; session: number; ordinal: number; time: string; word: string; source: string;
  band: string; level: string | null; relevant: boolean; group: string; slot: string; statusBefore: string;
  answersBefore: number; rungBefore: number; exerciseRung: number; nextAtBefore: string | null;
  early: boolean; pCorrect: number; draw: number; hint: boolean; correct: boolean; productive: boolean;
  statusAfter: string; rungAfter: number; productiveAfter: number; nextAtAfter: string | null; why: string;
};
type Session = { session: number; time: string; total: number; correct: number; groups: Record<string, number>;
  slots: Record<string, number>; early: number; overlapPrevious: number; words: string[]; after: Record<string, number> };
type Run = { scenario: string; persona: Persona; seed: number; onboarding: unknown; initial: WordRow[];
  sessions: Session[]; answers: AnswerRow[]; words: (WordRow & { shows: number; firstSession: number | null;
    firstActiveSession: number | null; firstActiveAnswers: number | null; eligible: boolean; exclusion: string | null })[];
  summary: Record<string, unknown> };

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state += 0x6D2B79F5;
    let value = state;
    value = Math.imul(value ^ value >>> 15, value | 1);
    value ^= value + Math.imul(value ^ value >>> 7, value | 61);
    return ((value ^ value >>> 14) >>> 0) / 4294967296;
  };
}
function rows(db: DatabaseSync): WordRow[] {
  return db.prepare("SELECT * FROM word_progress ORDER BY expression_id").all() as unknown as WordRow[];
}
function count(values: string[]) {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}
function newLearner(db: DatabaseSync, persona: Persona): Learner {
  const id = newId();
  db.prepare("INSERT INTO learners (id, display_name, quota_profile, created_at) VALUES (?, ?, 'pilot', ?)")
    .run(id, persona.id, START.toISOString());
  return { id, displayName: persona.id, quotaProfile: "pilot" };
}
function addSaved(db: DatabaseSync, learnerId: string, text: string, familiar: boolean) {
  const runId = newId(), suggestionId = newId(), expressionId = newId();
  const meaning = starterEntry(text)?.definition ?? "a useful idea from personal reading";
  db.prepare(`INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
    VALUES (?, ?, ?, 'synthetic', 10, 'mock', 'mock', 'ok', ?)`)
    .run(runId, learnerId, newId(), START.toISOString());
  db.prepare(`INSERT INTO suggestions (id, check_run_id, learner_id, "start", "end", original, replacement,
    category, reason, meaning_change, meaning, status) VALUES (?, ?, ?, 0, 1, 'x', ?, 'expression', 'fixture', 0, ?, 'accepted')`)
    .run(suggestionId, runId, learnerId, text, meaning);
  db.prepare(`INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(expressionId, learnerId, suggestionId, text, meaning, familiar ? "known_unused" : "new", START.toISOString());
}
function initialAnswer(entry: StarterEntry, persona: Persona, random: () => number): WordCheckAnswer {
  const distance = levelRank(entry.level) - levelRank(persona.level);
  const relevant = entry.tags.some(tag => persona.interests.includes(tag));
  const weights = distance < 0 ? [0.65, 0.28, 0.06] : distance === 0 ? [0.20, 0.55, 0.15] : [0.02, 0.18, 0.35];
  const draw = random();
  // Interests shape synthetic prior knowledge only; the production engine
  // receives the resulting Word check answers, never these interest tags.
  const use = weights[0] + (relevant ? 0.05 : 0);
  if (draw < use) return "use";
  if (draw < weights[0] + weights[1]) return "know_unused";
  if (draw < weights[0] + weights[1] + weights[2]) return "not_sure";
  return "new";
}
function setup(db: DatabaseSync, persona: Persona, seed = SEED) {
  const learner = newLearner(db, persona);
  recordChosenLevel(learner.id, persona.level, { db });
  const round = pickWordCheckEntries(learner.id, { db, now: START });
  const random = rng(seed ^ 0xABCDEF);
  const answers = round.entries.map(entry => ({ id: entry.id, text: entry.text,
    answer: initialAnswer(starterEntry(entry.text)!, persona, random) }));
  const result = recordWordCheckAnswers(learner.id, answers, { db, now: START });
  for (const [index, text] of persona.saved.entries()) addSaved(db, learner.id, text, index < 6);
  // Use the same production materialisation path without consuming new places.
  if (persona.saved.length) pickSessionWords(learner.id, 1, { db, now: new Date(START.getTime() - DAY) });
  // A selection above is not an answered session. With a Ready saved word the
  // first seat is activation and no brand-new place is consumed.
  expect(rows(db).some(row => row.introduced_on === "2026-11-04")).toBe(false);
  return { learner, onboarding: { chosenLevel: persona.level, result, answers,
    savedFixtures: persona.saved.map((word, index) => ({ word, familiarity: index < 6 ? "known_unused" : "new" })) } };
}

function longestConsecutiveSessionStreak(sessions: Session[], words: readonly { text: string }[]) {
  let longest = 0;
  for (const word of words) {
    let streak = 0, previous = -2;
    for (const session of sessions.filter(item => item.words.includes(word.text))) {
      streak = session.session === previous + 1 ? streak + 1 : 1;
      longest = Math.max(longest, streak);
      previous = session.session;
    }
  }
  return longest;
}

async function run(persona: Persona, scenario = "baseline", mode: "quality" | "fail" | "success" = "quality",
  sameDay = false, seed = SEED, profileOverride?: Pick<Persona, "level" | "interests">): Promise<Run> {
  harness.id = 0;
  const db = openDatabase(":memory:");
  try {
    const { learner, onboarding } = setup(db, persona, seed);
    if (profileOverride) recordChosenLevel(learner.id, profileOverride.level, { db });
    const runOnboarding = { ...onboarding, chosenLevel: profileOverride?.level ?? persona.level,
      measuredLevel: learnerLevel(learner.id, db) };
    const initial = rows(db);
    const answers: AnswerRow[] = [], sessions: Session[] = [];
    const firstActive = new Map<string, { session: number; answers: number }>();
    const random = rng(seed);
    let previous = new Set<string>();
    for (let session = 1; session <= 30; session++) {
      // Baseline starts the day after Word check. Same-day stress begins one
      // day later too, then adds ten minutes between sessions.
      const now = new Date(START.getTime() + (sameDay ? DAY + (session - 1) * 600_000 : session * DAY));
      const prepared = preparePracticeSession(learner, { requestId: newId(), size: 8 }, { db, now, config });
      await continuePracticePreparation(learner.id, prepared.sessionId, { provider: "meta" }, { db, now, config });
      // Preparation may replenish the pool; snapshot after selection so new
      // session items have their actual starting state in the answer log.
      const before = new Map(rows(db).map(word => [word.expression_id, word]));
      const selected = db.prepare("SELECT * FROM practice_session_items WHERE session_id = ? ORDER BY ordinal")
        .all(prepared.sessionId) as { id: string; expression_id: string; word_text: string; slot: string; why: string; exercise_json: string }[];
      const groupList: string[] = [], slotList: string[] = [];
      let correctCount = 0, early = 0;
      for (const item of selected) {
        const word = before.get(item.expression_id)!;
        const exercise = nextPracticeExercise(learner.id, prepared.sessionId, { db, now });
        expect(exercise.status).toBe("ready");
        expect(exercise.exercise?.exerciseId).toBe(item.id);
        const rung = exercise.exercise!.rung;
        const status = word.status as keyof typeof probabilities;
        const pCorrect = mode === "success" ? 1 : mode === "fail" ? 0 : probabilities[status][rung - 1];
        const draw = random(), hintDraw = random();
        const correct = draw < pCorrect;
        const hint = mode === "quality" && hintDraw < hintProbabilities[status];
        if (hint) getPracticeHint(learner.id, prepared.sessionId, item.id, { db, now });
        const generated = JSON.parse(item.exercise_json) as { answer: string; options: string[] | null };
        const answer = correct ? generated.answer : rung < 4 ? generated.options![1] : "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
        const result = submitPracticeAnswer(learner.id, prepared.sessionId,
          { exerciseId: item.id, answer, usedHint: hint }, { db, now });
        expect(result.answer.correct).toBe(correct);
        const after = rows(db).find(row => row.expression_id === word.expression_id)!;
        const event = db.prepare("SELECT productive FROM word_practice_events WHERE id = ?").get(item.id) as { productive: number };
        const brandNew = word.status === "learning" && word.answers === 0 && word.productive_answers === 0 &&
          word.real_use_count === 0 && word.word_check_answer !== "know_unused";
        const group = brandNew ? "new" : word.status === "ready" ? "edge" : "review";
        const isEarly = word.next_at !== null && word.next_at > now.toISOString();
        expect(isEarly).toBe(false);
        if (isEarly) early++;
        groupList.push(group); slotList.push(item.slot); correctCount += Number(correct);
        if (after.status === "active" && !firstActive.has(word.expression_id)) {
          firstActive.set(word.expression_id, { session, answers: after.answers });
        }
        const curated = starterEntry(word.text);
        answers.push({ scenario, persona: persona.id, session, ordinal: answers.filter(row => row.session === session).length + 1,
          time: now.toISOString(), word: word.text, source: word.source, band: word.band, level: curated?.level ?? null,
          relevant: curated ? curated.tags.some(tag => persona.interests.includes(tag)) : persona.saved.includes(word.text),
          group, slot: item.slot, statusBefore: word.status, answersBefore: word.answers,
          rungBefore: word.rung, exerciseRung: rung, nextAtBefore: word.next_at, early: isEarly,
          pCorrect, draw, hint, correct, productive: Boolean(event.productive), statusAfter: after.status,
          rungAfter: after.rung, productiveAfter: after.productive_answers, nextAtAfter: after.next_at, why: item.why });
      }
      const finish = finishPracticeSession(learner.id, prepared.sessionId, { db, now });
      expect(finish.answered).toBe(selected.length);
      const chosen = new Set(selected.map(item => item.word_text));
      sessions.push({ session, time: now.toISOString(), total: selected.length, correct: correctCount,
        groups: count(groupList), slots: count(slotList), early, overlapPrevious: [...chosen].filter(word => previous.has(word)).length,
        words: [...chosen], after: count(rows(db).map(word => word.status)) });
      previous = chosen;
    }
    const eligible = rows(db).map(word => {
      const shows = answers.filter(row => row.word === word.text);
      const active = firstActive.get(word.expression_id);
      return { ...word, shows: shows.length, firstSession: shows[0]?.session ?? null,
        firstActiveSession: active?.session ?? null, firstActiveAnswers: active?.answers ?? null,
        eligible: true, exclusion: null };
    });
    const texts = new Set(eligible.map(word => word.text));
    const selectedTexts = new Set(answers.map(answer => answer.word));
    const unselectedInitialCohort = initial.filter(word => !selectedTexts.has(word.text)).map(word => word.text);
    const initialTexts = new Set(initial.map(word => word.text));
    const finalActive = eligible.filter(word => word.status === "active").length;
    const initialActive = eligible.filter(word => initialTexts.has(word.text) && word.status === "active").length;
    const longestConsecutiveSessions = longestConsecutiveSessionStreak(sessions, eligible);
    expect(answers.every(answer => !answer.early)).toBe(true);
    expect(longestConsecutiveSessions).toBeLessThanOrEqual(3);
    expect(finalActive).toBe(0);
    const excluded = starterSet().entries.filter(entry => !texts.has(entry.text)).map(entry => ({
      expression_id: "", text: entry.text, normalized: entry.text, source: "catalog_only", status: "learning" as const,
      band: entry.band, rung: 0, answers: 0, productive_answers: 0, correct_answers: 0, consecutive_errors: 0,
      real_use_count: 0, next_at: null, introduced_on: null, word_check_answer: null, shows: 0,
      firstSession: null, firstActiveSession: null, firstActiveAnswers: null, eligible: false,
      exclusion: onboarding.answers.some(item => item.text === entry.text && item.answer === "use") ? "already_used" : "outside_personal_pool",
    }));
    expect(db.prepare("SELECT COUNT(*) AS n FROM usage_reservations").get()?.n).toBe(0);
    const top = [...eligible].sort((a, b) => b.shows - a.shows || a.text.localeCompare(b.text)).slice(0, 8);
    const savedRows = eligible.filter(word => persona.saved.includes(word.text));
    const savedFirstSessions = savedRows.flatMap(word => word.firstSession === null ? [] : [word.firstSession]);
    return { scenario, persona, seed, onboarding: runOnboarding, initial, sessions, answers, words: [...eligible, ...excluded], summary: {
      eligible: eligible.length, initialEligible: initial.length, finalEligible: eligible.length,
      activeDenominators: { finalEligible: { active: finalActive, eligible: eligible.length },
        initialCohort: { active: initialActive, eligible: initial.length } },
      unselectedInitialCohort, catalogOnly: excluded.filter(word => word.exclusion === "outside_personal_pool").length,
      excludedAlreadyUsed: excluded.filter(word => word.exclusion === "already_used").length,
      total: answers.length, correct: answers.filter(row => row.correct).length, groups: count(answers.map(row => row.group)),
      slots: count(answers.map(row => row.slot)), initialStatuses: count(initial.map(word => word.status)),
      finalStatuses: count(eligible.map(word => word.status)), distinct: eligible.filter(word => word.shows > 0).length,
      neverSelected: eligible.filter(word => word.shows === 0).map(word => word.text),
      early: answers.filter(row => row.early).length, emptySessions: sessions.filter(row => row.total === 0).length,
      longestConsecutiveSessions,
      savedFirstSession: { fixtures: savedRows.length, selected: savedFirstSessions.length,
        maxSession: savedFirstSessions.length ? Math.max(...savedFirstSessions) : null },
      firstActive: eligible.filter(word => word.firstActiveSession !== null).map(word => ({ word: word.text,
        session: word.firstActiveSession, firstSession: word.firstSession, answers: word.firstActiveAnswers })),
      transitions: count(answers.filter(row => row.statusBefore !== row.statusAfter).map(row => `${row.statusBefore}->${row.statusAfter}`)),
      rungs: count(answers.map(row => String(row.exerciseRung))), relevantSelections: answers.filter(row => row.relevant).length,
      top: top.map(word => ({ word: word.text, shows: word.shows, final: word.status })),
    } };
  } finally { db.close(); }
}

function scoreFixture(overrides: Partial<StoredWord> = {}): StoredWord {
  return { expressionId: "a", learnerId: "l", text: "fixture", normalized: "fixture", source: "starter", status: "ready",
    band: "common", rung: 2, productiveAnswers: 0, realUseCount: 0, realUseDocuments: 0, realUseDays: 0,
    realUseLastAt: null, wordCheckAnswer: null, consecutiveErrors: 0, answers: 0, correctAnswers: 0,
    deepKnown: 0, bland: 0, lastPracticedAt: null, nextAt: null, introducedOn: null, createdAt: START.toISOString(), ...overrides };
}
function probes() {
  harness.id = 0;
  const db = openDatabase(":memory:");
  try {
    const learner = newLearner(db, personas[0]);
    recordChosenLevel(learner.id, "B2", { db });
    const round = pickWordCheckEntries(learner.id, { db, now: START });
    recordWordCheckAnswers(learner.id, round.entries.map(entry => ({ id: entry.id, answer: "new" })), { db, now: START });
    const newAnswers = rows(db).filter(word => word.word_check_answer === "new");
    expect(newAnswers).toHaveLength(round.entries.length);
    expect(newAnswers.every(word => word.introduced_on === null)).toBe(true);
    const onDayZero = pickSessionWords(learner.id, 8, { db, now: START });
    const tomorrow = pickSessionWords(learner.id, 8, { db, now: new Date(START.getTime() + DAY) });
    expect(onDayZero.length).toBe(3);
    expect(tomorrow.length).toBe(3);
    const ctx = { now: START, brandNewToday: 0, reviewBacklog: 0, accuracy: null };
    const scores = { starter: priorityScore(scoreFixture(), ctx), saved: priorityScore(scoreFixture({ source: "saved" }), ctx),
      wordCheck: priorityScore(scoreFixture({ source: "word_check" }), ctx) };
    const equalWords = [scoreFixture({ expressionId: "a", text: "unrelated" }), scoreFixture({ expressionId: "b", text: "personal" })];
    const sourceControl = {
      equalSources: pickWords({ words: equalWords, brandNewToday: 0, accuracy: null, now: START, size: 1 }).map(word => word.text),
      personalSaved: pickWords({ words: [equalWords[0], { ...equalWords[1], source: "saved" }], brandNewToday: 0, accuracy: null, now: START, size: 1 }).map(word => word.text),
    };
    expect(sourceControl.equalSources).toEqual(["unrelated"]);
    expect(sourceControl.personalSaved).toEqual(["personal"]);
    const identityControl = {
      original: sourceControl.equalSources,
      swappedIds: pickWords({ words: [{ ...equalWords[0], expressionId: "b" }, { ...equalWords[1], expressionId: "a" }],
        brandNewToday: 0, accuracy: null, now: START, size: 1 }).map(word => word.text),
    };
    expect(identityControl.swappedIds).toEqual(["personal"]);
    addSaved(db, learner.id, "set up", true);
    addSaved(db, learner.id, "deployment pipeline", true);
    pickSessionWords(learner.id, 8, { db, now: new Date(START.getTime() + DAY) });
    const savedSources = rows(db).filter(word => ["set up", "deployment pipeline"].includes(word.text))
      .map(word => {
        const saved = db.prepare("SELECT familiarity FROM expressions WHERE learner_id = ? AND text = ?")
          .get(learner.id, word.text) as { familiarity: string } | undefined;
        return { word: word.text, savedFixture: Boolean(saved), familiarity: saved?.familiarity ?? null,
          source: word.source, band: word.band, curatedBand: starterEntry(word.text)?.band ?? null };
      });
    expect(savedSources.every(word => word.savedFixture)).toBe(true);
    expect(savedSources.find(word => word.word === "set up")).toMatchObject({
      savedFixture: true, familiarity: "known_unused", band: starterEntry("set up")!.band,
      curatedBand: starterEntry("set up")!.band,
    });

    const target = rows(db).find(word => word.text === "deployment pipeline")!;
    const assistedText = "We need a deployment pipeline.";
    const assistedStart = assistedText.indexOf(target.text);
    const assistedWriting = recordWriting(learner, { documentId: newId(), text: assistedText,
      assistedRanges: [{ start: assistedStart, end: assistedStart + target.text.length }] }, { db, now: START });
    expect(assistedWriting.expressionIds).toEqual([]);
    const bareRealUse = recordRealUse(learner.id, target.expression_id, { db, now: START });
    const afterBare = rows(db).find(word => word.expression_id === target.expression_id)!;
    expect(bareRealUse.active).toBe(false);
    expect(afterBare).toMatchObject({ status: "ready", real_use_count: 0, real_use_documents: 0, real_use_days: 0 });

    const writeDocument = (day: number, document: string) => recordWriting(learner,
      { documentId: newId(), text: document, assistedRanges: [] },
      { db, now: new Date(START.getTime() + day * DAY) });
    expect(writeDocument(0, "We need a deployment pipeline today.").expressionIds.length).toBeGreaterThan(0);
    const firstRealUse = recordRealUse(learner.id, target.expression_id, { db, now: START });
    expect(writeDocument(0, "Our deployment pipeline is ready.").expressionIds.length).toBeGreaterThan(0);
    const secondRealUseSameDay = recordRealUse(learner.id, target.expression_id,
      { db, now: new Date(START.getTime() + 60 * 60_000) });
    const afterSecondRealUse = rows(db).find(word => word.expression_id === target.expression_id)!;
    expect(secondRealUseSameDay.active).toBe(false);
    expect(afterSecondRealUse).toMatchObject({ status: "ready", real_use_count: 1, real_use_documents: 2, real_use_days: 1 });
    expect(writeDocument(3, "The deployment pipeline passed review.").expressionIds.length).toBeGreaterThan(0);
    const thirdRealUseAfterThreeDays = recordRealUse(learner.id, target.expression_id,
      { db, now: new Date(START.getTime() + 3 * DAY) });
    const afterThirdRealUse = rows(db).find(word => word.expression_id === target.expression_id)!;
    expect(thirdRealUseAfterThreeDays.active).toBe(true);
    expect(afterThirdRealUse).toMatchObject({ status: "active", real_use_count: 2, real_use_documents: 3, real_use_days: 2 });

    const targetNew = rows(db).find(word => word.text === "set up")!;
    const hinted = recordPracticeResult({ learnerId: learner.id, expressionId: targetNew.expression_id,
      rung: 4, correct: true, productive: true, usedHint: true }, { db, now: START });
    const afterHint = rows(db).find(word => word.expression_id === targetNew.expression_id)!;
    expect(afterHint.productive_answers).toBe(0);
    return { allNewWordCheck: { words: round.entries.length, sameDaySelection: onDayZero.length,
      nextDaySelection: tomorrow.length }, scores, sourceControl, identityControl, savedSources,
      realUse: { assistedWriting, bareRealUse, firstRealUse, secondRealUseSameDay, afterSecondStatus: afterSecondRealUse.status,
        thirdRealUseAfterThreeDays, afterThirdStatus: afterThirdRealUse.status },
      hinted: { result: hinted, productiveAnswers: afterHint.productive_answers } };
  } finally { db.close(); }
}
function csv(records: object[]) {
  if (!records.length) return "";
  const keys = Object.keys(records[0]);
  const cell = (value: unknown) => JSON.stringify(value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value));
  return [keys.map(cell).join(","), ...records.map(record => keys.map(key => cell((record as Record<string, unknown>)[key])).join(","))].join("\n") + "\n";
}
function tables(runs: Run[]) {
  const lines = ["# Word priority simulation", "", "Synthetic inputs; real session selection and progress. No provider calls.", "",
    "| Scenario | Persona | Pool initial / final | Answers | New / edge / review | Active / final eligible (initial cohort) | Early selections | Unselected initial / never selected final |", "|---|---|---:|---:|---|---:|---:|---:|"];
  for (const run of runs) {
    const groups = count(run.answers.map(row => row.group));
    const active = run.summary.activeDenominators as { finalEligible: { active: number; eligible: number }; initialCohort: { active: number; eligible: number } };
    lines.push(`| ${run.scenario} | ${run.persona.id} | ${active.initialCohort.eligible} / ${active.finalEligible.eligible} | ${run.answers.length} | ${groups.new ?? 0} / ${groups.edge ?? 0} / ${groups.review ?? 0} | ${active.finalEligible.active}/${active.finalEligible.eligible} (${active.initialCohort.active}/${active.initialCohort.eligible}) | ${run.summary.early} | ${(run.summary.unselectedInitialCohort as string[]).length} / ${(run.summary.neverSelected as string[]).length} |`);
  }
  for (const run of runs.filter(run => run.scenario === "baseline")) {
    lines.push("", `## ${run.persona.id}: all 30 sessions`, "", "| Session | First three words | New / edge / review | Total | Correct | Early |", "|---:|---|---|---:|---:|---:|");
    for (const session of run.sessions) lines.push(`| ${session.session} | ${session.words.slice(0, 3).join("; ")} | ${session.groups.new ?? 0} / ${session.groups.edge ?? 0} / ${session.groups.review ?? 0} | ${session.total} | ${session.correct} | ${session.early} |`);
  }
  return lines.join("\n") + "\n";
}

function measurements(runs: Run[], diagnostics: object, metadataControl: object) {
  const lines = ["# Measurements", "", "Synthetic answers; these are code outcomes, not human learning rates.", "",
    `Runs: ${runs.length}; sessions: ${runs.length * 30}; selected answers: ${runs.reduce((n, run) => n + run.answers.length, 0)}.`,
    "", "## Diagnostic controls", "", `Probes: ${JSON.stringify(diagnostics)}`, `Profile control: ${JSON.stringify(metadataControl)}`,
    "", "## Baseline details", ""];
  const stats = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    if (!sorted.length) return null;
    const mid = Math.floor(sorted.length / 2);
    return { min: sorted[0], median: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2, max: sorted[sorted.length - 1] };
  };
  for (const run of runs.filter(run => run.scenario === "baseline")) {
    const active = run.summary.firstActive as { word: string; session: number; firstSession: number; answers: number }[];
    const savedWords = run.words.filter(word => word.eligible && run.persona.saved.includes(word.text));
    const savedSessions = savedWords.flatMap(word => word.firstSession === null ? [] : [word.firstSession]);
    const savedFirstSessionMax = savedSessions.length ? Math.max(...savedSessions) : null;
    const denominators = run.summary.activeDenominators as { finalEligible: { active: number; eligible: number }; initialCohort: { active: number; eligible: number } };
    lines.push(`### ${run.persona.id}`, "",
      `Summary: ${JSON.stringify(run.summary)}`,
      `Active counts: ${denominators.finalEligible.active}/${denominators.finalEligible.eligible} final eligible; ${denominators.initialCohort.active}/${denominators.initialCohort.eligible} original cohort.`,
      `Activation elapsed sessions since first selected (only words reaching Active): ${JSON.stringify(stats(active.map(word => word.session - word.firstSession)))}`,
      `Answers through first Active (only words reaching Active): ${JSON.stringify(stats(active.map(word => word.answers)))}`,
      `Longest consecutive-session streak: ${run.summary.longestConsecutiveSessions}.`,
      `Saved first-session maximum: ${savedFirstSessionMax} of ${savedWords.length} saved fixtures; ${savedWords.filter(word => word.firstSession === null).length} never selected.`,
      `Saved words: ${JSON.stringify(savedWords.map(word => ({ word: word.text, shows: word.shows, firstSession: word.firstSession, source: word.source, band: word.band, status: word.status })))}`,
      `Bands selected: ${JSON.stringify(count(run.answers.map(row => row.band)))}`, "");
  }
  lines.push("## All controls", "");
  for (const run of runs.filter(run => run.scenario !== "baseline")) {
    lines.push(`${run.scenario}/${run.persona.id}: ${JSON.stringify({ ...run.summary,
      neverSelected: (run.summary.neverSelected as string[]).length,
      newBands: count(run.answers.filter(row => row.group === "new").map(row => row.band)),
      unselectedBands: count(run.words.filter(word => word.eligible && word.shows === 0).map(word => word.band)),
    })}`);
  }
  return lines.join("\n") + "\n";
}

it("runs seeded 30-session personas through real selection and persisted progress", async () => {
  vi.stubGlobal("fetch", () => { harness.networkAttempts++; throw new Error("Network forbidden in simulation"); });
  harness.exerciseOutputs = 0;
  const runs: Run[] = [];
  for (const persona of personas) {
    const baseline = await run(persona);
    const savedWords = baseline.words.filter(word => word.eligible && persona.saved.includes(word.text));
    expect(persona.saved).toHaveLength(8);
    expect(savedWords).toHaveLength(8);
    expect(savedWords.every(word => word.firstSession !== null && word.firstSession <= 7)).toBe(true);
    runs.push(baseline);
    runs.push(await run(persona, "always_fail", "fail"));
    runs.push(await run(persona, "always_succeed", "success"));
  }
  runs.push(await run(personas[0], "same_day_success", "success", true));
  // This run observes the bounded replenishment that the normal picker performs.
  runs.push(await run({ ...personas[0], saved: [] }, "replenishment_diagnostic"));
  runs.push(await run(personas[0], "seed_sensitivity_20261106", "quality", false, SEED + 1));
  runs.push(await run(personas[0], "seed_sensitivity_20261107", "quality", false, SEED + 2));
  const replay = await run(personas[0]);
  expect(replay).toEqual(runs[0]);
  // Hold Word check, saved words and RNG fixed; change the stored learner level.
  // Interests have no production storage/input and remain experiment metadata.
  const override = { level: "C1" as const, interests: ["travel", "emotion"] as StarterTag[] };
  const changedProfile = await run(personas[0], "profile_only_control", "quality", false, SEED, override);
  const baselineMeasured = (runs[0].onboarding as { measuredLevel: CefrLevel }).measuredLevel;
  const changedMeasured = (changedProfile.onboarding as { measuredLevel: CefrLevel }).measuredLevel;
  const metadataControl = { selfReportedLevelBefore: personas[0].level, selfReportedLevelAfter: override.level,
    measuredLevelBefore: baselineMeasured, measuredLevelAfter: changedMeasured,
    measuredLevelStable: baselineMeasured === changedMeasured, inputInterests: override.interests,
    identicalSessionWords: changedProfile.sessions.every((s, i) =>
    JSON.stringify(s.words) === JSON.stringify(runs[0].sessions[i].words)),
    mechanism: "No interests parameter or learner interest field exists in the selection path; all stored word inputs held fixed." };
  expect(metadataControl.measuredLevelStable).toBe(true);
  expect(metadataControl.identicalSessionWords).toBe(true);
  runs.push(changedProfile);
  const diagnostics = probes();
  expect(harness.networkAttempts).toBe(0);
  const result = { seed: SEED, start: START.toISOString(), sessionsPerRun: 30, personaCount: personas.length,
    probabilities, hintProbabilities, startingKnowledge: { belowLevel: [0.65, 0.28, 0.06, 0.01],
      atLevel: [0.20, 0.55, 0.15, 0.10], aboveLevel: [0.02, 0.18, 0.35, 0.45],
      interestTransferEdgeToUse: 0.05, answerOrder: ["use", "know_unused", "not_sure", "new"] },
    catalogStats: starterSet().stats, metadataControl, diagnostics, networkAttempts: harness.networkAttempts,
    mockedExerciseOutputs: harness.exerciseOutputs, providerReservations: 0, runs };
  mkdirSync(OUT, { recursive: true });
  writeFileSync(`${OUT}/simulation.json`, JSON.stringify(result, null, 2) + "\n");
  writeFileSync(`${OUT}/answers.csv`, csv(runs.flatMap(run => run.answers)));
  writeFileSync(`${OUT}/sessions.csv`, csv(runs.flatMap(run => run.sessions.map(session => ({ scenario: run.scenario, persona: run.persona.id, ...session })))));
  writeFileSync(`${OUT}/words.csv`, csv(runs.flatMap(run => run.words.map(word => ({ scenario: run.scenario, persona: run.persona.id, ...word })))));
  writeFileSync(`${OUT}/TABLES.md`, tables(runs));
  writeFileSync(`${OUT}/MEASUREMENTS.md`, measurements(runs, diagnostics, metadataControl));
  const digest = createHash("sha256").update(JSON.stringify(result)).digest("hex");
  writeFileSync(`${OUT}/reproducibility.json`, JSON.stringify({ seed: SEED, baselineReplayEqual: true,
    canonicalResultSha256: digest, networkAttempts: harness.networkAttempts, providerReservations: 0 }, null, 2) + "\n");
  console.log(JSON.stringify({ runs: runs.length, sessions: runs.reduce((n, run) => n + run.sessions.length, 0),
    answers: runs.reduce((n, run) => n + run.answers.length, 0), baselineReplayEqual: true, digest, networkAttempts: 0 }));
}, 60_000);
