import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { getQuotaUsage, reserve, setAiEnabled } from "@/server/budget";
import { PRACTICE_QUALITY_MAX_COST_MICROS } from "@/server/budget/provider-request";
import { loadConfig, QUOTA_PROFILES } from "@/server/config";
import { newId } from "@/server/ids";
import { AiDisabledError, BudgetExhaustedError, NotFoundError, QuotaExceededError } from "@/server/errors";
import { ModelOutputError } from "@/server/models/errors";
import { MOCK_AMBIGUITY_MARKER } from "@/server/models/mock-provider";
import { gapMixesTenses, gapNeedsVerbEnding, inspectBundle, parseBundle, shuffleChoiceOptions, takePoolExercise } from "@/server/practice/exercise-pool";
import { checkPracticeExercise, type CheckedExercise } from "@/server/practice/quality-check";
import { choosePracticeTask } from "@/server/practice/pedagogy";
import { normalizeForMatch } from "@/server/practice/text";
import { starterSet } from "@/server/learning/starter";
import { normalizeWord } from "@/server/learning/priority/intake";
import { createTempDb, insertLearner } from "./helpers/db";

const TARGET = "take a rain check";
const MEANING = "politely decline now and accept later";
const AT = new Date("2026-11-02T00:00:00.000Z");

const reasonsFor = async (...[input, deps]: [
  { learnerId: string; target: string; meaning: string; exercise: Omit<CheckedExercise, "taskType"> & { taskType?: string } & Record<string, unknown>; taskType?: string },
  Parameters<typeof checkPracticeExercise>[1],
]) => {
  const taskType = (input.taskType ?? input.exercise.taskType ?? "context_recall") as CheckedExercise["taskType"];
  return (await checkPracticeExercise({ ...input, exercise: { ...input.exercise, taskType } }, deps)).reasons;
};

// Reservations and their dispatch must land in the same UTC day; the transport
// checks the reservation's day against the real clock at send time.
beforeEach(() => { vi.useFakeTimers({ now: AT, toFake: ["Date"] }); });
afterEach(() => { vi.useRealTimers(); });

function bundle(prefix = "first") {
  const make = (rung: number, sentence: string, prompt: string, options: string[] | null, answer: string) => ({
    rung,
    sentence: rung === 4 ? `You can ___ for a later day, as in example ${sentence.length}.` : sentence,
    context: rung === 4 ? sentence : "",
    prompt, options, answer, hint: "Think about the situation.",
    acceptedAnswers: rung === 4 ? [answer] : null,
    fillAnswers: rung === 4 ? [answer] : null,
    example: `A friend said they would ${TARGET} after work.`,
  });
  return { wordData: {
    origin: "A supplied Latin origin note.", morphology: "A phrase with three base words.",
    partOfSpeech: "phrase", collocations: [`${TARGET} politely`], confusables: ["rain date"], translation: "",
  }, exercises: [
    make(1, `${prefix} sentence one: The invite arrived late, so I had to ${TARGET}.`, "What does the phrase mean here?", [MEANING, "accept immediately", "cancel permanently", "ask for directions"], MEANING),
    make(1, `${prefix} sentence two: She will ${TARGET} and meet us next week.`, "What does the phrase mean here?", [MEANING, "accept immediately", "cancel permanently", "ask for directions"], MEANING),
    make(2, `${prefix} context one: We can move our lunch to Friday.`, `Which phrase means ${MEANING}?`, [TARGET, "make a reservation", "take a shortcut", "keep in touch"], TARGET),
    make(2, `${prefix} context two: The meeting can happen another day.`, `Which phrase means ${MEANING}?`, [TARGET, "make a reservation", "take a shortcut", "keep in touch"], TARGET),
    make(3, `${prefix} gap one: I cannot come today, but I can ___ for next week.`, "Choose the expression that completes the gap.", [TARGET, "make a rain check", "take a short break", "keep an appointment"], TARGET),
    make(3, `${prefix} gap two: We should ___ until our schedules match.`, "Choose the expression that completes the gap.", [TARGET, "make a rain check", "take a short break", "keep an appointment"], TARGET),
    make(4, `${prefix} recall one: Your friend invites you out, but you are busy today.`, `What phrase means ${MEANING}?`, null, TARGET),
    make(4, `${prefix} recall two: You want to postpone a social plan politely.`, `What phrase means ${MEANING}?`, null, TARGET),
  ] };
}

function setup(profile: "pilot" | "judge" | "owner" = "judge") {
  const temp = createTempDb();
  const learnerId = insertLearner(temp.db, profile);
  const checkId = newId();
  const suggestionId = newId();
  const expressionId = newId();
  temp.db.prepare(`INSERT INTO check_runs (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at)
    VALUES (?, ?, ?, 'hash', 1, 'test', 'test', 'ok', ?)`)
    .run(checkId, learnerId, newId(), AT.toISOString());
  temp.db.prepare(`INSERT INTO suggestions (id, check_run_id, learner_id, start, end, original, replacement, category, reason, meaning)
    VALUES (?, ?, ?, 0, 1, 'x', ?, 'expression', 'test', ?)`)
    .run(suggestionId, checkId, learnerId, TARGET, MEANING);
  temp.db.prepare(`INSERT INTO expressions (id, learner_id, suggestion_id, text, meaning, familiarity, created_at)
    VALUES (?, ?, ?, ?, ?, 'new', ?)`)
    .run(expressionId, learnerId, suggestionId, TARGET, MEANING, AT.toISOString());
  temp.db.prepare(`INSERT INTO word_progress
    (expression_id, learner_id, text, normalized, source, status, band, rung, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'saved', 'learning', 'common', 1, ?, ?)`)
    .run(expressionId, learnerId, TARGET, normalizeWord(TARGET), AT.toISOString(), AT.toISOString());
  return { ...temp, learnerId, expressionId, config: loadConfig({
    OPENROUTER_API_KEY: ["sk", "or", "v1", "1234567890123456"].join("-"), PRACTICE_GENERATION_TIER: "fast",
  }) };
}

function installResponse(payload: unknown) {
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toContain("chat/completions");
    expect(init?.method).toBe("POST");
    return new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(payload) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 200, cost: 0.001 },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function starterBundle(target: string, meaning: string) {
  const make = (rung: number, sentence: string, prompt: string, options: string[] | null, answer: string) => ({
    rung,
    sentence: rung === 4 ? `You can ___ and arrange another date, in example ${sentence.length}.` : sentence,
    context: rung === 4 ? sentence : "",
    prompt, options, answer, hint: "Think about the context.",
    acceptedAnswers: rung === 4 ? [answer] : null,
    fillAnswers: rung === 4 ? [answer] : null,
    example: `This sentence shows ${target} in a clear context for practice.`,
  });
  return { wordData: {
    origin: "A supplied catalog origin note.", morphology: "A base entry without a suffix.",
    partOfSpeech: "phrase", collocations: [`${target} politely`], confusables: [], translation: "",
  }, exercises: [
    make(1, `This sentence uses ${target} naturally in a short example today.`, "What does the expression mean?", [meaning, "a different idea", "another meaning", "a final meaning"], meaning),
    make(1, `We heard ${target} while discussing the new plan.`, "What does the expression mean?", [meaning, "a different idea", "another meaning", "a final meaning"], meaning),
    make(2, "The team moved lunch to Friday morning.", `Which expression means ${meaning}?`, [target, "make a reservation", "take a shortcut", "keep in touch"], target),
    make(2, "The appointment can happen another day.", `Which expression means ${meaning}?`, [target, "make a reservation", "take a shortcut", "keep in touch"], target),
    make(3, "We can ___ before the next meeting this week.", "Choose the expression that completes the sentence.", [target, "make a reservation", "take a shortcut", "keep in touch"], target),
    make(3, "They decided to ___ after reading the latest update.", "Choose the expression that completes the sentence.", [target, "make a reservation", "take a shortcut", "keep in touch"], target),
    make(4, "Your friend suggests changing a plan to a later date.", `Which expression means ${meaning}?`, null, target),
    make(4, "You need to change a social plan and hope to meet later.", `Which expression means ${meaning}?`, null, target),
  ] };
}

afterEach(() => vi.unstubAllGlobals());

describe("practice exercise pool", () => {
  it("carries a distinct accepted answer list on each valid type-the-word exercise", () => {
    const parsed = parseBundle(JSON.stringify(bundle("accepted")), TARGET, MEANING, new Set());
    const recall = parsed?.exercises.find((exercise) => exercise.rung === 4);
    expect(recall?.acceptedAnswers).toEqual([TARGET]);
    expect(recall?.options).toBeNull();
  });

  it("drops type-the-word items when their accepted answer list is empty or omits the target", () => {
    const invalid = bundle("missing-list");
    invalid.exercises[6] = { ...invalid.exercises[6], acceptedAnswers: [] };
    invalid.exercises[7] = { ...invalid.exercises[7], acceptedAnswers: ["another answer"] };
    const parsed = parseBundle(JSON.stringify(invalid), TARGET, MEANING, new Set());
    expect(parsed?.exercises.filter((exercise) => exercise.rung === 4)).toHaveLength(0);
  });

  it("validates the accepted list with the same semantic checker used for distractors", async () => {
    const state = setup();
    const exercise = {
      id: newId(),
      expressionId: state.expressionId,
      rung: 4 as const,
      sentence: "A plan must fit new details as they appear.",
      prompt: "Change to fit a new situation.",
      options: null,
      acceptedAnswers: ["adapt", "adjust"],
      answer: "adapt",
      hint: "Think about the context.",
      example: "We had to adapt when the schedule changed.",
    };
    try {
      await expect(reasonsFor({
        learnerId: state.learnerId,
        target: "adapt",
        meaning: "change to fit a new situation",
        exercise,
      }, { db: state.db, now: AT, config: { ...state.config, modelMock: true } })).resolves.toEqual([]);
    } finally { state.cleanup(); }
  });

  it("validates the real fill and typed-answer fixtures and rejects the ready/fine ambiguity", async () => {
    const state = setup();
    const config = { ...state.config, modelMock: true };
    const fixtures = [
      {
        target: "meet up", taskType: "context_recall", sentence: "You suggest a casual meetup after work.",
        prompt: "Type the phrase that describes this plan.", acceptedAnswers: ["meet up", "get together"],
        answer: "meet up", example: "We can meet up after work.", expected: true,
      },
      {
        target: "hard time", taskType: "collocation_fill", sentence: "He had a hard ___ finishing the report.",
        prompt: "Complete the phrase.", acceptedAnswers: ["time"], answer: "time",
        example: "He had a hard time finishing the report.", expected: true,
      },
      {
        target: "remotely", taskType: "example_completion", sentence: "The designer can work ___ from home.",
        prompt: "Complete the sentence.", acceptedAnswers: ["remotely"], answer: "remotely",
        example: "The designer can work remotely from home.", expected: true,
      },
      {
        target: "ready", taskType: "collocation_fill",
        sentence: `It's ___ for the client to review. ${MOCK_AMBIGUITY_MARKER}`,
        prompt: "Complete the sentence.", acceptedAnswers: ["ready", "fine"], answer: "ready",
        example: "It's ready for the client to review.", expected: false,
      },
    ] as const;
    try {
      for (const fixture of fixtures) {
        const exercise = {
          id: newId(), expressionId: state.expressionId, rung: 4 as const,
          sentence: fixture.sentence, prompt: fixture.prompt, options: null,
          acceptedAnswers: [...fixture.acceptedAnswers], answer: fixture.answer,
          hint: "A concise clue.", example: fixture.example, taskType: fixture.taskType,
        };
        await expect(reasonsFor({
          learnerId: state.learnerId,
          target: fixture.target,
          meaning: "a concise English definition",
          exercise,
          taskType: fixture.taskType,
        }, { db: state.db, now: AT, config })).resolves.toHaveLength(fixture.expected ? 0 : 1);
      }
    } finally { state.cleanup(); }
  });

  it("rejects an example sentence offered as a definition and a definition with two fitting choices", async () => {
    const state = setup();
    const config = { ...state.config, modelMock: true };
    const base = {
      id: newId(), expressionId: state.expressionId, rung: 2 as const,
      sentence: "The instructions were so vague that nobody could understand them.",
      prompt: "Choose the expression that matches this definition.",
      options: [TARGET, "make a reservation", "take a shortcut", "keep in touch"],
      answer: TARGET, hint: "A concise clue.", example: `They decided to ${TARGET} after work.`,
      taskType: "definition_match", qualityDefinition: "The instructions were so vague that nobody could understand them.",
    };
    try {
      await expect(reasonsFor({
        learnerId: state.learnerId, target: TARGET, meaning: MEANING, exercise: base,
        taskType: "definition_match",
      }, { db: state.db, now: AT, config })).resolves.not.toEqual([]);

      const ambiguous = {
        ...base,
        sentence: `A plan is postponed until a later date. ${MOCK_AMBIGUITY_MARKER}`,
        qualityDefinition: "A plan is postponed until a later date.",
      };
      await expect(reasonsFor({
        learnerId: state.learnerId, target: TARGET, meaning: MEANING, exercise: ambiguous,
        taskType: "definition_match",
      }, { db: state.db, now: AT, config })).resolves.not.toEqual([]);
    } finally { state.cleanup(); }
  });

  it.each([
    ["placeholder", ["the answer (verb) + the answer (noun)"]],
    ["loss morphology error", ["loss: noun formed from the verb lose + -s suffix"]],
    ["owe morphology error", ["owe: past tense owes, owed"]],
    ["grammar error", ["Employees were encouraged work from home."]],
  ])("drops the hints, not the task, after a %s", async (_name, hintSteps) => {
    const state = setup();
    try {
      await expect(checkPracticeExercise({
        learnerId: state.learnerId, target: "resolve", meaning: "find a solution to a problem",
        exercise: { taskType: "use_in_sentence", sentence: "", options: null, acceptedAnswers: null, answer: "resolve", hintSteps },
      }, { db: state.db, now: AT, config: { ...state.config, modelMock: true } })).resolves.toMatchObject({ reasons: [], hintsUsable: false });
    } finally { state.cleanup(); }
  });

  it("rejects the ungrammatical work-from-home completion and card example", async () => {
    const state = setup();
    const config = { ...state.config, modelMock: true };
    try {
      await expect(reasonsFor({
        learnerId: state.learnerId,
        target: "work from home",
        meaning: "do your job at home",
        taskType: "example_completion",
        exercise: {
          id: newId(), expressionId: state.expressionId, rung: 4,
          sentence: "Employees were encouraged ___ to improve retention.",
          prompt: "Complete the sentence with a phrase that fits.",
          options: null, acceptedAnswers: ["work from home"], answer: "work from home",
          hint: "Try the phrase.", example: "Employees were encouraged work from home to improve retention.",
        },
      }, { db: state.db, now: AT, config })).resolves.not.toEqual([]);
    } finally { state.cleanup(); }
  });

  it("prints accepted-answer coverage for 200 simulated type-the-word tasks", () => {
    const tasks = [] as Array<{ acceptedAnswers: string[] | null }>;
    for (let batch = 0; batch < 100; batch += 1) {
      const generated = bundle(`coverage-${batch}`);
      generated.exercises[6] = {
        ...generated.exercises[6], acceptedAnswers: batch % 4 === 0 ? [TARGET, "put it off"] : [TARGET],
      };
      const parsed = parseBundle(JSON.stringify(generated), TARGET, MEANING, new Set());
      expect(parsed).not.toBeNull();
      for (const exercise of parsed!.exercises.filter((item) => item.rung === 4)) {
        tasks.push({ acceptedAnswers: exercise.acceptedAnswers ?? null });
      }
    }
    expect(tasks).toHaveLength(200);
    const multiple = tasks.filter((task) => (task.acceptedAnswers?.length ?? 0) > 1).length;
    const share = multiple / tasks.length;
    console.info(`Task T simulation: ${tasks.length} type-the-word tasks; ${multiple} (${(share * 100).toFixed(1)}%) have multiple accepted answers.`);
    expect(share).toBeGreaterThan(0);
  });

  it("shuffles the mock provider's first-position answer across four positions", async () => {
    const state = setup();
    const config = { ...state.config, modelMock: true };
    const positions = [0, 0, 0, 0];
    try {
      for (let index = 0; index < 400; index += 1) {
        const exercise = await takePoolExercise(state.learnerId, state.expressionId, 2, {
          db: state.db, now: AT, config,
        });
        const correctIndex = exercise.options!.findIndex((option) => normalizeForMatch(option) === normalizeForMatch(exercise.answer));
        expect(correctIndex).toBeGreaterThanOrEqual(0);
        positions[correctIndex] += 1;
      }
      expect(positions.every((count) => count >= 60 && count <= 140)).toBe(true);
    } finally { state.cleanup(); }
  });

  it("rejects the wave 5 heat blank because break down also fits", async () => {
    const state = setup();
    const config = { ...state.config, modelMock: true };
    const target = "go up";
    const exercise = shuffleChoiceOptions({
      id: newId(),
      expressionId: state.expressionId,
      rung: 3 as const,
      sentence: `If you add more heat, the metal will ___ ${MOCK_AMBIGUITY_MARKER}`,
      prompt: "Choose the expression that completes the sentence.",
      options: [target, "break down", "turn off", "run out"],
      answer: target,
      hint: "Consider the context.",
      example: "If you add more heat, the metal's temperature will go up.",
    });
    try {
      await expect(reasonsFor({
        learnerId: state.learnerId,
        target,
        meaning: "increase",
        exercise,
        taskType: "cloze",
      }, { db: state.db, now: AT, config })).resolves.not.toEqual([]);
      const reservation = state.db.prepare("SELECT role, max_cost_micros, status FROM usage_reservations WHERE learner_id = ?")
        .get(state.learnerId);
      expect(reservation).toMatchObject({ role: "practice_quality", status: "settled" });
      expect(Number((reservation as { max_cost_micros: number }).max_cost_micros)).toBeLessThanOrEqual(PRACTICE_QUALITY_MAX_COST_MICROS);
    } finally { state.cleanup(); }
  });

  // Wave 5 acceptance fixtures: free-response gaps where more than one word
  // fits, so the uniqueness check must reject them. The marker simulates the
  // checker spotting the ambiguity; the sentences quote the report.
  it("rejects the venture gap that also fits joint venture", async () => {
    const state = setup();
    const config = { ...state.config, modelMock: true };
    const exercise = {
      id: newId(),
      expressionId: state.expressionId,
      rung: 4 as const,
      sentence: `They started a ___ venture together last year. ${MOCK_AMBIGUITY_MARKER}`,
      prompt: "Type the missing word.",
      options: null,
      acceptedAnswers: ["risky"],
      answer: "risky",
      hint: "Consider the context.",
      example: "They started a risky venture together last year.",
    };
    try {
      await expect(reasonsFor({
        learnerId: state.learnerId,
        target: "risky",
        meaning: "involving possible danger or loss",
        exercise,
      }, { db: state.db, now: AT, config })).resolves.not.toEqual([]);
    } finally { state.cleanup(); }
  });

  it("rejects the view gap that also fits admire or love", async () => {
    const state = setup();
    const config = { ...state.config, modelMock: true };
    const exercise = {
      id: newId(),
      expressionId: state.expressionId,
      rung: 4 as const,
      sentence: `We stopped to ___ the view from the hill. ${MOCK_AMBIGUITY_MARKER}`,
      prompt: "Type the missing word.",
      options: null,
      acceptedAnswers: ["enjoy"],
      answer: "enjoy",
      hint: "Consider the context.",
      example: "We stopped to enjoy the view from the hill.",
    };
    try {
      await expect(reasonsFor({
        learnerId: state.learnerId,
        target: "enjoy",
        meaning: "take pleasure in something",
        exercise,
      }, { db: state.db, now: AT, config })).resolves.not.toEqual([]);
    } finally { state.cleanup(); }
  });

  it("rejects the walk gap where take a walk fits", async () => {
    const state = setup();
    const config = { ...state.config, modelMock: true };
    const exercise = {
      id: newId(),
      expressionId: state.expressionId,
      rung: 4 as const,
      sentence: `After lunch you could ___ a walk in the park. ${MOCK_AMBIGUITY_MARKER}`,
      prompt: "Type the missing word.",
      options: null,
      acceptedAnswers: ["enjoy"],
      answer: "enjoy",
      hint: "Consider the context.",
      example: "After lunch you could enjoy a walk in the park.",
    };
    try {
      await expect(reasonsFor({
        learnerId: state.learnerId,
        target: "enjoy",
        meaning: "take pleasure in something",
        exercise,
      }, { db: state.db, now: AT, config })).resolves.not.toEqual([]);
    } finally { state.cleanup(); }
  });

  it("generates for a Word check word without an expressions row", async () => {
    const state = setup();
    const entry = starterSet().entries[0];
    const expressionId = newId();
    state.db.prepare(`INSERT INTO word_progress
      (expression_id, learner_id, text, normalized, source, status, band, rung, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'word_check', 'ready', ?, 2, ?, ?)`)
      .run(expressionId, state.learnerId, entry.text, normalizeWord(entry.text), entry.band, AT.toISOString(), AT.toISOString());
    const fetchMock = installResponse(starterBundle(entry.text, entry.definition));
    try {
      const exercise = await takePoolExercise(state.learnerId, expressionId, 1, {
        db: state.db, now: AT, config: state.config,
      });
      expect(exercise.expressionId).toBe(expressionId);
      expect(exercise.answer).toBe(entry.definition);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const request = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
      expect(request.messages[1].content).toContain(`<meaning>${entry.definition}</meaning>`);
      expect(state.db.prepare("SELECT COUNT(*) AS n FROM expressions WHERE learner_id = ? AND id = ?")
        .get(state.learnerId, expressionId)?.n).toBe(0);
      expect(state.db.prepare("SELECT COUNT(*) AS n FROM practice_exercise_pool WHERE learner_id = ? AND expression_id = ?")
        .get(state.learnerId, expressionId)?.n).toBe(8);
    } finally { state.cleanup(); }
  });

  // Real model replies are looser than the schema: they return the meaning
  // instead of the target as the answer of a choice rung, write a gap where a
  // rung 1 sentence should show the target, leave the example empty and add
  // markdown emphasis. None of that may lose the whole round.
  it("repairs a loose model bundle instead of rejecting the round", async () => {
    const state = setup();
    const loose = bundle("loose");
    loose.exercises[2] = { ...loose.exercises[2], answer: MEANING };
    loose.exercises[4] = { ...loose.exercises[4], sentence: "loose gap one: I cannot come today, but I can ___ for next week." };
    loose.exercises[0] = { ...loose.exercises[0], sentence: `loose one: I had to **${TARGET}** this week.`, example: "" };
    loose.exercises[6] = { ...loose.exercises[6], sentence: "loose recall one: Your friend invites you out, but you are busy.", options: [] as unknown as null } as never;
    installResponse(loose);
    try {
      const rung1 = await takePoolExercise(state.learnerId, state.expressionId, 1, { db: state.db, now: AT, config: state.config });
      const rung2 = await takePoolExercise(state.learnerId, state.expressionId, 2, { db: state.db, now: AT, config: state.config });
      const rung3 = await takePoolExercise(state.learnerId, state.expressionId, 3, { db: state.db, now: AT, config: state.config });
      expect(rung1.sentence).toContain(TARGET);
      expect(rung1.sentence).not.toContain("**");
      expect(rung2.answer).toBe(TARGET);
      expect(rung3.answer).toBe(TARGET);
      expect(rung3.sentence).toContain("___");
    } finally { state.cleanup(); }
  });

  it("drops meaning choices with a length giveaway and a gap whose article reveals the answer", () => {
    const guarded = bundle("guarded");
    guarded.exercises[0].options = [MEANING, "one", "two", "three"];
    guarded.exercises[4].sentence = "guarded gap one: I noticed an ___ before the event started today.";
    guarded.exercises[4].options = [TARGET, "another phrase", "an image", "open door"];
    const parsed = parseBundle(JSON.stringify(guarded), TARGET, MEANING, new Set());
    expect(parsed?.exercises.some((exercise) => exercise.sentence.includes("guarded sentence one"))).toBe(false);
    expect(parsed?.exercises.some((exercise) => exercise.sentence.includes("guarded gap one"))).toBe(false);
    expect(parsed?.exercises.some((exercise) => exercise.rung === 3)).toBe(true);
  });

  it("generates once, reuses distinct rows, and reserves the explicit output budget", async () => {
    const state = setup();
    const fetchMock = installResponse(bundle());
    try {
      const first = await takePoolExercise(state.learnerId, state.expressionId, 1, { db: state.db, now: AT, config: state.config });
      const second = await takePoolExercise(state.learnerId, state.expressionId, 1, { db: state.db, now: AT, config: state.config });
      expect(first.sentence).not.toBe(second.sentence);
      expect(first.options).toHaveLength(4);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const request = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
      expect(request.max_tokens).toBe(4096);
      expect(request.response_format.json_schema.strict).toBe(true);
      expect(request.messages[1].content).toContain("<recent_sentences_json>[]</recent_sentences_json>");
      expect(state.db.prepare("SELECT confusables_json FROM practice_word_data WHERE learner_id = ? AND expression_id = ?")
        .get(state.learnerId, state.expressionId)).toEqual({ confusables_json: JSON.stringify(["rain date"]) });
      expect(state.db.prepare("SELECT kind, max_cost_micros, status FROM usage_reservations WHERE learner_id = ?").all(state.learnerId))
        .toEqual([expect.objectContaining({ kind: "practice", max_cost_micros: expect.any(Number), status: "settled" })]);
      expect(state.db.prepare("SELECT COUNT(*) AS n FROM practice_exercise_history WHERE learner_id = ?").get(state.learnerId)?.n).toBe(2);
    } finally { state.cleanup(); }
  });

  it("keeps claimed variants and returns a saved variant after its cooldown", async () => {
    const state = setup();
    const fetchMock = installResponse(bundle());
    try {
      const first = await takePoolExercise(state.learnerId, state.expressionId, 3, { db: state.db, now: AT, config: state.config });
      const second = await takePoolExercise(state.learnerId, state.expressionId, 3, { db: state.db, now: AT, config: state.config });
      expect(second.id).not.toBe(first.id);
      expect(state.db.prepare("SELECT COUNT(*) AS n FROM practice_exercise_pool WHERE learner_id = ? AND expression_id = ?")
        .get(state.learnerId, state.expressionId)?.n).toBe(8);

      const afterCooldown = new Date(AT.getTime() + 7 * 24 * 60 * 60 * 1000);
      vi.setSystemTime(afterCooldown);
      const reused = await takePoolExercise(state.learnerId, state.expressionId, 3, {
        db: state.db, now: afterCooldown, config: state.config,
      });
      expect([first.id, second.id]).toContain(reused.id);
      expect(state.db.prepare("SELECT id FROM practice_exercise_pool WHERE learner_id = ? AND expression_id = ? AND id = ?")
        .get(state.learnerId, state.expressionId, reused.id)).toBeDefined();
      expect(state.db.prepare("SELECT COUNT(*) AS n FROM practice_exercise_history WHERE learner_id = ? AND expression_id = ?")
        .get(state.learnerId, state.expressionId)?.n).toBe(3);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { state.cleanup(); }
  });

  it("keeps the selected word on each requested rung through the stored pool", async () => {
    const state = setup();
    const fetchMock = installResponse(bundle());
    const choices = [1, 2, 3, 4].map((rung) => choosePracticeTask({
      repetitions: rung,
      rung,
      familiarity: null,
      reaction: null,
      status: "learning",
      lastTaskType: null,
      recent: [{ correct: true, hintLevel: 0 }],
    }));
    const poolRungs = [1, 2, 3, 4] as const;
    try {
      const actual = [];
      for (const rung of poolRungs) {
        const exercise = await takePoolExercise(state.learnerId, state.expressionId, rung, {
          db: state.db, now: AT, config: state.config,
        });
        actual.push(exercise.rung);
      }
      expect(new Set(choices.map((choice) => choice.taskType)).size).toBe(4);
      expect(actual).toEqual([1, 2, 3, 4]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { state.cleanup(); }
  });

  it("keeps a rung-independent history at the seven-day boundary after cache eviction", async () => {
    const state = setup();
    const fetchMock = installResponse(bundle());
    try {
      const first = await takePoolExercise(state.learnerId, state.expressionId, 1, { db: state.db, now: AT, config: state.config });
      const otherRung = state.db.prepare("SELECT id FROM practice_exercise_pool WHERE learner_id = ? AND expression_id = ? AND rung = 2 ORDER BY created_at LIMIT 1")
        .get(state.learnerId, state.expressionId);
      const cachedId = String(otherRung?.id ?? "missing");
      state.db.prepare("DELETE FROM practice_exercise_pool WHERE learner_id = ? AND expression_id = ? AND id != ?")
        .run(state.learnerId, state.expressionId, cachedId);
      state.db.prepare("UPDATE practice_exercise_pool SET sentence = ?, sentence_hash = ? WHERE learner_id = ? AND id = ?")
        .run(first.sentence, createHash("sha256").update(normalizeForMatch(first.sentence)).digest("hex"), state.learnerId, cachedId);
      // The independent history survives deletion of any corresponding cache row.
      state.db.prepare("DELETE FROM practice_exercise_pool WHERE learner_id = ? AND expression_id = ? AND id = ?")
        .run(state.learnerId, state.expressionId, cachedId);
      expect(state.db.prepare("SELECT sentence FROM practice_exercise_history WHERE learner_id = ?").get(state.learnerId)?.sentence).toBe(first.sentence);
      state.db.prepare(`INSERT INTO practice_exercise_pool (id, learner_id, expression_id, rung, sentence, sentence_hash, prompt, options_json, answer, hint, example, created_at)
        VALUES (?, ?, ?, 2, ?, ?, 'Choose the phrase.', ?, ?, 'Think about the situation.', ?, ?)`)
        .run(cachedId, state.learnerId, state.expressionId, first.sentence,
          createHash("sha256").update(normalizeForMatch(first.sentence)).digest("hex"), JSON.stringify({ format: 2, options: [TARGET, "make a rain check", "take a short break", "keep an appointment"] }), TARGET,
          `A friend said they would ${TARGET} after work.`, AT.toISOString());
      const boundary = new Date(AT.getTime() + 7 * 24 * 60 * 60 * 1000);
      fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(bundle("fresh")) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 200, cost: 0.001 },
      }), { status: 200 }));
      vi.setSystemTime(boundary);
      const atBoundary = await takePoolExercise(state.learnerId, state.expressionId, 2, { db: state.db, now: boundary, config: state.config });
      expect(atBoundary.sentence).toBe(first.sentence);
      const afterBoundaryAt = new Date(boundary.getTime() + 1);
      vi.setSystemTime(afterBoundaryAt);
      const afterBoundary = await takePoolExercise(state.learnerId, state.expressionId, 2, { db: state.db, now: afterBoundaryAt, config: state.config });
      expect(afterBoundary.sentence).toBe(first.sentence);
      state.db.prepare("DELETE FROM practice_exercise_pool WHERE learner_id = ? AND expression_id = ?").run(state.learnerId, state.expressionId);
      expect(state.db.prepare("SELECT sentence FROM practice_exercise_history WHERE learner_id = ? AND sentence_hash = ?")
        .get(state.learnerId, createHash("sha256").update(normalizeForMatch(first.sentence)).digest("hex"))?.sentence).toBe(first.sentence);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { state.cleanup(); }
  });

  it("rejects cross-learner access and drops only a duplicate item", async () => {
    const state = setup();
    const fetchMock = installResponse(bundle());
    const otherLearner = insertLearner(state.db, "judge");
    try {
      await expect(takePoolExercise(otherLearner, state.expressionId, 1, { db: state.db, now: AT, config: state.config })).rejects.toBeInstanceOf(NotFoundError);
      await takePoolExercise(state.learnerId, state.expressionId, 1, { db: state.db, now: AT, config: state.config });
      state.db.prepare("DELETE FROM practice_exercise_pool WHERE learner_id = ? AND expression_id = ?").run(state.learnerId, state.expressionId);
      const duplicateBundle = bundle("duplicate");
      duplicateBundle.exercises[2].sentence = (await state.db.prepare("SELECT sentence FROM practice_exercise_history WHERE learner_id = ? ORDER BY used_at LIMIT 1").get(state.learnerId))?.sentence as string;
      fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(duplicateBundle) }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 100 },
      }), { status: 200 }));
      const result = await takePoolExercise(state.learnerId, state.expressionId, 2, { db: state.db, now: AT, config: state.config });
      expect(result.sentence).toContain("duplicate context two");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(state.db.prepare("SELECT COUNT(*) AS n FROM practice_exercise_history WHERE learner_id = ?").get(state.learnerId)?.n).toBe(2);
    } finally { state.cleanup(); }
  });

  it("keeps four valid items after malformed items and a whole rung are dropped", async () => {
    const state = setup();
    const valid = bundle("partial").exercises;
    const payload = { wordData: bundle().wordData, exercises: [valid[0], null, { ...valid[2], options: [TARGET, TARGET, "a", "b"] },
      valid[1], valid[4], valid[5], { ...valid[6], fillAnswers: 7 }, { ...valid[7], answer: "wrong" }] };
    expect(parseBundle(JSON.stringify(payload), TARGET, MEANING, new Set())?.exercises).toHaveLength(4);
    const fetchMock = installResponse(bundle("corrected"));
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(payload) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 100, cost: 0.001 },
    }), { status: 200 }));
    try {
      const result = await takePoolExercise(state.learnerId, state.expressionId, 2, { db: state.db, now: AT, config: state.config });
      expect(result.rung).toBe(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).messages.at(-1).content)
        .toContain("The bundle was unusable");
      expect(state.db.prepare("SELECT rung FROM practice_exercise_history WHERE learner_id = ?").get(state.learnerId)?.rung).toBe(result.rung);
    } finally { state.cleanup(); }
  });

  it("accepts four surviving items from one rung instead of discarding valid work", () => {
    const item = bundle().exercises[0];
    const exercises = Array.from({ length: 4 }, (_, i) => ({ ...item, sentence: `At meeting number ${i}, she decided to ${TARGET} until Friday.` }));
    expect(parseBundle(JSON.stringify({ wordData: bundle().wordData, exercises }), TARGET, MEANING, new Set())?.exercises).toHaveLength(4);
  });

  it("keeps a meaning question that uses another form of the expression", () => {
    const item = { ...bundle().exercises[0], sentence: "The oven timer went off just as I opened the door.", example: "", answer: "start ringing suddenly",
      options: ["start ringing suddenly", "leave a place quickly", "become very angry", "stop working properly"] };
    const { accepted } = inspectBundle(JSON.stringify({ wordData: { ...bundle().wordData, collocations: [], confusables: [] }, exercises: [item] }), "go off", "start ringing suddenly", new Set());
    expect(accepted.map((exercise) => exercise.example)).toEqual(["The oven timer went off just as I opened the door."]);
  });

  it("drops broken fields, leaked targets, duplicates and recent sentences independently", () => {
    const valid = bundle("mixed").exercises;
    const metadata = bundle().wordData;
    metadata.confusables = [TARGET, "rain date"];
    const recent = new Set([createHash("sha256").update(normalizeForMatch(valid[0].sentence)).digest("hex")]);
    const payload = { wordData: metadata, exercises: [null, { rung: 1 }, { ...valid[2], prompt: 42 },
      { ...valid[3], sentence: `You should ${TARGET} today.` }, valid[0], valid[1],
      valid[2], valid[2], valid[4], valid[6]] };
    const parsed = parseBundle(JSON.stringify(payload), TARGET, MEANING, recent);
    expect(parsed?.exercises.map(item => item.rung)).toEqual([1, 2, 3, 4]);
    expect(parsed?.wordData.confusables).toEqual(["rain date"]);
    expect(parseBundle(JSON.stringify({ wordData: bundle().wordData, exercises: [null, { rung: 1 }] }), TARGET, MEANING, new Set())).toBeNull();
    expect(parseBundle("not JSON", TARGET, MEANING, new Set())).toBeNull();
  });

  it("retries an unusable bundle once on FAST with a separately settled reservation", async () => {
    const state = setup();
    const fetchMock = installResponse(bundle("corrected"));
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ exercises: [null, { rung: 4 }] }) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 200, cost: 0.001 },
    }), { status: 200 }));
    try {
      await takePoolExercise(state.learnerId, state.expressionId, 1, {
        db: state.db, now: AT, config: { ...state.config, practiceGenerationTier: "smart" },
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const requests = fetchMock.mock.calls.map(call => JSON.parse(String(call[1]?.body)));
      expect(requests.map(request => request.model)).toEqual(["openai/gpt-oss-120b", "openai/gpt-oss-120b"]);
      expect(requests[1].messages.at(-1).content).toContain("The bundle was unusable");
      expect(state.db.prepare("SELECT status FROM usage_reservations WHERE learner_id = ?").all(state.learnerId))
        .toEqual([{ status: "settled" }, { status: "settled" }]);
    } finally { state.cleanup(); }
  });

  it("stops after two unusable bundles and releases the generation lease", async () => {
    const state = setup();
    const fetchMock = installResponse({ exercises: [null] });
    try {
      await expect(takePoolExercise(state.learnerId, state.expressionId, 1, { db: state.db, now: AT, config: state.config }))
        .rejects.toBeInstanceOf(ModelOutputError);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(state.db.prepare("SELECT COUNT(*) AS n FROM practice_exercise_generation_leases").get()?.n).toBe(0);
      expect(state.db.prepare("SELECT COUNT(*) AS n FROM practice_exercise_pool").get()?.n).toBe(0);
    } finally { state.cleanup(); }
  });

  it("prepares practice when the checking allowance is used up, and leaves that allowance alone", async () => {
    const state = setup();
    installResponse(bundle("own-quota"));
    try {
      for (let i = 0; i < QUOTA_PROFILES.judge.detect; i++) {
        reserve({ learnerId: state.learnerId, kind: "detect", role: "detect", requestId: `check-${i}`, units: 1, maxCostMicros: 0 },
          { db: state.db, now: AT, config: state.config });
      }
      const learner = { id: state.learnerId, quotaProfile: "judge" as const };
      const before = getQuotaUsage(learner, { db: state.db, now: AT, config: state.config });
      expect(before.detect.used).toBe(before.detect.limit);
      await takePoolExercise(state.learnerId, state.expressionId, 1, { db: state.db, now: AT, config: state.config });
      const after = getQuotaUsage(learner, { db: state.db, now: AT, config: state.config });
      expect(after.practice.used).toBe(1);
      expect(after.detect).toEqual(before.detect);
      // One request is one ledger row, whatever its kind.
      expect(state.db.prepare("SELECT COUNT(*) AS n FROM usage_reservations WHERE role = 'practice_pool'").get()?.n).toBe(1);
    } finally { state.cleanup(); }
  });

  it("reads a reply from a provider that does not enforce the schema", () => {
    const loose = bundle("loose");
    const exercises = loose.exercises.map((exercise) => {
      const copy: Record<string, unknown> = { ...exercise, expression: TARGET };
      if (exercise.rung !== 4) { copy.acceptedAnswers = ""; copy.fillAnswers = ""; }
      else copy.options = "";
      delete copy.prompt;
      delete copy.example;
      return copy;
    });
    const parsed = parseBundle(JSON.stringify({ wordData: { origin: `From ${TARGET}.`, collocations: "" }, exercises }), TARGET, MEANING, new Set());
    expect(parsed?.exercises).toHaveLength(8);
    expect(parsed?.exercises.every((exercise) => exercise.prompt.length > 4)).toBe(true);
    expect(parsed?.wordData).toMatchObject({ origin: "", collocations: [] });
  });

  it("drops a leading \"to\" from every meaning option, so it does not mark the answer", () => {
    const generated = bundle("infinitive");
    generated.exercises[0].options = [`to ${MEANING}`, "to accept immediately", "cancel permanently", "to ask for directions"];
    generated.exercises[0].answer = `to ${MEANING}`;
    const first = parseBundle(JSON.stringify(generated), TARGET, MEANING, new Set())?.exercises[0];
    expect(first?.answer).toBe(MEANING);
    expect(first?.options?.some((option) => option.startsWith("to "))).toBe(false);
  });

  it("enforces the per-call cap, kill switch, and practice quota before transport", async () => {
    const state = setup();
    const fetchMock = installResponse(bundle());
    try {
      await expect(takePoolExercise(state.learnerId, state.expressionId, 1, { db: state.db, now: AT, config: { ...state.config, practiceGenerationMaxCostMicros: 1 } })).rejects.toBeInstanceOf(BudgetExhaustedError);
      setAiEnabled(false, { db: state.db, now: AT, config: state.config });
      await expect(takePoolExercise(state.learnerId, state.expressionId, 1, { db: state.db, now: AT, config: state.config })).rejects.toBeInstanceOf(AiDisabledError);
      setAiEnabled(true, { db: state.db, now: AT, config: state.config });
      // A used-up checking allowance does not stop practice; its own one does.
      const fill = (kind: "detect" | "practice", count: number) => { for (let i = 0; i < count; i++) state.db.prepare(`INSERT INTO usage_reservations (id, learner_id, kind, request_id, units, max_cost_micros, actual_cost_micros, status, created_at)
        VALUES (?, ?, ?, ?, 1, 0, 0, 'settled', ?)`).run(newId(), state.learnerId, kind, `prior-${i}`, AT.toISOString()); };
      fill("practice", QUOTA_PROFILES.judge.practice);
      await expect(takePoolExercise(state.learnerId, state.expressionId, 1, { db: state.db, now: AT, config: state.config })).rejects.toBeInstanceOf(QuotaExceededError);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(state.db.prepare("SELECT COUNT(*) AS n FROM usage_reservations WHERE learner_id = ? AND request_id LIKE 'practice-pool:%'").get(state.learnerId)?.n).toBe(0);
    } finally { state.cleanup(); }
  });
});

describe("frames that need a verb ending", () => {
  it("finds a singular subject right before the gap", () => {
    for (const bad of [
      "When the timer ___, you take the cake out.", "She often ___ excuses for being late.", "He ___ a story.",
      "The novelist ___ intricate plots.", "If the oven timer ___, take the cake out.", "The car ___.",
    ]) expect(gapNeedsVerbEnding(bad), bad).toBe(true);
    for (const good of [
      "The alarm will ___ at six.", "The alarms ___ at six.", "Did the alarm ___ last night?", "I heard the alarm ___.",
      "We had to ___ a delay.", "She can't ___ now.", "The police ___ the suspect.", "They often ___ excuses.", "The kids often ___ excuses.", "The oven timer will ___ soon.", "After the break we ___ again.", "Please ___ and finish.",
    ]) expect(gapNeedsVerbEnding(good), good).toBe(false);
  });

  it("spots a gap whose sentence mixes past and future", () => {
    for (const bad of [
      "When the rain stopped, the children will ___ playing in the park.", "After the lights went out, we can ___ the game.",
      "During the hike, we realized we will ___ water after the next mile.",
    ]) expect(gapMixesTenses(bad), bad).toBe(true);
    for (const good of [
      "When the rain stops, the children will ___ playing in the park.", "The car is damaged, so it will ___ soon.",
      "When you need help, I will ___ your dog.", "When the printer is used a lot, it can ___ ink quickly.", "When the pieces are mixed up, you can ___ the picture.", "After the meeting, we will ___ the plan.", "When it stopped, we had to ___ the trip.", "The teacher said we can ___ the answer.",
    ]) expect(gapMixesTenses(good), good).toBe(false);
  });

  it("drops such a frame for a verb and keeps it for other expressions", () => {
    const text = (partOfSpeech: string) => {
      const value = bundle();
      value.wordData.partOfSpeech = partOfSpeech;
      value.exercises[4].sentence = "The guest ___ when it rains.";
      return inspectBundle(JSON.stringify(value), TARGET, MEANING, new Set());
    };
    expect(text("verb phrase").rejections).toEqual([{ index: 4, reason: "verb_ending" }]);
    expect(text("").rejections).toEqual([]);
  });

  it("uses the completed gap sentence as the example, starting with a capital", () => {
    const value = bundle();
    value.exercises[4].sentence = "___ if you are busy, and we can meet next week.";
    const { accepted } = inspectBundle(JSON.stringify(value), TARGET, MEANING, new Set());
    expect(accepted[4].example).toBe("Take a rain check if you are busy, and we can meet next week.");
  });
});
