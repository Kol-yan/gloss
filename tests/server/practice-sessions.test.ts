import { beforeEach, describe, expect, it, vi } from "vitest";
import { PracticeSessionReadiness, WordsResponse } from "@/shared/contracts";

const harness = vi.hoisted(() => ({
  afterTasks: [] as Array<() => Promise<void>>,
  failGeneration: false,
  failPoolCall: null as number | null,
  failPlanCall: null as number | null,
  planCalls: 0,
  situationQualityChecks: [] as boolean[],
  generationError: null as Error | null,
  fallbackRung: null as 1 | 2 | 3 | 4 | null,
  qualityChecks: [] as boolean[],
  hintQualityChecks: [] as boolean[],
  definitionQualityChecks: [] as boolean[],
  qualityInputs: [] as Array<{
    taskType: string; sentence: string; prompt: string; options: string[] | null; acceptedAnswers: string[] | null;
    answer: string; example: string; situation: string; candidateDefinition: string; hintSteps: string[];
  }>,
  acceptedAnswerOverride: null as string[] | null,
  fillAnswerOverride: null as string[] | null,
  fillFrameOverride: null as string | null,
  contextOverride: null as string | null,
  definitionOverride: null as string | null,
  omitAcceptedAnswers: false,
  poolCalls: 0,
  blockPoolCall: null as number | null,
  waitForGeneration: null as Promise<void> | null,
  generationStarted: null as (() => void) | null,
}));

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (callback: () => unknown) => {
    harness.afterTasks.push(async () => { await callback(); });
  },
}));
vi.mock("@/server/practice/exercise-pool", async () => {
  const actual = await vi.importActual<typeof import("@/server/practice/exercise-pool")>("@/server/practice/exercise-pool");
  const { getDb } = await import("@/server/db");
  const { starterEntry } = await import("@/server/learning/starter");
  return {
    ...actual,
    takePoolExercise: async (learnerId: string, expressionId: string, rung: 1 | 2 | 3 | 4) => {
      harness.poolCalls += 1;
      if (harness.generationStarted && (harness.blockPoolCall === null || harness.blockPoolCall === harness.poolCalls)) {
        const started = harness.generationStarted;
        harness.generationStarted = null;
        started();
      }
      if (harness.waitForGeneration && (harness.blockPoolCall === null || harness.blockPoolCall === harness.poolCalls)) {
        await harness.waitForGeneration;
      }
      if (harness.generationError) throw harness.generationError;
      if (harness.failGeneration || harness.failPoolCall === harness.poolCalls) throw new Error("RAW_MODEL_FAILURE_DETAIL");
      const db = getDb();
      const saved = db.prepare("SELECT text, meaning FROM expressions WHERE id = ? AND learner_id = ?")
        .get(expressionId, learnerId) as { text: string; meaning: string } | undefined;
      const word = saved ?? (() => {
        const stored = db.prepare("SELECT text FROM word_progress WHERE expression_id = ? AND learner_id = ?")
          .get(expressionId, learnerId) as { text: string } | undefined;
        const curated = stored ? starterEntry(stored.text) : undefined;
        return curated ? { text: curated.text, meaning: curated.definition } : undefined;
      })();
      if (!word) throw new Error("Practice word is unavailable");
      const curated = starterEntry(word.text);
      db.prepare(`INSERT OR IGNORE INTO practice_word_data
        (learner_id, expression_id, origin, morphology, part_of_speech, collocations_json,
         confusables_json, translation, source, updated_at)
        VALUES (?, ?, 'A safe historical note.', 'A prefix and a separate base form.', 'verb', ?, ?, NULL, 'mock', ?)`)
        .run(learnerId, expressionId, JSON.stringify(["work through a clear plan"]), JSON.stringify(["calculate"]), new Date().toISOString());
      rung = harness.fallbackRung ?? rung;
      const options = rung === 1
        ? [word.meaning, "a different idea", "another meaning", "a final meaning"]
        : [word.text, "another word", "a third word", "a fourth word"];
      const example = curated?.example ?? `They can use ${word.text} naturally today.`;
      const targetPosition = example.toLocaleLowerCase().indexOf(word.text.toLocaleLowerCase());
      const derivedFrame = targetPosition < 0 ? "They can ___ after the morning meeting today." :
        `${example.slice(0, targetPosition)}___${example.slice(targetPosition + word.text.length)}`;
      return {
        id: crypto.randomUUID(), expressionId, rung,
        sentence: rung === 4 ? harness.fillFrameOverride ?? derivedFrame : rung === 2 ? harness.definitionOverride ?? word.meaning
          : rung === 3 ? "We can ___ at the weekly meeting today."
            : `We can use ${word.text} in a sentence today.`,
        context: rung === 4 ? harness.contextOverride ?? (word.meaning || "A short everyday situation calls for this expression.") : "",
        prompt: rung === 4 || rung === 2 ? word.meaning : "Choose the best answer.",
        options: rung === 4 ? null : options,
        acceptedAnswers: rung === 4 ? (harness.omitAcceptedAnswers ? null : harness.acceptedAnswerOverride ?? [word.text]) : null,
        fillAnswers: rung === 4 ? harness.fillAnswerOverride ?? [word.text] : null,
        answer: rung === 1 ? word.meaning : word.text,
        hint: "A safe hint.", example,
      };
    },
  };
});
vi.mock("@/server/practice/pedagogy", async () => {
  const actual = await vi.importActual<typeof import("@/server/practice/pedagogy")>("@/server/practice/pedagogy");
  return {
    ...actual,
    choosePracticeTask: (...args: Parameters<typeof actual.choosePracticeTask>) => {
      harness.planCalls += 1;
      if (harness.failPlanCall === harness.planCalls) throw new TypeError("RAW_PLANNING_DETAIL about a private word");
      return actual.choosePracticeTask(...args);
    },
  };
});
import { POST as prepareRoute } from "@/app/api/practice/sessions/route";
import { POST as captureRoute } from "@/app/api/expressions/capture/route";
import { GET as readinessRoute } from "@/app/api/practice/sessions/[sessionId]/route";
import { GET as nextRoute } from "@/app/api/practice/sessions/[sessionId]/next/route";
import { POST as answerRoute } from "@/app/api/practice/sessions/[sessionId]/answers/route";
import { POST as finishRoute } from "@/app/api/practice/sessions/[sessionId]/finish/route";
import { POST as hintRoute } from "@/app/api/practice/sessions/[sessionId]/hint/route";
import { POST as familiarityRoute } from "@/app/api/practice/sessions/[sessionId]/familiarity/route";
import { POST as reactionRoute } from "@/app/api/practice/sessions/[sessionId]/reactions/route";
import { POST as feedbackRoute } from "@/app/api/practice/sessions/[sessionId]/feedback/route";
import { POST as transcribeRoute } from "@/app/api/speech/transcribe/route";
import { GET as wordsRoute } from "@/app/api/words/route";
import { chatReply, fetchMock, login, installApp, db, makeWav, seedExpression } from "./helpers/app";
import { normalizeWord } from "@/server/learning/priority/intake";
import { pickSessionWords, recordUnscoredPracticeAttempt, setWordStatus } from "@/server/learning/priority/engine";
import { recordOwnUse, wordsOfTheDay } from "@/server/learning/today";
import { recordAppLearningEvents } from "@/server/learning/service";
import { getConfig } from "@/server/config";
import { containsPhrase } from "@/server/practice/text";
import { starterSet } from "@/server/learning/starter";
import { FIRST_SAVED_WAIT_DAYS } from "@/server/learning/priority/settings";
import { BudgetExhaustedError, QuotaExceededError, RateLimitedError } from "@/server/errors";
import { reserve } from "@/server/budget";
import { TODAY_FREE_CHECKS_USED_UP } from "@/shared/quota-messages";
import { ModelHttpError, ModelOutputError, ModelTimeoutError } from "@/server/models/errors";
import { newId } from "@/server/ids";
import {
  addSavedWordToOpenRound,
  softOpening,
  claimPracticeOutputEvaluation,
  continuePracticePreparation,
  findActivePracticeSession,
  finishPracticeSession,
  getPracticeHint,
  nextPracticeExercise,
  practiceSessionReadiness,
  preparePracticeSession,
  submitPracticeAnswer,
} from "@/server/practice/sessions";

installApp();

beforeEach(() => {
  fetchMock.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      messages?: Array<{ role?: string; content?: string }>;
    };
    const user = body.messages?.find((message) => message.role === "user")?.content ?? "";
    if (user.includes("<translation_request_json>")) {
      return chatReply({ translation: "encontrar una soluci\u00f3n a un problema" });
    }
    if (!user.includes("<exercise_json>")) return chatReply({});
    const payload = JSON.parse(user.match(/<exercise_json>([\s\S]*?)<\/exercise_json>/)?.[1] ?? "{}") as {
      target?: string; meaning?: string; taskType?: string; sentence?: string; prompt?: string; options?: string[] | null;
      acceptedAnswers?: string[] | null; example?: string;
      situation?: string; hints?: string[];
    };
    const options = Array.isArray(payload.options) ? payload.options
      : Array.isArray(payload.acceptedAnswers) ? payload.acceptedAnswers : [];
    const answer = options.find((option) => option.trim().toLowerCase() === String(payload.target ?? "").trim().toLowerCase() ||
      option.trim().toLowerCase() === String(payload.meaning ?? "").trim().toLowerCase()) ?? payload.acceptedAnswers?.[0] ?? "";
    harness.qualityInputs.push({
      taskType: String(payload.taskType ?? ""),
      sentence: String(payload.sentence ?? ""),
      prompt: String(payload.prompt ?? ""),
      options: Array.isArray(payload.options) ? payload.options : null,
      acceptedAnswers: Array.isArray(payload.acceptedAnswers) ? payload.acceptedAnswers : null,
      answer,
      example: String(payload.example ?? ""),
      candidateDefinition: payload.taskType === "definition_match" ? String(payload.sentence ?? "") : "",
      hintSteps: Array.isArray(payload.hints) ? payload.hints : [],
      situation: String(payload.situation ?? ""),
    });
    const answerIndex = options.findIndex((option) => option === answer);
    const passes = harness.qualityChecks.length === 0 ? true : harness.qualityChecks.shift()!;
    const fittingOptionIndexes = answerIndex < 0 ? [] : passes
      ? Array.isArray(payload.acceptedAnswers) ? options.map((_, index) => index) : [answerIndex]
      : [answerIndex, answerIndex === 0 ? 1 : 0];
    return chatReply({
      fits: fittingOptionIndexes,
      choices: options.map((option, index) => ({ option, fits: fittingOptionIndexes.includes(index), clash: "" })), opposites: [], farFetched: [],
      doer: "", trueToLife: true, everyday: true,
      otherAnswers: passes ? [] : ["one", "two", "three", "four"],
      objectKind: "none",
      unclearWords: "",
      definition: harness.definitionQualityChecks.length === 0 ? true : harness.definitionQualityChecks.shift()!,
      actualMeaning: "", definingWords: "",
      solvable: true,
      situationFits: !payload.situation || harness.situationQualityChecks.length === 0 ? true : harness.situationQualityChecks.shift()!,
      badHints: harness.hintQualityChecks.length === 0 || harness.hintQualityChecks.shift()! ? [] : [0],
    });
  });
});

const post = (body: unknown) => new Request("http://localhost/api/practice/sessions", {
  method: "POST", body: JSON.stringify(body),
});
const params = (sessionId: string) => ({ params: Promise.resolve({ sessionId }) });
const responseJson = async <T>(response: Response) => await response.json() as T;

function seedEngineWord(
  learnerId: string,
  expressionId: string,
  text: string,
  status: "learning" | "ready" | "active",
  rung: number,
  source: "saved" | "starter" | "word_check" = "saved",
) {
  const now = new Date().toISOString();
  db().prepare(`INSERT INTO word_progress
    (expression_id, learner_id, text, normalized, source, status, band, rung, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'core', ?, ?, ?)`)
    .run(expressionId, learnerId, text, normalizeWord(text), source, status, rung, now, now);
}

// The learner said they already use the word, so it stays on light tasks.
function markInUse(learnerId: string, expressionId: string) {
  const now = new Date().toISOString();
  db().prepare(`INSERT INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
    VALUES (?, ?, 'actively_using', ?, ?)`).run(learnerId, expressionId, now, now);
}

// Today's list is already chosen and empty, as for a learner with no eligible
// word that morning: the lesson keeps the engine's composition.
function withoutWordsOfTheDay(learnerId: string) {
  const now = new Date();
  db().prepare("INSERT INTO daily_word_days (learner_id, day, created_at) VALUES (?, ?, ?)")
    .run(learnerId, now.toISOString().slice(0, 10), now.toISOString());
}

// Each journal row keeps its task_type in step with its rung, as the answer route writes it.
const practiceTaskByRung = {
  1: "meaning_recognition",
  2: "definition_match",
  3: "cloze",
  4: "meaning_to_word",
} as const;

// Rows are inserted in answer order: the first row is the word's first journaled rung.
function seedPracticeJournal(learnerId: string, expressionId: string, rungs: ReadonlyArray<1 | 2 | 3 | 4>) {
  const insert = db().prepare(`INSERT INTO word_practice_events
    (id, learner_id, expression_id, rung, productive, correct, used_hint, reaction, created_at,
     task_type, hint_level, response_ms, ai_verdict)
    VALUES (?, ?, ?, ?, ?, 1, 0, NULL, ?, ?, 0, 100, NULL)`);
  const start = Date.now() - rungs.length * 60_000;
  rungs.forEach((rung, index) => {
    insert.run(newId(), learnerId, expressionId, rung, rung === 4 ? 1 : 0,
      new Date(start + index * 60_000).toISOString(), practiceTaskByRung[rung]);
  });
}

function effectiveTaskType(row: { task_type: string; exercise_json?: string | null }): string {
  if (!row.exercise_json) return row.task_type;
  const exercise = JSON.parse(row.exercise_json) as { taskType?: unknown };
  return typeof exercise.taskType === "string" ? exercise.taskType : row.task_type;
}

async function prepareOutputExercise(text = "resolve", meaning = "find a solution to a problem") {
  const learner = login();
  const { expressionId } = seedExpression(learner.learner.id, {
    text,
    meaning,
  });
  seedEngineWord(learner.learner.id, expressionId, text, "ready", 3);
  db().prepare("UPDATE word_progress SET answers = 5, correct_answers = 3 WHERE learner_id = ? AND expression_id = ?")
    .run(learner.learner.id, expressionId);
  const now = new Date().toISOString();
  db().prepare(`INSERT INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
    VALUES (?, ?, 'know_not_using', ?, ?)`)
    .run(learner.learner.id, expressionId, now, now);
  const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
  await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
  db().prepare(`UPDATE practice_word_data SET origin = ?, morphology = ?, collocations_json = ?, confusables_json = '[]'
    WHERE learner_id = ? AND expression_id = ?`)
    .run("A safe historical note.", "A prefix and a separate base form.", JSON.stringify(["work through a clear plan"]),
      learner.learner.id, expressionId);
  fetchMock.mockClear();
  const exercise = nextPracticeExercise(learner.learner.id, session.sessionId).exercise;
  if (!exercise || exercise.answerMode !== "output") throw new Error("expected a free-answer exercise");
  return { learner, expressionId, sessionId: session.sessionId, exercise };
}

beforeEach(() => {
  harness.afterTasks = [];
  harness.failGeneration = false;
  harness.failPoolCall = null;
  harness.situationQualityChecks = [];
  harness.generationError = null;
  harness.fallbackRung = null;
  harness.qualityChecks = [];
  harness.hintQualityChecks = [];
  harness.definitionQualityChecks = [];
  harness.qualityInputs = [];
  harness.acceptedAnswerOverride = null;
  harness.fillAnswerOverride = null;
  harness.fillFrameOverride = null;
  harness.contextOverride = null;
  harness.definitionOverride = null;
  harness.omitAcceptedAnswers = false;
  harness.poolCalls = 0;
  harness.blockPoolCall = null;
  harness.waitForGeneration = null;
  harness.generationStarted = null;
});

describe("practice session API", () => {
  it.each([
    ["model request refused", new ModelHttpError(500, 1)],
    ["unusable model content", new ModelOutputError("invalid_output", null, 1)],
    ["dropped model connection", new ModelTimeoutError("network", 1)],
    ["daily model budget used up", new BudgetExhaustedError()],
    ["daily model quota used up", new QuotaExceededError("detect", 1, 1)],
    ["model request rate limited", new RateLimitedError()],
  ])("uses the existing local exercise when %s", async (_scenario, error) => {
    const learner = login();
    seedExpression(learner.learner.id, { text: "fallback" });
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    harness.generationError = error;

    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });

    expect(practiceSessionReadiness(learner.learner.id, session.sessionId)).toMatchObject({
      status: "ready", canStart: true, ready: 1, total: 1,
    });
    expect(nextPracticeExercise(learner.learner.id, session.sessionId)).toMatchObject({
      status: "ready", exercise: expect.objectContaining({ exerciseId: expect.any(String), isFallback: true }),
    });
    expect(JSON.stringify(practiceSessionReadiness(learner.learner.id, session.sessionId))).not.toMatch(/ModelHttpError|ModelOutputError|RAW_MODEL/);
  });

  it("answers at once when the output evaluation quota is exhausted", async () => {
    const prepared = await prepareOutputExercise();
    db().prepare("UPDATE learners SET quota_profile = 'guest' WHERE id = ?").run(prepared.learner.learner.id);
    for (let used = 0; used < 3; used += 1) {
      reserve({
        learnerId: prepared.learner.learner.id,
        kind: "evaluate",
        requestId: `practice-evaluate-limit-${used}`,
        units: 1,
        maxCostMicros: 0,
      });
    }

    const response = await answerRoute(post({
      exerciseId: prepared.exercise.exerciseId,
      answer: "I resolve a difficult problem.",
      usedHint: false,
    }), params(prepared.sessionId));
    const body = await responseJson<{ answer: { aiVerdict: string; feedback: string } }>(response);

    expect(response.status).toBe(200);
    expect(body.answer).toMatchObject({
      aiVerdict: "unavailable",
      feedback: `${TODAY_FREE_CHECKS_USED_UP} Your answer wasn't checked.`,
    });
    expect(body.answer.feedback).not.toContain("try again in a moment");
  });

  it("takes an extension-captured word into its first mock-backed task and My words", async () => {
    const learner = login();
    const captured = await captureRoute(post({ text: "carry out" }));
    expect(captured.status).toBe(200);
    expect(await captured.json()).toMatchObject({ expression: { text: "carry out", meaning: "" }, created: true });
    const savedAt = (db().prepare("SELECT created_at FROM expressions WHERE learner_id = ? AND text = 'carry out'")
      .get(learner.learner.id) as { created_at: string }).created_at;

    const now = new Date();
    const session = preparePracticeSession(learner.learner, { requestId: newId(), size: 1 }, { now });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" }, { now });
    const exercise = nextPracticeExercise(learner.learner.id, session.sessionId, { now }).exercise;
    expect(exercise).toMatchObject({ reason: "You saved this word to learn. It is one of the most common English words." });
    const taskAt = (db().prepare("SELECT created_at FROM practice_sessions WHERE learner_id = ? AND id = ?")
      .get(learner.learner.id, session.sessionId) as { created_at: string }).created_at;
    expect(Date.parse(taskAt) - Date.parse(savedAt)).toBeGreaterThanOrEqual(0);
    expect(Date.parse(taskAt) - Date.parse(savedAt)).toBeLessThanOrEqual(FIRST_SAVED_WAIT_DAYS * 86_400_000);

    const words = WordsResponse.parse(await (await wordsRoute(new Request("http://localhost/api/words"))).json());
    const word = words.words.find((item) => item.expression.text === "carry out");
    expect(word?.expression.meaning).toBe(starterSet().byText.get("carry out")?.definition);
    expect(word?.example).toBe(starterSet().byText.get("carry out")?.example);
    expect(word?.reason).toBe(exercise?.reason);
  });

  it("keeps translations out of generated hints and available on answer and My words", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, {
      text: "resolve",
      meaning: "to find a solution to a problem",
    });
    seedEngineWord(learner.learner.id, expressionId, "resolve", "ready", 3);
    db().prepare("UPDATE learners SET translation_language = 'es' WHERE id = ?").run(learner.learner.id);
    db().prepare(`INSERT INTO practice_word_data
      (learner_id, expression_id, origin, morphology, part_of_speech, collocations_json,
       confusables_json, translation, source, updated_at)
      VALUES (?, ?, 'From an old root meaning loosen', 're- prefix plus a neutral base', 'verb', ?, ?, NULL, 'starter', ?)`)
      .run(learner.learner.id, expressionId, JSON.stringify(["address an issue"]), JSON.stringify(["solve"]), new Date().toISOString());

    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    const exercise = nextPracticeExercise(learner.learner.id, session.sessionId).exercise!;
    const hints = [1, 2].map(() => getPracticeHint(learner.learner.id, session.sessionId, exercise.exerciseId).hint);
    expect(hints).toHaveLength(2);
    expect(hints[1]).toContain("Common phrases:");
    expect(hints.every((hint) => !hint.includes("encontrar una"))).toBe(true);
    expect(hints.every((hint) => !containsPhrase(hint, "resolve"))).toBe(true);

    db().prepare("UPDATE learners SET translation_language = 'none' WHERE id = ?").run(learner.learner.id);
    const resumedHints = nextPracticeExercise(learner.learner.id, session.sessionId);
    expect(resumedHints.exercise).toMatchObject({
      hintLevel: 2,
      hintStepCount: 2,
      hintBlocks: [
        expect.objectContaining({ level: 1, text: expect.stringContaining("Word structure:") }),
        expect.objectContaining({ level: 2, text: expect.stringContaining("Common phrases:") }),
      ],
    });
    expect(JSON.stringify(resumedHints)).not.toContain("encontrar una soluci\u00f3n");
    db().prepare("UPDATE learners SET translation_language = 'es' WHERE id = ?").run(learner.learner.id);

    const answer = submitPracticeAnswer(learner.learner.id, session.sessionId, {
      exerciseId: exercise.exerciseId,
      answer: "resolve",
      usedHint: true,
    }).answer;
    expect(answer.translation).toBe("encontrar una soluci\u00f3n a un problema");

    const words = await wordsRoute(new Request("http://localhost/api/words"));
    const body = await words.json() as { words: Array<{ expression: { text: string }; translation?: string | null }> };
    expect(body.words.find((word) => word.expression.text === "resolve")?.translation)
      .toBe("encontrar una soluci\u00f3n a un problema");
    expect(db().prepare("SELECT COUNT(*) AS n FROM usage_reservations WHERE role = 'practice_translation'").get())
      .toEqual({ n: 1 });
  });

  it.each(["none", "en", "fr"] as const)("reprojects a saved answer for the current language %s without another provider call", async (language) => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, {
      text: "resolve",
      meaning: "to find a solution to a problem",
    });
    seedEngineWord(learner.learner.id, expressionId, "resolve", "learning", 1);
    db().prepare("UPDATE learners SET translation_language = 'es' WHERE id = ?").run(learner.learner.id);

    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    const exercise = nextPracticeExercise(learner.learner.id, session.sessionId).exercise!;
    const answer = exercise.answerMode === "choice" ? exercise.options![0] : "A response for this saved exercise";
    const submission = { exerciseId: exercise.exerciseId, answer, usedHint: false };
    const first = submitPracticeAnswer(learner.learner.id, session.sessionId, submission);
    expect(first.answer.translation).toBe("encontrar una soluci\u00f3n a un problema");
    const callsBeforeReplay = fetchMock.mock.calls.length;

    db().prepare("UPDATE learners SET translation_language = ? WHERE id = ?").run(language, learner.learner.id);
    const replay = submitPracticeAnswer(learner.learner.id, session.sessionId, submission);
    expect(replay.answer.translation).toBeNull();

    const resumed = nextPracticeExercise(learner.learner.id, session.sessionId);
    expect(resumed.pendingFamiliarity).toBeTruthy();
    expect(resumed.pendingFamiliarity?.answer.translation).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeReplay);
    expect(db().prepare("SELECT COUNT(*) AS n FROM usage_reservations WHERE role = 'practice_translation'").get())
      .toEqual({ n: 1 });
  });

  it("distributes a newcomer across three initial kinds and avoids repeating the word check question", async () => {
    const learner = login();
    const words = Array.from({ length: 8 }, (_, index) => {
      const text = `fresh-session-word-${index + 1}`;
      const { expressionId } = seedExpression(learner.learner.id, {
        text,
        meaning: `sense number ${index + 1}`,
      });
      if (index < 3) {
        db().prepare("UPDATE expressions SET familiarity = 'known_unused' WHERE id = ? AND learner_id = ?")
          .run(expressionId, learner.learner.id);
      } else if (index >= 6) {
        seedEngineWord(learner.learner.id, expressionId, text, "active", 4);
        const insertEvidence = db().prepare(`INSERT INTO evidence_events
          (id, learner_id, expression_id, kind, created_at, document_id)
          VALUES (?, ?, ?, 'independent_writing', ?, ?)`);
        for (const daysAgo of [7, 4]) {
          const createdAt = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
          insertEvidence.run(newId(), learner.learner.id, expressionId, createdAt, newId());
        }
      }
      return expressionId;
    });

    withoutWordsOfTheDay(learner.learner.id);
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 8 });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    const rows = db().prepare(`SELECT expression_id, task_type, exercise_json FROM practice_session_items
      WHERE learner_id = ? AND session_id = ? ORDER BY ordinal`)
      .all(learner.learner.id, session.sessionId) as Array<{ expression_id: string; task_type: string; exercise_json: string | null }>;
    expect(rows).toHaveLength(8);
    expect(rows.every((row) => words.includes(row.expression_id))).toBe(true);
    const counts = Object.values(rows.reduce<Record<string, number>>((all, row) => {
      const taskType = effectiveTaskType(row);
      all[taskType] = (all[taskType] ?? 0) + 1;
      return all;
    }, {}));
    expect(counts.length, JSON.stringify(rows.map((row) => effectiveTaskType(row)))).toBeGreaterThanOrEqual(3);
    expect(Math.max(...counts), JSON.stringify(rows.map(effectiveTaskType))).toBeLessThanOrEqual(4);

    // A word the learner already described is not asked about again.
    db().prepare(`UPDATE practice_session_items SET status = 'failed' WHERE session_id = ? AND learner_id = ?
      AND expression_id NOT IN (?, ?, ?)`).run(session.sessionId, learner.learner.id, words[0], words[1], words[2]);
    const first = nextPracticeExercise(learner.learner.id, session.sessionId);
    expect(first.exercise?.familiarityQuestion).toBe(false);
    expect(first.pendingFamiliarity).toBeNull();
  });

  it("keeps task variety and learner overlays in an eight-word session with journal history", async () => {
    const learner = login();
    const cases = [
      { answers: 1, reaction: "already_know", familiarity: "unknown", hasCollocations: false },
      { answers: 2, reaction: "already_know", familiarity: "unknown", hasCollocations: false },
      { answers: 1, reaction: "too_easy", familiarity: null, hasCollocations: true },
      { answers: 2, reaction: "too_easy", familiarity: null, hasCollocations: true },
      { answers: 1, reaction: null, familiarity: "unknown", hasCollocations: false },
      { answers: 3, reaction: null, familiarity: "unknown", hasCollocations: false },
      { answers: 1, reaction: null, familiarity: "know_not_using", hasCollocations: false },
      { answers: 2, reaction: null, familiarity: "know_not_using", hasCollocations: true },
    ] as const;
    const now = new Date().toISOString();
    const insertHistory = db().prepare(`INSERT INTO word_practice_events
      (id, learner_id, expression_id, rung, productive, correct, used_hint, reaction, created_at,
       task_type, hint_level, response_ms, ai_verdict)
      VALUES (?, ?, ?, 1, 0, 1, 0, ?, ?, 'meaning_recognition', 0, 100, NULL)`);
    const expressions = cases.map((item, index) => {
      const text = `returning-session-word-${index + 1}`;
      const { expressionId } = seedExpression(learner.learner.id, { text, meaning: `meaning for word ${index + 1}` });
      seedEngineWord(learner.learner.id, expressionId, text, "learning", 1 + item.answers);
      db().prepare(`UPDATE word_progress SET answers = ?, correct_answers = ?
        WHERE learner_id = ? AND expression_id = ?`)
        .run(item.answers, item.answers, learner.learner.id, expressionId);
      insertHistory.run(newId(), learner.learner.id, expressionId, item.reaction, now);
      if (item.familiarity) {
        db().prepare(`INSERT INTO practice_word_familiarity
          (learner_id, expression_id, rating, first_seen_at, updated_at)
          VALUES (?, ?, ?, ?, ?)`)
          .run(learner.learner.id, expressionId, item.familiarity, now, now);
      }
      if (item.hasCollocations) {
        db().prepare(`INSERT INTO practice_word_data
          (learner_id, expression_id, origin, morphology, part_of_speech, collocations_json,
           confusables_json, translation, source, updated_at)
          VALUES (?, ?, NULL, NULL, 'verb', ?, '[]', NULL, 'starter', ?)`)
          .run(learner.learner.id, expressionId, JSON.stringify([`${text} an issue`]), now);
      }
      return expressionId;
    });

    withoutWordsOfTheDay(learner.learner.id);
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 8 });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    const rows = db().prepare(`SELECT expression_id, task_type, exercise_json FROM practice_session_items
      WHERE learner_id = ? AND session_id = ? ORDER BY ordinal`)
      .all(learner.learner.id, session.sessionId) as Array<{ expression_id: string; task_type: string; exercise_json: string | null }>;
    const counts = Object.values(rows.reduce<Record<string, number>>((all, row) => {
      const taskType = effectiveTaskType(row);
      all[taskType] = (all[taskType] ?? 0) + 1;
      return all;
    }, {}));
    expect(rows).toHaveLength(8);
    expect(rows.every((row) => expressions.includes(row.expression_id))).toBe(true);
    expect(counts.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...counts)).toBeLessThanOrEqual(4);
    const kindOf = (index: number) => effectiveTaskType(rows.find((row) => row.expression_id === expressions[index])!);
    expect([2, 3].map(kindOf)).toEqual(["collocation_fill", "collocation_fill"]);
    // After one and three meetings a word the learner did not know is still chosen, not written.
    expect([4, 5].map(kindOf)).toEqual(["definition_match", "cloze"]);
  });

  it("varies an ordinary repeat session of legacy words first journaled on rung 3", async () => {
    const learner = login();
    const answerCounts = [1, 2, 3, 4, 1, 2, 3, 4];
    const expressions = answerCounts.map((answers, index) => {
      const text = `legacy-repeat-word-${index + 1}`;
      const { expressionId } = seedExpression(learner.learner.id, { text, meaning: `meaning for legacy word ${index + 1}` });
      seedEngineWord(learner.learner.id, expressionId, text, "learning", 1 + answers);
      db().prepare(`UPDATE word_progress SET answers = ?, correct_answers = ?
        WHERE learner_id = ? AND expression_id = ?`)
        .run(answers, answers, learner.learner.id, expressionId);
      // The first answer was on rung 3; later answers climb the ladder to rung 4.
      seedPracticeJournal(learner.learner.id, expressionId,
        Array.from({ length: answers }, (_, answer): 1 | 2 | 3 | 4 => (answer === 0 ? 3 : 4)));
      return expressionId;
    });

    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 8 });
    const plannedRows = db().prepare(`SELECT task_type, exercise_json FROM practice_session_items
      WHERE learner_id = ? AND session_id = ? ORDER BY ordinal`)
      .all(learner.learner.id, session.sessionId) as Array<{ task_type: string; exercise_json: string | null }>;
    const plannedKinds = plannedRows.map((row) => {
      const value = row.exercise_json ? JSON.parse(row.exercise_json) as { plannedTaskType?: string } : {};
      return value.plannedTaskType ?? row.task_type;
    });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    const rows = db().prepare(`SELECT expression_id, task_type, exercise_json FROM practice_session_items
      WHERE learner_id = ? AND session_id = ? ORDER BY ordinal`)
      .all(learner.learner.id, session.sessionId) as Array<{ expression_id: string; task_type: string; exercise_json: string | null }>;
    const counts = Object.values(rows.reduce<Record<string, number>>((all, row) => {
      const taskType = effectiveTaskType(row);
      all[taskType] = (all[taskType] ?? 0) + 1;
      return all;
    }, {}));
    expect(rows).toHaveLength(8);
    expect(rows.every((row) => expressions.includes(row.expression_id))).toBe(true);
    expect(new Set(plannedKinds).size, JSON.stringify(plannedKinds)).toBeGreaterThanOrEqual(3);
    expect(counts.length, JSON.stringify(rows.map((row) => effectiveTaskType(row)))).toBeGreaterThanOrEqual(3);
    expect(Math.max(...counts), JSON.stringify({ plannedKinds, actual: rows.map(effectiveTaskType) })).toBeLessThanOrEqual(3);
  });

  it("keeps words marked not sure in Word Check on recognition, in both kinds", async () => {
    const learner = login();
    const rungCycle = [1, 2, 3] as const;
    // Word Check words have no expressions row; the mock pool reads their curated starter entry.
    const words = starterSet().entries.slice(0, 8).map((entry, index) => {
      const expressionId = newId();
      seedEngineWord(learner.learner.id, expressionId, entry.text, "learning", 1, "word_check");
      db().prepare(`UPDATE word_progress SET answers = 1, correct_answers = 1, word_check_answer = 'not_sure'
        WHERE learner_id = ? AND expression_id = ?`)
        .run(learner.learner.id, expressionId);
      seedPracticeJournal(learner.learner.id, expressionId, [rungCycle[index % rungCycle.length]]);
      return expressionId;
    });

    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 8 });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    const rows = db().prepare(`SELECT expression_id, task_type, exercise_json FROM practice_session_items
      WHERE learner_id = ? AND session_id = ? ORDER BY ordinal`)
      .all(learner.learner.id, session.sessionId) as Array<{ expression_id: string; task_type: string; exercise_json: string | null }>;
    const counts = Object.values(rows.reduce<Record<string, number>>((all, row) => {
      const taskType = effectiveTaskType(row);
      all[taskType] = (all[taskType] ?? 0) + 1;
      return all;
    }, {}));
    expect(rows).toHaveLength(8);
    expect(rows.every((row) => words.includes(row.expression_id))).toBe(true);
    // The second meeting with a word the learner was not sure about.
    expect(rows.every((row) => ["meaning_recognition", "definition_match"].includes(effectiveTaskType(row)))).toBe(true);
    expect(counts).toHaveLength(2);
  });

  it("shows the first exercise while the second is still preparing", async () => {
    const learner = login();
    for (let index = 0; index < 2; index += 1) {
      const text = `ready-threshold-word-${index + 1}`;
      const { expressionId } = seedExpression(learner.learner.id, { text, meaning: `meaning ${index + 1}` });
      seedEngineWord(learner.learner.id, expressionId, text, "learning", 1);
    }
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 2 });
    let releaseSecond!: () => void;
    harness.waitForGeneration = new Promise<void>((resolve) => { releaseSecond = resolve; });
    harness.blockPoolCall = 2;
    const secondStarted = new Promise<void>((resolve) => { harness.generationStarted = resolve; });
    const preparation = continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    await secondStarted;
    // Words are prepared side by side, so the first one may still be on its way.
    await vi.waitFor(() => expect(practiceSessionReadiness(learner.learner.id, session.sessionId).ready).toBe(1));
    expect(practiceSessionReadiness(learner.learner.id, session.sessionId)).toMatchObject({ ready: 1, canStart: true });
    const first = nextPracticeExercise(learner.learner.id, session.sessionId);
    expect(first.status).toBe("ready");
    expect(first.exercise?.exerciseId).toBeDefined();
    releaseSecond();
    await preparation;
  });

  it("switches to a choice about the meaning when all generated candidates fail validation", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "ambiguous-word", meaning: "a useful concept" });
    seedEngineWord(learner.learner.id, expressionId, "ambiguous-word", "learning", 1);
    harness.qualityChecks = [false, false, false, false];
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    const item = db().prepare(`SELECT task_type, exercise_json FROM practice_session_items
      WHERE learner_id = ? AND session_id = ?`).get(learner.learner.id, session.sessionId) as {
        task_type: string; exercise_json: string;
      };
    const stored = JSON.parse(item.exercise_json) as { rung: number; answerMode: string; options: string[] | null };
    expect(harness.poolCalls).toBe(4);
    expect(item.task_type).toBe("definition_match");
    expect(stored).toMatchObject({ rung: 2, answerMode: "choice", sentence: "a useful concept" });
    expect(stored.options).toHaveLength(4);
    expect(stored.options).toContain("ambiguous-word");
  });

  it("uses a choice about the meaning when a type-the-word candidate has no accepted list", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "adapt", meaning: "change to fit a new situation" });
    seedEngineWord(learner.learner.id, expressionId, "adapt", "learning", 1);
    db().prepare("UPDATE learners SET translation_language = 'es' WHERE id = ?").run(learner.learner.id);
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    db().prepare("UPDATE practice_session_items SET task_type = 'meaning_to_word' WHERE learner_id = ? AND session_id = ?")
      .run(learner.learner.id, session.sessionId);
    harness.omitAcceptedAnswers = true;
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    const exercise = nextPracticeExercise(learner.learner.id, session.sessionId).exercise;
    expect(exercise).toMatchObject({ taskType: "definition_match", answerMode: "choice", isFallback: true, sentence: "change to fit a new situation" });
    expect(harness.qualityInputs).toHaveLength(0);
  });

  it("falls back when the quality check finds a typed answer list incomplete", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, {
      text: "adapt", meaning: "change to fit a new situation",
    });
    seedEngineWord(learner.learner.id, expressionId, "adapt", "learning", 1);
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    db().prepare("UPDATE practice_session_items SET task_type = 'meaning_to_word' WHERE learner_id = ? AND session_id = ?")
      .run(learner.learner.id, session.sessionId);
    harness.acceptedAnswerOverride = ["adapt"];
    harness.qualityChecks = [false, false, false, false];
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });

    const exercise = nextPracticeExercise(learner.learner.id, session.sessionId).exercise;
    expect(exercise).toMatchObject({ taskType: "definition_match", answerMode: "choice", isFallback: true });
    expect(harness.qualityInputs).toHaveLength(4);
    expect(harness.qualityInputs.every((input) => input.acceptedAnswers?.length === 1)).toBe(true);
  });

  it("keeps a good task without its bad hint, also after a resume", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, {
      text: "loss", meaning: "the fact of no longer having something",
    });
    seedEngineWord(learner.learner.id, expressionId, "loss", "learning", 1);
    const morphology = "noun formed from the verb lose + -s suffix";
    db().prepare(`INSERT OR REPLACE INTO practice_word_data
      (learner_id, expression_id, origin, morphology, part_of_speech, collocations_json,
       confusables_json, translation, source, updated_at)
      VALUES (?, ?, NULL, ?, 'noun', '[]', '[]', NULL, 'fallback', ?)`)
      .run(learner.learner.id, expressionId, morphology, new Date().toISOString());
    harness.qualityChecks = [true];
    harness.hintQualityChecks = [false];

    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });

    expect(harness.qualityInputs).toHaveLength(1);
    expect(harness.qualityInputs.every((input) =>
      input.hintSteps.includes(`Word structure: ${morphology}`))).toBe(true);
    const issued = nextPracticeExercise(learner.learner.id, session.sessionId).exercise;
    expect(issued).toMatchObject({ taskType: "meaning_recognition", isFallback: false, hintStepCount: 0 });

    const row = db().prepare(`SELECT exercise_json FROM practice_session_items
      WHERE learner_id = ? AND session_id = ?`).get(learner.learner.id, session.sessionId) as { exercise_json: string };
    expect(JSON.parse(row.exercise_json)).toMatchObject({ suppressDerivedHints: true });
    const restored = nextPracticeExercise(learner.learner.id, session.sessionId).exercise;
    expect(restored?.hintStepCount).toBe(0);

    const hintResponse = await hintRoute(post({ exerciseId: issued?.exerciseId }), params(session.sessionId));
    expect(hintResponse.status).toBe(409);
  });

  it.each([
    ["adjust", true],
    ["solve", false],
    ["adpat", true],
  ] as const)("accepts only the validated list for a type-the-word task: %s", async (submitted, expectedCorrect) => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "adapt", meaning: "change to fit a new situation" });
    seedEngineWord(learner.learner.id, expressionId, "adapt", "learning", 1);
    db().prepare("UPDATE learners SET translation_language = 'es' WHERE id = ?").run(learner.learner.id);
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    db().prepare("UPDATE practice_session_items SET task_type = 'meaning_to_word' WHERE learner_id = ? AND session_id = ?")
      .run(learner.learner.id, session.sessionId);
    harness.acceptedAnswerOverride = ["adapt", "adjust"];
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    const exercise = nextPracticeExercise(learner.learner.id, session.sessionId).exercise;
    expect(exercise).toMatchObject({
      taskType: "meaning_to_word",
      answerMode: "typed",
      sentence: "",
      prompt: "change to fit a new situation",
      options: null,
      hintStepCount: 1,
    });
    expect(exercise).not.toHaveProperty("acceptedAnswers");
    expect(exercise?.prompt).not.toContain("encontrar una");
    const hint = await responseJson<{ translation: string | null; hint: string }>(await hintRoute(
      post({ exerciseId: exercise?.exerciseId }), params(session.sessionId),
    ));
    expect(hint.translation).toContain("encontrar una");
    expect(hint.hint).not.toContain("adapt");
    const answer = await responseJson<{ answer: { correct: boolean; feedback: string | null; aiVerdict: string | null; spellingCorrection?: string; comesBackText: string; yourAnswer?: string; feedbackLines?: Array<{ label: string; text: string }> } }>(await answerRoute(
      post({ exerciseId: exercise?.exerciseId, answer: submitted, usedHint: true }), params(session.sessionId),
    ));
    expect(answer.answer.correct).toBe(expectedCorrect);
    if (!expectedCorrect) expect(answer.answer.feedback).toBe("The expression here is \u201Cadapt\u201D.");
    if (expectedCorrect && submitted !== "adpat") {
      // Correct typed fallback without server/AI feedback: a neutral,
      // substantive line that does not repeat the learner's answer (shown
      // once as "Your answer") and contains no invented praise.
      expect(answer.answer.feedback).toBeTruthy();
      expect(answer.answer.feedback).not.toContain(submitted);
      expect(answer.answer.feedback).toContain("change to fit a new situation");
      expect(answer.answer.feedbackLines ?? []).toEqual([]);
    }
    if (submitted === "adpat") {
      // One clear slip: Almost (not Correct), the right form in Spelling, and
      // the attempt is still recorded so the word comes back on schedule.
      expect(answer.answer).toMatchObject({ aiVerdict: "almost", spellingCorrection: "adapt", yourAnswer: "adpat" });
      // No invented Got-it praise and no second quoting of the learner's
      // answer (it is already shown once as Your answer).
      expect(answer.answer.feedbackLines).toEqual([
        { label: "Fix", text: "Spelling: adapt" },
      ]);
      expect(JSON.stringify(answer.answer.feedbackLines)).not.toContain("adpat");
      expect(answer.answer.comesBackText).not.toBe("No schedule change");
      const replay = await responseJson<{ answer: { aiVerdict: string | null; spellingCorrection?: string } }>(await answerRoute(
        post({ exerciseId: exercise?.exerciseId, answer: "adpat", usedHint: true }), params(session.sessionId),
      ));
      expect(replay.answer).toMatchObject({ aiVerdict: "almost", spellingCorrection: "adapt", yourAnswer: "adpat" });
    }
  });

  it("counts an Almost attempt but not as correct in the finish summary (wave123 S)", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "adapt", meaning: "change to fit a new situation" });
    seedEngineWord(learner.learner.id, expressionId, "adapt", "learning", 1);
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    db().prepare("UPDATE practice_session_items SET task_type = 'meaning_to_word' WHERE learner_id = ? AND session_id = ?")
      .run(learner.learner.id, session.sessionId);
    harness.acceptedAnswerOverride = ["adapt", "adjust"];
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    const exercise = nextPracticeExercise(learner.learner.id, session.sessionId).exercise;
    const answer = await responseJson<{ answer: { aiVerdict: string; correct: boolean } }>(await answerRoute(
      post({ exerciseId: exercise?.exerciseId, answer: "adpat", usedHint: true }), params(session.sessionId),
    ));
    expect(answer.answer).toMatchObject({ aiVerdict: "almost", correct: true });
    // The attempt is recorded (answers grows, word scheduled a day out) ...
    const progress = db().prepare("SELECT answers, correct_answers, next_at FROM word_progress WHERE learner_id = ? AND expression_id = ?")
      .get(learner.learner.id, expressionId) as { answers: number; correct_answers: number; next_at: string };
    expect(progress.answers).toBe(1);
    expect(progress.next_at).not.toBeNull();
    const finished = finishPracticeSession(learner.learner.id, session.sessionId, { now: new Date(Date.parse(new Date().toISOString())) });
    // ... but the summary never counts Almost as correct.
    expect(finished).toMatchObject({ answered: 1, correct: 0 });
    expect(finished.words?.[0]).toMatchObject({ outcome: "almost", checked: true });
    // Re-fetching the finished summary replays the stored legacy JSON.
    expect(finishPracticeSession(learner.learner.id, session.sessionId)).toEqual(finished);
  });

  it("checks the final collocation frame instead of the pool sentence", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "resolve", meaning: "find a solution to a problem" });
    seedEngineWord(learner.learner.id, expressionId, "resolve", "ready", 3);
    const now = new Date().toISOString();
    db().prepare("UPDATE word_progress SET answers = 1 WHERE learner_id = ? AND expression_id = ?")
      .run(learner.learner.id, expressionId);
    db().prepare(`INSERT INTO word_practice_events
      (id, learner_id, expression_id, rung, productive, correct, used_hint, reaction, created_at,
       task_type, hint_level, response_ms, ai_verdict)
      VALUES (?, ?, ?, 3, 0, 1, 0, 'too_easy', ?, 'cloze', 0, 100, NULL)`)
      .run(newId(), learner.learner.id, expressionId, now);
    db().prepare(`INSERT INTO practice_word_data
      (learner_id, expression_id, origin, morphology, part_of_speech, collocations_json, confusables_json, translation, source, updated_at)
      VALUES (?, ?, NULL, NULL, 'verb', ?, '[]', NULL, 'starter', ?)`)
      .run(learner.learner.id, expressionId, JSON.stringify(["resolve an issue"]), now);
    harness.fillFrameOverride = "They can ___ this issue before Friday.";
    harness.fillAnswerOverride = ["resolve"];
    harness.qualityChecks = [false, false, false, false];

    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });

    expect(harness.poolCalls).toBe(4);
    expect(harness.qualityInputs).toHaveLength(4);
    expect(harness.qualityInputs).toEqual(Array.from({ length: 4 }, () => ({
      taskType: "collocation_fill",
      sentence: "They can ___ this issue before Friday.",
      prompt: "",
      options: null,
      acceptedAnswers: ["resolve"],
      answer: "resolve",
      example: "",
      situation: "",
      candidateDefinition: "",
      hintSteps: ["Common phrases: \u2026 an issue"],
    })));
    const item = db().prepare(`SELECT task_type FROM practice_session_items
      WHERE learner_id = ? AND session_id = ?`).get(learner.learner.id, session.sessionId);
    expect(item).toEqual({ task_type: "definition_match" });
  });

  it("stores and checks the full accepted list for a grammatical fill-in frame", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, {
      text: "hard time", meaning: "a difficult period or experience",
    });
    seedEngineWord(learner.learner.id, expressionId, "hard time", "learning", 3);
    harness.fillFrameOverride = "They had a hard ___ finishing the assignment.";
    harness.fillAnswerOverride = ["time"];
    harness.contextOverride = "The assignment was difficult and took extra effort.";
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    db().prepare("UPDATE practice_session_items SET task_type = 'collocation_fill' WHERE learner_id = ? AND session_id = ?")
      .run(learner.learner.id, session.sessionId);
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });

    const issued = nextPracticeExercise(learner.learner.id, session.sessionId).exercise!;
    const stored = JSON.parse(String(db().prepare(`SELECT exercise_json FROM practice_session_items
      WHERE learner_id = ? AND session_id = ?`).get(learner.learner.id, session.sessionId)?.exercise_json)) as {
        sentence: string; acceptedAnswers: string[]; answer: string; example: string;
      };
    expect(issued).toMatchObject({
      taskType: "collocation_fill", rung: 3, answerMode: "typed",
      sentence: "They had a hard ___ finishing the assignment.",
    });
    expect(stored.acceptedAnswers).toEqual(["time"]);
    expect(stored).toMatchObject({
      answer: "time",
      example: "They had a hard time finishing the assignment.",
    });
    const result = submitPracticeAnswer(learner.learner.id, session.sessionId, {
      exerciseId: issued.exerciseId, answer: "time", usedHint: false,
    });
    expect(result.answer.correct).toBe(true);
  });

  it("shows the lexical definition that passed the definition quality check", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, {
      text: "hard time", meaning: "a difficult period or experience",
    });
    seedEngineWord(learner.learner.id, expressionId, "hard time", "learning", 2);
    harness.definitionOverride = "A difficult period during which someone needs extra effort.";
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    db().prepare("UPDATE practice_session_items SET task_type = 'definition_match' WHERE learner_id = ? AND session_id = ?")
      .run(learner.learner.id, session.sessionId);
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });

    const exercise = nextPracticeExercise(learner.learner.id, session.sessionId).exercise!;
    expect(exercise).toMatchObject({
      taskType: "definition_match",
      sentence: "A difficult period during which someone needs extra effort.",
      prompt: "Choose the expression that matches this definition.",
    });
    expect(harness.qualityInputs.at(-1)).toMatchObject({
      taskType: "definition_match",
      candidateDefinition: "A difficult period during which someone needs extra effort.",
    });
  });

  it("keeps the issued choice order and item order on reload", async () => {
    const learner = login();
    for (let index = 0; index < 2; index += 1) {
      const text = `resume-order-word-${index + 1}`;
      const { expressionId } = seedExpression(learner.learner.id, { text, meaning: `meaning ${index + 1}` });
      seedEngineWord(learner.learner.id, expressionId, text, "learning", 1);
    }
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 2 });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    const issued = nextPracticeExercise(learner.learner.id, session.sessionId).exercise!;
    const optionOrder = [...(issued.options ?? [])];
    const active = (await import("@/server/practice/sessions")).findActivePracticeSession(learner.learner.id)!;
    expect(active.sessionId).toBe(session.sessionId);
    const reloaded = nextPracticeExercise(learner.learner.id, active.sessionId).exercise!;
    expect(reloaded.exerciseId).toBe(issued.exerciseId);
    expect(reloaded.options).toEqual(optionOrder);
    const orderedIds = db().prepare(`SELECT id FROM practice_session_items
      WHERE learner_id = ? AND session_id = ? ORDER BY ordinal`).all(learner.learner.id, active.sessionId);
    expect(orderedIds).toHaveLength(2);
  });

  it("serves different task kinds in a full eight-word mock session", async () => {
    const learner = login();
    const repetitions = [1, 2, 3, 4, 5, 6, 7, 8];
    const words = repetitions.map((count, index) => {
      const text = `session-word-${index + 1}`;
      const { expressionId } = seedExpression(learner.learner.id, {
        text,
        meaning: `meaning for session word ${index + 1}`,
      });
      seedEngineWord(learner.learner.id, expressionId, text, "learning", 3);
      db().prepare("UPDATE word_progress SET answers = ? WHERE learner_id = ? AND expression_id = ?")
        .run(count, learner.learner.id, expressionId);
      if (count === 5) {
        const now = new Date().toISOString();
        db().prepare(`INSERT INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
          VALUES (?, ?, 'know_not_using', ?, ?)`).run(learner.learner.id, expressionId, now, now);
      }
      return expressionId;
    });

    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 8 });
    await (await import("@/server/practice/sessions")).continuePracticePreparation(
      learner.learner.id, session.sessionId, { provider: "meta" },
    );
    fetchMock.mockClear();
    const rows = db().prepare(`SELECT expression_id, task_type, status FROM practice_session_items
      WHERE learner_id = ? AND session_id = ? ORDER BY ordinal`)
      .all(learner.learner.id, session.sessionId) as Array<{ expression_id: string; task_type: string; status: string }>;
    expect(rows).toHaveLength(8);
    expect(rows.every((row) => words.includes(row.expression_id) && row.status === "ready")).toBe(true);
    expect(rows.filter((row) => row.task_type === "define_in_own_words" || row.task_type === "use_in_sentence")).toHaveLength(1);
    expect(new Set(rows.map((row) => row.task_type)).size).toBeGreaterThan(1);
  });

  it("keeps the engine reason for a generic output task that is not a word of the day", async () => {
    const learner = login();
    const counts = [1, 2, 3, 4, 5, 6, 7, 8];
    for (const count of counts) {
      const text = `generic-output-word-${count}`;
      const { expressionId } = seedExpression(learner.learner.id, {
        text,
        meaning: `meaning for generic output word ${count}`,
      });
      seedEngineWord(learner.learner.id, expressionId, text, "learning", 3);
      db().prepare("UPDATE word_progress SET answers = ? WHERE learner_id = ? AND expression_id = ?")
        .run(count, learner.learner.id, expressionId);
      if (count === 5) {
        const now = new Date().toISOString();
        db().prepare(`INSERT INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
          VALUES (?, ?, 'know_not_using', ?, ?)`).run(learner.learner.id, expressionId, now, now);
        // A previous define task makes the engine assign the generic output
        // task as use_in_sentence: the exact kind the word-of-day reason must
        // never claim for a word that is not a word of the day.
        db().prepare(`INSERT INTO word_practice_events
          (id, learner_id, expression_id, rung, productive, correct, used_hint, task_type, created_at)
          VALUES (?, ?, ?, 4, 1, 1, 0, 'define_in_own_words', ?)`)
          .run(newId(), learner.learner.id, expressionId, now);
      }
    }

    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 8 });
    const rows = db().prepare(`SELECT task_type, why, exercise_json FROM practice_session_items
      WHERE learner_id = ? AND session_id = ? ORDER BY ordinal`)
      .all(learner.learner.id, session.sessionId) as Array<{
        task_type: string; why: string; exercise_json: string | null;
      }>;
    expect(rows).toHaveLength(8);
    const free = rows.filter((row) => row.task_type === "define_in_own_words" || row.task_type === "use_in_sentence");
    expect(free).toHaveLength(1);
    expect(free[0].task_type).toBe("use_in_sentence");
    expect(free[0].exercise_json ?? "").not.toContain('"isWordOfDay":true');
    expect(free[0].why).not.toBe("This is a word of the day you have not used on your own today.");
    expect(free[0].why.trim().length).toBeGreaterThan(0);
  });

  it("scores free answers through the checklist role and journals the computed verdict", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, {
      text: "resolve",
      meaning: "find a solution to a problem",
    });
    seedEngineWord(learner.learner.id, expressionId, "resolve", "ready", 3);
    db().prepare("UPDATE word_progress SET answers = 5, correct_answers = 3 WHERE learner_id = ? AND expression_id = ?")
      .run(learner.learner.id, expressionId);
    db().prepare(`INSERT INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
      VALUES (?, ?, 'know_not_using', ?, ?)`)
      .run(learner.learner.id, expressionId, new Date().toISOString(), new Date().toISOString());
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    expect(db().prepare("SELECT task_type FROM practice_session_items WHERE learner_id = ? AND session_id = ?")
      .get(learner.learner.id, session.sessionId)).toEqual({ task_type: "define_in_own_words" });
    await (await import("@/server/practice/sessions")).continuePracticePreparation(
      learner.learner.id, session.sessionId, { provider: "meta" },
    );
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(chatReply({
      checks: [
        { check: "Target sense understood", passed: true },
        { check: "Explanation semantically correct", passed: true },
        { check: "No meaning-distorting errors", passed: true },
      ],
      feedback: "That explanation matches the target meaning.",
      suggestedRewrite: "To find a solution to a problem.",
    }));
    const exercise = nextPracticeExercise(learner.learner.id, session.sessionId).exercise!;
    expect(exercise).toMatchObject({ taskType: "define_in_own_words", answerMode: "output" });
    const response = await responseJson<{ answer: { correct: boolean; aiVerdict: string; checklist: unknown[]; reason: string } }>(
      await answerRoute(post({
        exerciseId: exercise.exerciseId,
        answer: "To find a solution to a problem.",
        usedHint: false,
      }), params(session.sessionId)),
    );
    expect(response.answer).toMatchObject({ correct: true, aiVerdict: "pass", reason: expect.any(String) });
    // Rubric labels are internal: the learner-facing view carries no checklist.
    expect(response.answer.checklist).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db().prepare(`SELECT task_type, ai_verdict, correct, used_hint, hint_level FROM word_practice_events
      WHERE learner_id = ? AND expression_id = ? AND task_type = 'define_in_own_words'`)
      .get(learner.learner.id, expressionId)).toEqual({
        task_type: "define_in_own_words", ai_verdict: "pass", correct: 1, used_hint: 0, hint_level: 0,
      });
  });

  it("keeps the meaning answer out of the staged hints for recognition tasks", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, {
      text: "resolve",
      meaning: "find a solution to a problem",
    });
    seedEngineWord(learner.learner.id, expressionId, "resolve", "active", 3);
    db().prepare("UPDATE word_progress SET answers = 2 WHERE learner_id = ? AND expression_id = ?")
      .run(learner.learner.id, expressionId);
    const now = new Date().toISOString();
    db().prepare(`INSERT INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
      VALUES (?, ?, 'actively_using', ?, ?)`).run(learner.learner.id, expressionId, now, now);
    db().prepare(`INSERT INTO practice_word_data
      (learner_id, expression_id, origin, morphology, part_of_speech, collocations_json, confusables_json, translation, source, updated_at)
      VALUES (?, ?, 'From a root associated with loosening', 'A plain base verb form', 'verb', ?, '[]', NULL, 'starter', ?)`)
      .run(learner.learner.id, expressionId, JSON.stringify(["address an issue", "handle a dispute"]), now);
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    const exercise = nextPracticeExercise(learner.learner.id, session.sessionId).exercise!;
    expect(exercise.taskType).toBe("meaning_recognition");
    expect(exercise.hintStepCount).toBe(2);
    const stored = JSON.parse(String(db().prepare("SELECT exercise_json FROM practice_session_items WHERE id = ? AND learner_id = ?")
      .get(exercise.exerciseId, learner.learner.id)!.exercise_json)) as { answer: string };
    const hints: string[] = [];
    for (let level = 1; level <= exercise.hintStepCount; level += 1) {
      const response = await hintRoute(post({ exerciseId: exercise.exerciseId }), params(session.sessionId));
      hints.push((await responseJson<{ hint: string }>(response)).hint);
    }
    expect(hints).toHaveLength(exercise.hintStepCount);
    expect(hints.every((hint) => !hint.toLowerCase().includes(stored.answer.toLowerCase()))).toBe(true);
  });

  it("accepts almost-scored output and records it as correct", async () => {
    const { learner, expressionId, sessionId, exercise } = await prepareOutputExercise();
    fetchMock.mockResolvedValueOnce(chatReply({
      checks: [
        { check: "Target sense understood", passed: true },
        { check: "Explanation semantically correct", passed: false },
        { check: "No meaning-distorting errors", passed: true },
      ],
      feedback: "The meaning is clear. Review the wording.",
      suggestedRewrite: "To find a solution to a problem.",
    }));

    const response = await answerRoute(post({
      exerciseId: exercise.exerciseId,
      answer: "It means finding a solution to a problem.",
      usedHint: false,
    }), params(sessionId));
    const body = await responseJson<{ answer: { correct: boolean; aiVerdict: string } }>(response);
    expect(body.answer).toMatchObject({ correct: true, aiVerdict: "almost" });
    expect(db().prepare(`SELECT correct, ai_verdict FROM word_practice_events
      WHERE learner_id = ? AND expression_id = ?`).get(learner.learner.id, expressionId))
      .toEqual({ correct: 1, ai_verdict: "almost" });
  });

  it("records I don't know on output tasks as a teaching action without model evaluation", async () => {
    const { learner, expressionId, sessionId, exercise } = await prepareOutputExercise();
    const response = await answerRoute(post({
      exerciseId: exercise.exerciseId,
      answer: "",
      usedHint: false,
      dontKnow: true,
    }), params(sessionId));
    const body = await responseJson<{ answer: { correct: boolean; aiVerdict: string | null; comesBackText: string } }>(response);

    expect(response.status).toBe(200);
    expect(body.answer).toMatchObject({ correct: false, aiVerdict: null });
    expect(body.answer.comesBackText).not.toBe("No schedule change");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db().prepare(`SELECT answers, consecutive_errors FROM word_progress
      WHERE learner_id = ? AND expression_id = ?`).get(learner.learner.id, expressionId))
      .toEqual({ answers: 6, consecutive_errors: 1 });
    expect(db().prepare(`SELECT answer_correct, dont_know FROM practice_session_items
      WHERE learner_id = ? AND id = ?`).get(learner.learner.id, exercise.exerciseId))
      .toEqual({ answer_correct: 0, dont_know: 1 });
    expect(db().prepare(`SELECT status FROM practice_output_claims
      WHERE learner_id = ? AND session_item_id = ?`).get(learner.learner.id, exercise.exerciseId))
      .toEqual({ status: "dont_know" });
  });

  it.each([
    { name: "paraphrase", answer: "We talked about the plan.", answerSense: "given_meaning", verdict: "pass" },
    { name: "other sense", answer: "Talk about bad timing!", answerSense: "another_real_meaning", verdict: "pass" },
    { name: "random", answer: "The sky is blue.", answerSense: "no_real_meaning", verdict: "fail" },
    { name: "blank", answer: "  ", sense: null, verdict: "fail" },
    { name: "provider error", answer: "We talked about the plan.", answerSense: null, verdict: "unavailable" },
    { name: "timeout", answer: "We talked about the plan.", answerSense: null, verdict: "unavailable" },
  ])("checks talk about: $name and replays the first answer", async ({ name, answer, answerSense, verdict }) => {
    const { sessionId, exercise } = await prepareOutputExercise("talk about", "discuss something with someone");
    if (name === "provider error") fetchMock.mockRejectedValueOnce(new Error("provider failure"));
    else if (name === "timeout") fetchMock.mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"));
    else if (answerSense) fetchMock.mockResolvedValueOnce(chatReply({
      answerSense,
      checks: ["Word used in correct sense", "Part of speech correct", "Grammar acceptable", "Collocations and prepositions natural"]
        .map((check) => ({ check, passed: true })),
      feedback: answerSense === "another_real_meaning" ? "This expression can emphasize a reaction. Here it means to discuss something." : "Review the meaning in this context.",
      suggestedRewrite: "We talked about the plan.",
    }));
    const request = (text: string) => post({ exerciseId: exercise.exerciseId, answer: text, usedHint: false });
    const response = await answerRoute(request(answer), params(sessionId));
    expect(response.status).toBe(200);
    const body = await responseJson<{ answer: { aiVerdict: string; yourAnswer?: string } }>(response);
    expect(body.answer.aiVerdict).toBe(verdict);
    if (answer.trim()) expect(body.answer.yourAnswer).toBe(answer.trim());
    else expect(body.answer.yourAnswer).toBeUndefined();
    const calls = answer.trim() ? 1 : 0;
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    const replay = await answerRoute(request("A different answer."), params(sessionId));
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(body);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  it("shows an unavailable evaluation without changing word progress", async () => {
    const { learner, expressionId, sessionId, exercise } = await prepareOutputExercise();
    const before = db().prepare(`SELECT answers, correct_answers, consecutive_errors, next_at
      FROM word_progress WHERE learner_id = ? AND expression_id = ?`).get(learner.learner.id, expressionId);
    expect(getPracticeHint(learner.learner.id, sessionId, exercise.exerciseId).level).toBe(1);
    fetchMock.mockRejectedValueOnce(new Error("provider transport failed"));

    const request = post({ exerciseId: exercise.exerciseId, answer: "A useful explanation.", usedHint: false });
    const response = await answerRoute(request, params(sessionId));
    const body = await responseJson<{ answer: {
      correct: boolean; aiVerdict: string; allowedReactions: string[]; comesBackText: string;
    } }>(response);
    expect(response.status).toBe(200);
    expect(body.answer).toMatchObject({
      correct: false,
      aiVerdict: "unavailable",
      allowedReactions: [],
      comesBackText: "No schedule change",
    });
    expect(db().prepare(`SELECT answers, correct_answers, consecutive_errors, next_at
      FROM word_progress WHERE learner_id = ? AND expression_id = ?`).get(learner.learner.id, expressionId)).toEqual(before);
    expect(db().prepare(`SELECT correct, used_hint, task_type, hint_level, ai_verdict FROM word_practice_events
      WHERE learner_id = ? AND expression_id = ?`).get(learner.learner.id, expressionId)).toEqual({
      correct: 0, used_hint: 1, task_type: "define_in_own_words", hint_level: 1, ai_verdict: "unavailable",
    });
    expect(db().prepare("SELECT COUNT(*) AS n FROM usage_reservations WHERE learner_id = ? AND role = 'practice_output'")
      .get(learner.learner.id)).toEqual({ n: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns the safe provider setup sentence when practice grading rejects the key", async () => {
    const { sessionId, exercise } = await prepareOutputExercise();
    fetchMock.mockResolvedValueOnce(new Response(
      JSON.stringify({ error: { message: "raw provider error with key sk-secret" } }),
      { status: 401, headers: { "content-type": "application/json" } },
    ));

    const response = await answerRoute(post({
      exerciseId: exercise.exerciseId,
      answer: "I resolve a difficult problem.",
      usedHint: false,
    }), params(sessionId));
    const body = await responseJson<{ answer: { aiVerdict: string; feedback: string } }>(response);

    expect(response.status).toBe(200);
    expect(body.answer).toMatchObject({
      aiVerdict: "unavailable",
      feedback: "AI isn't available right now. Add your own provider key in Settings.",
    });
    expect(JSON.stringify(body)).not.toContain("raw provider error");
    expect(JSON.stringify(body)).not.toContain("sk-secret");
    expect(body.answer.feedback).not.toContain("Cloud checking is switched off");
  });

  it("does not let three unavailable evaluations force a stuck task on the next session", async () => {
    const { learner, expressionId, sessionId, exercise } = await prepareOutputExercise();
    fetchMock.mockRejectedValueOnce(new Error("provider transport failed"));
    const answer = await answerRoute(post({
      exerciseId: exercise.exerciseId,
      answer: "A useful explanation.",
      usedHint: false,
    }), params(sessionId));
    expect(answer.status).toBe(200);

    const now = new Date();
    for (const eventId of ["unavailable-two", "unavailable-three"]) {
      recordUnscoredPracticeAttempt({
        learnerId: learner.learner.id,
        expressionId,
        rung: 4,
        productive: false,
        correct: false,
        usedHint: false,
        eventId,
        taskType: "define_in_own_words",
        hintLevel: 0,
        aiVerdict: "unavailable",
      }, { db: db(), now });
    }
    finishPracticeSession(learner.learner.id, sessionId, { db: db(), now });

    const next = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 }, { db: db(), now });
    await continuePracticePreparation(learner.learner.id, next.sessionId, { provider: "meta" });
    const nextExercise = nextPracticeExercise(learner.learner.id, next.sessionId, { db: db(), now }).exercise;

    expect(nextExercise?.answerMode).toBe("output");
    expect(db().prepare("SELECT COUNT(*) AS n FROM word_practice_events WHERE learner_id = ? AND expression_id = ? AND ai_verdict = 'unavailable'")
      .get(learner.learner.id, expressionId)).toEqual({ n: 3 });
  });

  it("shares one paid output evaluation across concurrent retries and a later replay", async () => {
    const { learner, sessionId, exercise } = await prepareOutputExercise();
    delete process.env.GLOSSY_MODEL_MOCK;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    fetchMock.mockImplementation(async () => {
      await waiting;
      return chatReply({
        checks: [
          { check: "Target sense understood", passed: true },
          { check: "Explanation semantically correct", passed: true },
          { check: "No meaning-distorting errors", passed: true },
        ],
        feedback: "That meaning is clear.",
        suggestedRewrite: "To find a solution to a problem.",
      });
    });
    const request = () => post({
      exerciseId: exercise.exerciseId,
      answer: "To find a solution to the problem.",
      usedHint: false,
    });
    const first = answerRoute(request(), params(sessionId));
    for (let attempt = 0; attempt < 30 && fetchMock.mock.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const concurrent = await answerRoute(request(), params(sessionId));
    expect(concurrent.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    release();
    expect((await first).status).toBe(200);

    const replay = await answerRoute(request(), params(sessionId));
    expect(replay.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db().prepare(`SELECT request_id, status FROM usage_reservations
      WHERE learner_id = ? AND role = 'practice_output'`).all(learner.learner.id))
      .toEqual([{ request_id: `practice-output:${sessionId}:${exercise.exerciseId}`, status: "settled" }]);
  });

  it("recovers a stale evaluation claim without releasing its uncertain reservation", async () => {
    const { learner, expressionId, sessionId, exercise } = await prepareOutputExercise();
    const answer = "To find a solution to the problem.";
    const input = { exerciseId: exercise.exerciseId, answer, usedHint: false } as const;
    const claim = claimPracticeOutputEvaluation(learner.learner.id, sessionId, input);
    expect(claim.kind).toBe("run");
    const staleAt = new Date(Date.now() - 6 * 60 * 1000).toISOString();
    db().prepare(`UPDATE practice_output_claims SET created_at = ?, updated_at = ?
      WHERE learner_id = ? AND session_item_id = ?`).run(staleAt, staleAt, learner.learner.id, exercise.exerciseId);
    db().prepare(`INSERT INTO usage_reservations
      (id, learner_id, kind, request_id, units, max_cost_micros, actual_cost_micros, status, created_at)
      VALUES (?, ?, 'evaluate', ?, 1, 30000, NULL, 'unknown', ?)`)
      .run(newId(), learner.learner.id, `practice-output:${sessionId}:${exercise.exerciseId}`, staleAt);

    const response = await answerRoute(post(input), params(sessionId));
    const body = await responseJson<{ answer: { aiVerdict: string; correct: boolean } }>(response);
    expect(body.answer).toMatchObject({ aiVerdict: "unavailable", correct: false });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db().prepare(`SELECT status, actual_cost_micros FROM usage_reservations
      WHERE learner_id = ? AND request_id = ?`).get(learner.learner.id, `practice-output:${sessionId}:${exercise.exerciseId}`))
      .toEqual({ status: "unknown", actual_cost_micros: null });
    expect(db().prepare(`SELECT answers, correct_answers, consecutive_errors, next_at
      FROM word_progress WHERE learner_id = ? AND expression_id = ?`).get(learner.learner.id, expressionId))
      .toMatchObject({ answers: 5, correct_answers: 3, consecutive_errors: 0, next_at: null });
  });

  it.each([
    ["another answer", { answer: "To find an answer to a hard question.", usedHint: false }],
    ["the same answer after a hint", { answer: "To find a solution to the problem.", usedHint: true }],
    ["I don't know", { answer: "", usedHint: false, dontKnow: true }],
  ])("lets the learner go on with %s after a check that was cut off", async (_name, next) => {
    const { learner, sessionId, exercise } = await prepareOutputExercise();
    // The server stopped while the model was reading the first answer.
    expect(claimPracticeOutputEvaluation(learner.learner.id, sessionId, {
      exerciseId: exercise.exerciseId, answer: "To find a solution to the problem.", usedHint: false,
    }).kind).toBe("run");
    const staleAt = new Date(Date.now() - 6 * 60 * 1000).toISOString();
    db().prepare(`UPDATE practice_output_claims SET created_at = ?, updated_at = ?
      WHERE learner_id = ? AND session_item_id = ?`).run(staleAt, staleAt, learner.learner.id, exercise.exerciseId);

    const response = await answerRoute(post({ exerciseId: exercise.exerciseId, ...next }), params(sessionId));
    expect(response.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db().prepare("SELECT status FROM practice_session_items WHERE id = ?").get(exercise.exerciseId))
      .toEqual({ status: "answered" });
  });

  it.each([
    ["the same answer", "To find a solution to the problem."],
    ["another answer", "To find an answer to a hard question."],
  ])("lets the learner go on with %s at once after gloss was restarted", async (_name, answer) => {
    const { learner, sessionId, exercise } = await prepareOutputExercise();
    const first = { exerciseId: exercise.exerciseId, answer: "To find a solution to the problem.", usedHint: false };
    expect(claimPracticeOutputEvaluation(learner.learner.id, sessionId, first).kind).toBe("run");
    // While the check may still be running, no second answer gets past it.
    expect((await answerRoute(post({ ...first, answer }), params(sessionId))).status).not.toBe(200);
    const beforeStart = new Date(Date.now() - process.uptime() * 1000 - 1000).toISOString();
    db().prepare(`UPDATE practice_output_claims SET created_at = ?, updated_at = ?
      WHERE learner_id = ? AND session_item_id = ?`).run(beforeStart, beforeStart, learner.learner.id, exercise.exerciseId);
    expect((await answerRoute(post({ ...first, answer }), params(sessionId))).status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the engine's 3 activate, 3 learn, 2 keep mix", () => {
    const learner = login();
    const activate = ["focus", "steady", "careful"];
    const learn = ["unfamiliar-a", "unfamiliar-b", "unfamiliar-c"];
    const keep = ["active-a", "active-b"];
    for (const text of activate) {
      const { expressionId } = seedExpression(learner.learner.id, { text });
      db().prepare("UPDATE expressions SET familiarity = 'known_unused' WHERE id = ?").run(expressionId);
    }
    for (const text of learn) seedExpression(learner.learner.id, { text });
    for (const text of keep) {
      const { expressionId } = seedExpression(learner.learner.id, { text });
      seedEngineWord(learner.learner.id, expressionId, text, "active", 4);
      const independentWriting = db().prepare(`INSERT INTO evidence_events
        (id, learner_id, expression_id, kind, created_at, document_id)
        VALUES (?, ?, ?, 'independent_writing', ?, ?)`);
      for (const daysAgo of [7, 4]) {
        const createdAt = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
        independentWriting.run(newId(), learner.learner.id, expressionId, createdAt, newId());
      }
    }

    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 8 });
    const slots = db().prepare("SELECT slot, COUNT(*) AS n FROM practice_session_items WHERE learner_id = ? AND session_id = ? GROUP BY slot")
      .all(learner.learner.id, session.sessionId);
    expect(slots).toEqual([
      { slot: "activate", n: 3 },
      { slot: "keep", n: 2 },
      { slot: "learn", n: 3 },
    ]);
  });

  it("does not spend another new-word place when a prepare request is replayed", () => {
    const learner = login();
    for (const text of ["fresh-a", "fresh-b", "fresh-c", "fresh-d"]) seedExpression(learner.learner.id, { text });
    const requestId = crypto.randomUUID();
    const first = preparePracticeSession(learner.learner, { requestId, size: 1 });
    const firstWord = db().prepare("SELECT expression_id FROM practice_session_items WHERE learner_id = ? AND session_id = ?")
      .get(learner.learner.id, first.sessionId) as { expression_id: string };
    db().prepare("UPDATE word_progress SET status = 'hidden' WHERE learner_id = ? AND expression_id = ?")
      .run(learner.learner.id, firstWord.expression_id);
    const introduced = () => Number(db().prepare(
      "SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND introduced_on IS NOT NULL",
    ).get(learner.learner.id)?.n);
    expect(introduced()).toBe(1);
    const replay = preparePracticeSession(learner.learner, { requestId, size: 1 });
    expect(replay.sessionId).toBe(first.sessionId);
    expect(introduced()).toBe(1);
    preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    expect(introduced()).toBe(2);
  });

  it("prepares and scores a Word check word without an expressions row", async () => {
    const learner = login();
    const entry = starterSet().entries.find((candidate) => !candidate.text.includes(" "))!;
    const expressionId = newId();
    const now = new Date();
    db().prepare(`INSERT INTO word_progress
      (expression_id, learner_id, text, normalized, source, status, band, rung,
       word_check_answer, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'word_check', 'ready', ?, 2, 'know_unused', ?, ?)`)
      .run(expressionId, learner.learner.id, entry.text, normalizeWord(entry.text), entry.band, now.toISOString(), now.toISOString());

    const prepared = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 }, { db: db(), now });
    const item = db().prepare("SELECT id, expression_id, meaning, ipa FROM practice_session_items WHERE learner_id = ? AND session_id = ?")
      .get(learner.learner.id, prepared.sessionId) as { id: string; expression_id: string; meaning: string; ipa: string | null };
    expect(item).toMatchObject({ expression_id: expressionId, meaning: entry.definition, ipa: entry.pronunciation });
    expect(db().prepare("SELECT 1 AS found FROM expressions WHERE id = ? AND learner_id = ?").get(expressionId, learner.learner.id)).toBeUndefined();

    await (await import("@/server/practice/sessions")).continuePracticePreparation(
      learner.learner.id, prepared.sessionId, { provider: "meta" }, { db: db(), now },
    );
    const ready = nextPracticeExercise(learner.learner.id, prepared.sessionId, { db: db(), now });
    expect(ready.exercise).toMatchObject({ rung: 3, taskType: "cloze" });
    expect(ready.exercise?.familiarityQuestion).toBe(false);
    expect(ready.pendingFamiliarity).toBeNull();
    const answer = await answerRoute(
      post({ exerciseId: item.id, answer: entry.text, usedHint: false }),
      params(prepared.sessionId),
    );
    expect(answer.status).toBe(200);
    const answerBody = await responseJson<{ answer: { ipa: string | null } }>(answer);
    expect(answerBody.answer.ipa).toBe(entry.pronunciation);
    expect(db().prepare("SELECT source, answers, correct_answers FROM word_progress WHERE learner_id = ? AND expression_id = ?")
      .get(learner.learner.id, expressionId)).toEqual({ source: "word_check", answers: 1, correct_answers: 1 });
    expect(db().prepare("SELECT COUNT(*) AS n FROM practice_word_progress WHERE learner_id = ?").get(learner.learner.id)).toEqual({ n: 0 });
  });

  it("issues three ready exercises, hides the answer, persists hints, and replays submissions", async () => {
    const learner = login();
    const expressions = ["careful", "steady", "useful", "likely"].map((text) => ({
      text,
      ...seedExpression(learner.learner.id, { text, meaning: "paying close attention to details" }),
    }));
    db().prepare("UPDATE expressions SET familiarity = 'known_unused' WHERE id = ?").run(expressions[0].expressionId);
    const readiness = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 4 });
    const seededAt = new Date().toISOString();
    for (const expression of expressions) {
      db().prepare(`UPDATE practice_word_data
        SET morphology = 'a base word form', updated_at = ?
        WHERE learner_id = ? AND expression_id = ?`)
        .run(seededAt, learner.learner.id, expression.expressionId);
    }
    const d = db();
    const items = d.prepare("SELECT id, expression_id, word_text, meaning, start_rung, frequency FROM practice_session_items WHERE learner_id = ? AND session_id = ? ORDER BY ordinal")
      .all(learner.learner.id, readiness.sessionId) as Array<Record<string, unknown>>;
    const first = items[0];
    const firstWord = String(first.word_text);
    const exercise = {
      id: crypto.randomUUID(), expressionId: String(first.expression_id), rung: 4,
      taskType: "meaning_to_word", sentence: "The clue describes this useful idea.", prompt: "paying close attention to details",
      options: null, acceptedAnswers: [firstWord], answer: firstWord, hint: "private", example: `We use ${firstWord} in a full example sentence.`,
    };
    for (const item of items.slice(0, 3)) {
      const word = String(item.word_text);
      d.prepare("UPDATE practice_session_items SET status = 'ready', exercise_json = ? WHERE id = ? AND learner_id = ?")
        .run(JSON.stringify({ ...exercise, id: crypto.randomUUID(), expressionId: String(item.expression_id), answer: word,
          acceptedAnswers: [word], example: `We use ${word} in a full example sentence.` }), String(item.id), learner.learner.id);
    }
    d.prepare("UPDATE practice_sessions SET status = 'ready' WHERE id = ? AND learner_id = ?")
      .run(readiness.sessionId, learner.learner.id);

    const ready = practiceSessionReadiness(learner.learner.id, readiness.sessionId);
    expect(ready).toMatchObject({ ready: 3, total: 4, canStart: true, status: "ready" });
    expect(JSON.stringify(ready)).not.toContain(firstWord);

    const next = await responseJson<{ status: string; exercise: Record<string, unknown> }>(
      await nextRoute(new Request("http://localhost"), params(readiness.sessionId)),
    );
    expect(next.status).toBe("ready");
    expect(next.exercise).not.toHaveProperty("answer");
    expect(next.exercise).not.toHaveProperty("example");
    expect(next.exercise).not.toHaveProperty("hint");
    expect(next.exercise).not.toHaveProperty("ipa");

    const exerciseId = String(next.exercise.exerciseId);
    const earlyReaction = await reactionRoute(post({ exerciseId, reaction: "too_easy" }), params(readiness.sessionId));
    expect(earlyReaction.status).toBe(409);
    expect(d.prepare("SELECT COUNT(*) AS n FROM word_practice_events WHERE learner_id = ?").get(learner.learner.id)).toEqual({ n: 0 });

    const hint = await responseJson<{ hint: string }>(await hintRoute(post({ exerciseId }), params(readiness.sessionId)));
    expect(hint.hint).not.toContain(firstWord);
    expect(d.prepare("SELECT hint_used FROM practice_session_items WHERE id = ? AND learner_id = ?")
      .get(exerciseId, learner.learner.id)).toMatchObject({ hint_used: 1 });

    const submission = { exerciseId, answer: firstWord, usedHint: false };
    const firstAnswer = await answerRoute(post(submission), params(readiness.sessionId));
    expect(firstAnswer.status).toBe(200);
    const answerBody = await responseJson<{ answer: { correct: boolean; reason: string; word: string; frequency: string; ipa: string | null; meaning: string; example: string } }>(firstAnswer);
    expect(answerBody.answer).toMatchObject({ correct: true, word: firstWord, frequency: String(first.frequency), meaning: "paying close attention to details" });
    expect(answerBody.answer.example).toContain(firstWord);
    expect(answerBody.answer.reason.length).toBeGreaterThan(0);
    expect(d.prepare("SELECT answers, correct_answers FROM word_progress WHERE learner_id = ? AND expression_id = ?")
      .get(learner.learner.id, String(first.expression_id))).toEqual({ answers: 1, correct_answers: 1 });

    const replay = await responseJson(await answerRoute(post(submission), params(readiness.sessionId)));
    expect(replay).toEqual(answerBody);
    const changedReplay = await responseJson(await answerRoute(post({ ...submission, answer: "a later changed answer" }), params(readiness.sessionId)));
    expect(changedReplay).toEqual(answerBody);
    expect(d.prepare("SELECT COUNT(*) AS n FROM word_practice_events WHERE learner_id = ? AND expression_id = ?")
      .get(learner.learner.id, String(first.expression_id))).toEqual({ n: 1 });

    const reaction = await reactionRoute(post({ exerciseId, reaction: "already_know" }), params(readiness.sessionId));
    expect(reaction.status).toBe(200);
    expect(d.prepare("SELECT answers, correct_answers, status, real_use_count, real_use_days FROM word_progress WHERE learner_id = ? AND expression_id = ?")
      .get(learner.learner.id, String(first.expression_id))).toMatchObject({
      answers: 1, correct_answers: 1, status: "ready", real_use_count: 0, real_use_days: 0,
    });
    expect(d.prepare("SELECT COUNT(*) AS n FROM evidence_events WHERE learner_id = ? AND expression_id = ? AND kind = 'independent_writing'")
      .get(learner.learner.id, String(first.expression_id))).toEqual({ n: 0 });
    expect(d.prepare("SELECT COUNT(*) AS n FROM word_practice_events WHERE learner_id = ? AND expression_id = ? AND reaction = 'already_know'")
      .get(learner.learner.id, String(first.expression_id))).toEqual({ n: 1 });

    const issuedId = String(items[1].id);
    d.prepare("UPDATE practice_session_items SET status = 'issued', issued_at = ? WHERE id = ? AND learner_id = ?")
      .run(new Date().toISOString(), issuedId, learner.learner.id);
    const finished = await responseJson(await finishRoute(new Request("http://localhost", { method: "POST" }), params(readiness.sessionId)));
    expect(finished).toMatchObject({ sessionId: readiness.sessionId, answered: 1, correct: 1, total: 4, showToolsInvitation: true });
    const finishedAgain = await responseJson(await finishRoute(new Request("http://localhost", { method: "POST" }), params(readiness.sessionId)));
    expect(finishedAgain).toEqual(finished);
    expect(finishPracticeSession(learner.learner.id, readiness.sessionId)).toEqual(finished);
    expect(d.prepare("SELECT status FROM practice_session_items WHERE id = ? AND learner_id = ?")
      .get(issuedId, learner.learner.id)).toMatchObject({ status: "failed" });
    expect((await answerRoute(post({ exerciseId: issuedId, answer: "useful", usedHint: false }), params(readiness.sessionId))).status).toBe(409);
  });

  it("stores three hint levels and first-sight familiarity, then applies familiarity and reaction to later tasks", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "focus", meaning: "concentrate on something" });
    seedEngineWord(learner.learner.id, expressionId, "focus", "ready", 3);
    db().prepare("UPDATE word_progress SET answers = 0 WHERE learner_id = ? AND expression_id = ?")
      .run(learner.learner.id, expressionId);
    db().prepare(`INSERT INTO practice_word_data
      (learner_id, expression_id, origin, morphology, part_of_speech, collocations_json, translation, source, updated_at)
      VALUES (?, ?, 'From an old word for a hearth', 'A simple base form', 'verb', ?, NULL, 'starter', ?)`)
      .run(learner.learner.id, expressionId, JSON.stringify(["pay close attention", "keep a goal in view"]), new Date().toISOString());

    const first = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    await (await import("@/server/practice/sessions")).continuePracticePreparation(learner.learner.id, first.sessionId, { provider: "meta" });
    // Only a word that is still being learned gets the first-sight question.
    db().prepare("UPDATE word_progress SET status = 'learning' WHERE learner_id = ? AND expression_id = ?")
      .run(learner.learner.id, expressionId);
    const firstExercise = nextPracticeExercise(learner.learner.id, first.sessionId).exercise!;
    expect(db().prepare("SELECT expression_id FROM practice_session_items WHERE session_id = ?").get(first.sessionId))
      .toEqual({ expression_id: expressionId });
    expect(firstExercise).toMatchObject({ taskType: "cloze", familiarityQuestion: true });
    const hints = [];
    for (let level = 1; level <= 2; level += 1) {
      const result = await responseJson<{ level: number; hint: string; nextAvailable: boolean }>(
        await hintRoute(post({ exerciseId: firstExercise.exerciseId }), params(first.sessionId)),
      );
      hints.push(result.hint);
      expect(result).toMatchObject({ level, nextAvailable: level < 2 });
      expect(result.hint.toLowerCase()).not.toContain("focus");
    }
    expect(hints[0]).toContain("Origin:");
    expect(hints[0]).toContain("Word structure:");
    expect(hints[1]).toContain("Common phrases:");
    expect(hints.every((hint: string) => !hint.includes("concentrate on something"))).toBe(true);
    expect(db().prepare("SELECT hint_level, hint_used FROM practice_session_items WHERE id = ? AND learner_id = ?")
      .get(firstExercise.exerciseId, learner.learner.id)).toEqual({ hint_level: 2, hint_used: 1 });

    const familiarity = await responseJson<{ rating: string; recorded: boolean }>(await familiarityRoute(
      post({ exerciseId: firstExercise.exerciseId, rating: "know_not_using" }), params(first.sessionId),
    ));
    expect(familiarity).toEqual({ exerciseId: firstExercise.exerciseId, rating: "know_not_using", recorded: true });
    expect(db().prepare("SELECT rating FROM practice_word_familiarity WHERE learner_id = ? AND expression_id = ?")
      .get(learner.learner.id, expressionId)).toEqual({ rating: "know_not_using" });
    const firstAnswer = await responseJson<{ answer: { isNew: boolean } }>(await answerRoute(
      post({ exerciseId: firstExercise.exerciseId, answer: "focus", usedHint: true }), params(first.sessionId),
    ));
    expect(firstAnswer.answer.isNew).toBe(true);
    expect(finishPracticeSession(learner.learner.id, first.sessionId).showToolsInvitation).toBe(true);
    db().prepare("UPDATE word_progress SET next_at = NULL, answers = 2 WHERE learner_id = ? AND expression_id = ?")
      .run(learner.learner.id, expressionId);

    const second = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    await (await import("@/server/practice/sessions")).continuePracticePreparation(learner.learner.id, second.sessionId, { provider: "meta" });
    const secondExercise = nextPracticeExercise(learner.learner.id, second.sessionId).exercise!;
    expect(secondExercise).toMatchObject({ taskType: "define_in_own_words", answerMode: "output" });
    fetchMock.mockResolvedValueOnce(chatReply({
      checks: [
        { check: "Target sense understood", passed: true },
        { check: "Explanation semantically correct", passed: true },
        { check: "No meaning-distorting errors", passed: true },
      ],
      feedback: "That explanation matches the target meaning.",
      suggestedRewrite: "To concentrate on something.",
    }));
    const secondAnswer = await responseJson<{ answer: { isNew: boolean; availableFeedbackActions: string[] } }>(await answerRoute(post({
      exerciseId: secondExercise.exerciseId,
      answer: "Focus means to concentrate on something.",
      usedHint: false,
    }), params(second.sessionId)));
    expect(secondAnswer.answer).toMatchObject({ isNew: false, availableFeedbackActions: ["like_topic", "ai_verdict_disagreed"] });
    const scheduleBeforeFeedback = db().prepare(`SELECT answers, correct_answers, next_at FROM word_progress
      WHERE learner_id = ? AND expression_id = ?`).get(learner.learner.id, expressionId);
    for (const action of ["like_topic", "ai_verdict_disagreed"] as const) {
      expect(await responseJson(await feedbackRoute(post({ exerciseId: secondExercise.exerciseId, action }), params(second.sessionId))))
        .toEqual({ exerciseId: secondExercise.exerciseId, action, recorded: true });
    }
    expect(db().prepare(`SELECT action FROM practice_feedback_events
      WHERE learner_id = ? AND session_item_id = ? ORDER BY action`).all(learner.learner.id, secondExercise.exerciseId))
      .toEqual([{ action: "ai_verdict_disagreed" }, { action: "like_topic" }]);
    expect(db().prepare(`SELECT answers, correct_answers, next_at FROM word_progress
      WHERE learner_id = ? AND expression_id = ?`).get(learner.learner.id, expressionId)).toEqual(scheduleBeforeFeedback);
    await reactionRoute(post({ exerciseId: secondExercise.exerciseId, reaction: "too_hard" }), params(second.sessionId));
    expect(db().prepare("SELECT reaction, task_type FROM word_practice_events WHERE learner_id = ? AND expression_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(learner.learner.id, expressionId)).toMatchObject({ reaction: "too_hard", task_type: "define_in_own_words" });
    expect(finishPracticeSession(learner.learner.id, second.sessionId).showToolsInvitation).toBe(false);
    db().prepare("UPDATE word_progress SET next_at = NULL WHERE learner_id = ? AND expression_id = ?")
      .run(learner.learner.id, expressionId);
    db().prepare("DELETE FROM word_progress WHERE learner_id = ? AND expression_id != ?")
      .run(learner.learner.id, expressionId);
    db().prepare(`UPDATE word_practice_events SET reaction = 'too_hard'
      WHERE id = (SELECT id FROM word_practice_events WHERE learner_id = ? AND expression_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT 1)`)
      .run(learner.learner.id, expressionId);

    const third = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1, expressionId });
    await (await import("@/server/practice/sessions")).continuePracticePreparation(learner.learner.id, third.sessionId, { provider: "meta" });
    expect(nextPracticeExercise(learner.learner.id, third.sessionId).exercise?.taskType).toBe("cloze");
  });

  it("keeps actively used words on light practice while preserving the word adapter", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "careful" });
    seedEngineWord(learner.learner.id, expressionId, "careful", "active", 4);
    markInUse(learner.learner.id, expressionId);
    const requestId = crypto.randomUUID();
    const prepared = await responseJson<PracticeSessionReadiness>(await prepareRoute(post({ requestId, size: 1 })));
    expect(prepared).toMatchObject({ ready: 0, total: 1, status: "preparing", canStart: false });
    expect(harness.afterTasks).toHaveLength(1);
    await Promise.all(harness.afterTasks.splice(0).map((task) => task()));

    const ready = await responseJson<PracticeSessionReadiness>(
      await readinessRoute(new Request("http://localhost"), params(prepared.sessionId)),
    );
    expect(ready).toMatchObject({ ready: 1, total: 1, canStart: true, status: "ready" });
    const next = await responseJson<{ exercise: { exerciseId: string; rung: number; options: string[] | null } }>(
      await nextRoute(new Request("http://localhost"), params(prepared.sessionId)),
    );
    expect(next.exercise).toMatchObject({ rung: 3, taskType: "cloze", answerMode: "choice" });
    const answer = await responseJson<{ answer: { correct: boolean } }>(await answerRoute(
      post({ exerciseId: next.exercise.exerciseId, answer: "careful", usedHint: false }), params(prepared.sessionId),
    ));
    expect(answer.answer.correct).toBe(true);
    const progress = db().prepare("SELECT productive_answers FROM word_progress WHERE learner_id = ? AND expression_id = ?")
      .get(learner.learner.id, expressionId) as { productive_answers: number };
    expect(progress.productive_answers).toBe(0);
    expect(db().prepare("SELECT COUNT(*) AS n FROM practice_word_progress WHERE learner_id = ?").get(learner.learner.id)).toEqual({ n: 0 });
    const summary = await responseJson<{ answered: number; correct: number }>(
      await finishRoute(new Request("http://localhost", { method: "POST" }), params(prepared.sessionId)),
    );
    expect(summary).toMatchObject({ answered: 1, correct: 1 });
  });

  it("accepts I don't know on a choice item without awarding productive credit", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "careful", meaning: "paying attention" });
    seedEngineWord(learner.learner.id, expressionId, "careful", "learning", 1);
    const prepared = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    await (await import("@/server/practice/sessions")).continuePracticePreparation(
      learner.learner.id, prepared.sessionId, { provider: "meta" },
    );
    const next = nextPracticeExercise(learner.learner.id, prepared.sessionId);
    expect(next.exercise?.taskType).toBe("meaning_recognition");
    const response = await answerRoute(post({ exerciseId: next.exercise?.exerciseId, answer: "", usedHint: false, dontKnow: true }), params(prepared.sessionId));
    expect(response.status).toBe(200);
    const body = await responseJson(response) as { answer: { correct: boolean; correctAnswer?: string; example: string } };
    expect(body.answer).toMatchObject({ correct: false });
    // Wrong/revealed choice carries the correct option in its own field, and
    // the debrief always has a live example using the target word.
    expect(body.answer.correctAnswer).toBeTruthy();
    expect(body.answer.example.toLowerCase()).toContain("careful");
    const progress = db().prepare("SELECT productive_answers, consecutive_errors FROM word_progress WHERE learner_id = ? AND expression_id = ?")
      .get(learner.learner.id, expressionId) as { productive_answers: number; consecutive_errors: number };
    expect(progress).toEqual({ productive_answers: 0, consecutive_errors: 1 });
  });

  it("does not expose a different rung when a pool result violates the selected rung", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "careful", meaning: "paying attention" });
    seedEngineWord(learner.learner.id, expressionId, "careful", "active", 4);
    markInUse(learner.learner.id, expressionId);
    harness.fallbackRung = 1;
    const prepared = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    await (await import("@/server/practice/sessions")).continuePracticePreparation(
      learner.learner.id, prepared.sessionId, { provider: "meta" },
    );
    const next = nextPracticeExercise(learner.learner.id, prepared.sessionId);
    expect(next.status).toBe("waiting");
    expect(next.exercise).toBeNull();
    expect(db().prepare(`SELECT status, task_type FROM practice_session_items
      WHERE learner_id = ? AND session_id = ?`).get(learner.learner.id, prepared.sessionId))
      .toEqual({ status: "pending", task_type: "cloze" });
    expect(db().prepare("SELECT COUNT(*) AS n FROM word_practice_events WHERE learner_id = ? AND expression_id = ?")
      .get(learner.learner.id, expressionId)).toEqual({ n: 0 });
  });

  it("keeps the engine's rung snapshot while active words stay on light tasks", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "careful", meaning: "paying attention" });
    seedEngineWord(learner.learner.id, expressionId, "careful", "active", 6);
    markInUse(learner.learner.id, expressionId);
    const prepared = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    expect(db().prepare("SELECT start_rung FROM practice_session_items WHERE learner_id = ? AND session_id = ?")
      .get(learner.learner.id, prepared.sessionId)).toEqual({ start_rung: 6 });
    await (await import("@/server/practice/sessions")).continuePracticePreparation(
      learner.learner.id, prepared.sessionId, { provider: "meta" },
    );
    const next = nextPracticeExercise(learner.learner.id, prepared.sessionId);
    expect(next.exercise).toMatchObject({ rung: 3, taskType: "cloze" });
    const response = await answerRoute(
      post({ exerciseId: next.exercise?.exerciseId, answer: "careful", usedHint: false }),
      params(prepared.sessionId),
    );
    expect(response.status).toBe(200);
    expect(db().prepare("SELECT productive_answers FROM word_progress WHERE learner_id = ? AND expression_id = ?")
      .get(learner.learner.id, expressionId)).toEqual({ productive_answers: 0 });
    expect(db().prepare("SELECT rung, productive FROM word_practice_events WHERE learner_id = ? AND expression_id = ?")
      .get(learner.learner.id, expressionId)).toEqual({ rung: 3, productive: 0 });
  });

  it("does not let a stale failed worker terminalize its replacement lease", async () => {
    const learner = login();
    seedExpression(learner.learner.id, { text: "replacement" });
    const prepared = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    let release!: () => void;
    let started!: () => void;
    harness.waitForGeneration = new Promise<void>((resolve) => { release = resolve; });
    const generationStarted = new Promise<void>((resolve) => { started = resolve; });
    harness.generationStarted = started;
    harness.failGeneration = true;
    const work = (await import("@/server/practice/sessions")).continuePracticePreparation(
      learner.learner.id, prepared.sessionId, { provider: "meta" },
    );
    await generationStarted;
    const item = db().prepare("SELECT id, generation_id FROM practice_session_items WHERE learner_id = ? AND session_id = ?")
      .get(learner.learner.id, prepared.sessionId) as { id: string; generation_id: string };
    db().prepare("UPDATE practice_session_items SET generation_id = 'replacement-lease' WHERE id = ? AND learner_id = ?")
      .run(item.id, learner.learner.id);
    release();
    await work;
    expect(db().prepare("SELECT status, generation_id FROM practice_session_items WHERE id = ? AND learner_id = ?")
      .get(item.id, learner.learner.id)).toMatchObject({ status: "generating", generation_id: "replacement-lease" });
    expect(practiceSessionReadiness(learner.learner.id, prepared.sessionId).status).toBe("preparing");
  });

  it("keeps the rest of the round when one word fails, and logs the failure without learner text", async () => {
    const learner = login();
    const texts = ["bright-word", "broken-word", "calm-word"];
    for (const text of texts) {
      const { expressionId } = seedExpression(learner.learner.id, { text, meaning: `private meaning of ${text}` });
      seedEngineWord(learner.learner.id, expressionId, text, "active", 2);
      markInUse(learner.learner.id, expressionId);
    }
    const prepared = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 3 });
    expect(prepared.total).toBe(3);
    harness.failPoolCall = 2;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await continuePracticePreparation(learner.learner.id, prepared.sessionId, { provider: "meta" });
      const items = db().prepare(`SELECT id, status, exercise_json FROM practice_session_items
        WHERE learner_id = ? AND session_id = ? ORDER BY ordinal`).all(learner.learner.id, prepared.sessionId) as Array<{
          id: string; status: string; exercise_json: string;
        }>;
      expect(items.map((item) => item.status)).toEqual(["ready", "ready", "ready"]);
      expect(items.map((item) => (JSON.parse(item.exercise_json) as { isFallback: boolean }).isFallback)).toEqual([false, true, false]);
      const lines = warn.mock.calls.filter(([label]) => label === "[gloss] practice failure").map(([, body]) => String(body));
      expect(lines.map((line) => JSON.parse(line) as object)).toEqual([
        { step: "prepare_candidate", sessionId: prepared.sessionId, itemId: items[1].id, error: "Error" },
      ]);
      expect(lines.join(" ")).not.toMatch(/RAW_MODEL_FAILURE_DETAIL|private meaning|-word/);
    } finally { warn.mockRestore(); }
  });

  it("marks only the word whose fallback cannot be stored either", async () => {
    const learner = login();
    for (const text of ["first-word", "second-word"]) {
      const { expressionId } = seedExpression(learner.learner.id, { text, meaning: `meaning of ${text}` });
      seedEngineWord(learner.learner.id, expressionId, text, "active", 2);
    }
    const prepared = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 2 });
    const first = db().prepare("SELECT id FROM practice_session_items WHERE learner_id = ? AND session_id = ? ORDER BY ordinal LIMIT 1")
      .get(learner.learner.id, prepared.sessionId) as { id: string };
    db().exec(`CREATE TEMP TRIGGER refuse_one BEFORE UPDATE OF exercise_json ON practice_session_items
      WHEN NEW.id = '${first.id}' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    try {
      await continuePracticePreparation(learner.learner.id, prepared.sessionId, { provider: "meta" });
    } finally { db().exec("DROP TRIGGER refuse_one"); }
    expect(db().prepare("SELECT status FROM practice_session_items WHERE learner_id = ? AND session_id = ? ORDER BY ordinal")
      .all(learner.learner.id, prepared.sessionId)).toEqual([{ status: "failed" }, { status: "ready" }]);
    expect(practiceSessionReadiness(learner.learner.id, prepared.sessionId)).toMatchObject({ status: "ready", canStart: true });
    expect(nextPracticeExercise(learner.learner.id, prepared.sessionId).status).toBe("ready");
  });

  describe("one broken word never ends the round", () => {
    function seedRound(texts: string[]) {
      const learner = login();
      for (const text of texts) {
        const { expressionId } = seedExpression(learner.learner.id, { text, meaning: `private meaning of ${text}` });
        seedEngineWord(learner.learner.id, expressionId, text, "active", 2);
      }
      return learner;
    }
    function items(learnerId: string, sessionId: string) {
      return db().prepare(`SELECT id, status, word_text FROM practice_session_items
        WHERE learner_id = ? AND session_id = ? ORDER BY ordinal`).all(learnerId, sessionId) as Array<{ id: string; status: string; word_text: string }>;
    }
    function failureLines(warn: { mock: { calls: unknown[][] } }) {
      return warn.mock.calls.filter(([label]) => label === "[gloss] practice failure").map(([, body]) => String(body));
    }

    it("leaves out a word that cannot be planned and starts with the others", () => {
      const learner = seedRound(["bright-word", "broken-word", "calm-word"]);
      harness.planCalls = 0;
      harness.failPlanCall = 2;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const prepared = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 3 });
        expect(prepared.total).toBe(2);
        expect(items(learner.learner.id, prepared.sessionId)).toHaveLength(2);
        const lines = failureLines(warn);
        expect(lines.map((line) => JSON.parse(line) as object)).toEqual([
          { step: "plan_word", sessionId: prepared.sessionId, error: "TypeError" },
        ]);
        expect(lines.join(" ")).not.toMatch(/RAW_PLANNING_DETAIL|private|-word/);
      } finally {
        harness.failPlanCall = null;
        warn.mockRestore();
      }
    });

    it("treats damaged word notes as missing instead of refusing the round", async () => {
      const learner = seedRound(["bright-word", "broken-word"]);
      const { id } = db().prepare("SELECT id FROM expressions WHERE learner_id = ? AND text = 'broken-word'")
        .get(learner.learner.id) as { id: string };
      db().prepare(`INSERT INTO practice_word_data
        (learner_id, expression_id, collocations_json, confusables_json, source, updated_at)
        VALUES (?, ?, 'private notes', '{', 'fallback', ?)`).run(learner.learner.id, id, new Date().toISOString());
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const prepared = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 2 });
        expect(prepared.total).toBe(2);
        await continuePracticePreparation(learner.learner.id, prepared.sessionId, { provider: "meta" });
        expect(items(learner.learner.id, prepared.sessionId).map((item) => item.status)).toEqual(["ready", "ready"]);
        expect(failureLines(warn).length).toBeGreaterThan(0);
        expect(failureLines(warn).join(" ")).not.toMatch(/private|-word/);
      } finally { warn.mockRestore(); }
    });

    it.each(["ready", "issued"])("goes past a stored task that cannot be read (%s)", async (status) => {
      const learner = seedRound(["bright-word", "calm-word"]);
      const prepared = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 2 });
      await continuePracticePreparation(learner.learner.id, prepared.sessionId, { provider: "meta" });
      const [first, second] = items(learner.learner.id, prepared.sessionId);
      db().prepare("UPDATE practice_session_items SET exercise_json = '{private broken task', status = ? WHERE id = ?")
        .run(status, first.id);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        // A reload looks the open round up first.
        expect(findActivePracticeSession(learner.learner.id)?.sessionId).toBe(prepared.sessionId);
        const next = nextPracticeExercise(learner.learner.id, prepared.sessionId);
        expect(next.status).toBe("ready");
        expect(next.exercise?.exerciseId).toBe(second.id);
        expect(items(learner.learner.id, prepared.sessionId).map((item) => item.status)).toEqual(["failed", "issued"]);
        const lines = failureLines(warn);
        expect(lines.map((line) => JSON.parse(line) as object)).toEqual([
          { step: "serve_word", sessionId: prepared.sessionId, itemId: first.id, error: "SyntaxError" },
        ]);
        expect(lines.join(" ")).not.toMatch(/private|-word/);
        submitPracticeAnswer(learner.learner.id, prepared.sessionId, {
          exerciseId: second.id, answer: "", usedHint: false, dontKnow: true,
        });
        expect(nextPracticeExercise(learner.learner.id, prepared.sessionId)).toMatchObject({ status: "complete", exercise: null });
        expect(finishPracticeSession(learner.learner.id, prepared.sessionId)).toMatchObject({ answered: 1 });
      } finally { warn.mockRestore(); }
    });

    it("ends the round instead of waiting when no stored task can be read", async () => {
      const learner = seedRound(["bright-word"]);
      const prepared = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
      await continuePracticePreparation(learner.learner.id, prepared.sessionId, { provider: "meta" });
      db().prepare("UPDATE practice_session_items SET exercise_json = '{' WHERE session_id = ?").run(prepared.sessionId);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        expect(nextPracticeExercise(learner.learner.id, prepared.sessionId)).toMatchObject({ status: "complete", exercise: null });
        expect(practiceSessionReadiness(learner.learner.id, prepared.sessionId).status).toBe("failed");
      } finally { warn.mockRestore(); }
    });
  });

  it("shows the right option after a wrong choice, and an example after I don't know on a fallback", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "rule out", meaning: "decide that something is impossible or not an option" });
    seedEngineWord(learner.learner.id, expressionId, "rule out", "active", 1);
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    const choice = nextPracticeExercise(learner.learner.id, session.sessionId).exercise!;
    expect(choice.answerMode).toBe("choice");
    const wrong = choice.options!.find((option) => option !== "rule out" && !option.startsWith("decide"))!;
    const missed = submitPracticeAnswer(learner.learner.id, session.sessionId, {
      exerciseId: choice.exerciseId, answer: wrong, usedHint: false,
    }).answer;
    expect(missed.correct).toBe(false);
    expect(["rule out", "decide that something is impossible or not an option"]).toContain(missed.correctAnswer);
    expect(missed.example).toMatch(/rule out/i);

    // A failed generation leaves an exercise without any sentence of its own.
    const other = login();
    const { expressionId: secondId } = seedExpression(other.learner.id, { text: "go off", meaning: "start ringing suddenly" });
    seedEngineWord(other.learner.id, secondId, "go off", "active", 1);
    harness.failGeneration = true;
    const second = preparePracticeSession(other.learner, { requestId: crypto.randomUUID(), size: 1 });
    await continuePracticePreparation(other.learner.id, second.sessionId, { provider: "meta" });
    const explain = nextPracticeExercise(other.learner.id, second.sessionId).exercise!;
    expect(explain.isFallback).toBe(true);
    const revealed = submitPracticeAnswer(other.learner.id, second.sessionId, {
      exerciseId: explain.exerciseId, answer: "", usedHint: false, dontKnow: true,
    }).answer;
    expect(revealed.example).toBe("The alarm went off at six this morning.");
    const replayed = submitPracticeAnswer(other.learner.id, second.sessionId, {
      exerciseId: explain.exerciseId, answer: "", usedHint: false, dontKnow: true,
    }).answer;
    expect(replayed.example).toBe(revealed.example);
  });

  it("keeps learner isolation and never returns provider error text from preparation", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "distinct" });
    const other = login();
    const id = crypto.randomUUID();
    const prepared = preparePracticeSession(learner.learner, { requestId: id, size: 1 });
    expect(() => practiceSessionReadiness(other.learner.id, prepared.sessionId)).toThrow();
    expect(PracticeSessionReadiness.safeParse(prepared).success).toBe(true);

    // Use the signed-in learner's own word for the API error containment check.
    expect(expressionId).toBeTruthy();
    harness.failGeneration = true;
    const failureLearner = login();
    seedExpression(failureLearner.learner.id, { text: "failure case" });
    const response = await prepareRoute(post({ requestId: crypto.randomUUID(), size: 1 }));
    const body = await responseJson<Record<string, unknown>>(response);
    expect(JSON.stringify(body)).not.toContain("RAW_MODEL_FAILURE_DETAIL");
    expect(harness.afterTasks).toHaveLength(1);
    await Promise.all(harness.afterTasks.splice(0).map((task) => task()));

    const failedId = String(body.sessionId);
    const failed = await readinessRoute(new Request("http://localhost"), params(failedId));
    const failedBody = await responseJson<Record<string, unknown>>(failed);
    // The word gets its fallback exercise instead of failing the round.
    expect(failedBody.status).toBe("ready");
    expect(JSON.stringify(failedBody)).not.toContain("RAW_MODEL_FAILURE_DETAIL");
    expect(nextPracticeExercise(learner.learner.id, prepared.sessionId)).toEqual({
      status: "waiting", exercise: null, pendingFamiliarity: null,
    });
  });
});

describe("lesson around the words of the day", () => {
  type LessonRow = { id: string; word: string; kind: string; answerMode: string; isFallback: boolean; isWordOfDay: boolean; situation: string | null };

  // Three saved words the learner knows but does not use become today's words.
  // Three fresh saved words and two active words complete the eight places.
  function seedLearnerDay() {
    const learner = login();
    const ids = Array.from({ length: 8 }, (_, index) => {
      const text = `day-word-${index + 1}`;
      const { expressionId } = seedExpression(learner.learner.id, { text, meaning: `sense number ${index + 1}` });
      if (index < 3) {
        db().prepare("UPDATE expressions SET familiarity = 'known_unused' WHERE id = ? AND learner_id = ?")
          .run(expressionId, learner.learner.id);
      } else if (index >= 6) {
        seedEngineWord(learner.learner.id, expressionId, text, "active", 4);
        const insertEvidence = db().prepare(`INSERT INTO evidence_events
          (id, learner_id, expression_id, kind, created_at, document_id)
          VALUES (?, ?, ?, 'independent_writing', ?, ?)`);
        for (const daysAgo of [7, 4]) {
          insertEvidence.run(newId(), learner.learner.id, expressionId,
            new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString(), newId());
        }
      }
      return expressionId;
    });
    return { learner, ids };
  }

  function dailyIds(learner: ReturnType<typeof login>) {
    return wordsOfTheDay(learner.learner).words.map((word) => word.id);
  }

  async function prepareLesson(learner: ReturnType<typeof login>, now?: Date, config = getConfig()) {
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID() }, { now, config });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" }, { config });
    const rows = (db().prepare(`SELECT expression_id, word_text, task_type, exercise_json FROM practice_session_items
      WHERE learner_id = ? AND session_id = ? ORDER BY ordinal`)
      .all(learner.learner.id, session.sessionId) as Array<{
        expression_id: string; word_text: string; task_type: string; exercise_json: string | null;
      }>).map((row): LessonRow => {
        const exercise = JSON.parse(String(row.exercise_json)) as {
          answerMode?: string; isFallback?: boolean; isWordOfDay?: boolean; situation?: string | null;
        };
        return {
          id: row.expression_id,
          word: row.word_text,
          kind: effectiveTaskType(row),
          answerMode: String(exercise.answerMode),
          isFallback: exercise.isFallback === true,
          isWordOfDay: exercise.isWordOfDay === true,
          situation: exercise.situation ?? null,
        };
      });
    return { sessionId: session.sessionId, rows };
  }

  const ownSentencePositions = (rows: LessonRow[]) =>
    rows.flatMap((row, index) => row.kind === "use_in_sentence" ? [index + 1] : []);

  function expectNoLongRun(rows: LessonRow[]) {
    for (let index = 2; index < rows.length; index += 1) {
      expect(new Set(rows.slice(index - 2, index + 1).map((row) => row.kind)).size, rows.map((row) => row.kind).join()).toBeGreaterThan(1);
    }
  }

  function expectLessonShape(rows: LessonRow[], ownCount: number) {
    expect(rows).toHaveLength(8);
    const positions = ownSentencePositions(rows);
    expect(positions).toHaveLength(ownCount);
    expectNoLongRun(rows);
    // Easy first: the round opens with a choice, and own sentences come after
    // the first tasks.
    expect(rows[0].answerMode).toBe("choice");
    if (ownCount > 0) expect(positions[0]).toBeGreaterThanOrEqual(5);
    if (ownCount > 0) {
      expect(positions.at(-1)).toBe(8);
      expect(rows.at(-1)).toMatchObject({ kind: "use_in_sentence", answerMode: "output" });
    }
    // Every other task is a quick one: choose, fill in, recall or a word combination.
    expect(rows.filter((row) => row.kind !== "use_in_sentence").every((row) => row.answerMode !== "output")).toBe(true);
  }

  function printLesson(title: string, rows: LessonRow[], daily: string[], used: string[]) {
    if (!process.env.PRINT_LESSON_SAMPLES) return;
    const mark = (row: LessonRow) => used.includes(row.id) ? " (word of the day, used today)"
      : daily.includes(row.id) ? " (word of the day)" : "";
    console.log([`Lesson sample: ${title}`, ...rows.map((row, index) =>
      `  ${index + 1}. ${row.kind.padEnd(20)} ${row.word}${mark(row)}`)].join("\n"));
  }

  function useToday(learner: ReturnType<typeof login>, wordIds: string[], now = new Date()) {
    recordOwnUse(learner.learner, { wordIds, documentId: `own-text-${crypto.randomUUID()}` }, { now });
  }

  it("explains unused words of the day with a plain unused-today reason", async () => {
    const { learner } = seedLearnerDay();
    const daily = dailyIds(learner);
    const { sessionId } = await prepareLesson(learner);
    const items = db().prepare(`SELECT expression_id, task_type, why, exercise_json
      FROM practice_session_items WHERE learner_id = ? AND session_id = ? ORDER BY ordinal`)
      .all(learner.learner.id, sessionId) as Array<{
        expression_id: string; task_type: string; why: string; exercise_json: string | null;
      }>;
    const wordOfDay = (item: { exercise_json: string | null }) => {
      try {
        return (JSON.parse(String(item.exercise_json)) as { isWordOfDay?: boolean }).isWordOfDay === true;
      } catch {
        return false;
      }
    };
    const own = items.filter(wordOfDay);
    expect(own.length).toBeGreaterThan(0);
    for (const item of own) {
      expect(daily).toContain(item.expression_id);
      expect(item.why).toBe("This is a word of the day you have not used on your own today.");
    }
    for (const item of items.filter((candidate) => !wordOfDay(candidate))) {
      expect(item.why).not.toBe("This is a word of the day you have not used on your own today.");
    }
  });

  it("gives each of three unused words of the day an own-sentence task near the end", async () => {
    const { learner, ids } = seedLearnerDay();
    const daily = dailyIds(learner);
    expect(new Set(daily)).toEqual(new Set(ids.slice(0, 3)));

    const { rows } = await prepareLesson(learner);
    printLesson("three unused words of the day", rows, daily, []);
    expectLessonShape(rows, 3);
    expect(ownSentencePositions(rows)).toEqual([5, 7, 8]);
    expect(new Set(rows.filter((row) => row.kind === "use_in_sentence").map((row) => row.id))).toEqual(new Set(daily));
  });

  it("gives two own-sentence tasks when one word of the day was already used today", async () => {
    const { learner } = seedLearnerDay();
    const daily = dailyIds(learner);
    useToday(learner, [daily[0]]);
    expect(wordsOfTheDay(learner.learner).words.filter((word) => word.usedToday).map((word) => word.id)).toEqual([daily[0]]);

    const { rows } = await prepareLesson(learner);
    printLesson("one word of the day used today", rows, daily, [daily[0]]);
    expectLessonShape(rows, 2);
    expect(ownSentencePositions(rows)).toEqual([7, 8]);
    expect(rows.filter((row) => row.kind === "use_in_sentence").map((row) => row.id).sort())
      .toEqual(daily.slice(1).sort());
  });

  it("gives one own-sentence task when one unused word of the day remains", async () => {
    const { learner } = seedLearnerDay();
    const daily = dailyIds(learner);
    useToday(learner, daily.slice(0, 2));

    const { rows } = await prepareLesson(learner);
    printLesson("one unused word of the day", rows, daily, daily.slice(0, 2));
    expectLessonShape(rows, 1);
    expect(ownSentencePositions(rows)).toEqual([8]);
    expect(rows[7]).toMatchObject({ isFallback: false, isWordOfDay: true });
    expect(rows[7].situation).toBeTruthy();
  });

  it("keeps every task quick when all words of the day were used today", async () => {
    const { learner } = seedLearnerDay();
    const daily = dailyIds(learner);
    useToday(learner, daily);

    const { rows } = await prepareLesson(learner);
    printLesson("all words of the day used today", rows, daily, daily);
    expectLessonShape(rows, 0);
    expect(rows.every((row) => row.answerMode !== "output")).toBe(true);
  });

  it("tries the next situation when one does not fit the word, and logs why", async () => {
    const { learner } = seedLearnerDay();
    harness.situationQualityChecks = [false];
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);

    const { rows } = await prepareLesson(learner);
    printLesson("three daily own-sentence tasks with open-answer quality judgments", rows, dailyIds(learner), []);
    expectLessonShape(rows, 3);
    expect(ownSentencePositions(rows)).toEqual([5, 7, 8]);
    const ownTasks = rows.filter((row) => row.kind === "use_in_sentence");
    expect(ownTasks.every((row) => !row.isFallback && row.isWordOfDay && row.situation)).toBe(true);
    expect(harness.qualityInputs.filter((input) => input.situation)).toHaveLength(4);
    const lines = info.mock.calls.filter(([label]) => label === "[gloss] practice task not shown").map(([, body]) => JSON.parse(String(body)));
    info.mockRestore();
    expect(lines).toEqual([{
      step: "quality_check", sessionId: expect.any(String), itemId: expect.any(String),
      taskType: "use_in_sentence", reasons: ["situation_does_not_fit"],
    }]);
  });

  it("rebuilds an introduction-prepared lesson after a daily word is used", async () => {
    const { learner } = seedLearnerDay();
    const now = new Date();
    const daily = dailyIds(learner);
    const prepared = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID() }, { now });
    const planned = db().prepare(`SELECT exercise_json FROM practice_session_items
      WHERE learner_id = ? AND session_id = ?`).all(learner.learner.id, prepared.sessionId) as Array<{ exercise_json: string | null }>;

    useToday(learner, [daily[0]], now);
    expect(findActivePracticeSession(learner.learner.id, { db: db(), now })).toBeNull();
    expect(planned.filter(({ exercise_json }) => exercise_json !== null
      && JSON.parse(exercise_json).isWordOfDay === true)).toHaveLength(3);
    expect(db().prepare("SELECT status FROM practice_sessions WHERE id = ? AND learner_id = ?")
      .get(prepared.sessionId, learner.learner.id)).toEqual({ status: "failed" });

    const rebuilt = await prepareLesson(learner, now);
    printLesson("introduction-prepared after one daily word was used", rebuilt.rows, daily, [daily[0]]);
    expect(rebuilt.rows.length).toBeGreaterThanOrEqual(2);
    const ownRows = rebuilt.rows.filter((row) => row.kind === "use_in_sentence");
    expect(ownRows.map((row) => row.id).sort()).toEqual(daily.slice(1).sort());
    const positions = ownSentencePositions(rebuilt.rows);
    expect(positions).toHaveLength(2);
    expectNoLongRun(rebuilt.rows);
    expect(rebuilt.rows.at(-1)).toMatchObject({ kind: "use_in_sentence", answerMode: "output" });
    expect(rebuilt.rows.filter((row) => row.kind !== "use_in_sentence").every((row) => row.answerMode !== "output")).toBe(true);
  });

  it("keeps a prepared lesson when a daily word only gets help or a wrong own word, but not own use", async () => {
    const { learner } = seedLearnerDay();
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const daily = dailyIds(learner);
    const prepared = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID() }, { now });
    const report = (kind: "assisted_use" | "own_word_wrong" | "independent_writing", programKind: "mail" | "chat" | "browser") =>
      recordAppLearningEvents(learner.learner, { events: [{ wordId: daily[0], kind, day, programKind }] }, { db: db(), now });

    // Help from a suggestion and a wrong own word are not own use of the word.
    report("assisted_use", "mail");
    report("own_word_wrong", "chat");
    expect(findActivePracticeSession(learner.learner.id, { db: db(), now })?.sessionId).toBe(prepared.sessionId);

    report("independent_writing", "browser");
    expect(findActivePracticeSession(learner.learner.id, { db: db(), now })).toBeNull();
  });

  it("keeps the engine's lesson when there are no words of the day", async () => {
    const { learner } = seedLearnerDay();
    withoutWordsOfTheDay(learner.learner.id);
    expect(dailyIds(learner)).toEqual([]);
    const now = new Date();
    db().exec("SAVEPOINT engine_choice");
    const engineOrder = pickSessionWords(learner.learner.id, 8, { db: db(), now }).map((word) => word.expressionId);
    db().exec("ROLLBACK TO engine_choice");
    db().exec("RELEASE engine_choice");

    const { rows } = await prepareLesson(learner, now);
    expect(rows.map((row) => row.id).sort()).toEqual([...engineOrder].sort());
    expectNoLongRun(rows);
    expect(ownSentencePositions(rows)).toEqual([]);
  });

  it("keeps the engine's lesson when the model that scores a free sentence is unavailable", async () => {
    const { learner } = seedLearnerDay();
    const config = getConfig();
    const unavailableConfig = {
      ...config,
      openRouter: { ...config.openRouter, apiKey: undefined },
      dailyBudgetMicros: 1_000_000_000,
      periodBudgetMicros: 1_000_000_000,
    };
    const today = wordsOfTheDay(learner.learner);
    expect(today.words).toHaveLength(3);
    const now = new Date();
    const rowsFor = (sessionId: string) => db().prepare(`SELECT expression_id AS id, task_type AS kind
      FROM practice_session_items WHERE learner_id = ? AND session_id = ? ORDER BY ordinal`)
      .all(learner.learner.id, sessionId);

    // Build the old composition with the daily list removed inside a savepoint,
    // then compare it byte-for-byte to the day-enabled route with that model missing.
    db().exec("SAVEPOINT baseline_without_daily");
    db().prepare("DELETE FROM daily_words WHERE learner_id = ? AND day = ?").run(learner.learner.id, today.day);
    db().prepare("DELETE FROM daily_word_days WHERE learner_id = ? AND day = ?").run(learner.learner.id, today.day);
    const baseline = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID() }, { now, config: unavailableConfig });
    const baselineRows = rowsFor(baseline.sessionId);
    db().exec("ROLLBACK TO baseline_without_daily");
    db().exec("RELEASE baseline_without_daily");

    const withoutModel = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID() }, { now, config: unavailableConfig });
    expect(rowsFor(withoutModel.sessionId)).toEqual(baselineRows);
  });

  it("accepts a spoken sentence as the last answer and never makes the word active", async () => {
    const { learner } = seedLearnerDay();
    const daily = dailyIds(learner);
    const { sessionId, rows } = await prepareLesson(learner);
    expectLessonShape(rows, 3);
    const lastWord = rows[7];
    const state = () => db().prepare(`SELECT status, real_use_count, real_use_days FROM word_progress
      WHERE learner_id = ? AND expression_id = ?`).get(learner.learner.id, lastWord.id);
    const ownUses = () => db().prepare("SELECT COUNT(*) AS n FROM word_use_events WHERE learner_id = ?")
      .get(learner.learner.id);
    const before = { state: state(), ownUses: ownUses() };
    expect(before.state).toMatchObject({ status: "ready", real_use_count: 0 });

    // The quick tasks and the first two sentences are skipped with "I don't know".
    for (let index = 0; index < 7; index += 1) {
      const exercise = nextPracticeExercise(learner.learner.id, sessionId).exercise!;
      const response = await answerRoute(post({ exerciseId: exercise.exerciseId, answer: "", usedHint: false, dontKnow: true }),
        params(sessionId));
      expect(response.status).toBe(200);
    }
    const last = nextPracticeExercise(learner.learner.id, sessionId).exercise!;
    expect(last).toMatchObject({ taskType: "use_in_sentence", answerMode: "output" });
    fetchMock.mockClear();
    const spoken = `i used ${lastWord.word} when we talked about the plan`;
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ transcript: spoken, audioDurationMs: 1000 }), { status: 200 }));
    const form = new FormData();
    form.append("attemptId", last.exerciseId);
    form.append("audio", new Blob([makeWav({ seconds: 1 }) as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "answer.wav");
    const encoded = new Response(form);
    const contentType = encoded.headers.get("content-type") ?? "";
    const audioBody = new Uint8Array(await encoded.arrayBuffer());
    const transcribed = await transcribeRoute(new Request("http://localhost/api/speech/transcribe", {
      method: "POST",
      body: audioBody,
      headers: { "content-type": contentType, "content-length": String(audioBody.byteLength) },
    }));
    expect(transcribed.status).toBe(200);
    const transcript = await responseJson<{ attemptId: string; text: string; durationSeconds: number }>(transcribed);
    expect(transcript).toEqual({ attemptId: last.exerciseId, text: spoken, durationSeconds: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(chatReply({
      checks: [
        { check: "Word used in correct sense", passed: true },
        { check: "Part of speech correct", passed: true },
        { check: "Grammar acceptable", passed: true },
        { check: "Collocations and prepositions natural", passed: true },
      ],
      feedback: "The word fits the sentence.",
      suggestedRewrite: `I used ${lastWord.word} when we talked about the plan.`,
    }));
    const body = await responseJson<{ answer: { correct: boolean; aiVerdict: string } }>(
      await answerRoute(post({ exerciseId: last.exerciseId, answer: transcript.text, usedHint: false }), params(sessionId)),
    );
    expect(body.answer).toMatchObject({ correct: true, aiVerdict: "pass" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(db().prepare(`SELECT submitted_answer FROM practice_session_items
      WHERE learner_id = ? AND session_id = ? AND id = ?`)
      .get(learner.learner.id, sessionId, last.exerciseId)).toEqual({ submitted_answer: spoken });

    expect(state()).toEqual(before.state);
    expect(ownUses()).toEqual(before.ownUses);
    expect(wordsOfTheDay(learner.learner).words.filter((word) => word.usedToday)).toEqual([]);
    expect(daily).toContain(lastWord.id);
  });

  it("offers unused words of the day again after the learner answered the lesson", async () => {
    const { learner } = seedLearnerDay();
    const daily = dailyIds(learner);
    const first = await prepareLesson(learner);
    for (let index = 0; index < 8; index += 1) {
      const exercise = nextPracticeExercise(learner.learner.id, first.sessionId).exercise!;
      await answerRoute(post({ exerciseId: exercise.exerciseId, answer: "", usedHint: false, dontKnow: true }),
        params(first.sessionId));
    }
    finishPracticeSession(learner.learner.id, first.sessionId);
    // Keep the second round full with fresh engine words so this isolates
    // whether the first lesson answer excluded still-unused daily words.
    for (let index = 0; index < 8; index += 1) {
      const text = `second-round-${index + 1}`;
      const { expressionId } = seedExpression(learner.learner.id, { text, meaning: `meaning of ${text}` });
      seedEngineWord(learner.learner.id, expressionId, text, "ready", 4);
    }

    const second = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID() });
    const secondRows = db().prepare(`SELECT expression_id AS id, task_type AS kind
      FROM practice_session_items WHERE learner_id = ? AND session_id = ? ORDER BY ordinal`)
      .all(learner.learner.id, second.sessionId) as Array<{ id: string; kind: string }>;
    // The same words again, on an easier task: the learner did not know them.
    expect(secondRows).toHaveLength(8);
    const again = secondRows.filter((row) => daily.includes(row.id));
    expect(again).toHaveLength(3);
    expect(again.map((row) => row.kind)).not.toContain("define_in_own_words");
    expect(again.map((row) => row.kind)).not.toContain("use_in_sentence");
  });
});

describe("skipping a task and the per-word round summary", () => {
  const finish = async (sessionId: string) => responseJson<{
    answered: number; skipped?: number; correct: number;
    words: Array<{ word: string; outcome?: string; note?: string; comesBackText: string; checked: boolean; status: string }>;
  }>(await finishRoute(new Request("http://localhost", { method: "POST" }), params(sessionId)));

  it("stores a skip as a skip: no attempt, no schedule change, not a miss", async () => {
    const prepared = await prepareOutputExercise();
    const learnerId = prepared.learner.learner.id;
    const before = db().prepare("SELECT status, rung, answers, next_at, consecutive_errors FROM word_progress WHERE learner_id = ? AND expression_id = ?")
      .get(learnerId, prepared.expressionId);

    const response = await answerRoute(post({
      exerciseId: prepared.exercise.exerciseId, answer: "", usedHint: false, skipped: true,
    }), params(prepared.sessionId));
    const body = await responseJson<{ answer: { skipped?: boolean; allowedReactions: string[] } }>(response);

    expect(response.status).toBe(200);
    expect(body.answer.skipped).toBe(true);
    expect(body.answer.allowedReactions).toEqual([]);
    expect(db().prepare("SELECT status, rung, answers, next_at, consecutive_errors FROM word_progress WHERE learner_id = ? AND expression_id = ?")
      .get(learnerId, prepared.expressionId)).toEqual(before);
    expect(db().prepare("SELECT COUNT(*) AS n FROM word_practice_events WHERE learner_id = ?").get(learnerId)).toEqual({ n: 0 });
    expect(db().prepare("SELECT COUNT(*) AS n FROM practice_output_claims WHERE learner_id = ?").get(learnerId)).toEqual({ n: 0 });
    // No model was asked to judge a skipped task.
    expect(fetchMock).not.toHaveBeenCalled();

    // Repeating the request returns the stored skip.
    const again = await answerRoute(post({
      exerciseId: prepared.exercise.exerciseId, answer: "", usedHint: false, skipped: true,
    }), params(prepared.sessionId));
    expect((await responseJson<{ answer: { skipped?: boolean } }>(again)).answer.skipped).toBe(true);

    const summary = await finish(prepared.sessionId);
    expect(summary).toMatchObject({ answered: 0, correct: 0, skipped: 1 });
    expect(summary.words).toEqual([expect.objectContaining({
      word: "resolve", outcome: "skipped", note: "Skipped", checked: false, status: "ready",
    })]);
  });

  it("rejects a request that is both skipped and not known", async () => {
    const prepared = await prepareOutputExercise();
    const response = await answerRoute(post({
      exerciseId: prepared.exercise.exerciseId, answer: "", usedHint: false, skipped: true, dontKnow: true,
    }), params(prepared.sessionId));
    expect(response.status).toBe(400);
  });

  it("a skipped word is offered again in the next round, a miss too", async () => {
    const prepared = await prepareOutputExercise();
    const learnerId = prepared.learner.learner.id;
    await answerRoute(post({ exerciseId: prepared.exercise.exerciseId, answer: "", usedHint: false, skipped: true }),
      params(prepared.sessionId));
    finishPracticeSession(learnerId, prepared.sessionId);
    const next = preparePracticeSession(prepared.learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    const rows = db().prepare("SELECT word_text FROM practice_session_items WHERE learner_id = ? AND session_id = ?")
      .all(learnerId, next.sessionId);
    expect(rows).toEqual([{ word_text: "resolve" }]);
  });

  it("a miss comes back within the hour and the summary says so", async () => {
    const prepared = await prepareOutputExercise();
    const learnerId = prepared.learner.learner.id;
    await answerRoute(post({ exerciseId: prepared.exercise.exerciseId, answer: "", usedHint: false, dontKnow: true }),
      params(prepared.sessionId));
    const row = db().prepare("SELECT next_at FROM word_progress WHERE learner_id = ? AND expression_id = ?")
      .get(learnerId, prepared.expressionId) as { next_at: string };
    expect(Date.parse(row.next_at) - Date.now()).toBeLessThanOrEqual(11 * 60_000);

    const summary = await finish(prepared.sessionId);
    expect(summary.skipped).toBeUndefined();
    expect(summary.words).toEqual([expect.objectContaining({
      word: "resolve", outcome: "missed", note: "You did not know it yet", comesBackText: "later today", checked: true,
    })]);
  });
});

describe("a word saved from the learner's own text joins the open round", () => {
  async function openRound(size = 1) {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "resolve", meaning: "find a solution to a problem" });
    seedEngineWord(learner.learner.id, expressionId, "resolve", "ready", 3);
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    return { learner, session };
  }
  const items = (learnerId: string, sessionId: string) => db().prepare(
    "SELECT word_text, ordinal, status FROM practice_session_items WHERE learner_id = ? AND session_id = ? ORDER BY ordinal",
  ).all(learnerId, sessionId);

  it("adds a captured word with a meaning to the unfinished round", async () => {
    const { learner, session } = await openRound();
    const response = await captureRoute(post({ text: "carry out", meaning: "do or complete a task" }));
    expect(response.status).toBe(200);

    expect(items(learner.learner.id, session.sessionId)).toEqual([
      { word_text: "resolve", ordinal: 0, status: "ready" },
      { word_text: "carry out", ordinal: 1, status: "pending" },
    ]);
    const readiness = findActivePracticeSession(learner.learner.id);
    expect(readiness).toMatchObject({ sessionId: session.sessionId, total: 2 });

    // The round stays usable: the new word is prepared and offered after the first task.
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    const first = nextPracticeExercise(learner.learner.id, session.sessionId).exercise!;
    await answerRoute(post({ exerciseId: first.exerciseId, answer: "", usedHint: false, skipped: true }), params(session.sessionId));
    const second = nextPracticeExercise(learner.learner.id, session.sessionId);
    expect(second.status).toBe("ready");
    expect(second.exercise?.exerciseId).not.toBe(first.exerciseId);
  });

  it("prepares a word added after the round was fully prepared, without any manual call", async () => {
    const { learner, session } = await openRound();
    await captureRoute(post({ text: "carry out", meaning: "do or complete a task" }));
    harness.afterTasks = [];

    const first = nextPracticeExercise(learner.learner.id, session.sessionId).exercise!;
    await answerRoute(post({ exerciseId: first.exerciseId, answer: "", usedHint: false, skipped: true }), params(session.sessionId));

    // The learner now waits for the new word: the next route itself starts its preparation.
    const ready = await (await nextRoute(new Request("http://localhost"), params(session.sessionId))).json();
    expect(ready).toMatchObject({ status: "ready", exercise: { isFallback: false } });
  });

  it("adds an accepted editor word the same way", async () => {
    const { learner, session } = await openRound();
    const { expressionId } = seedExpression(learner.learner.id, { text: "bring up", meaning: "raise a subject" });
    expect(addSavedWordToOpenRound(learner.learner.id, expressionId)).toBe("added");
    expect(items(learner.learner.id, session.sessionId).map((row) => (row as { word_text: string }).word_text))
      .toEqual(["resolve", "bring up"]);
    // Asking twice never adds the word twice.
    expect(addSavedWordToOpenRound(learner.learner.id, expressionId)).toBe("not_eligible");
  });

  it("leaves a full round alone", async () => {
    const { learner, session } = await openRound();
    db().prepare("UPDATE practice_sessions SET total = 8 WHERE id = ?").run(session.sessionId);
    const { expressionId } = seedExpression(learner.learner.id, { text: "bring up", meaning: "raise a subject" });
    expect(addSavedWordToOpenRound(learner.learner.id, expressionId)).toBe("full");
  });

  it("does nothing when no round is open, or the round is finished", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "bring up", meaning: "raise a subject" });
    expect(addSavedWordToOpenRound(learner.learner.id, expressionId)).toBe("no_open_round");
    const opened = await openRound();
    finishPracticeSession(opened.learner.learner.id, opened.session.sessionId);
    const other = seedExpression(opened.learner.learner.id, { text: "carry out", meaning: "do a task" });
    expect(addSavedWordToOpenRound(opened.learner.learner.id, other.expressionId)).toBe("no_open_round");
  });

  it("does not add a word that has no meaning yet", async () => {
    const { learner } = await openRound();
    const { expressionId } = seedExpression(learner.learner.id, { text: "carry out", meaning: "" });
    expect(addSavedWordToOpenRound(learner.learner.id, expressionId)).toBe("not_eligible");
  });

  it("lets one saved word join the open round when the day's new words are used up", async () => {
    const { learner, session } = await openRound();
    const today = new Date().toISOString().slice(0, 10);
    for (let index = 0; index < 3; index += 1) {
      const text = `fresh-${index}`;
      const { expressionId } = seedExpression(learner.learner.id, { text, meaning: `meaning of ${text}` });
      seedEngineWord(learner.learner.id, expressionId, text, "learning", 1);
      db().prepare("UPDATE word_progress SET introduced_on = ? WHERE learner_id = ? AND expression_id = ?")
        .run(today, learner.learner.id, expressionId);
    }
    const first = seedExpression(learner.learner.id, { text: "one more", meaning: "an extra item" });
    expect(addSavedWordToOpenRound(learner.learner.id, first.expressionId)).toBe("added");
    const joined = db().prepare(
      "SELECT word_text, why FROM practice_session_items WHERE learner_id = ? AND session_id = ? ORDER BY ordinal DESC LIMIT 1",
    ).get(learner.learner.id, session.sessionId) as { word_text: string; why: string };
    expect(joined).toEqual({ word_text: "one more", why: "You saved this word just now." });
    // It does not use up the day's new words.
    const introduced = db().prepare(
      "SELECT COUNT(*) AS n FROM word_progress WHERE learner_id = ? AND introduced_on = ?",
    ).get(learner.learner.id, today) as { n: number };
    expect(Number(introduced.n)).toBe(3);

    // Only one such extra word per round.
    const second = seedExpression(learner.learner.id, { text: "yet another", meaning: "one beyond that" });
    expect(addSavedWordToOpenRound(learner.learner.id, second.expressionId)).toBe("not_eligible");
  });
});

describe("a round starts softly", () => {
  const entry = (id: string, taskType: string, correctAnswers = 0) =>
    ({ row: { word: { expressionId: id }, choice: { correctAnswers } }, taskType }) as never;
  const types = (lesson: Array<{ taskType: string }>) => lesson.map((item) => item.taskType);

  it("moves a free-answer task behind the first recognition task", () => {
    const out = softOpening([entry("a", "define_in_own_words"), entry("b", "cloze"), entry("c", "use_in_sentence")]);
    expect(types(out)).toEqual(["cloze", "define_in_own_words", "use_in_sentence"]);
  });

  it("leaves a lesson that already opens softly alone", () => {
    const lesson = [entry("a", "meaning_recognition"), entry("b", "use_in_sentence")];
    expect(softOpening(lesson)).toBe(lesson);
  });

  it("keeps a free answer first when the learner already knows that word", () => {
    const lesson = [entry("a", "define_in_own_words", 3), entry("b", "cloze")];
    expect(softOpening(lesson)).toBe(lesson);
  });

  it("opens a round made only of free answers with a recognition task", () => {
    const out = softOpening([entry("a", "use_in_sentence"), entry("b", "define_in_own_words")]);
    expect(types(out)).toEqual(["meaning_recognition", "define_in_own_words"]);
  });

  it("a real round with one just-missed word does not open with a free-text task", () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "resolve", meaning: "find a solution to a problem" });
    seedEngineWord(learner.learner.id, expressionId, "resolve", "ready", 3);
    // Answered five times, never correctly, and marked as known but unused.
    db().prepare("UPDATE word_progress SET answers = 5, correct_answers = 0 WHERE learner_id = ? AND expression_id = ?")
      .run(learner.learner.id, expressionId);
    db().prepare(`INSERT INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
      VALUES (?, ?, 'know_not_using', ?, ?)`)
      .run(learner.learner.id, expressionId, new Date().toISOString(), new Date().toISOString());
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    const first = db().prepare("SELECT task_type FROM practice_session_items WHERE learner_id = ? AND session_id = ? ORDER BY ordinal LIMIT 1")
      .get(learner.learner.id, session.sessionId) as { task_type: string };
    expect(["define_in_own_words", "use_in_sentence"]).not.toContain(first.task_type);
  });
});

describe("a saved word chosen from My words", () => {
  type ChosenItem = { expression_id: string; word_text: string; task_type: string };
  const chosenItems = (learnerId: string, sessionId: string) => db().prepare(
    "SELECT expression_id, word_text, task_type FROM practice_session_items WHERE learner_id = ? AND session_id = ? ORDER BY ordinal",
  ).all(learnerId, sessionId) as ChosenItem[];
  const sessionCount = (learnerId: string) => Number((db().prepare(
    "SELECT COUNT(*) AS n FROM practice_sessions WHERE learner_id = ?",
  ).get(learnerId) as { n: number }).n);
  function seedDueWord(learnerId: string, text: string) {
    const { expressionId } = seedExpression(learnerId, { text, meaning: `meaning of ${text}` });
    seedEngineWord(learnerId, expressionId, text, "ready", 3);
    db().prepare("UPDATE word_progress SET answers = 1, correct_answers = 1 WHERE learner_id = ? AND expression_id = ?")
      .run(learnerId, expressionId);
    return expressionId;
  }
  // A finished earlier round holding just this word, for the show-limit
  // tests: the engine's daily/consecutive counters read these rows.
  function seedFinishedRound(learnerId: string, expressionId: string, text: string, createdAt: string) {
    const sessionId = newId();
    db().prepare(`INSERT INTO practice_sessions (id, learner_id, request_id, status, requested_size, total, created_at)
      VALUES (?, ?, ?, 'finished', 1, 1, ?)`).run(sessionId, learnerId, newId(), createdAt);
    db().prepare(`INSERT INTO practice_session_items
      (id, learner_id, session_id, ordinal, expression_id, word_text, meaning, ipa, slot, word_status, start_rung, frequency, why, status, task_type, exercise_json)
      VALUES (?, ?, ?, 0, ?, ?, ?, NULL, 'keep', 'ready', 3, 'core', 'an earlier round', 'answered', 'cloze', NULL)`)
      .run(newId(), learnerId, sessionId, expressionId, text, `meaning of ${text}`);
  }
  async function openRoundWith(text: string) {
    const learner = login();
    const firstId = seedDueWord(learner.learner.id, text);
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    return { learner, session, firstId };
  }

  it("puts the chosen word first in a new round without growing it", () => {
    const learner = login();
    seedDueWord(learner.learner.id, "resolve");
    seedDueWord(learner.learner.id, "harbour");
    const chosenId = seedDueWord(learner.learner.id, "lantern");
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 2, expressionId: chosenId });
    const items = chosenItems(learner.learner.id, session.sessionId);
    expect(session.total).toBe(2);
    expect(items).toHaveLength(2);
    expect(items[0].expression_id).toBe(chosenId);
    expect(items.filter((item) => item.expression_id === chosenId)).toHaveLength(1);
  });

  it("keeps the chosen word once when the engine already picked it", () => {
    const learner = login();
    const firstId = seedDueWord(learner.learner.id, "resolve");
    seedDueWord(learner.learner.id, "harbour");
    seedDueWord(learner.learner.id, "lantern");
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 3, expressionId: firstId });
    const items = chosenItems(learner.learner.id, session.sessionId);
    expect(session.total).toBe(3);
    expect(items[0].expression_id).toBe(firstId);
    expect(items.filter((item) => item.expression_id === firstId)).toHaveLength(1);
  });

  describe("a list of words from Next up", () => {
    const words = (learnerId: string, sessionId: string) => chosenItems(learnerId, sessionId).map((item) => item.word_text).sort();
    const total = (sessionId: string) => Number((db().prepare("SELECT total FROM practice_sessions WHERE id = ?").get(sessionId) as { total: number }).total);
    const prepare = (learner: ReturnType<typeof login>, expressionIds: string[]) =>
      preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 8, expressionIds });

    it("starts a round of exactly these words", () => {
      const learner = login();
      for (const text of ["resolve", "harbour", "steady"]) seedDueWord(learner.learner.id, text);
      const ids = ["lantern", "careful", "swift"].map((text) => seedDueWord(learner.learner.id, text));
      const session = prepare(learner, [...ids, ids[0]]);
      expect(session.total).toBe(3);
      expect(words(learner.learner.id, session.sessionId)).toEqual(["careful", "lantern", "swift"]);
    });

    it("leaves out foreign, hidden, deleted and unknown words and keeps the rest", () => {
      const learner = login();
      seedDueWord(learner.learner.id, "resolve");
      const own = seedDueWord(learner.learner.id, "lantern");
      const hidden = seedDueWord(learner.learner.id, "careful");
      db().prepare("UPDATE word_progress SET status = 'hidden' WHERE expression_id = ?").run(hidden);
      const deleted = seedDueWord(learner.learner.id, "swift");
      db().prepare("DELETE FROM word_progress WHERE expression_id = ?").run(deleted);
      db().prepare("DELETE FROM expressions WHERE id = ?").run(deleted);
      const foreign = seedDueWord(login().learner.id, "harbour");
      const session = prepare(learner, [foreign, hidden, deleted, crypto.randomUUID(), own]);
      expect(words(learner.learner.id, session.sessionId)).toEqual(["lantern"]);
    });

    it("prepares an ordinary round when none of the words can be practised", () => {
      const learner = login();
      const own = seedDueWord(learner.learner.id, "resolve");
      const foreign = seedDueWord(login().learner.id, "harbour");
      const session = prepare(learner, [foreign, crypto.randomUUID()]);
      const items = chosenItems(learner.learner.id, session.sessionId);
      expect(items.some((item) => item.expression_id === own)).toBe(true);
      expect(items.some((item) => item.expression_id === foreign)).toBe(false);
      // The open round simply goes on when the same request comes again.
      expect(prepare(learner, [foreign]).sessionId).toBe(session.sessionId);
      expect(sessionCount(learner.learner.id)).toBe(1);
    });

    it("takes the words out of an open round, which goes on afterwards", async () => {
      const { learner, session: open, firstId } = await openRoundWith("resolve");
      const joined = seedDueWord(learner.learner.id, "steady");
      preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 8, expressionId: joined });
      expect(total(open.sessionId)).toBe(2);
      nextPracticeExercise(learner.learner.id, open.sessionId);
      const lantern = seedDueWord(learner.learner.id, "lantern");

      const session = prepare(learner, [firstId, lantern]);
      expect(session.sessionId).not.toBe(open.sessionId);
      expect(words(learner.learner.id, session.sessionId)).toEqual(["lantern", "resolve"]);
      expect(words(learner.learner.id, open.sessionId)).toEqual(["steady"]);
      expect(db().prepare("SELECT ordinal FROM practice_session_items WHERE session_id = ?").all(open.sessionId)).toEqual([{ ordinal: 0 }]);
      expect(total(open.sessionId)).toBe(1);

      // A reload of the page continues the same round.
      expect(prepare(learner, [lantern, firstId]).sessionId).toBe(session.sessionId);
      finishPracticeSession(learner.learner.id, session.sessionId);
      expect(findActivePracticeSession(learner.learner.id)?.sessionId).toBe(open.sessionId);
    });

    it("closes an open round that has no other word left", async () => {
      const { learner, session: open, firstId } = await openRoundWith("resolve");
      const lantern = seedDueWord(learner.learner.id, "lantern");
      db().prepare(`INSERT INTO practice_session_items
        (id, learner_id, session_id, ordinal, expression_id, word_text, meaning, slot, word_status, start_rung, frequency, why, status, task_type)
        VALUES (?, ?, ?, 1, ?, 'lantern', 'meaning of lantern', 'keep', 'ready', 3, 'core', 'r', 'pending', 'cloze')`)
        .run(newId(), learner.learner.id, open.sessionId, lantern);
      db().prepare("UPDATE practice_sessions SET total = 2 WHERE id = ?").run(open.sessionId);
      const third = seedDueWord(learner.learner.id, "steady");
      // The open round holds exactly the listed words, so it goes on as it is.
      expect(prepare(learner, [firstId, lantern]).sessionId).toBe(open.sessionId);
      const other = prepare(learner, [firstId, third]);
      const last = prepare(learner, [lantern, third]);
      expect(last.sessionId).not.toBe(other.sessionId);
      expect(db().prepare("SELECT status, total FROM practice_sessions WHERE id = ?").get(open.sessionId)).toEqual({ status: "empty", total: 0 });
    });

    it("returns both listed words when an open round holds only one of them", async () => {
      const { learner, firstId } = await openRoundWith("resolve");
      const lantern = seedDueWord(learner.learner.id, "lantern");

      const session = prepare(learner, [firstId, lantern]);

      expect(words(learner.learner.id, session.sessionId)).toEqual(["lantern", "resolve"]);
    });
  });

  it("does not ask how well a word was known when My words calls it ready", async () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "focus", meaning: "concentrate on something" });
    seedEngineWord(learner.learner.id, expressionId, "focus", "learning", 3);
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1 });
    await continuePracticePreparation(learner.learner.id, session.sessionId, { provider: "meta" });
    // "Mark as known" on My words, while the round is already open.
    setWordStatus({ learnerId: learner.learner.id, expressionId, status: "ready" });
    const served = nextPracticeExercise(learner.learner.id, session.sessionId);
    expect(served.exercise?.familiarityQuestion).toBe(false);
    submitPracticeAnswer(learner.learner.id, session.sessionId, {
      exerciseId: served.exercise!.exerciseId, answer: served.exercise!.options?.[0] ?? "focus", usedHint: false,
    });
    expect(nextPracticeExercise(learner.learner.id, session.sessionId).pendingFamiliarity).toBeNull();
  });

  it("replays the same prepare request with the chosen word instead of starting another round", () => {
    const learner = login();
    seedDueWord(learner.learner.id, "resolve");
    const chosenId = seedDueWord(learner.learner.id, "lantern");
    const requestId = crypto.randomUUID();
    const first = preparePracticeSession(learner.learner, { requestId, size: 2, expressionId: chosenId });
    const replay = preparePracticeSession(learner.learner, { requestId, size: 2, expressionId: chosenId });
    expect(replay.sessionId).toBe(first.sessionId);
    expect(sessionCount(learner.learner.id)).toBe(1);
  });

  it("puts the chosen word next in an open round with room, and a reload adds nothing twice", async () => {
    const { learner, session } = await openRoundWith("resolve");
    const chosenId = seedDueWord(learner.learner.id, "lantern");
    const joined = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 8, expressionId: chosenId });
    expect(joined.sessionId).toBe(session.sessionId);
    expect(joined.total).toBe(2);
    expect(chosenItems(learner.learner.id, session.sessionId).map((item) => item.word_text))
      .toEqual(["lantern", "resolve"]);

    // A page reload re-offers the same word: the round continues unchanged.
    const reloaded = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 8, expressionId: chosenId });
    expect(reloaded.sessionId).toBe(session.sessionId);
    expect(reloaded.total).toBe(2);
    expect(sessionCount(learner.learner.id)).toBe(1);
    expect(chosenItems(learner.learner.id, session.sessionId)
      .filter((item) => item.expression_id === chosenId)).toHaveLength(1);
  });

  it("gives the chosen word a place in a full open round without a second round", async () => {
    const { learner, session } = await openRoundWith("resolve");
    db().prepare("UPDATE practice_sessions SET total = 8 WHERE id = ?").run(session.sessionId);
    const chosenId = seedDueWord(learner.learner.id, "lantern");
    const continued = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 8, expressionId: chosenId });
    expect(continued).toMatchObject({ sessionId: session.sessionId, total: 8 });
    expect(sessionCount(learner.learner.id)).toBe(1);
    expect(chosenItems(learner.learner.id, session.sessionId)
      .some((item) => item.expression_id === chosenId)).toBe(true);
  });

  it("prepares an ordinary round for a foreign, unknown or hidden word id", () => {
    const learner = login();
    const ownId = seedDueWord(learner.learner.id, "resolve");
    const other = login();
    const foreignId = seedDueWord(other.learner.id, "lantern");

    const foreign = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1, expressionId: foreignId });
    expect(chosenItems(learner.learner.id, foreign.sessionId)
      .some((item) => item.expression_id === foreignId)).toBe(false);
    expect(chosenItems(learner.learner.id, foreign.sessionId)
      .some((item) => item.expression_id === ownId)).toBe(true);

    const unknownLearner = login();
    const ownWordId = seedDueWord(unknownLearner.learner.id, "harbour");
    const unknownId = crypto.randomUUID();
    const unknown = preparePracticeSession(unknownLearner.learner, { requestId: crypto.randomUUID(), size: 1, expressionId: unknownId });
    expect(chosenItems(unknownLearner.learner.id, unknown.sessionId)
      .some((item) => item.expression_id === unknownId)).toBe(false);
    expect(chosenItems(unknownLearner.learner.id, unknown.sessionId)
      .some((item) => item.expression_id === ownWordId)).toBe(true);

    const hiddenLearner = login();
    const hiddenId = seedDueWord(hiddenLearner.learner.id, "lantern");
    db().prepare("UPDATE word_progress SET status = 'hidden' WHERE learner_id = ? AND expression_id = ?")
      .run(hiddenLearner.learner.id, hiddenId);
    const hidden = preparePracticeSession(hiddenLearner.learner, { requestId: crypto.randomUUID(), size: 1, expressionId: hiddenId });
    expect(chosenItems(hiddenLearner.learner.id, hidden.sessionId)
      .some((item) => item.expression_id === hiddenId)).toBe(false);
  });

  it("does not substitute a chosen word that has no meaning yet", () => {
    const learner = login();
    const ownId = seedDueWord(learner.learner.id, "resolve");
    const { expressionId: emptyId } = seedExpression(learner.learner.id, { text: "quizzical", meaning: "" });
    seedEngineWord(learner.learner.id, emptyId, "quizzical", "ready", 3);
    db().prepare("UPDATE word_progress SET answers = 1, correct_answers = 1 WHERE learner_id = ? AND expression_id = ?")
      .run(learner.learner.id, emptyId);
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 1, expressionId: emptyId });
    const items = chosenItems(learner.learner.id, session.sessionId);
    expect(items.some((item) => item.expression_id === emptyId)).toBe(false);
    expect(items.some((item) => item.expression_id === ownId)).toBe(true);
    expect(items.some((item) => item.word_text === "quizzical")).toBe(false);
  });

  it("includes the chosen word in a new round even after two shows today", () => {
    const learner = login();
    seedDueWord(learner.learner.id, "resolve");
    const chosenId = seedDueWord(learner.learner.id, "lantern");
    const now = new Date().toISOString();
    seedFinishedRound(learner.learner.id, chosenId, "lantern", now);
    seedFinishedRound(learner.learner.id, chosenId, "lantern", now);
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 2, expressionId: chosenId });
    const items = chosenItems(learner.learner.id, session.sessionId);
    expect(items).toHaveLength(2);
    expect(items[0].expression_id).toBe(chosenId);
    expect(items.filter((item) => item.expression_id === chosenId)).toHaveLength(1);
  });

  it("includes the chosen word in a new round even after the three last rounds", () => {
    const learner = login();
    seedDueWord(learner.learner.id, "resolve");
    const chosenId = seedDueWord(learner.learner.id, "lantern");
    for (let daysAgo = 1; daysAgo <= 3; daysAgo += 1) {
      const createdAt = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
      seedFinishedRound(learner.learner.id, chosenId, "lantern", createdAt);
    }
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 2, expressionId: chosenId });
    const items = chosenItems(learner.learner.id, session.sessionId);
    expect(items).toHaveLength(2);
    expect(items[0].expression_id).toBe(chosenId);
    expect(items.filter((item) => item.expression_id === chosenId)).toHaveLength(1);
  });

  it("continues the open round on a reload after the last answer, before the summary", async () => {
    const { learner, session } = await openRoundWith("resolve");
    db().prepare("UPDATE practice_session_items SET status = 'answered' WHERE learner_id = ? AND session_id = ?")
      .run(learner.learner.id, session.sessionId);
    const chosenId = seedDueWord(learner.learner.id, "lantern");
    const reloaded = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 8, expressionId: chosenId });
    expect(reloaded.sessionId).toBe(session.sessionId);
    expect(sessionCount(learner.learner.id)).toBe(1);
    expect(chosenItems(learner.learner.id, session.sessionId)
      .some((item) => item.expression_id === chosenId)).toBe(false);
    const status = (db().prepare("SELECT status FROM practice_sessions WHERE id = ?")
      .get(session.sessionId) as { status: string }).status;
    expect(["preparing", "ready"]).toContain(status);
  });

  it("lets the soft opening outrank the chosen word when its task would open cold", () => {
    const learner = login();
    const { expressionId } = seedExpression(learner.learner.id, { text: "resolve", meaning: "find a solution to a problem" });
    seedEngineWord(learner.learner.id, expressionId, "resolve", "ready", 3);
    db().prepare("UPDATE word_progress SET answers = 5, correct_answers = 0 WHERE learner_id = ? AND expression_id = ?")
      .run(learner.learner.id, expressionId);
    db().prepare(`INSERT INTO practice_word_familiarity (learner_id, expression_id, rating, first_seen_at, updated_at)
      VALUES (?, ?, 'know_not_using', ?, ?)`)
      .run(learner.learner.id, expressionId, new Date().toISOString(), new Date().toISOString());
    seedDueWord(learner.learner.id, "harbour");
    const session = preparePracticeSession(learner.learner, { requestId: crypto.randomUUID(), size: 2, expressionId });
    const items = chosenItems(learner.learner.id, session.sessionId);
    expect(items.some((item) => item.expression_id === expressionId)).toBe(true);
    expect(["define_in_own_words", "use_in_sentence"]).not.toContain(items[0].task_type);
  });
});
