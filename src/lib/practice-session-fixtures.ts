import type { ApiResult } from "@/features/api/client";
import type {
  PracticeFrequencyBand,
  PracticeReaction,
  PracticeSessionAnswerRequest,
  PracticeSessionAnswerResponse,
  PracticeSessionExercise,
  PracticeSessionFinishResponse,
  PracticeSessionFamiliarityRequest,
  PracticeSessionFamiliarityResponse,
  PracticeSessionHintRequest,
  PracticeSessionHintResponse,
  PracticeSessionNextResponse,
  PracticeSessionReadiness,
  PracticeSessionReactionRequest,
} from "@/shared/contracts";
import type { PracticeSessionClient } from "./practice-session-client";

// The fixtures speak to a learner who chose Russian, like the owner; the text is
// escaped so public files stay ASCII.
export const practiceFixtureTranslation = "\u0430\u0434\u0430\u043f\u0442\u0438\u0440\u043e\u0432\u0430\u0442\u044c\u0441\u044f \u043a \u043d\u043e\u0432\u043e\u0439 \u0441\u0438\u0442\u0443\u0430\u0446\u0438\u0438";

export const practiceFixtureSummaryWords: NonNullable<PracticeSessionFinishResponse["words"]> = [
  { word: "adapt", beforeStatus: "learning", status: "ready", comesBackText: "in 2 days", checked: true, outcome: "correct" },
  { word: "concise", beforeStatus: "ready", status: "ready", comesBackText: "tomorrow", checked: true, outcome: "correct" },
  { word: "bottleneck", beforeStatus: "learning", status: "ready", comesBackText: "in 2 days", checked: true, outcome: "correct" },
  { word: "steady", beforeStatus: "learning", status: "learning", comesBackText: "tomorrow", checked: true, outcome: "correct" },
  { word: "align", beforeStatus: "learning", status: "ready", comesBackText: "in 2 days", checked: true, outcome: "correct" },
  { word: "resolve", beforeStatus: "ready", status: "ready", comesBackText: "tomorrow", checked: true, outcome: "correct" },
  { word: "reluctant", beforeStatus: "learning", status: "learning", comesBackText: "tomorrow", checked: true, outcome: "correct" },
  { word: "thorough", beforeStatus: "ready", status: "ready", comesBackText: "in 2 days", checked: true, outcome: "correct" },
];

// A round with one right answer, one miss and one skip, to prove each word says how it went.
export const practiceFixtureMixedWords: NonNullable<PracticeSessionFinishResponse["words"]> = [
  { word: "resolve", beforeStatus: "learning", status: "ready", comesBackText: "in 3 days", checked: true, outcome: "correct" },
  { word: "bring up", beforeStatus: "learning", status: "learning", comesBackText: "later today", checked: true, outcome: "missed", note: "You chose another word" },
  { word: "carry out", beforeStatus: "learning", status: "learning", comesBackText: "Comes back next round", checked: false, outcome: "skipped", note: "Skipped" },
];

// A longer round than the engine makes today, with one word asked twice, so the
// end screen is proven to keep every row and every key.
export const practiceFixtureLongSummaryWords: NonNullable<PracticeSessionFinishResponse["words"]> = [
  ...practiceFixtureSummaryWords,
  { word: "take into account", beforeStatus: "learning", status: "ready", comesBackText: "in 2 days", checked: true, outcome: "correct" },
  { word: "adapt", beforeStatus: "ready", status: "ready", comesBackText: "in 4 days", checked: true, outcome: "correct" },
  { word: "carry out", beforeStatus: "learning", status: "learning", comesBackText: "No schedule change", checked: false, outcome: "unchecked", note: "We could not check it" },
  { word: "keep track of", beforeStatus: "learning", status: "ready", comesBackText: "tomorrow", checked: true, outcome: "correct" },
];

export const practiceFixtureAdviceId = "00000000-0000-4000-8000-0000000000a1";

// A finished round with misses, an almost and rows that open.
export const practiceFixtureErrorSummaryWords: NonNullable<PracticeSessionFinishResponse["words"]> = [
  { word: "lodging", beforeStatus: "learning", status: "learning", comesBackText: "tomorrow", checked: true, outcome: "correct",
    meaning: "a place to stay for a short time", example: "The conference provided lodging for speakers." },
  { word: "go on", beforeStatus: "learning", status: "learning", comesBackText: "tomorrow", checked: true, outcome: "almost", note: "Right word, wrong spelling",
    meaning: "continue doing something", example: "She went on talking after the bell." },
  { word: "in the meantime", beforeStatus: "learning", status: "learning", comesBackText: "later today", checked: true, outcome: "missed", note: "You chose another word",
    meaning: "while you wait for something you expect", example: "The new laptop arrives on Friday. In the meantime, I’m using my old one." },
  { word: "go off", beforeStatus: "learning", status: "learning", comesBackText: "tomorrow", checked: true, outcome: "correct",
    meaning: "of an alarm: start ringing", example: "My alarm didn’t go off, so I missed the train." },
  { word: "rule out", beforeStatus: "learning", status: "learning", comesBackText: "later today", checked: true, outcome: "missed", note: "You chose another word",
    meaning: "decide that something is not possible", example: "The doctor ruled out a broken bone." },
  { word: "take in", beforeStatus: "learning", status: "learning", comesBackText: "in 3 days", checked: true, outcome: "correct",
    meaning: "understand something fully", example: "There was too much news to take in." },
];

export type PracticeFixtureName =
  | "flow"
  | "preparing"
  | "recognise"
  | "meaning"
  | "gap"
  | "recall"
  | "correct"
  | "wrong"
  | "end"
  | "end-long"
  | "end-wait"
  | "end-empty"
  | "end-mixed"
  | "end-errors"
  | "end-clean"
  | "define-context"
  | "wrong-choice"
  | "end-unchecked"
  | "end-partly-unchecked"
  | "short-round"
  | "waiting"
  | "error"
  | "cloze"
  | "meaning-recognition"
  | "definition-match"
  | "collocation-fill"
  | "meaning-to-word"
  | "meaning-to-word-hint"
  | "context-recall"
  | "example-completion"
  | "define-in-own-words"
  | "fallback-task"
  | "use-in-sentence"
  | "word-of-day"
  | "voice-final"
  | "voice-recording"
  | "voice-text"
  | "voice-error"
  | "grammar-rewrite"
  | "grammar-answer"
  | "hint-1"
  | "hint-2"
  | "hint-3"
  | "no-hints"
  | "one-hint"
  | "two-hints"
  | "resume-hints"
  | "sparse-answer"
  | "first-ready"
  | "review"
  | "new-word"
  | "phrase-answer"
  | "reactions-open"
  | "familiarity"
  | "model-feedback"
  | "quota-answer"
  | "quota-error"
  | "setup-key-missing"
  | "setup-model-unselected"
  | "setup-key-rejected"
  | "hidden-word"
  | "round-wait"
  | "loading";

type FixtureExercise = PracticeSessionExercise & {
  answer: string;
  word: string;
  frequency: PracticeFrequencyBand;
  ipa: string | null;
  meaning: string;
  example: string;
  translation: string | null;
};
type FixtureExerciseSeed = Omit<FixtureExercise,
  "reason" | "taskType" | "answerMode" | "instruction" | "markedExpression" | "hintLevel" | "hintStepCount" |
  "familiarityQuestion" | "familiarity" | "teachingNote">;

export const fixtureSessionId = "11111111-1111-4111-8111-111111111111";

const fixtureExerciseSeeds: readonly FixtureExerciseSeed[] = [
  {
    exerciseId: "22222222-2222-4222-8222-222222222220",
    rung: 1,
    sentence: "The slow approval became a bottleneck for the team.",
    prompt: "What does the highlighted expression mean?",
    options: ["A point that slows progress", "An early finish", "A clear decision", "A helpful shortcut"],
    answer: "A point that slows progress",
    word: "bottleneck",
    frequency: "common",
    ipa: "/ˈbɑtəlˌnɛk/",
    meaning: "A point that slows progress",
    example: "The slow approval became a bottleneck for the team.",
    translation: "A point that slows progress",
  },
  {
    exerciseId: "22222222-2222-4222-8222-222222222221",
    rung: 2,
    sentence: "Continuing at a regular, even pace.",
    prompt: "Which expression matches this meaning?",
    options: ["brief", "steady", "rare", "uncertain"],
    answer: "steady",
    word: "steady",
    frequency: "common",
    ipa: "/ˈstɛdi/",
    meaning: "Continuing at a regular, even pace",
    example: "A steady rhythm helped us finish on time.",
    translation: "Continuing at a regular, even pace",
  },
  {
    exerciseId: "22222222-2222-4222-8222-222222222222",
    rung: 3,
    sentence: "Please keep your summary ___ and clear.",
    prompt: "Choose the missing expression.",
    options: ["distant", "costly", "concise", "uneven"],
    answer: "concise",
    word: "concise",
    frequency: "common",
    ipa: "/kənˈsaɪs/",
    meaning: "Using few words while staying clear",
    example: "Her concise note made the plan easy to follow.",
    translation: "Using few words while staying clear",
  },
  {
    exerciseId: "22222222-2222-4222-8222-222222222223",
    rung: 4,
    sentence: "The weather changed before the hike, so we packed different clothes.",
    prompt: "Change your approach to fit new information.",
    options: null,
    answer: "adapt",
    word: "adapt",
    frequency: "common",
    ipa: "/əˈdæpt/",
    meaning: "Change to fit a new situation",
    example: "We had to adapt when the schedule changed.",
    translation: practiceFixtureTranslation,
  },
  {
    exerciseId: "22222222-2222-4222-8222-222222222224",
    rung: 3,
    sentence: "The choice should ___ with the needs of the group.",
    prompt: "To agree with or fit something",
    options: null,
    answer: "align",
    word: "align with",
    frequency: "common",
    ipa: "/əˈlaɪn wɪð/",
    meaning: "To agree with or fit something",
    example: "The choice should align with the needs of the group.",
    translation: "To agree with or fit something",
  },
  {
    exerciseId: "22222222-2222-4222-8222-222222222225",
    rung: 4,
    sentence: "A point that slows a process down.",
    prompt: "What does it mean? Use your own words.",
    options: null,
    answer: "A bottleneck slows the work down",
    word: "bottleneck",
    frequency: "common",
    ipa: "/ˈbɑtəlˌnɛk/",
    meaning: "A point that slows progress",
    example: "The slow approval became a bottleneck for the team.",
    translation: "A point that slows progress",
  },
  {
    exerciseId: "22222222-2222-4222-8222-222222222226",
    rung: 4,
    sentence: "Use an expression in a natural sentence.",
    prompt: "Write one sentence with this expression.",
    options: null,
    answer: "The bottleneck delayed the project",
    word: "bottleneck",
    frequency: "common",
    ipa: "/ˈbɑtəlˌnɛk/",
    meaning: "A point that slows progress",
    example: "The slow approval became a bottleneck for the team.",
    translation: "A point that slows progress",
  },
  {
    exerciseId: "22222222-2222-4222-8222-222222222227",
    rung: 1,
    sentence: "The slow approval became a bottleneck for the team.",
    prompt: "What does the highlighted expression mean?",
    options: ["A point that slows progress", "An early finish", "A clear decision", "A helpful shortcut"],
    answer: "A point that slows progress",
    word: "bottleneck",
    frequency: "common",
    ipa: "/ˈbɑtəlˌnɛk/",
    meaning: "A point that slows progress",
    example: "The slow approval became a bottleneck for the team.",
    translation: "A point that slows progress",
  },
];

const TASK_TYPES = [
  "meaning_recognition", "definition_match", "cloze", "meaning_to_word",
  "collocation_fill", "define_in_own_words", "use_in_sentence", "meaning_recognition",
] as const;

export const practiceFixtureExercises: readonly FixtureExercise[] = fixtureExerciseSeeds.map((exercise, index) => {
  const taskType = TASK_TYPES[index];
  const answerMode = taskType === "meaning_to_word" || taskType === "collocation_fill" ? "typed"
    : taskType === "define_in_own_words" || taskType === "use_in_sentence" ? "output" : "choice";
  const start = taskType === "meaning_recognition" ? exercise.sentence.indexOf(exercise.word) : -1;
  return {
    ...exercise,
    // A sentence task shows the meaning to use under the word.
    sentence: taskType === "use_in_sentence" ? exercise.meaning : answerMode === "output" ? "" : exercise.sentence,
    reason: "You know this word but have not used it on your own yet. It is a common English word.",
    taskType,
    answerMode,
    instruction: taskType === "meaning_recognition" ? "Choose the meaning of the highlighted expression."
      : taskType === "definition_match" ? "Choose the expression it describes."
        : taskType === "cloze" ? "Choose the missing expression."
          : taskType === "collocation_fill" ? "Write the missing expression."
            : taskType === "define_in_own_words" ? `Explain “${exercise.word}” in your own words.`
              : taskType === "use_in_sentence" ? `Write a sentence using “${exercise.word}”.`
                : "Write the expression with this meaning.",
    markedExpression: start >= 0 ? { start, end: start + exercise.word.length } : null,
    hintLevel: 0,
    hintStepCount: 3,
    familiarityQuestion: false,
    familiarity: null,
    teachingNote: null,
  };
});

export function rungFourVariantFixture(name: "context-recall" | "example-completion"): FixtureExercise {
  if (name === "context-recall") {
    return {
      ...practiceFixtureExercises[3],
      rung: 4,
      taskType: "context_recall",
      answerMode: "typed",
      prompt: practiceFixtureExercises[3].meaning,
      instruction: "Write the expression for this situation.",
      options: null,
    };
  }
  return {
    ...practiceFixtureExercises[2],
    rung: 4,
    taskType: "example_completion",
    answerMode: "typed",
    prompt: practiceFixtureExercises[2].meaning,
    instruction: "Write the missing expression.",
    options: null,
  };
}

export const fixtureReactionLabels: Record<PracticeReaction, string> = {
  already_know: "I already know this",
  too_easy: "Too easy",
  not_relevant: "Not relevant",
  too_hard: "Too hard",
};

export const practiceFixtureHintSteps = [
  "Word structure: A prefix is joined to a short base.",
  "Common phrases: a ___ summary; ___ writing",
  "Compare with: precise; direct",
] as const;

const ALL_REACTIONS: PracticeReaction[] = ["already_know", "too_easy", "not_relevant", "too_hard"];

const ok = <T,>(data: T): ApiResult<T> => ({ ok: true, data });

const failure = (message: string): ApiResult<never> => ({ ok: false, code: "internal", message });

function readiness(ready: number, status: PracticeSessionReadiness["status"]): PracticeSessionReadiness {
  return { sessionId: fixtureSessionId, ready, total: 8, status, canStart: ready >= 1 };
}

function answerView(
  exercise: FixtureExercise, correct: boolean, reaction: PracticeReaction | null = null, isNew = false,
  overrides: Partial<PracticeSessionAnswerResponse["answer"]> = {},
): PracticeSessionAnswerResponse {
  return {
    answer: {
      exerciseId: exercise.exerciseId,
      reason: exercise.reason,
      taskType: exercise.taskType,
      correct,
      aiVerdict: null,
      feedback: null,
      checklist: [],
      word: exercise.word,
      isNew,
      wordStatus: "learning",
      frequency: exercise.frequency,
      ipa: exercise.ipa,
      meaning: exercise.meaning,
      translation: exercise.translation,
      example: exercise.example,
      comesBackText: correct ? "in 2 days" : "tomorrow",
      allowedReactions: ALL_REACTIONS,
      reaction,
      availableFeedbackActions: ["like_topic"],
      ...overrides,
    },
  };
}

export function createFixturePracticeClient(name: PracticeFixtureName): PracticeSessionClient {
  let readyCount = name === "round-wait" ? 0 : name === "first-ready" ? 1 : name === "flow" || name === "waiting" ? 3 : 8;
  const startIndex = name === "recognise" || name === "meaning-recognition" ? 0
    : name === "meaning" ? 1
      : name === "definition-match" ? 1
        : name === "gap" || name === "cloze" ? 2
          : name === "recall" || name === "meaning-to-word" ? 3
              : name === "context-recall" ? 3
                : name === "example-completion" ? 2
                : name === "collocation-fill" ? 4
                  : name === "define-in-own-words" ? 5
                    : name === "use-in-sentence" || name === "voice-final" || name === "word-of-day" ? 6
                  : name === "hint-1" || name === "hint-2" || name === "hint-3" || name === "no-hints"
                    || name === "one-hint" || name === "two-hints" ? 2
                    : name === "resume-hints" ? 2
                    : name === "correct" || name === "wrong" || name === "review" || name === "new-word" || name === "sparse-answer"
                      || name === "reactions-open" || name === "familiarity" || name === "model-feedback" ? 3 : -1;
  let cursor = name === "context-recall" || name === "example-completion" ? startIndex : startIndex + 1;
  let answered = name === "correct" || name === "wrong" || name === "review" || name === "new-word" || name === "sparse-answer"
    || name === "reactions-open" || name === "familiarity" || name === "model-feedback" ? 1 : 0;
  let correctCount = name === "correct" || name === "new-word" || name === "model-feedback" ? 1 : 0;
  let lastExercise: FixtureExercise | null = startIndex >= 0 ? practiceFixtureExercises[startIndex] : null;
  let hintLevel = name === "hint-1" ? 1 : name === "hint-2" ? 2
    : name === "hint-3" || name === "resume-hints" ? 3 : 0;
  let lastAnswer: PracticeSessionAnswerResponse | null = name === "correct" || name === "wrong" || name === "review"
    || name === "new-word" || name === "sparse-answer" || name === "reactions-open" || name === "familiarity" || name === "model-feedback"
    ? answerView(practiceFixtureExercises[startIndex], name !== "wrong" && name !== "review", null, name === "new-word",
      {
        ...(name === "sparse-answer" ? { ipa: null, translation: null, example: "Call me ___ when you arrive." } : {}),
        ...(name === "wrong" ? { feedback: "That does not match this task. Review the meaning and try another hint next time." } : {}),
      })
    : null;
  let waitingShown = false;
  let resumedTaskPending = name === "resume-hints";

  return {
    async active() {
      if (name === "error") return failure("Practice could not be prepared.");
      if (name === "flow" || name === "preparing" || name === "waiting" || name === "resume-hints" || name === "first-ready") {
        return ok({ session: readiness(readyCount, readyCount === 8 ? "ready" : "preparing") });
      }
      return ok({ session: null });
    },
    async prepare() {
      if (name === "error") return failure("Practice could not be prepared.");
      if (name === "round-wait") return ok(readiness(0, "preparing"));
      if (name === "preparing") return ok(readiness(2, "preparing"));
      return ok(readiness(readyCount, readyCount === 8 ? "ready" : "preparing"));
    },
    async readiness() {
      if (name === "round-wait") return ok(readiness(0, "preparing"));
      if (name === "preparing") return ok(readiness(2, "preparing"));
      readyCount = Math.min(8, readyCount + 1);
      return ok(readiness(readyCount, readyCount === 8 ? "ready" : "preparing"));
    },
    async next(): Promise<ApiResult<PracticeSessionNextResponse>> {
      if (name === "error") return failure("Practice could not be prepared.");
      if (name === "waiting" && !waitingShown) {
        waitingShown = true;
        return ok({ status: "waiting", exercise: null });
      }
      if (cursor >= practiceFixtureExercises.length) return ok({ status: "complete", exercise: null });
      if (cursor >= readyCount) return ok({ status: "waiting", exercise: null });
      const resumedTask = name === "resume-hints" && resumedTaskPending;
      if (resumedTask) {
        resumedTaskPending = false;
        lastExercise = practiceFixtureExercises[2];
      } else {
        lastExercise = practiceFixtureExercises[cursor];
        if (name === "context-recall" || name === "example-completion") {
          lastExercise = rungFourVariantFixture(name);
        }
        cursor += 1;
      }
      const exercise: PracticeSessionExercise = {
        exerciseId: lastExercise.exerciseId,
        reason: lastExercise.reason,
        rung: lastExercise.rung,
        taskType: lastExercise.taskType,
        answerMode: lastExercise.answerMode,
        sentence: lastExercise.sentence,
        prompt: lastExercise.prompt,
        instruction: lastExercise.instruction,
        markedExpression: lastExercise.markedExpression,
        options: lastExercise.options,
        hintLevel: resumedTask ? 3 : 0,
        hintStepCount: name === "no-hints" ? 0 : name === "one-hint" ? 1 : name === "two-hints" ? 2 : 3,
        familiarityQuestion: lastExercise.familiarityQuestion,
        familiarity: lastExercise.familiarity,
        teachingNote: lastExercise.teachingNote,
        ...(name === "word-of-day"
          ? { isWordOfDay: true as const, situation: "One person signs every order, so the whole team is waiting.", prompt: "Write one sentence about this with \u201Cbottleneck\u201D." }
          : {}),
      };
      return ok({ status: "ready", exercise });
    },
    async answer(_sessionId: string, input: PracticeSessionAnswerRequest) {
      if (!lastExercise || input.exerciseId !== lastExercise.exerciseId) return failure("That answer is no longer available.");
      if (input.skipped) {
        lastAnswer = answerView(lastExercise, false, null, false, { skipped: true, allowedReactions: [], availableFeedbackActions: [] });
        return ok(lastAnswer);
      }
      const correct = !input.dontKnow && input.answer.trim().toLocaleLowerCase() === lastExercise.answer.toLocaleLowerCase();
      lastAnswer = answerView(lastExercise, correct, null, false, input.dontKnow
        ? { dontKnow: true }
        : {
            yourAnswer: input.answer.trim().slice(0, 500),
            feedbackLines: correct
              ? [{ label: "Got it" as const, text: "That matches the expected answer." }]
              : [{ label: "Fix" as const, text: `Not quite. The answer we accept is: "${lastExercise.answer}".` }],
          });
      answered += 1;
      if (correct) correctCount += 1;
      return ok(lastAnswer);
    },
    async hint(_sessionId: string, input: PracticeSessionHintRequest): Promise<ApiResult<PracticeSessionHintResponse>> {
      if (!lastExercise || input.exerciseId !== lastExercise.exerciseId) return failure("That hint is no longer available.");
      const count = lastExercise.hintStepCount;
      if (count === 0 || hintLevel >= count) return failure("That hint is no longer available.");
      hintLevel = Math.min(count, hintLevel + 1);
      return ok({ exerciseId: input.exerciseId, level: hintLevel, hint: practiceFixtureHintSteps[hintLevel - 1], nextAvailable: hintLevel < count });
    },
    async familiarity(_sessionId: string, input: PracticeSessionFamiliarityRequest): Promise<ApiResult<PracticeSessionFamiliarityResponse>> {
      if (!lastExercise || input.exerciseId !== lastExercise.exerciseId) return failure("That familiarity rating is no longer available.");
      return ok({ exerciseId: input.exerciseId, rating: input.rating, recorded: true });
    },
    async reaction(_sessionId: string, input: PracticeSessionReactionRequest) {
      if (!lastExercise || !lastAnswer || input.exerciseId !== lastExercise.exerciseId) return failure("That reaction is no longer available.");
      lastAnswer = {
        answer: {
          ...lastAnswer.answer,
          reaction: input.reaction,
          comesBackText: input.reaction === "not_relevant" ? "hidden from practice" : lastAnswer.answer.comesBackText,
        },
      };
      return ok(lastAnswer);
    },
    async feedback(_sessionId, input) {
      if (!lastExercise || !lastAnswer || input.exerciseId !== lastExercise.exerciseId) return failure("That feedback is no longer available.");
      return ok({ exerciseId: input.exerciseId, action: input.action, recorded: true });
    },
    async lessOften() { return ok({ status: "ready" as const }); },
    async undoLessOften() { return ok({ status: "ready" as const }); },
    async finish(): Promise<ApiResult<PracticeSessionFinishResponse>> {
      if (name === "end-wait") {
        return ok({
          sessionId: fixtureSessionId,
          summary: "2 words in 1 minute.",
          correct: 2,
          answered: 2,
          total: 2,
          durationSeconds: 60,
          durationMinutes: 1,
          words: practiceFixtureSummaryWords.slice(0, 2),
          nextRoundAvailable: false,
          nextRoundText: "tomorrow",
        });
      }
      return ok({
        sessionId: fixtureSessionId,
        summary: `${answered || 8} words in 6 minutes.`,
        correct: correctCount,
        answered: answered || 8,
        total: 8,
        durationSeconds: 360,
        durationMinutes: 6,
        words: name === "end-long" ? practiceFixtureLongSummaryWords : practiceFixtureSummaryWords.slice(0, answered || 8),
      });
    },
  };
}
