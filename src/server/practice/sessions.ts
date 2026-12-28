import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  PracticeSessionAnswerView,
  PracticeSessionExercise,
  PracticeSessionFeedbackRequest,
  PracticeSessionFeedbackResponse,
  PracticeSessionFamiliarityRequest,
  PracticeSessionFamiliarityResponse,
  PracticeSessionFinishResponse,
  PracticeSessionReadiness,
  type PracticeReaction,
  type PracticeRoundAdvice,
  type PracticeSessionAnswerRequest,
  type PracticeSessionFinishResponse as FinishResponse,
  type PracticeFeedbackAction,
  type PracticeSessionPrepareRequest,
  type PracticeSessionReadiness as Readiness,
  type PracticeSessionReactionRequest,
} from "@/shared/contracts";
import { sanitizeIpa } from "@/lib/pronunciation";
import { curatedExampleFor, otherSensesFor, pointsToAnotherSense, shownSenseFor } from "./senses";
import type { Learner } from "../auth/sessions";
import { getConfig, type AppConfig } from "../config";
import { getDb, immediate, type Row } from "../db";
import type { ServerDeps } from "../deps";
import { ConflictError, NotFoundError, QuotaExceededError, UnauthorizedError } from "../errors";
import { utcDayBounds } from "../budget";
import { dayIn, learnerTimeZone, learningDay } from "../learning/day";
import { isEmbeddedLocalLearner } from "../auth/embedded-local-state";
import { newId } from "../ids";
import { starterEntry } from "../learning/starter";
import type { StarterEntry } from "../learning/starter/entries";
import {
  ACTIVE_SUCCESS_INTERVAL_DAYS, ADVICE_STREAK, DAY_MS, MAX_EXTRA_SAVED_WORDS_PER_ROUND, SESSION_MAX_SIZE, SESSION_SIZE,
} from "../learning/priority/settings";
import { normalizeWord } from "../learning/priority/intake";
import { familiarityAfterMisses } from "../learning/priority/rules";
import { OPEN_ROUND_EXTRA_REASON, pickSavedWordForOpenRound } from "../learning/priority/engine";
import { roundSizeNote } from "./round-size";
import { fundingSource, type ProviderAccess } from "../models/access";
import { ModelOutputError, ModelTimeoutError } from "../models/errors";
import { checkPracticeAnswer, normalizePracticeAnswer } from "./checking";
import { gapHasContext, givesMeaningAway } from "./content-rules";
import { articleDoesNotReveal, sentenceHash, shuffleChoiceOptions, takePoolExercise, type PoolExercise } from "./exercise-pool";
import { checkPracticeExercise } from "@/server/practice/quality-check";
import { ensurePracticeTranslation, getCachedPracticeTranslation, learnerTranslationLanguage } from "@/server/practice/translations";
import { buildPracticeHintSteps, buildStuckPracticeNote, hintStepLeaks, modelWrittenHints, type PracticeHintData } from "./hints";
import { RETURN_IMMINENT_MS } from "./labels";
import { logPracticeFailure, logPracticeRejection, type PracticeFailureIds } from "./log";
import {
  OWN_SENTENCE_TASK_TYPE, ownSentenceCapacity, planLesson, readLessonWordsOfTheDay,
} from "./composition";
import {
  choosePracticeTask, differentFromLast, orderByDifficulty, readyForOwnSentence, taskAnswerMode, taskInstruction, type PracticeFamiliarity, type PracticeTaskType, type TaskChoice,
} from "./pedagogy";
import { usesExpression } from "./feedback-guard";
import { unavailablePracticeOutput, type PracticeOutputEvaluation } from "./output-evaluation";
import { HIDDEN_CUE_AFTER_MS } from "./recall";
import { containsPhraseForm, normalizeForMatch, phraseRanges, revealsPhrase } from "./text";
import { leaksExpression, templateSituation } from "./situation";
import { spareExpressions, standInTasks } from "./stand-in";
import {
  markWordKnown,
  pickSessionWords,
  previewNextRound,
  recordPracticeReaction as recordEnginePracticeReaction,
  recordUnscoredPracticeAttempt,
  recordPracticeResult,
  type SessionWord,
} from "./word-source";

const START_READY_COUNT = 1;
// How many words of one round are prepared at the same time. A learner's own
// provider connection takes three requests at once (see the budget transport);
// the others stay free for the answer the learner has just sent and for writing.
const PREPARATION_LANES = { hosted: 3, byok: 1 } as const;
// How long the learner waits for a prepared task before a stand-in task built
// without a model takes its place: from the start of a round, and later on.
export const FIRST_TASK_WAIT_MS = 6_000;
export const NEXT_TASK_WAIT_MS = 2_000;
const NEXT_TASK_CHECK_MS = 150;
const STALE_ITEM_LEASE_MS = 2 * 60 * 1000;
const OUTPUT_CLAIM_RECOVERY_MS = 5 * 60 * 1000;
// A check claimed before this process started died with the process before it.
const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000;
const ALLOWED_REACTIONS: PracticeReaction[] = ["already_know", "too_easy", "not_relevant", "too_hard"];

export interface PracticeSessionDeps extends ServerDeps {
  config?: AppConfig;
}

type SessionRow = Row & {
  id: string;
  learner_id: string;
  request_id: string;
  status: string;
  requested_size: number;
  total: number;
};

type ItemRow = Row & {
  id: string;
  learner_id: string;
  session_id: string;
  ordinal: number;
  expression_id: string;
  word_status: string;
  status: string;
  word_text: string;
  meaning: string;
  ipa: string | null;
  frequency: string;
  why: string;
  task_type: string;
  hint_level: number;
  issued_at: string | null;
  familiarity_rating: string | null;
  generation_id: string | null;
  exercise_json: string | null;
};

interface StoredExercise extends PoolExercise {
  expressionId: string;
  taskType: PracticeTaskType;
  qualityDefinition?: string;
  suppressDerivedHints?: boolean;
  instruction: string;
  markedExpression: { start: number; end: number } | null;
  hintSteps: string[];
  teachingNote: string | null;
  answerMode: "choice" | "typed" | "output";
  isFallback: boolean;
  isWordOfDay?: boolean;
  otherSenses?: string[];
}

function ensurePracticeWordData(db: DatabaseSync, learnerId: string, expressionId: string, entry: StarterEntry | null, now: string): void {
  db.prepare(`INSERT OR IGNORE INTO practice_word_data
    (learner_id, expression_id, origin, morphology, part_of_speech, collocations_json, confusables_json, translation, source, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(learnerId, expressionId, entry?.origin ?? null, entry?.morphology ?? null, entry?.partOfSpeech ?? null,
      JSON.stringify(entry?.collocations ?? []), JSON.stringify(entry?.confusables ?? []), entry?.translation ?? null,
      entry && (entry.origin || entry.morphology || entry.collocations?.length || entry.confusables?.length) ? "starter" : "fallback", now);
}

// Word notes only help a task. Damaged ones count as missing, so the word can
// still be practised.
function readWordNotes(value: string, ids: PracticeFailureIds): string[] {
  try {
    const notes: unknown = JSON.parse(value);
    return Array.isArray(notes) ? notes.filter((note): note is string => typeof note === "string") : [];
  } catch (error) {
    logPracticeFailure("read_word_notes", error, ids);
    return [];
  }
}

// A database failure is not the fault of the word that met it.
function isDatabaseError(error: unknown): boolean {
  return error instanceof Error && (error as Error & { code?: unknown }).code === "ERR_SQLITE_ERROR";
}

// `shownStatus`: for an answered task, the state the word had when the task was
// shown. A right answer makes a new word "ready", and that must not take back
// the question about how well the learner knew it before.
function readTaskChoice(db: DatabaseSync, learnerId: string, expressionId: string, shownStatus?: string) {
  const progress = db.prepare(`SELECT answers, correct_answers, consecutive_errors, status, rung, word_check_answer, created_at
    FROM word_progress WHERE learner_id = ? AND expression_id = ?`)
    .get(learnerId, expressionId) as {
      answers: number; correct_answers: number; consecutive_errors: number; status: string; rung: number;
      word_check_answer: string | null; created_at: string;
    } | undefined;
  const rated = db.prepare("SELECT rating, updated_at FROM practice_word_familiarity WHERE learner_id = ? AND expression_id = ?")
    .get(learnerId, expressionId) as { rating: PracticeFamiliarity; updated_at: string } | undefined;
  const saved = db.prepare("SELECT familiarity FROM expressions WHERE learner_id = ? AND id = ?")
    .get(learnerId, expressionId) as { familiarity: string } | undefined;
  const recent = db.prepare(`SELECT correct, used_hint, hint_level, reaction, task_type, ai_verdict FROM word_practice_events
    WHERE learner_id = ? AND expression_id = ?
      AND (ai_verdict IS NULL OR ai_verdict <> 'unavailable')
    ORDER BY created_at DESC, rowid DESC LIMIT 3`)
    .all(learnerId, expressionId) as Array<{
      correct: number; used_hint: number; hint_level: number; reaction: string | null; task_type: string | null; ai_verdict: string | null;
    }>;
  const reaction = recent.find((event) => event.reaction !== null)?.reaction;
  const lastTask = db.prepare(`SELECT task_type,
      CASE WHEN json_valid(exercise_json) THEN json_extract(exercise_json, '$.taskType') END AS shown_type
    FROM practice_session_items WHERE learner_id = ? AND expression_id = ? AND status = 'answered'
    ORDER BY answered_at DESC, rowid DESC LIMIT 1`)
    .get(learnerId, expressionId) as { task_type: string; shown_type: string | null } | undefined;
  // A journal from another device brings answers without their rounds.
  const lastTaskType = String(lastTask?.shown_type ?? lastTask?.task_type ?? recent[0]?.task_type ?? "");
  const engineFamiliarity: PracticeFamiliarity | null = progress?.status === "active"
    ? "actively_using"
    : saved?.familiarity === "used"
      ? "actively_using"
    : progress?.word_check_answer === "know_unused" || saved?.familiarity === "known_unused"
      ? "know_not_using"
      : progress?.word_check_answer === "new" || progress?.word_check_answer === "not_sure"
        ? "unknown"
        : null;
  // What the learner said, lowered by the misses since then. The answer itself
  // stays stored as it was given. An earlier answer (Word Check, saving the
  // word) is as old as the word.
  const said = rated?.rating ?? engineFamiliarity;
  const misses = said && progress && progress.status !== "active" ? Number((db.prepare(`SELECT COUNT(*) AS n FROM word_practice_events
    WHERE learner_id = ? AND expression_id = ? AND correct = 0 AND created_at > ?
      AND (ai_verdict IS NULL OR ai_verdict <> 'unavailable')`)
    .get(learnerId, expressionId, rated?.updated_at ?? progress.created_at) as { n: number }).n) : 0;
  const familiarity = said && familiarityAfterMisses(said, misses);
  return {
    repetitions: Number(progress?.answers ?? 0),
    rung: Number(progress?.rung ?? 1),
    correctAnswers: Number(progress?.correct_answers ?? 0),
    consecutiveErrors: Number(progress?.consecutive_errors ?? 0),
    familiarity,
    familiarityFell: familiarity !== said,
    // My words already calls a ready word known: asking how well the learner
    // knows it would contradict that.
    familiarityQuestion: !rated && engineFamiliarity === null && (shownStatus ?? progress?.status) !== "ready",
    reaction: reaction === "already_know" || reaction === "too_easy" || reaction === "not_relevant" || reaction === "too_hard" ? reaction : null,
    status: progress?.status === "active" || progress?.status === "ready" || progress?.status === "hidden" ? progress.status : "learning",
    lastTaskType: isPracticeTaskType(lastTaskType) ? lastTaskType : null,
    recent: recent.map((event) => ({
      correct: event.correct === 1, hintLevel: Number(event.hint_level ?? event.used_hint), almost: event.ai_verdict === "almost",
    })),
  } as const;
}

function practiceAnswerDigest(answer: string, usedHint: boolean, dontKnow: boolean): string {
  return createHash("sha256").update(JSON.stringify([
    normalizePracticeAnswer(answer), usedHint, dontKnow,
  ])).digest("hex");
}

export function preparePracticeSession(
  learner: Learner,
  input: PracticeSessionPrepareRequest,
  deps: PracticeSessionDeps = {},
): Readiness {
  const db = deps.db ?? getDb();
  const config = deps.config ?? getConfig();
  const size = input.size ?? SESSION_SIZE;
  const sessionId = newId();
  const nowDate = deps.now ?? new Date();
  const now = nowDate.toISOString();

  const result = immediate((tx) => {
    const existing = tx.prepare(
      "SELECT * FROM practice_sessions WHERE learner_id = ? AND request_id = ?",
    ).get(learner.id, input.requestId) as SessionRow | undefined;
    if (existing) {
      if (Number(existing.requested_size) !== size) throw new ConflictError();
      return String(existing.id);
    }

    const chosenId = input.expressionId ? engineWordId(tx, learner.id, input.expressionId) : undefined;
    // "Practice these words": a round of exactly these words. A round open
    // elsewhere gives up the ones it has not finished and is continued later.
    // Words that cannot be practised are left out; with none left the request
    // is for an ordinary round.
    const listed = input.expressionIds
      ? [...new Set(input.expressionIds.map((id) => engineWordId(tx, learner.id, id)))]
        .filter((id) => listedWordCanBePractised(tx, learner.id, id))
      : [];
    if (listed.length > 0) {
      const open = openRoundOfWords(tx, learner.id, listed);
      if (open) return open;
    }
    const listedWords = takeWordsForRound(tx, learner.id, listed, nowDate);
    // "Try an easier task": a round of this one word. A round open elsewhere
    // stays as it is and is continued afterwards.
    const easierWord = input.easier && chosenId && chosenWordHasMeaning(tx, learner.id, chosenId)
      ? pickSavedWordForOpenRound(tx, learner.id, chosenId, nowDate, true, true)
      : null;

    // A word chosen to practise now comes next in the round that is already
    // open instead of starting a second one. A word that cannot be practised
    // simply continues that round; no guest quota is spent, because
    // no new session is created. Any open round is continued as-is, even
    // one whose every task is already answered: a reload after the last
    // answer (before the summary) must not start a second round and hide
    // the first round's result.
    // The same holds for a list with no word left to practise.
    if ((chosenId && !easierWord) || (input.expressionIds && listedWords.length === 0)) {
      if (chosenId) addWordToOpenRound(learner.id, chosenId, true, { db: tx, now: nowDate });
      const open = tx.prepare(
        `SELECT id FROM practice_sessions
         WHERE learner_id = ? AND status IN ('preparing', 'ready')
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      ).get(learner.id) as Row | undefined;
      if (open) return String(open.id);
    }

    const current = tx.prepare("SELECT quota_profile, funding_source FROM learners WHERE id = ? AND deleted_at IS NULL").get(learner.id);
    if (!current) throw new UnauthorizedError();
    if ((current.quota_profile === "guest" || current.quota_profile === "local")
      && current.funding_source === "hosted"
      && !isEmbeddedLocalLearner(learner.id, tx, config)) {
      const { start, end } = utcDayBounds(nowDate);
      const used = Number(tx.prepare(
        "SELECT COUNT(*) AS n FROM practice_sessions WHERE learner_id = ? AND created_at >= ? AND created_at < ?",
      ).get(learner.id, start, end)?.n ?? 0);
      if (used >= config.guestDailyPracticeSessions) throw new QuotaExceededError("evaluate", used, config.guestDailyPracticeSessions);
    }

    // Selection reserves new-word places, so replay lookup must happen first
    // and both operations must share this write transaction.
    const exactWords = easierWord ? [easierWord] : listedWords;
    let picked = exactWords.length > 0 ? exactWords : pickSessionWords(learner.id, size, { db: tx, now: nowDate }).slice(0, size);
    // The learner's chosen word must be in this new round. It takes
    // the place of the last engine-picked word when the engine did not pick
    // it itself, so the round does not grow. A foreign, unknown or hidden
    // word is not the learner's to practise and yields an ordinary round.
    let requestedWord: SessionWord | null = null;
    if (chosenId && !easierWord) {
      // A word with no meaning yet is not substituted into the new round: an
      // ordinary round starts instead.
      if (chosenWordHasMeaning(tx, learner.id, chosenId)) {
        // The learner's explicit choice starts the round with this word even
        // when its turn or the show limits would skip it.
        requestedWord = pickSavedWordForOpenRound(tx, learner.id, chosenId, nowDate, true, true);
        if (requestedWord && !picked.some((word) => word.expressionId === requestedWord!.expressionId)) {
          picked = picked.length > 0 ? [...picked.slice(0, -1), requestedWord] : [requestedWord];
        }
      }
    }
    // Words of the day that still need the learner's own sentence today join
    // the engine's choice; the rest of the lesson stays the engine's.
    // The rule shapes the full lesson only; a shorter round requested through
    // the API keeps the engine's composition.
    const daily = size === SESSION_SIZE && exactWords.length === 0
      ? readLessonWordsOfTheDay(tx, learner, nowDate, config, deps.providerAccess)
      : { applies: false, words: [] };
    const plan = daily.applies ? planLesson(picked, daily.words, size) : { words: picked, ownSentence: [] };
    let selected = plan.words;
    // The words-of-the-day plan may have replaced the chosen word again;
    // the learner's explicit choice stays mandatory, taking the last place
    // that is not a word-of-the-day sentence task when one is free.
    if (requestedWord && !selected.some((word) => word.expressionId === requestedWord!.expressionId)) {
      const ownSentenceIds = new Set(plan.ownSentence);
      let replaceIndex = selected.findLastIndex((word) => !ownSentenceIds.has(word.expressionId));
      if (replaceIndex < 0) replaceIndex = selected.length - 1;
      selected = replaceIndex >= 0
        ? selected.map((word, index) => (index === replaceIndex ? requestedWord! : word))
        : [requestedWord];
    }
    const snapshots = selected.flatMap((word) => {
      const expression = tx.prepare(
        "SELECT id, meaning, ipa FROM expressions WHERE id = ? AND learner_id = ?",
      ).get(word.expressionId, learner.id) as Row | undefined;
      if (expression) {
        const curated = starterEntry(word.text) ?? null;
        const savedMeaning = String(expression.meaning).trim();
        return [{ word, meaning: savedMeaning || curated?.definition || "", ipa: sanitizeIpa(expression.ipa || curated?.pronunciation, word.text), curated }];
      }
      const curated = starterEntry(word.text);
      if (!curated) return [];
      // Curated starter data remains the source for words without a saved IPA.
      return [{ word, meaning: curated.definition, ipa: sanitizeIpa(curated.pronunciation, word.text), curated }];
    });
    let freshOrdinal = 0;
    const variationOffset = createHash("sha256").update(sessionId).digest()[0] % 3;
    const planWord = ({ word, meaning, ipa, curated }: typeof snapshots[number], ordinal: number) => {
      ensurePracticeWordData(tx, learner.id, word.expressionId, curated, now);
      const choice = readTaskChoice(tx, learner.id, word.expressionId);
      // New words take turns, so that a round of them mixes kinds of task.
      const variationIndex = choice.repetitions === 0 ? freshOrdinal++ : ordinal + variationOffset;
      const transparent = curated?.transparent ?? false;
      const task = differentFromLast(easierWord ? { taskType: "meaning_recognition", stuck: false } : choosePracticeTask({ ...choice, transparent, polysemous: Boolean(curated?.senses?.length), variationIndex }), choice.lastTaskType, transparent);
      return { word, meaning, ipa, ordinal, choice, task, transparent, routed: Boolean(curated?.transparent) || (Boolean(curated?.senses?.length) && task.taskType === "define_in_own_words") };
    };
    // A word that cannot be planned is left out; the others make the round.
    const taskRows = snapshots.flatMap((snapshot, ordinal) => {
      try {
        return [planWord(snapshot, ordinal)];
      } catch (error) {
        logPracticeFailure("plan_word", error, { sessionId });
        if (isDatabaseError(error)) throw error;
        return [];
      }
    });
    const orderedLesson = orderByDifficulty(daily.applies
      ? dailyLessonTasks(taskRows, plan.ownSentence)
      : engineLessonTasks(tx, learner.id, taskRows, config));
    // The chosen word stands first, unless the soft opening below moves a
    // cold free-answer task behind a gentler first task.
    const requestedFirst = chosenId
      ? orderedLesson.filter((entry) => entry.row.word.expressionId === chosenId)
        .concat(orderedLesson.filter((entry) => entry.row.word.expressionId !== chosenId))
      : orderedLesson;
    const lesson = softOpening(requestedFirst);
    const total = taskRows.length;
    const status = total === 0 ? "empty" : "preparing";
    tx.prepare(
      `INSERT INTO practice_sessions (id, learner_id, request_id, status, requested_size,
         total, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(sessionId, learner.id, input.requestId, status, size, total, now);
    lesson.forEach(({ row: { word, meaning, ipa }, taskType }, ordinal) => {
      const storedTaskType = taskTypeForStorage(taskType);
      const isWordOfDay = plan.ownSentence.includes(word.expressionId);
      const plannedExercise = isVariantTaskType(taskType) || isWordOfDay
        ? JSON.stringify({
            ...(isVariantTaskType(taskType) ? { plannedTaskType: taskType } : {}),
            ...(isWordOfDay ? { isWordOfDay: true } : {}),
          })
        : null;
      // Daily sentence tasks name the unused word of the day that selected
      // them. Other output tasks keep the engine's original reason.
      const why = taskType === OWN_SENTENCE_TASK_TYPE && isWordOfDay
        ? "This is a word of the day you have not used on your own today."
        : word.reason;
      tx.prepare(
        `INSERT INTO practice_session_items
           (id, learner_id, session_id, ordinal, expression_id, word_text, meaning, ipa,
            slot, word_status, start_rung, frequency, why, status, task_type, exercise_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      ).run(
        newId(), learner.id, sessionId, ordinal, word.expressionId, word.text, meaning, ipa,
        word.slot, word.status, word.startRung, word.frequency, why, storedTaskType, plannedExercise,
      );
    });
    return sessionId;
  }, db);

  return practiceSessionReadiness(learner.id, result, { ...deps, db });
}

interface PlannedTaskRow {
  word: SessionWord;
  meaning: string;
  ipa: string | null;
  choice: ReturnType<typeof readTaskChoice>;
  task: TaskChoice;
  transparent?: boolean;
  routed?: boolean;
}

interface PlannedLessonTask {
  row: PlannedTaskRow;
  taskType: PracticeTaskType;
}

// A lesson shaped by the words of the day: one own-sentence task per given
// word and the engine's quick task for every other word. The session-level
// free-answer share below does not apply: the own-sentence tasks are the
// lesson's free answers. A word the learner has only begun to recognize, or has
// just missed, keeps its quick task, also as a word of the day.
function dailyLessonTasks(taskRows: PlannedTaskRow[], ownSentence: readonly string[]): PlannedLessonTask[] {
  const ownIds = new Set(taskRows.filter((row) => ownSentence.includes(row.word.expressionId) && readyForOwnSentence(row.choice))
    .slice(0, ownSentenceCapacity(taskRows.length)).map((row) => row.word.expressionId));
  return taskRows.map((row) => ({
    row,
    taskType: ownIds.has(row.word.expressionId)
      ? differentFromLast({ taskType: OWN_SENTENCE_TASK_TYPE }, row.choice.lastTaskType, row.transparent ?? false).taskType
      : row.task.taskType,
  }));
}

// Every round starts softly: the first task is never a cold free-text one
// ("Explain ...") for a word the learner has not yet answered correctly. Such
// a task moves behind the first other task; a round with nothing else opens
// with a recognition task for its first word. A free-answer task for a word the
// learner already knows stays where it is.
const FREE_ANSWER_TASKS: ReadonlySet<PracticeTaskType> = new Set(["define_in_own_words", "use_in_sentence"]);

function isColdOpening(entry: PlannedLessonTask): boolean {
  return FREE_ANSWER_TASKS.has(entry.taskType) && entry.row.choice.correctAnswers === 0;
}

export function softOpening(lesson: PlannedLessonTask[]): PlannedLessonTask[] {
  if (lesson.length === 0 || !isColdOpening(lesson[0])) return lesson;
  // A routed task (transparent -> use_in_sentence, polysemous -> define) keeps
  // its type even as the opening task; softening must not bypass the routing.
  if (lesson[0].row.routed) return lesson;
  const soft = lesson.findIndex((entry) => !isColdOpening(entry));
  if (soft > 0) {
    const out = [...lesson];
    [out[0], out[soft]] = [out[soft], out[0]];
    return out;
  }
  return [{ ...lesson[0], taskType: "meaning_recognition" }, ...lesson.slice(1)];
}

// The composition without words of the day: the engine's tasks, with at most 15%
// free-answer tasks for suitable words.
function engineLessonTasks(
  tx: DatabaseSync,
  learnerId: string,
  taskRows: PlannedTaskRow[],
  config: AppConfig,
): PlannedLessonTask[] {
  const hasAnyFamiliarityRatings = Boolean(tx.prepare("SELECT 1 FROM practice_word_familiarity WHERE learner_id = ? LIMIT 1")
    .get(learnerId));
  const outputCandidates = taskRows.filter(({ word, choice, task, transparent }) => {
    // Its only free answer is a sentence, and it had one last time.
    if (transparent && choice.lastTaskType === "use_in_sentence") return false;
    if (!config.aiEnabled || word.status === "active" || choice.familiarityQuestion || task.stuck || choice.reaction === "too_hard") return false;
    if (!readyForOwnSentence(choice)) return false;
    if (hasAnyFamiliarityRatings) return choice.familiarity === "know_not_using";
    return choice.repetitions >= 3 && choice.correctAnswers >= 3 && choice.consecutiveErrors <= 1 &&
      choice.familiarity !== "unknown" && choice.familiarity !== "actively_using";
  }).slice(-Math.max(1, Math.floor(taskRows.length * 0.15)));
  const outputTasks = outputCandidates.map(({ word }) => {
    const previous = tx.prepare(`SELECT task_type FROM word_practice_events
      WHERE learner_id = ? AND expression_id = ? AND task_type IN ('define_in_own_words', 'use_in_sentence')
        AND (ai_verdict IS NULL OR ai_verdict <> 'unavailable')
      ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(learnerId, word.expressionId) as { task_type: string } | undefined;
    const routedTask = taskRows.find((row) => row.word.expressionId === word.expressionId);
    const taskType: PracticeTaskType = routedTask?.task.taskType === "use_in_sentence"
      ? "use_in_sentence"
      : previous?.task_type === "define_in_own_words"
        ? "use_in_sentence"
        : "define_in_own_words";
    return { expressionId: word.expressionId, taskType };
  });
  const outputByExpression = new Map(outputTasks.map((task) => [task.expressionId, task.taskType]));
  return taskRows.map((row) => ({
    row,
    taskType: outputByExpression.get(row.word.expressionId) ?? row.task.taskType,
  }));
}

export function practiceSessionReadiness(
  learnerId: string,
  sessionId: string,
  deps: ServerDeps = {},
): Readiness {
  const db = deps.db ?? getDb();
  const session = getSession(db, learnerId, sessionId);
  const ready = countItems(db, learnerId, sessionId, "status IN ('ready', 'issued', 'answered')");
  const answered = countItems(db, learnerId, sessionId, "status = 'answered'");
  const canStart = session.status !== "finished" && session.total > 0 && ready >= Math.min(START_READY_COUNT, session.total);
  return PracticeSessionReadiness.parse({
    sessionId,
    ready,
    total: Number(session.total),
    status: session.status,
    canStart,
    answered,
    ...roundNoteField(db, learnerId, Number(session.total), deps.now ?? new Date()),
  });
}

function roundNoteField(db: DatabaseSync, learnerId: string, total: number, now: Date): { note?: string } {
  const note = roundSizeNote(db, learnerId, total, now);
  return note ? { note } : {};
}

// The most recent unfinished session for this learner, if any. Reloading the
// practice page resumes it instead of creating a second one.
export function findActivePracticeSession(
  learnerId: string,
  deps: ServerDeps = {},
): Readiness | null {
  const db = deps.db ?? getDb();
  const sessionId = immediate((tx) => {
    const session = tx.prepare(
      `SELECT id, total FROM practice_sessions
       WHERE learner_id = ? AND status IN ('preparing', 'ready')
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(learnerId) as Row | undefined;
    if (!session) return null;
    const items = tx.prepare(`SELECT expression_id, word_text, meaning
      FROM practice_session_items WHERE learner_id = ? AND session_id = ? ORDER BY ordinal`)
      .all(learnerId, String(session.id)) as Array<{ expression_id: string; word_text: string; meaning: string }>;
    const { start, end } = learningDay(tx, learnerId, deps.now ?? new Date());
    // Only the learner's own typing or speech uses up a word of the day. Help
    // from a suggestion and a wrong own word are stored in the same table.
    const dailyWordUsedAfterPreparation = tx.prepare(`SELECT 1
      FROM practice_session_items i JOIN word_use_events u
        ON u.learner_id = i.learner_id AND u.word_id = i.expression_id
      WHERE i.learner_id = ? AND i.session_id = ?
        AND CASE WHEN json_valid(i.exercise_json) THEN json_extract(i.exercise_json, '$.isWordOfDay') END = 1
        AND u.kind IN ('independent_writing', 'independent_speaking')
        AND u.created_at >= ? AND u.created_at < ?
      LIMIT 1`).get(learnerId, String(session.id), start.toISOString(), end.toISOString());
    const stale = Boolean(dailyWordUsedAfterPreparation) || items.length !== Number(session.total) || items.some((item) => {
      const current = tx.prepare(`SELECT p.text, e.text AS expression_text, e.meaning AS expression_meaning
        FROM word_progress p LEFT JOIN expressions e
          ON e.id = p.expression_id AND e.learner_id = p.learner_id
        WHERE p.learner_id = ? AND p.expression_id = ?`)
        .get(learnerId, item.expression_id) as {
          text: string; expression_text: string | null; expression_meaning: string | null;
        } | undefined;
      if (!current) return true;
      const text = current.expression_text ?? current.text;
      const meaning = current.expression_meaning ?? starterEntry(text)?.definition;
      return text !== item.word_text || meaning !== item.meaning;
    });
    if (stale) {
      tx.prepare(`UPDATE practice_session_items SET status = 'failed'
        WHERE learner_id = ? AND session_id = ? AND status IN ('pending', 'generating', 'ready', 'issued')`)
        .run(learnerId, String(session.id));
      tx.prepare(`UPDATE practice_sessions SET status = 'failed'
        WHERE id = ? AND learner_id = ? AND status IN ('preparing', 'ready')`)
        .run(String(session.id), learnerId);
      return null;
    }
    return String(session.id);
  }, db);
  return sessionId ? practiceSessionReadiness(learnerId, sessionId, deps) : null;
}

export function hasPreparationWork(learnerId: string, sessionId: string, db = getDb()): boolean {
  const row = db.prepare(
    `SELECT 1 FROM practice_sessions s JOIN practice_session_items i
       ON i.session_id = s.id AND i.learner_id = s.learner_id
     WHERE s.id = ? AND s.learner_id = ? AND s.status IN ('preparing', 'ready')
       AND i.status IN ('pending', 'generating') LIMIT 1`,
  ).get(sessionId, learnerId);
  return Boolean(row);
}

// A prepared candidate that breaks a rule of its task. The next candidate may
// be fine; any other error says nothing about the candidate.
class UnusableExerciseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnusableExerciseError";
  }
}

// Next's after() callback and readiness polling both enter here. Per-item leases
// make overlapping continuations harmless, while the token fences stale workers.
// One word's failure stays with that word: the rest of the round goes on.
export async function continuePracticePreparation(
  learnerId: string,
  sessionId: string,
  providerAccess: ProviderAccess,
  deps: PracticeSessionDeps = {},
): Promise<void> {
  const db = deps.db ?? getDb();
  const lanes = PREPARATION_LANES[fundingSource(learnerId, db)];
  await Promise.all(Array.from({ length: lanes }, () =>
    runPreparationLane(db, learnerId, sessionId, lanes, providerAccess, deps)));
}

async function runPreparationLane(
  db: DatabaseSync, learnerId: string, sessionId: string, lanes: number,
  providerAccess: ProviderAccess, deps: PracticeSessionDeps,
): Promise<void> {
  while (true) {
    const now = deps.now ?? new Date();
    let claim: ItemRow | undefined;
    try {
      claim = claimNextItem(db, learnerId, sessionId, now, lanes);
    } catch (error) {
      logPracticeFailure("claim_word", error, { sessionId });
      // Nothing was claimed, so every word keeps its state for the next poll.
      return;
    }
    if (!claim) return;
    if (!await prepareClaimedWord(db, learnerId, sessionId, claim, now, providerAccess, deps)) return;
  }
}

// Returns false when this worker should stop: another one holds the word's
// generation lease, or the database cannot be written.
async function prepareClaimedWord(
  db: DatabaseSync,
  learnerId: string,
  sessionId: string,
  claim: ItemRow,
  now: Date,
  providerAccess: ProviderAccess,
  deps: PracticeSessionDeps,
): Promise<boolean> {
  const ids = { sessionId, itemId: String(claim.id) };
  const target = String(claim.word_text);
  const meaning = String(claim.meaning);
  const expressionId = String(claim.expression_id);
  try {
    const { requestedTaskType, common } = readItemPlan(db, learnerId, claim, ids);
    const generated = await generateCheckedExercise({
      db, learnerId, expressionId, target, meaning, taskType: requestedTaskType, now, providerAccess, deps, ids, common,
    });
    // Existing deterministic content keeps a learner moving whatever stopped
    // the generated exercise.
    const stored = generated.exercise ?? buildStandIn(db, learnerId, claim, ids, generated.rejected);
    const saved = immediate((tx) => {
      const current = tx.prepare(
        `SELECT status FROM practice_sessions WHERE id = ? AND learner_id = ?`,
      ).get(sessionId, learnerId) as Row | undefined;
      if (!current || current.status === "finished") return false;
      const updated = tx.prepare(
        `UPDATE practice_session_items SET status = 'ready', exercise_json = ?, task_type = ?,
           generation_started_at = NULL
         WHERE id = ? AND learner_id = ? AND session_id = ?
           AND status = 'generating' AND generation_id = ?`,
      ).run(JSON.stringify(stored), taskTypeForStorage(stored.taskType), String(claim.id), learnerId, sessionId, String(claim.generation_id));
      if (Number(updated.changes) > 0) refreshSessionStatus(tx, learnerId, sessionId);
      return Number(updated.changes) > 0;
    }, db);
    // A result that came too late replaced nothing: its stand-in is already logged.
    if (saved && !generated.exercise) {
      logPracticeRejection("stand_in_used", { taskType: requestedTaskType, reasons: [generated.rejected ? "all_rejected" : "not_generated"] }, ids);
    }
    return true;
  } catch (error) {
    logPracticeFailure("prepare_word", error, ids);
    if (error instanceof ConflictError) {
      releaseWord(db, learnerId, sessionId, claim);
      return false;
    }
    return failWord(db, learnerId, sessionId, claim);
  }
}

function readItemPlan(db: DatabaseSync, learnerId: string, item: ItemRow, ids: PracticeFailureIds) {
  const planned = readPlannedExercise(item.exercise_json, ids);
  const taskChoice = readTaskChoice(db, learnerId, String(item.expression_id));
  return {
    lastTaskType: taskChoice.lastTaskType,
    requestedTaskType: planned.taskType ?? (isPracticeTaskType(item.task_type) ? item.task_type : "meaning_recognition" as const),
    common: {
      isWordOfDay: planned.isWordOfDay,
      word: String(item.word_text),
      meaning: String(item.meaning),
      reason: String(item.why),
      familiarityQuestion: taskChoice.familiarityQuestion,
      stuck: choosePracticeTask(taskChoice).stuck,
    },
  };
}

// The first stand-in task that keeps every rule of its kind. The last one asks
// for the learner's own words and always fits.
function buildStandIn(
  db: DatabaseSync, learnerId: string, item: ItemRow, ids: PracticeFailureIds, suppressDerivedHints: boolean,
  preferChoice = false,
): StoredExercise {
  const { requestedTaskType, lastTaskType, common } = readItemPlan(db, learnerId, item, ids);
  const expressionId = String(item.expression_id);
  const data = readPracticeWordData(db, learnerId, expressionId, common.word, common.meaning, ids);
  const tasks = standInTasks({ expressionId, target: common.word, meaning: common.meaning, taskType: requestedTaskType, lastTaskType, preferChoice });
  for (const [index, { taskType, exercise }] of tasks.entries()) {
    try {
      return validateAndStoreExercise({
        ...common, exercise: shuffleChoiceOptions(exercise), taskType, isFallback: true, suppressDerivedHints, data,
      });
    } catch (error) {
      logPracticeFailure("stand_in_candidate", error, ids);
      if (!(error instanceof UnusableExerciseError) || index === tasks.length - 1) throw error;
    }
  }
  throw new UnusableExerciseError("no stand-in task");
}

// Gives the learner's next word a stand-in task now. The worker that still
// prepares the word finds its lease gone and changes nothing; what it wrote to
// the pool serves a later round.
function issueStandIn(learnerId: string, sessionId: string, preferChoice: boolean, deps: ServerDeps): void {
  const db = deps.db ?? getDb();
  immediate((tx) => {
    const session = getSession(tx, learnerId, sessionId);
    if (session.status !== "preparing" && session.status !== "ready") return;
    const item = tx.prepare(`SELECT * FROM practice_session_items WHERE learner_id = ? AND session_id = ?
      AND status IN ('issued', 'ready', 'pending', 'generating')
      ORDER BY CASE status WHEN 'issued' THEN 0 ELSE 1 END, ordinal LIMIT 1`).get(learnerId, sessionId) as ItemRow | undefined;
    if (!item || (item.status !== "pending" && item.status !== "generating")) return;
    const ids = { sessionId, itemId: String(item.id) };
    let stored: StoredExercise | null = null;
    try {
      stored = buildStandIn(tx, learnerId, item, ids, false, preferChoice);
      logPracticeRejection("stand_in_used", { taskType: String(item.task_type), reasons: [preferChoice ? "no_practice_model" : "not_ready_in_time"] }, ids);
    } catch (error) {
      logPracticeFailure("stand_in", error, ids);
      if (isDatabaseError(error)) throw error;
    }
    tx.prepare(`UPDATE practice_session_items SET status = ?, exercise_json = COALESCE(?, exercise_json),
        task_type = COALESCE(?, task_type), generation_id = NULL, generation_started_at = NULL
      WHERE id = ? AND learner_id = ? AND session_id = ? AND status IN ('pending', 'generating')`)
      .run(stored ? "ready" : "failed", stored ? JSON.stringify(stored) : null,
        stored ? taskTypeForStorage(stored.taskType) : null, String(item.id), learnerId, sessionId);
    refreshSessionStatus(tx, learnerId, sessionId);
  }, db);
}

// Give the first task time to arrive only when this request can prepare it.
export function startPracticeRound(
  learnerId: string, sessionId: string, options: { preparing: boolean }, deps: ServerDeps = {},
): void {
  const db = deps.db ?? getDb();
  const session = getSession(db, learnerId, sessionId);
  if (session.status !== "preparing") return;
  if (options.preparing && (deps.now ?? new Date()).getTime() - Date.parse(String(session.created_at)) < FIRST_TASK_WAIT_MS) return;
  issueStandIn(learnerId, sessionId, !options.preparing, { ...deps, db });
}

// The learner's next task: the prepared one when it is ready in time, else a
// stand-in. `preparing` is false when nothing works on the round (no key came
// with the request), so there is nothing to wait for.
export async function waitForPracticeExercise(
  learnerId: string, sessionId: string, options: { preparing: boolean; signal?: AbortSignal }, deps: ServerDeps = {},
) {
  const db = deps.db ?? getDb();
  const started = Date.now();
  let next = nextPracticeExercise(learnerId, sessionId, { ...deps, db });
  if (next.status !== "waiting") return next;
  const answered = countItems(db, learnerId, sessionId, "status = 'answered'");
  const deadline = !options.preparing ? started : answered > 0 ? started + NEXT_TASK_WAIT_MS
    : Date.parse(String(getSession(db, learnerId, sessionId).created_at)) + FIRST_TASK_WAIT_MS;
  while (next.status === "waiting" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, NEXT_TASK_CHECK_MS));
    // The learner left: the task stays with the worker that prepares it.
    if (options.signal?.aborted) return next;
    next = nextPracticeExercise(learnerId, sessionId, { ...deps, db });
  }
  if (next.status !== "waiting") return next;
  issueStandIn(learnerId, sessionId, !options.preparing, { ...deps, db });
  return nextPracticeExercise(learnerId, sessionId, { ...deps, db });
}

// Three expressions of the starter set after the model's own options, for a task
// that asks for the expression.
function withSpares(
  { options, sentence, answer }: PoolExercise, taskType: PracticeTaskType, word: { expressionId: string; target: string; meaning: string },
): string[] | null {
  if (!options || (taskType !== "cloze" && taskType !== "definition_match")) return options;
  const known = new Set(options.map(normalizeForMatch));
  return [...options, ...spareExpressions(word).filter((spare) => !known.has(normalizeForMatch(spare)) &&
    (taskType !== "cloze" || articleDoesNotReveal(sentence, [spare], answer)))];
}

// The answer and the first three wrong options, in their order.
function fourOptions(options: string[] | null, answer: string): string[] | null {
  if (!options) return null;
  const right = options.find((option) => normalizeForMatch(option) === normalizeForMatch(answer));
  const wrong = options.filter((option) => option !== right).slice(0, 3);
  return options.filter((option) => option === right || wrong.includes(option));
}

// Two requests of two exercises each.
const MAX_CANDIDATES = 4;
const ONE_ANSWER_ADVICE = "In the earlier exercises other options fitted the sentence too. State a fact that excludes them: a reason, a time, a place or a result.";

// A few candidates are tried. Only an unusable candidate leads to the
// next one: a refused, failed or unpaid request would fail the same way again.
async function generateCheckedExercise(input: {
  db: DatabaseSync;
  learnerId: string;
  expressionId: string;
  target: string;
  meaning: string;
  taskType: PracticeTaskType;
  now: Date;
  providerAccess: ProviderAccess;
  deps: PracticeSessionDeps;
  ids: { sessionId: string; itemId: string };
  common: Pick<Parameters<typeof validateAndStoreExercise>[0],
    "isWordOfDay" | "word" | "meaning" | "reason" | "familiarityQuestion" | "stuck">;
}): Promise<{ exercise: StoredExercise | null; rejected: boolean }> {
  const { db, learnerId, expressionId, target, meaning, taskType, now, providerAccess, ids } = input;
  const rung = poolRungForTask(taskType);
  const excludedSentenceHashes = new Set<string>();
  let rejected = false;
  let advice: string | undefined;
  let timeouts = 0;
  for (let attempt = 0; attempt < MAX_CANDIDATES; attempt += 1) {
    try {
      const config = input.deps.config ?? getConfig();
      if (attempt === 0) {
        await ensurePracticeTranslation(learnerId, {
          word: target,
          meaning,
          language: learnerTranslationLanguage(db, learnerId),
        }, { db, now, config, providerAccess, failureIds: ids });
      }
      const candidate = await takePoolExercise(learnerId, expressionId, rung, {
        db, now, providerAccess, config, excludedSentenceHashes, failureIds: ids, advice,
        needsGap: taskType === "collocation_fill" || taskType === "example_completion",
      });
      if (candidate.rung !== rung) throw new ConflictError();
      excludedSentenceHashes.add(sentenceHash(candidate.sentence));
      // Validate the rendered task frame before checking it. Some task
      // kinds replace the pool sentence, prompt, answer, or choices.
      const task = {
        ...input.common, exercise: { ...candidate, options: fourOptions(candidate.options, candidate.answer) }, taskType,
        data: readPracticeWordData(db, learnerId, expressionId, target, meaning, ids),
      };
      const prepared = validateAndStoreExercise(task);
      const hintSteps = task.data.curated ? modelWrittenHints(prepared.hintSteps, prepared.hint) : prepared.hintSteps;
      const quality = await checkPracticeExercise({ learnerId, target, meaning, exercise: {
        // The check sees the spare wrong options too and names the four to show.
        ...prepared, options: prepared.options && withSpares(candidate, taskType, { expressionId, target, meaning }), hintSteps,
      } }, { db, now, config, providerAccess });
      if (quality.reasons.length || !quality.hintsUsable) {
        logPracticeRejection("quality_check", { taskType, reasons: [...quality.reasons, ...(quality.hintsUsable ? [] : ["hints_dropped"])] }, ids);
      }
      if (quality.reasons.length === 0) {
        const kept = quality.hintsUsable && !quality.options ? prepared : validateAndStoreExercise({
          ...task, exercise: shuffleChoiceOptions({ ...candidate, options: quality.options }), suppressDerivedHints: !quality.hintsUsable,
        });
        return { exercise: quality.acceptedAnswers ? { ...kept, acceptedAnswers: quality.acceptedAnswers } : kept, rejected };
      }
      rejected = true;
      if (quality.reasons.includes("several_answers_fit")) advice = ONE_ANSWER_ADVICE;
    } catch (error) {
      logPracticeFailure("prepare_candidate", error, ids);
      // Before any candidate, a conflict means another worker is generating
      // for this word; it is left for that worker.
      if (error instanceof ConflictError && attempt === 0) throw error;
      // One lost connection says little about the next request.
      if (error instanceof ModelTimeoutError && timeouts++ === 0) continue;
      if (!(error instanceof UnusableExerciseError || error instanceof ModelOutputError)) break;
    }
  }
  return { exercise: null, rejected };
}

export function nextPracticeExercise(learnerId: string, sessionId: string, deps: ServerDeps = {}) {
  const db = deps.db ?? getDb();
  return immediate((tx) => {
    const pendingFamiliarity = findPendingFamiliarity(tx, learnerId, sessionId);
    // Each turn either answers or closes one word that cannot be shown, so the
    // loop ends with the round's words.
    while (true) {
      const session = getSession(tx, learnerId, sessionId);
      if (session.status === "finished" || session.status === "empty" || session.status === "failed") {
        return { status: "complete" as const, exercise: null, pendingFamiliarity };
      }
      // The task already on screen first, then the next one in order. A later
      // task never overtakes one that is still being prepared: the lesson's
      // order (own sentences apart and last) is part of its plan.
      const item = tx.prepare(
        `SELECT * FROM practice_session_items
         WHERE learner_id = ? AND session_id = ? AND status IN ('issued', 'ready', 'pending', 'generating')
         ORDER BY CASE status WHEN 'issued' THEN 0 ELSE 1 END, ordinal LIMIT 1`,
      ).get(learnerId, sessionId) as ItemRow | undefined;
      if (!item) return { status: "complete" as const, exercise: null, pendingFamiliarity };
      if (item.status === "pending" || item.status === "generating") {
        return { status: "waiting" as const, exercise: null, pendingFamiliarity };
      }

      let exercise: ReturnType<typeof publicExercise>;
      try {
        exercise = publicExercise(item, tx);
      } catch (error) {
        logPracticeFailure("serve_word", error, { sessionId, itemId: String(item.id) });
        if (isDatabaseError(error)) throw error;
        // This word cannot be shown now or later; the round goes on without it.
        tx.prepare(
          `UPDATE practice_session_items SET status = 'failed'
           WHERE id = ? AND learner_id = ? AND session_id = ? AND status IN ('issued', 'ready')`,
        ).run(String(item.id), learnerId, sessionId);
        refreshSessionStatus(tx, learnerId, sessionId);
        continue;
      }

      if (item.status === "ready") {
        const now = (deps.now ?? new Date()).toISOString();
        tx.prepare(
          // The word may have moved since the round was planned.
          `UPDATE practice_session_items SET status = 'issued', issued_at = COALESCE(issued_at, ?),
             word_status = COALESCE((SELECT p.status FROM word_progress p
               WHERE p.learner_id = practice_session_items.learner_id
                 AND p.expression_id = practice_session_items.expression_id), word_status)
           WHERE id = ? AND learner_id = ? AND session_id = ? AND status = 'ready'`,
        ).run(now, String(item.id), learnerId, sessionId);
        tx.prepare(
          `UPDATE practice_sessions SET started_at = COALESCE(started_at, ?)
           WHERE id = ? AND learner_id = ?`,
        ).run(now, sessionId, learnerId);
      }
      return { status: "ready" as const, exercise, hintUsed: Boolean(item.hint_used), pendingFamiliarity };
    }
  }, db);
}

export function getPracticeHint(
  learnerId: string,
  sessionId: string,
  exerciseId: string,
  deps: ServerDeps = {},
) {
  const db = deps.db ?? getDb();
  return immediate((tx) => {
    const item = getItem(tx, learnerId, sessionId, exerciseId);
    if (item.status !== "issued") throw new ConflictError();
    const exercise = parseStoredExercise(item, tx);
    const count = exercise.hintSteps.length;
    if (count === 0 || Number(item.hint_level ?? 0) >= count) throw new ConflictError();
    const level = Math.min(count, Number(item.hint_level ?? 0) + 1);
    const hint = exercise.hintSteps[level - 1];
    tx.prepare(
      `UPDATE practice_session_items SET hint_used = 1, hint_level = ?
       WHERE id = ? AND learner_id = ? AND session_id = ? AND status = 'issued'`,
    ).run(level, exerciseId, learnerId, sessionId);
    const translation = level === 1 && exercise.taskType === "meaning_to_word"
      ? readPracticeWordData(tx, learnerId, item.expression_id, item.word_text, item.meaning).translation
      : null;
    return { exerciseId, level, hint, translation, nextAvailable: level < count };
  }, db);
}

export function recordPracticeFamiliarity(
  learnerId: string,
  sessionId: string,
  input: PracticeSessionFamiliarityRequest,
  deps: ServerDeps = {},
) {
  const db = deps.db ?? getDb();
  return immediate((tx) => {
    const item = getItem(tx, learnerId, sessionId, input.exerciseId);
    if (item.status !== "issued" && item.status !== "answered") throw new ConflictError();
    const rated = tx.prepare(`INSERT OR IGNORE INTO practice_word_familiarity
      (learner_id, expression_id, rating, first_seen_at, updated_at)
      VALUES (?, ?, ?, ?, ?)`)
      .run(learnerId, item.expression_id, input.rating, (deps.now ?? new Date()).toISOString(), (deps.now ?? new Date()).toISOString());
    // "I use it" takes the word out of learning, once: a repeated request keeps
    // whatever the word has become since.
    if (Number(rated.changes) === 1 && input.rating === "actively_using") {
      markWordKnown({ learnerId, expressionId: String(item.expression_id) }, { db: tx, now: deps.now });
    }
    const stored = tx.prepare(`SELECT rating FROM practice_word_familiarity
      WHERE learner_id = ? AND expression_id = ?`).get(learnerId, item.expression_id) as { rating: PracticeFamiliarity };
    tx.prepare(`UPDATE practice_session_items SET familiarity_rating = ?
      WHERE id = ? AND learner_id = ? AND session_id = ? AND familiarity_rating IS NULL`)
      .run(stored.rating, input.exerciseId, learnerId, sessionId);
    return PracticeSessionFamiliarityResponse.parse({ exerciseId: input.exerciseId, rating: stored.rating, recorded: true });
  }, db);
}

export function getPracticeOutputContext(
  learnerId: string,
  sessionId: string,
  exerciseId: string,
  deps: ServerDeps = {},
) {
  const db = deps.db ?? getDb();
  const item = getItem(db, learnerId, sessionId, exerciseId);
  if (item.status !== "issued") return null;
  const exercise = parseStoredExercise(item, db);
  if (exercise.answerMode !== "output" ||
    (exercise.taskType !== "define_in_own_words" && exercise.taskType !== "use_in_sentence")) return null;
  const data = readPracticeWordData(db, learnerId, String(item.expression_id), String(item.word_text), String(item.meaning));
  return {
    learnerId,
    taskType: exercise.taskType,
    target: String(item.word_text),
    meaning: String(item.meaning),
    partOfSpeech: data.partOfSpeech,
  };
}

export type PracticeOutputClaim =
  | { kind: "not_required" | "skip" | "busy" }
  | {
    kind: "run";
    requestHash: string;
    context: {
      learnerId: string;
      taskType: Extract<PracticeTaskType, "define_in_own_words" | "use_in_sentence">;
      target: string;
      meaning: string;
      partOfSpeech: string | null;
    };
  }
  | { kind: "saved"; evaluation: PracticeOutputEvaluation };

// The unique learner/item row is committed before any paid evaluation request.
// An expired claim becomes a neutral result, but its budget reservation is never
// cleared because the provider may have received the original request.
/** Whether checking this answer would send it to a model. */
export function answerNeedsModel(
  learnerId: string,
  sessionId: string,
  input: PracticeSessionAnswerRequest,
  deps: ServerDeps = {},
): boolean {
  const db = deps.db ?? getDb();
  const item = getItem(db, learnerId, sessionId, input.exerciseId);
  return item.status === "issued" && !input.skipped && !input.dontKnow
    && parseStoredExercise(item, db).answerMode === "output";
}

export function claimPracticeOutputEvaluation(
  learnerId: string,
  sessionId: string,
  input: PracticeSessionAnswerRequest,
  deps: ServerDeps = {},
): PracticeOutputClaim {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  return immediate((tx) => {
    const item = getItem(tx, learnerId, sessionId, input.exerciseId);
    if (item.status !== "issued") return { kind: "not_required" };
    // A skipped task never reaches a model.
    if (input.skipped) return { kind: "not_required" };
    const exercise = parseStoredExercise(item, tx);
    if (exercise.answerMode !== "output" ||
      (exercise.taskType !== "define_in_own_words" && exercise.taskType !== "use_in_sentence")) {
      return { kind: "not_required" };
    }

    const dontKnow = input.dontKnow ?? false;
    const usedHint = Boolean(item.hint_used) || input.usedHint;
    const requestHash = practiceAnswerDigest(input.answer, usedHint, dontKnow);
    const existing = tx.prepare(`SELECT request_hash, status, evaluation_json, created_at
      FROM practice_output_claims WHERE learner_id = ? AND session_item_id = ?`)
      .get(learnerId, input.exerciseId) as {
        request_hash: string; status: string; evaluation_json: string | null; created_at: string;
      } | undefined;
    if (existing) {
      const claimedAt = Date.parse(existing.created_at);
      const cutOff = !Number.isFinite(claimedAt) || claimedAt < PROCESS_STARTED_AT
        || now.getTime() - claimedAt >= OUTPUT_CLAIM_RECOVERY_MS;
      if (existing.request_hash !== requestHash) {
        if (existing.status === "claimed" && !cutOff) throw new ConflictError();
        // The check of an earlier answer was cut off, for example because gloss
        // was closed, and the learner now sends another one, takes a hint or
        // gives up. The task may not stay stuck on the first answer. It has used
        // its one paid check, so another answer is stored without a verdict.
        return dontKnow ? { kind: "skip" } : { kind: "saved", evaluation: unavailablePracticeOutput() };
      }
      if (existing.status === "claimed") {
        if (cutOff) {
          const unavailable = unavailablePracticeOutput();
          tx.prepare(`UPDATE practice_output_claims SET status = 'unavailable', evaluation_json = ?, updated_at = ?
            WHERE learner_id = ? AND session_item_id = ? AND status = 'claimed'`)
            .run(JSON.stringify(unavailable), now.toISOString(), learnerId, input.exerciseId);
          const recovered = tx.prepare(`SELECT status, evaluation_json FROM practice_output_claims
            WHERE learner_id = ? AND session_item_id = ?`).get(learnerId, input.exerciseId) as {
              status: string; evaluation_json: string | null;
            };
          if (recovered.status === "unavailable" || recovered.status === "completed") {
            return { kind: "saved", evaluation: parseSavedOutputEvaluation(recovered.evaluation_json, input.exerciseId) };
          }
          return { kind: "busy" };
        }
        return { kind: "busy" };
      }
      if (existing.status === "dont_know") return { kind: "skip" };
      return { kind: "saved", evaluation: parseSavedOutputEvaluation(existing.evaluation_json, input.exerciseId) };
    }

    if (dontKnow) {
      tx.prepare(`INSERT INTO practice_output_claims
        (learner_id, session_item_id, request_hash, status, evaluation_json, created_at, updated_at)
        VALUES (?, ?, ?, 'dont_know', NULL, ?, ?)`)
        .run(learnerId, input.exerciseId, requestHash, now.toISOString(), now.toISOString());
      return { kind: "skip" };
    }

    tx.prepare(`INSERT INTO practice_output_claims
      (learner_id, session_item_id, request_hash, status, evaluation_json, created_at, updated_at)
      VALUES (?, ?, ?, 'claimed', NULL, ?, ?)`)
      .run(learnerId, input.exerciseId, requestHash, now.toISOString(), now.toISOString());
    const data = readPracticeWordData(tx, learnerId, item.expression_id, String(item.word_text), String(item.meaning));
    return {
      kind: "run",
      requestHash,
      context: {
        learnerId,
        taskType: exercise.taskType,
        target: String(item.word_text),
        meaning: String(item.meaning),
        partOfSpeech: data.partOfSpeech,
      },
    };
  }, db);
}

export function savePracticeOutputEvaluation(
  learnerId: string,
  sessionItemId: string,
  requestHash: string,
  evaluation: PracticeOutputEvaluation,
  deps: ServerDeps = {},
): PracticeOutputEvaluation {
  const db = deps.db ?? getDb();
  const now = (deps.now ?? new Date()).toISOString();
  return immediate((tx) => {
    const claim = tx.prepare(`SELECT request_hash, status, evaluation_json FROM practice_output_claims
      WHERE learner_id = ? AND session_item_id = ?`).get(learnerId, sessionItemId) as {
        request_hash: string; status: string; evaluation_json: string | null;
      } | undefined;
    if (!claim || claim.request_hash !== requestHash) throw new ConflictError();
    if (claim.status === "claimed") {
      const status = evaluation.verdict === "unavailable" ? "unavailable" : "completed";
      tx.prepare(`UPDATE practice_output_claims SET status = ?, evaluation_json = ?, updated_at = ?
        WHERE learner_id = ? AND session_item_id = ? AND status = 'claimed'`)
        .run(status, JSON.stringify(evaluation), now, learnerId, sessionItemId);
      const saved = tx.prepare(`SELECT status, evaluation_json FROM practice_output_claims
        WHERE learner_id = ? AND session_item_id = ?`).get(learnerId, sessionItemId) as {
          status: string; evaluation_json: string | null;
        };
      if (saved.status === "completed" || saved.status === "unavailable") {
        return parseSavedOutputEvaluation(saved.evaluation_json, sessionItemId);
      }
      throw new ConflictError();
    }
    if (claim.status === "completed" || claim.status === "unavailable") {
      return parseSavedOutputEvaluation(claim.evaluation_json, sessionItemId);
    }
    throw new ConflictError();
  }, db);
}

function parseSavedOutputEvaluation(value: string | null, itemId: string): PracticeOutputEvaluation {
  try {
    const parsed = JSON.parse(String(value)) as Partial<PracticeOutputEvaluation>;
    const validVerdict = parsed.verdict === "pass" || parsed.verdict === "almost" ||
      parsed.verdict === "fail" || parsed.verdict === "unavailable";
    const validChecklist = Array.isArray(parsed.checklist) && parsed.checklist.length <= 4 &&
      parsed.checklist.every((item) => item && typeof item.check === "string" && typeof item.passed === "boolean");
    if (validVerdict && typeof parsed.feedback === "string" && typeof parsed.suggestedRewrite === "string" && validChecklist) {
      return parsed as PracticeOutputEvaluation;
    }
  } catch (error) {
    logPracticeFailure("read_saved_evaluation", error, { itemId });
    // A damaged stored result must fail closed; never start another provider call.
  }
  throw new ConflictError();
}


// Internal checklist labels stay server-side. The learner sees at most one
// short, concrete Got it and one Fix line about this answer — never a rubric
// name or a paraphrase of one — and a line that would only repeat the main
// feedback (or the learner's own answer) is omitted entirely.
const FALLBACK_FIX_BY_CHECK_INDEX: Record<string, string> = {
  "define_in_own_words:0": "Read the meaning below and say it in your own words.",
  "define_in_own_words:1": "Rephrase it so the meaning comes through clearly.",
  "define_in_own_words:2": "Check that your wording does not change the meaning.",
  "use_in_sentence:0": "Use it with the meaning below.",
  "use_in_sentence:1": "Check that its form fits the sentence.",
  "use_in_sentence:2": "Check the grammar around it.",
  "use_in_sentence:3": "Check the words that go with it.",
};

// A Fix line that says the same thing as the main feedback (or as the
// learner's own answer) in different words is still a repeat: compare word
// sets, not only exact strings. Containment either way, or a majority
// overlap of content words, counts as the same statement.
function isSemanticallyRedundant(candidate: string, other: string | undefined): boolean {
  if (!other?.trim()) return false;
  const words = (text: string) => new Set(text.toLowerCase().match(/[a-z]{3,}/g) ?? []);
  const a = words(candidate); const b = words(other);
  if (!a.size || !b.size) return false;
  const joined = (set: Set<string>) => [...set].sort().join(" ");
  if (joined(a) === joined(b)) return true;
  const smaller = a.size <= b.size ? a : b;
  const larger = a.size <= b.size ? b : a;
  let shared = 0;
  for (const word of smaller) if (larger.has(word)) shared += 1;
  return shared / smaller.size >= 0.6;
}

export function buildPracticeFeedbackLines(input: {
  verdict: "pass" | "almost" | "fail" | "unavailable" | null;
  correct: boolean;
  checklist: Array<{ check: string; passed: boolean }>;
  feedback: string | null;
  yourAnswer?: string;
  spellingCorrection?: string;
  suggestedRewrite?: string;
  taskType?: string | null;
  gotIt?: string;
  fix?: string;
}): Array<{ label: "Got it" | "Fix" | "Polish"; text: string }> {
  if (input.verdict === "unavailable") return [];
  const lines: Array<{ label: "Got it" | "Fix" | "Polish"; text: string }> = [];
  const answer = input.yourAnswer?.trim();
  // Never quote the learner's answer here: the UI already shows it once as
  // "Your answer".
  if (input.spellingCorrection) {
    lines.push({ label: "Fix", text: `Spelling: ${input.spellingCorrection}` });
    return lines;
  }
  const feedback = input.feedback?.trim();
  const usable = (text: string | undefined): string | undefined => {
    const value = text?.trim();
    if (!value) return undefined;
    if (feedback && value.toLowerCase() === feedback.toLowerCase()) return undefined;
    if (answer && value.toLowerCase() === answer.toLowerCase()) return undefined;
    return value;
  };
  // No concrete model line, no Got it: a generic praise filler repeats the
  // verdict without saying anything about this answer, so it is omitted. Next
  // to "Not quite" praise would contradict the verdict.
  if (input.verdict === "pass" || input.verdict === "almost") {
    const gotIt = usable(input.gotIt);
    if (gotIt && !isSemanticallyRedundant(gotIt, feedback)) lines.push({ label: "Got it", text: gotIt });
  }
  const firstFailedIndex = input.checklist.findIndex((i) => !i.passed);
  // A right answer needs no correction, also when it used another meaning.
  const fallbackFix = input.verdict !== "pass" && firstFailedIndex >= 0 && input.taskType
    ? FALLBACK_FIX_BY_CHECK_INDEX[`${input.taskType}:${firstFailedIndex}`]
    : undefined;
  // A correction quotes the answer it corrects, so only the feedback counts as
  // a repeat; `usable` has dropped a line equal to the answer.
  const fixCandidate = input.verdict === "pass" ? undefined : usable(input.fix) ?? usable(fallbackFix);
  const fix = fixCandidate && !isSemanticallyRedundant(fixCandidate, feedback)
    ? fixCandidate
    : undefined;
  if (fix && !lines.some((line) => line.text.toLowerCase() === fix.toLowerCase())) {
    lines.push({ label: "Fix", text: fix });
  }
  // Explain tasks (define_in_own_words) never show a Polish line: a usable
  // example sentence belongs in the Example field instead.
  const rewrite = input.suggestedRewrite?.trim();
  if (input.taskType !== "define_in_own_words" && rewrite && input.verdict === "pass" && input.correct && answer && rewrite.toLowerCase() !== answer.toLowerCase()) {
    lines.push({ label: "Polish", text: `A slightly more natural way: ${rewrite}` });
  }
  return lines.slice(0, 3);
}

export function submitPracticeAnswer(
  learnerId: string,
  sessionId: string,
  input: PracticeSessionAnswerRequest,
  deps: ServerDeps = {},
  outputEvaluation?: PracticeOutputEvaluation,
) {
  const db = deps.db ?? getDb();
  return immediate((tx) => {
    const item = getItem(tx, learnerId, sessionId, input.exerciseId);
    const exercise = parseStoredExercise(item, tx);
    const usedHint = Boolean(item.hint_used) || input.usedHint;
    const dontKnow = input.dontKnow ?? false;
    const answer = normalizePracticeAnswer(input.answer);
    if (item.status === "answered") {
      // Once this item has a stored result, retries replay that result. The
      // first committed answer remains the single source of progress.
      return { answer: answerForCurrentTranslation(tx, learnerId, item, JSON.parse(String(item.answer_json))) };
    }
    if (item.status !== "issued") throw new ConflictError();
    if (input.skipped) return { answer: skipIssuedItem(tx, learnerId, sessionId, item, exercise, deps.now ?? new Date()) };
    const digest = practiceAnswerDigest(answer, usedHint, dontKnow);
    if (!dontKnow && exercise.answerMode === "choice" && (!exercise.options || !exercise.options.some((option) =>
      normalizePracticeAnswer(option) === answer))) {
      throw new ConflictError();
    }
    const result = checkPracticeAnswer({
      rung: exercise.rung,
      answer,
      expected: exercise.answer,
      options: exercise.options ?? undefined,
      acceptedAnswers: exercise.answerMode === "typed" ? exercise.acceptedAnswers ?? undefined : undefined,
      dontKnow,
    });
    const now = deps.now ?? new Date();
    const aiEvaluation = exercise.answerMode === "output" && !dontKnow
      ? outputEvaluation ?? { verdict: "unavailable" as const, feedback: "We could not check this response just now.", checklist: [], suggestedRewrite: "" }
      : null;
    const outputUnavailable = exercise.answerMode === "output" && !dontKnow && aiEvaluation?.verdict === "unavailable";
    // Short typed answers: an exact or accepted answer is Correct; one clear
    // spelling slip is Almost with the correct form shown as Spelling. The
    // stored aiVerdict drives the Almost outcome and journal/schedule.
    const spellingSlip = exercise.answerMode === "typed" && !dontKnow && result.match === "typo";
    const typedAiVerdict = spellingSlip ? "almost" as const : null;
    const correct = exercise.answerMode === "output"
      ? aiEvaluation?.verdict === "pass" || aiEvaluation?.verdict === "almost"
      : result.correct && !dontKnow;
    const progressBeforeAnswer = tx.prepare(`SELECT answers FROM word_progress
      WHERE learner_id = ? AND expression_id = ?`).get(learnerId, item.expression_id) as { answers: number } | undefined;
    const isNew = Number(progressBeforeAnswer?.answers ?? 0) === 0;
    const recent = hasRecentReveal(tx, learnerId, String(item.expression_id), now);
    const productive = exercise.rung === 4 && correct && !usedHint && !recent;
    const schedule = outputUnavailable ? null : recordPracticeResult({
      learnerId,
      expressionId: String(item.expression_id),
      rung: exercise.rung,
      productive,
      correct,
      usedHint,
      eventId: String(item.id),
      taskType: taskTypeForStorage(exercise.taskType),
      hintLevel: Number(item.hint_level ?? 0),
      responseMs: item.issued_at ? Math.max(0, now.getTime() - Date.parse(item.issued_at)) : null,
      aiVerdict: aiEvaluation?.verdict ?? typedAiVerdict,
    }, { db: tx, now });
    if (outputUnavailable) {
      recordUnscoredPracticeAttempt({
        learnerId,
        expressionId: String(item.expression_id),
        rung: exercise.rung,
        productive: false,
        correct: false,
        usedHint,
        eventId: String(item.id),
        taskType: taskTypeForStorage(exercise.taskType),
        hintLevel: Number(item.hint_level ?? 0),
        responseMs: item.issued_at ? Math.max(0, now.getTime() - Date.parse(item.issued_at)) : null,
        aiVerdict: "unavailable",
      }, { db: tx, now });
    }
    const answerExample = practiceExampleFor(tx, item, {
      example: exercise.example,
      sentence: exercise.sentence,
      evaluation: aiEvaluation,
      taskType: exercise.taskType,
    });
    const feedback = aiEvaluation?.feedback ?? (spellingSlip
        ? "You have the right word — just check the spelling."
          : exercise.answerMode === "typed" && !correct && !dontKnow
            ? result.match === "empty"
              ? "You left this one blank. Look at the meaning and try the word, or use a hint next time."
              : `The expression here is \u201C${exercise.answer}\u201D.`
            : correct && !dontKnow && (exercise.answerMode === "choice" || exercise.answerMode === "typed")
              // Combat fallback when no server/AI feedback came back: one
              // neutral, substantive line grounded in the word's meaning.
              // No invented praise, and the learner's answer is never quoted
              // here — the UI already shows it once as "Your answer".
              ? `This matches the meaning in the task: ${String(item.meaning).trim()}`.slice(0, 240)
              : null);
    const answerView = PracticeSessionAnswerView.parse({
      exerciseId: input.exerciseId,
      reason: String(item.why),
      taskType: exercise.taskType,
      correct,
      ...(dontKnow ? { dontKnow: true } : {}),
      aiVerdict: aiEvaluation?.verdict ?? typedAiVerdict,
      ...(spellingSlip && result.closestAnswer ? { spellingCorrection: result.closestAnswer } : {}),
      ...(!dontKnow && input.answer.trim() ? { yourAnswer: input.answer.trim().slice(0, 500) } : {}),
      feedbackLines: buildPracticeFeedbackLines({
        verdict: aiEvaluation?.verdict ?? typedAiVerdict,
        correct,
        checklist: aiEvaluation?.checklist ?? [],
        feedback,
        yourAnswer: !dontKnow ? input.answer.trim().slice(0, 500) : undefined,
        spellingCorrection: spellingSlip ? result.closestAnswer ?? undefined : undefined,
        suggestedRewrite: aiEvaluation?.suggestedRewrite,
        taskType: exercise.taskType,
        gotIt: aiEvaluation?.gotIt,
        fix: aiEvaluation?.fix,
      }),
      feedback,
      // Internal rubric stays in output_evaluation_json only; the learner-
      // facing view carries no checklist labels.
      checklist: [],
      ...(exercise.answerMode === "choice" && !correct ? { correctAnswer: exercise.answer } : {}),
      word: String(item.word_text),
      isNew,
      wordStatus: String(item.word_status),
      frequency: String(item.frequency),
      ipa: sanitizeIpa(item.ipa, String(item.word_text)),
      meaning: String(item.meaning),
      translation: readPracticeWordData(tx, learnerId, String(item.expression_id), String(item.word_text), String(item.meaning)).translation,
      example: answerExample,
      comesBackText: schedule ? relativeReturnText(schedule.comesBackAt, now) : "No schedule change",
      allowedReactions: outputUnavailable ? [] : ALLOWED_REACTIONS,
      reaction: null,
      ...(otherSensesFor(String(item.word_text), String(item.meaning)) ? { otherSenses: otherSensesFor(String(item.word_text), String(item.meaning)) } : {}),
      availableFeedbackActions: aiEvaluation && aiEvaluation.verdict !== "unavailable"
        ? ["like_topic", "ai_verdict_disagreed"]
        : ["like_topic"],
    });
    tx.prepare(
      `UPDATE practice_session_items SET status = 'answered', hint_used = ?, submitted_answer = ?,
         answer_hash = ?, answer_correct = ?, dont_know = ?, answer_json = ?, output_evaluation_json = ?,
         response_ms = ?, answered_at = ?
       WHERE id = ? AND learner_id = ? AND session_id = ? AND status = 'issued'`,
    ).run(Number(usedHint), input.answer, digest, Number(correct), Number(dontKnow), JSON.stringify(answerView),
      aiEvaluation ? JSON.stringify(aiEvaluation) : null,
      item.issued_at ? Math.max(0, now.getTime() - Date.parse(item.issued_at)) : null, now.toISOString(),
      input.exerciseId, learnerId, sessionId);
    return { answer: answerView };
  }, db);
}

// A skipped task is closed without a verdict: no attempt, no schedule change,
// no reaction. `answer_correct` stays NULL, which is how the summary and the
// counters tell a skip from a miss (a miss stores 0). The word stays due, so
// it can come back in the next round.
function skipIssuedItem(
  tx: DatabaseSync,
  learnerId: string,
  sessionId: string,
  item: ItemRow,
  exercise: StoredExercise,
  now: Date,
) {
  const answerView = PracticeSessionAnswerView.parse({
    exerciseId: String(item.id),
    reason: String(item.why),
    taskType: exercise.taskType,
    correct: false,
    aiVerdict: null,
    feedback: null,
    checklist: [],
    word: String(item.word_text),
    isNew: false,
    wordStatus: String(item.word_status),
    frequency: String(item.frequency),
    ipa: sanitizeIpa(item.ipa, String(item.word_text)),
    meaning: String(item.meaning),
    translation: null,
    example: practiceExampleFor(tx, item, { example: exercise.example, sentence: exercise.sentence }),
    comesBackText: "No schedule change",
    allowedReactions: [],
    reaction: null,
    availableFeedbackActions: [],
    skipped: true,
  });
  tx.prepare(
    `UPDATE practice_session_items SET status = 'answered', submitted_answer = '', answer_correct = NULL,
       dont_know = 0, answer_json = ?, answered_at = ?
     WHERE id = ? AND learner_id = ? AND session_id = ? AND status = 'issued'`,
  ).run(JSON.stringify(answerView), now.toISOString(), String(item.id), learnerId, sessionId);
  return answerView;
}

// A reload goes on with the latest open round when it holds exactly the listed words.
function openRoundOfWords(tx: DatabaseSync, learnerId: string, expressionIds: readonly string[]): string | null {
  const open = tx.prepare(
    `SELECT id FROM practice_sessions
     WHERE learner_id = ? AND status IN ('preparing', 'ready')
     ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  ).get(learnerId) as { id: string } | undefined;
  if (!open) return null;
  const items = tx.prepare("SELECT expression_id FROM practice_session_items WHERE learner_id = ? AND session_id = ?")
    .all(learnerId, open.id) as Array<{ expression_id: string }>;
  return items.length === expressionIds.length && expressionIds.every((id) => items.some((item) => item.expression_id === id))
    ? open.id : null;
}

function listedWordCanBePractised(tx: DatabaseSync, learnerId: string, expressionId: string): boolean {
  const hidden = tx.prepare("SELECT 1 FROM word_progress WHERE learner_id = ? AND expression_id = ? AND status = 'hidden'")
    .get(learnerId, expressionId);
  return !hidden && chosenWordHasMeaning(tx, learnerId, expressionId);
}

// The listed words as a round's words. A word waiting in an open round leaves
// that round first, so that it is never open in two places.
function takeWordsForRound(tx: DatabaseSync, learnerId: string, expressionIds: readonly string[], now: Date): SessionWord[] {
  return expressionIds.flatMap((expressionId) => {
    leaveOpenRounds(tx, learnerId, expressionId);
    const word = pickSavedWordForOpenRound(tx, learnerId, expressionId, now, true, true);
    return word ? [word] : [];
  });
}

function leaveOpenRounds(tx: DatabaseSync, learnerId: string, expressionId: string): void {
  const waiting = tx.prepare(
    `SELECT i.id, i.session_id, i.ordinal FROM practice_session_items i
     JOIN practice_sessions s ON s.id = i.session_id AND s.learner_id = i.learner_id
     WHERE i.learner_id = ? AND i.expression_id = ? AND s.status IN ('preparing', 'ready')
       AND i.status IN ('pending', 'generating', 'ready', 'issued')`,
  ).all(learnerId, expressionId) as Array<{ id: string; session_id: string; ordinal: number }>;
  for (const item of waiting) {
    tx.prepare("DELETE FROM practice_session_items WHERE id = ? AND learner_id = ?").run(item.id, learnerId);
    // Places stay without gaps: a word added later takes the place `total`.
    const later = tx.prepare(
      "SELECT id FROM practice_session_items WHERE learner_id = ? AND session_id = ? AND ordinal > ? ORDER BY ordinal",
    ).all(learnerId, item.session_id, item.ordinal) as Array<{ id: string }>;
    for (const { id } of later) {
      tx.prepare("UPDATE practice_session_items SET ordinal = ordinal - 1 WHERE id = ? AND learner_id = ?").run(id, learnerId);
    }
    tx.prepare("UPDATE practice_sessions SET total = total - 1 WHERE id = ? AND learner_id = ?").run(item.session_id, learnerId);
    refreshSessionStatus(tx, learnerId, item.session_id);
  }
}

// The engine keeps one word per text: a word that was in the starter set before
// the learner saved it keeps its first id, while My words shows the saved one.
function engineWordId(tx: DatabaseSync, learnerId: string, expressionId: string): string {
  const saved = tx.prepare("SELECT text FROM expressions WHERE id = ? AND learner_id = ?")
    .get(expressionId, learnerId) as { text: string } | undefined;
  const word = saved && tx.prepare("SELECT expression_id FROM word_progress WHERE learner_id = ? AND normalized = ?")
    .get(learnerId, normalizeWord(saved.text)) as { expression_id: string } | undefined;
  return word?.expression_id ?? expressionId;
}

// A word can be practised with a meaning of its own or from the starter set.
function chosenWordHasMeaning(tx: DatabaseSync, learnerId: string, expressionId: string): boolean {
  const saved = tx.prepare("SELECT text, meaning FROM expressions WHERE id = ? AND learner_id = ?")
    .get(expressionId, learnerId) as { text: string; meaning: string | null } | undefined;
  if (saved?.meaning?.trim()) return true;
  const text = saved?.text ?? wordText(tx, learnerId, expressionId);
  return Boolean(text && starterEntry(text)?.definition?.trim());
}

function wordText(tx: DatabaseSync, learnerId: string, expressionId: string): string | null {
  const word = tx.prepare("SELECT text FROM word_progress WHERE expression_id = ? AND learner_id = ?")
    .get(expressionId, learnerId) as { text: string } | undefined;
  return word?.text ?? null;
}

export type OpenRoundJoin = "added" | "no_open_round" | "full" | "not_eligible";

// A word the learner has just saved from their own text joins the round that
// is already open, at its end, when the round has room. Without an open round
// nothing happens: the word is first in the next round's order anyway. The new
// item waits like the others; the learner meets it as the last task.
export function addSavedWordToOpenRound(
  learnerId: string,
  expressionId: string,
  deps: ServerDeps = {},
): OpenRoundJoin {
  return addWordToOpenRound(learnerId, expressionId, false, deps);
}

// `chosen`: the learner asked for this very word, so it comes right after the
// task on screen, and in a full round the last untouched word gives its place.
function addWordToOpenRound(
  learnerId: string,
  expressionId: string,
  chosen: boolean,
  deps: ServerDeps = {},
): OpenRoundJoin {
  const db = deps.db ?? getDb();
  const nowDate = deps.now ?? new Date();
  const now = nowDate.toISOString();
  return immediate((tx) => {
    const session = tx.prepare(
      `SELECT * FROM practice_sessions
       WHERE learner_id = ? AND status IN ('preparing', 'ready')
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(learnerId) as SessionRow | undefined;
    if (!session) return "no_open_round";
    const total = Number(session.total);
    if (!chosen && total >= SESSION_MAX_SIZE) return "full";
    // A round where every task is already answered or closed is over for the
    // learner; a word added now would only start a second round by surprise.
    const unfinished = countItems(tx, learnerId, String(session.id), "status IN ('pending', 'generating', 'ready', 'issued')");
    if (unfinished === 0) return "no_open_round";
    const already = tx.prepare(
      "SELECT 1 FROM practice_session_items WHERE learner_id = ? AND session_id = ? AND expression_id = ?",
    ).get(learnerId, String(session.id), expressionId);
    if (already) {
      if (chosen) moveNextInRound(tx, learnerId, String(session.id), expressionId);
      return "not_eligible";
    }
    const sessionId = String(session.id);
    const lastUntouched = !chosen || total < SESSION_MAX_SIZE ? undefined : tx.prepare(
      `SELECT id, ordinal FROM practice_session_items WHERE learner_id = ? AND session_id = ?
         AND status IN ('pending', 'ready') ORDER BY ordinal DESC LIMIT 1`,
    ).get(learnerId, sessionId) as { id: string; ordinal: number } | undefined;
    if (total >= SESSION_MAX_SIZE && !lastUntouched) return "full";

    const expression = tx.prepare(
      "SELECT id, meaning, ipa FROM expressions WHERE id = ? AND learner_id = ?",
    ).get(expressionId, learnerId) as Row | undefined;
    // The round keeps a copy of the meaning; a word still waiting for its
    // meaning would make the round look stale when the meaning arrives.
    // A starter word the learner chose has no saved row and brings its own.
    const starterText = expression || !chosen ? null : wordText(tx, learnerId, expressionId);
    const meaning = expression ? String(expression.meaning ?? "").trim()
      : (starterText && starterEntry(starterText)?.definition) || "";
    if (!meaning) return "not_eligible";
    const extras = Number((tx.prepare(
      "SELECT COUNT(*) AS n FROM practice_session_items WHERE learner_id = ? AND session_id = ? AND why = ?",
    ).get(learnerId, String(session.id), OPEN_ROUND_EXTRA_REASON) as { n: number }).n);
    const word = pickSavedWordForOpenRound(tx, learnerId, expressionId, nowDate, chosen || extras < MAX_EXTRA_SAVED_WORDS_PER_ROUND, chosen);
    if (!word) return "not_eligible";

    const curated = starterEntry(word.text) ?? null;
    ensurePracticeWordData(tx, learnerId, word.expressionId, curated, now);
    const choice = readTaskChoice(tx, learnerId, word.expressionId);
    const task = differentFromLast(choosePracticeTask({
      ...choice,
      transparent: curated?.transparent ?? false,
      polysemous: Boolean(curated?.senses?.length),
      variationIndex: total,
    }), choice.lastTaskType, curated?.transparent ?? false);
    const plannedExercise = isVariantTaskType(task.taskType)
      ? JSON.stringify({ plannedTaskType: task.taskType })
      : null;
    if (lastUntouched) {
      tx.prepare("DELETE FROM practice_session_items WHERE id = ? AND learner_id = ?").run(lastUntouched.id, learnerId);
    }
    tx.prepare(
      `INSERT INTO practice_session_items
         (id, learner_id, session_id, ordinal, expression_id, word_text, meaning, ipa,
          slot, word_status, start_rung, frequency, why, status, task_type, exercise_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    ).run(
      newId(), learnerId, sessionId, lastUntouched?.ordinal ?? total, word.expressionId, word.text,
      meaning, sanitizeIpa(expression?.ipa || curated?.pronunciation, word.text),
      word.slot, word.status, word.startRung, word.frequency, word.reason,
      taskTypeForStorage(task.taskType), plannedExercise,
    );
    if (!lastUntouched) {
      tx.prepare("UPDATE practice_sessions SET total = ? WHERE id = ? AND learner_id = ?").run(total + 1, sessionId, learnerId);
    }
    if (chosen) moveNextInRound(tx, learnerId, sessionId, expressionId);
    refreshSessionStatus(tx, learnerId, sessionId);
    return "added";
  }, db);
}

// Puts a waiting word of the round before every other waiting word. The words
// share the places they already hold, so answered tasks keep theirs. A place
// is unique within a round and only 0 to 7 is allowed, so the rows are written
// again instead of being renumbered one by one.
function moveNextInRound(tx: DatabaseSync, learnerId: string, sessionId: string, expressionId: string): void {
  const waiting = tx.prepare(
    `SELECT * FROM practice_session_items WHERE learner_id = ? AND session_id = ?
       AND status IN ('pending', 'generating', 'ready') ORDER BY ordinal`,
  ).all(learnerId, sessionId) as unknown as ItemRow[];
  const index = waiting.findIndex((item) => String(item.expression_id) === expressionId);
  if (index <= 0) return;
  const places = waiting.slice(0, index + 1).map((item) => Number(item.ordinal));
  const moved = [waiting[index], ...waiting.slice(0, index)];
  const remove = tx.prepare("DELETE FROM practice_session_items WHERE id = ? AND learner_id = ?");
  for (const item of moved) remove.run(String(item.id), learnerId);
  const columns = Object.keys(moved[0]);
  const insert = tx.prepare(
    `INSERT INTO practice_session_items (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
  );
  moved.forEach((item, place) => {
    const row = { ...item, ordinal: places[place] } as unknown as Record<string, string | number | null>;
    insert.run(...columns.map((column) => row[column]));
  });
}

export function recordPracticeReaction(
  learnerId: string,
  sessionId: string,
  input: PracticeSessionReactionRequest,
  deps: ServerDeps = {},
) {
  const db = deps.db ?? getDb();
  return immediate((tx) => {
    const session = getSession(tx, learnerId, sessionId);
    const item = getItem(tx, learnerId, sessionId, input.exerciseId);
    if (item.status !== "answered") throw new ConflictError();
    parseStoredExercise(item, tx);
    const stored = PracticeSessionAnswerView.parse(JSON.parse(String(item.answer_json)));
    if (!stored.allowedReactions.includes(input.reaction)) throw new ConflictError();
    if (item.reaction !== null && item.reaction !== input.reaction) throw new ConflictError();
    if (session.status === "finished" && item.reaction === null) throw new ConflictError();
    if (item.reaction === null) {
      const now = deps.now ?? new Date();
      const schedule = recordEnginePracticeReaction({
        learnerId,
        expressionId: String(item.expression_id),
        eventId: String(item.id),
        reaction: input.reaction,
        correct: stored.correct,
      }, { db: tx, now });
      stored.reaction = input.reaction;
      stored.comesBackText = schedule.status === "hidden"
        ? "hidden from practice"
        : relativeReturnText(schedule.comesBackAt, now);
      tx.prepare(
        `UPDATE practice_session_items SET reaction = ?, answer_json = ?
         WHERE id = ? AND learner_id = ? AND session_id = ? AND status = 'answered'
           AND reaction IS NULL`,
      ).run(input.reaction, JSON.stringify(stored), input.exerciseId, learnerId, sessionId);
    }
    return { answer: stored };
  }, db);
}

export function recordPracticeFeedback(
  learnerId: string,
  sessionId: string,
  input: PracticeSessionFeedbackRequest,
  deps: ServerDeps = {},
) {
  const db = deps.db ?? getDb();
  return immediate((tx) => {
    const item = getItem(tx, learnerId, sessionId, input.exerciseId);
    if (item.status !== "answered") throw new ConflictError();
    const answer = PracticeSessionAnswerView.parse(JSON.parse(String(item.answer_json)));
    if (!answer.availableFeedbackActions.includes(input.action)) throw new ConflictError();
    const action: PracticeFeedbackAction = input.action;
    tx.prepare(`INSERT OR IGNORE INTO practice_feedback_events
      (id, learner_id, session_item_id, expression_id, action, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(newId(), learnerId, input.exerciseId, item.expression_id, action, (deps.now ?? new Date()).toISOString());
    return PracticeSessionFeedbackResponse.parse({ exerciseId: input.exerciseId, action, recorded: true });
  }, db);
}

export function finishPracticeSession(
  learnerId: string,
  sessionId: string,
  deps: ServerDeps = {},
): FinishResponse {
  const db = deps.db ?? getDb();
  return immediate((tx) => {
    const session = getSession(tx, learnerId, sessionId);
    if (session.status === "finished" && session.summary_json) {
      return PracticeSessionFinishResponse.parse(JSON.parse(String(session.summary_json)));
    }
    const now = deps.now ?? new Date();
    const answered = tx.prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(CASE
         WHEN item.answer_correct = 1
           AND CASE WHEN json_valid(item.output_evaluation_json) THEN json_extract(item.output_evaluation_json, '$.verdict') END IS NOT 'almost'
           AND CASE WHEN json_valid(item.answer_json) THEN json_extract(item.answer_json, '$.aiVerdict') END IS NOT 'almost'
           AND NOT EXISTS (SELECT 1 FROM word_practice_events AS almost_event
             WHERE almost_event.id = item.id AND almost_event.learner_id = item.learner_id AND almost_event.ai_verdict = 'almost')
         THEN 1 ELSE 0 END), 0) AS correct
       FROM practice_session_items AS item
       WHERE item.learner_id = ? AND item.session_id = ? AND item.status = 'answered'
         AND item.answer_correct IS NOT NULL
         AND CASE WHEN json_valid(item.output_evaluation_json)
           THEN json_extract(item.output_evaluation_json, '$.verdict')
         END IS NOT 'unavailable'
         AND CASE WHEN json_valid(item.answer_json)
           THEN json_extract(item.answer_json, '$.aiVerdict')
         END IS NOT 'unavailable'
         AND NOT EXISTS (
           SELECT 1 FROM word_practice_events AS event
           WHERE event.id = item.id AND event.learner_id = item.learner_id
             AND event.ai_verdict = 'unavailable'
         )`,
    ).get(learnerId, sessionId) as Row;
    const startedAt = session.started_at === null ? null : new Date(String(session.started_at));
    const durationSeconds = startedAt ? Math.max(0, Math.floor((now.getTime() - startedAt.getTime()) / 1000)) : 0;
    const durationMinutes = startedAt ? Math.ceil(durationSeconds / 60) : 0;
    const count = Number(answered.count);
    const skippedCount = Number(tx.prepare(
      `SELECT COUNT(*) AS count FROM practice_session_items
       WHERE learner_id = ? AND session_id = ? AND status = 'answered' AND answer_correct IS NULL`,
    ).get(learnerId, sessionId)?.count ?? 0);
    const gradedCount = Number(tx.prepare(
      `SELECT COUNT(*) AS count FROM practice_session_items
       WHERE learner_id = ? AND session_id = ? AND status = 'answered' AND answer_correct IS NOT NULL`,
    ).get(learnerId, sessionId)?.count ?? 0);
    const uncheckedCount = Math.max(0, gradedCount - count);
    const earlierCompleted = tx.prepare(
      `SELECT COUNT(*) AS count
       FROM practice_sessions AS previous
       WHERE previous.learner_id = ? AND previous.id != ?
         AND previous.status = 'finished' AND previous.total > 0
         AND EXISTS (
           SELECT 1 FROM practice_session_items AS answered_item
           WHERE answered_item.learner_id = previous.learner_id
             AND answered_item.session_id = previous.id
             AND answered_item.status = 'answered'
             AND answered_item.answer_correct IS NOT NULL
         )`,
    ).get(learnerId, sessionId) as Row;
    // A learner whose writing checks already came from the extension or the
    // Mac app has the tools; inviting them again would only be noise.
    const usesTools = tx.prepare(
      `SELECT 1 FROM check_runs WHERE learner_id = ? AND client IN ('extension', 'desktop') LIMIT 1`,
    ).get(learnerId) !== undefined;
    const showToolsInvitation = Number(earlierCompleted.count) === 0 && count > 0 && !usesTools;
    // Close the session first so its own items no longer count as reservations
    // when the read-only preview looks for words that can return.
    tx.prepare(
      `UPDATE practice_sessions SET status = 'finished', finished_at = ?
       WHERE id = ? AND learner_id = ?`,
    ).run(now.toISOString(), sessionId, learnerId);
    tx.prepare(
      `UPDATE practice_session_items SET status = 'failed'
       WHERE session_id = ? AND learner_id = ? AND status IN ('pending', 'generating', 'ready', 'issued')`,
    ).run(sessionId, learnerId);
    const preview = previewNextRound(learnerId, { db: tx, now });
    const nextRoundAvailable = preview.available && count > 0;
    const words = buildFinishWords(tx, learnerId, sessionId, now);
    const advice = roundAdvice(tx, learnerId, sessionId, now);
    const summary: FinishResponse = {
      sessionId,
      summary: `${count} ${count === 1 ? "word" : "words"} in ${durationMinutes} ${durationMinutes === 1 ? "minute" : "minutes"}.`,
      correct: Number(answered.correct),
      answered: count,
      ...(skippedCount > 0 ? { skipped: skippedCount } : {}),
      ...(uncheckedCount > 0 ? { unchecked: uncheckedCount } : {}),
      total: Number(session.total),
      durationSeconds,
      durationMinutes,
      nextRoundAvailable,
      nextRoundText: nextRoundAvailable ? null : nextRoundReturnText(preview.nextAt, now),
      ...(nextRoundAvailable
        ? { nextRoundSize: preview.size, nextRoundNote: roundSizeNote(tx, learnerId, preview.size, now, preview.newWordsHeldBack) }
        : {}),
      showToolsInvitation,
      words,
      ...(advice ? { advice } : {}),
    };
    tx.prepare(
      "UPDATE practice_sessions SET summary_json = ? WHERE id = ? AND learner_id = ?",
    ).run(JSON.stringify(summary), sessionId, learnerId);
    return PracticeSessionFinishResponse.parse(summary);
  }, db);
}

function claimNextItem(db: DatabaseSync, learnerId: string, sessionId: string, now: Date, lanes: number): ItemRow | undefined {
  return immediate((tx) => {
    const session = getSession(tx, learnerId, sessionId);
    if (session.status === "finished" || session.status === "empty" || session.status === "failed") return undefined;
    const staleBefore = new Date(now.getTime() - STALE_ITEM_LEASE_MS).toISOString();
    tx.prepare(
      `UPDATE practice_session_items SET status = 'pending', generation_id = NULL,
         generation_started_at = NULL
       WHERE learner_id = ? AND session_id = ? AND status = 'generating'
         AND generation_started_at < ?`,
    ).run(learnerId, sessionId, staleBefore);
    // Every poll may start another worker, so the limit is kept here.
    if (countItems(tx, learnerId, sessionId, "status = 'generating'") >= lanes) return undefined;
    const item = tx.prepare(
      `SELECT * FROM practice_session_items WHERE learner_id = ? AND session_id = ?
         AND status = 'pending' ORDER BY ordinal LIMIT 1`,
    ).get(learnerId, sessionId) as ItemRow | undefined;
    if (!item) return undefined;
    const generationId = newId();
    tx.prepare(
      `UPDATE practice_session_items SET status = 'generating', generation_id = ?,
         generation_started_at = ? WHERE id = ? AND learner_id = ? AND session_id = ? AND status = 'pending'`,
    ).run(generationId, now.toISOString(), String(item.id), learnerId, sessionId);
    return { ...item, status: "generating", generation_id: generationId } as ItemRow;
  }, db);
}

// Both fence on the lease token, so a stale worker changes nothing.
function releaseWord(db: DatabaseSync, learnerId: string, sessionId: string, claim: ItemRow): boolean {
  return closeLease(db, learnerId, sessionId, claim, "pending");
}

function failWord(db: DatabaseSync, learnerId: string, sessionId: string, claim: ItemRow): boolean {
  return closeLease(db, learnerId, sessionId, claim, "failed");
}

function closeLease(
  db: DatabaseSync, learnerId: string, sessionId: string, claim: ItemRow, status: "pending" | "failed",
): boolean {
  try {
    immediate((tx) => {
      const closed = tx.prepare(
        `UPDATE practice_session_items SET status = ?, generation_started_at = NULL
         WHERE id = ? AND learner_id = ? AND session_id = ? AND generation_id = ? AND status = 'generating'`,
      ).run(status, String(claim.id), learnerId, sessionId, String(claim.generation_id));
      if (Number(closed.changes) > 0) refreshSessionStatus(tx, learnerId, sessionId);
    }, db);
    return true;
  } catch (error) {
    logPracticeFailure("close_word", error, { sessionId, itemId: String(claim.id) });
    // The lease expires by itself and a later poll takes the word again.
    return false;
  }
}

function refreshSessionStatus(db: DatabaseSync, learnerId: string, sessionId: string): void {
  const session = getSession(db, learnerId, sessionId);
  if (session.status === "finished") return;
  const ready = countItems(db, learnerId, sessionId, "status IN ('ready', 'issued', 'answered')");
  const pending = countItems(db, learnerId, sessionId, "status IN ('pending', 'generating')");
  const total = Number(session.total);
  const threshold = Math.min(START_READY_COUNT, total);
  const status = total === 0 ? "empty" : ready >= threshold ? "ready" : pending === 0 ? "failed" : "preparing";
  db.prepare("UPDATE practice_sessions SET status = ? WHERE id = ? AND learner_id = ? AND status != 'finished'")
    .run(status, sessionId, learnerId);
}

function isPracticeTaskType(value: string): value is PracticeTaskType {
  return ["cloze", "meaning_recognition", "definition_match", "collocation_fill", "meaning_to_word",
    "context_recall", "example_completion", "define_in_own_words", "use_in_sentence"].includes(value);
}

function isVariantTaskType(taskType: PracticeTaskType): taskType is "context_recall" | "example_completion" {
  return taskType === "context_recall" || taskType === "example_completion";
}

// Existing engine journal columns accept the original task set. The concrete
// rung-four variant stays in exercise_json and the API response.
function taskTypeForStorage(taskType: PracticeTaskType): Exclude<PracticeTaskType, "context_recall" | "example_completion"> {
  if (taskType === "context_recall") return "meaning_to_word";
  if (taskType === "example_completion") return "cloze";
  return taskType;
}

function readPlannedExercise(value: string | null, ids: PracticeFailureIds): {
  taskType: "context_recall" | "example_completion" | null;
  isWordOfDay: boolean;
} {
  if (!value) return { taskType: null, isWordOfDay: false };
  try {
    const parsed = JSON.parse(value) as { plannedTaskType?: unknown; isWordOfDay?: unknown };
    return {
      taskType: parsed.plannedTaskType === "context_recall" || parsed.plannedTaskType === "example_completion"
        ? parsed.plannedTaskType
        : null,
      isWordOfDay: parsed.isWordOfDay === true,
    };
  } catch (error) {
    logPracticeFailure("read_planned_task", error, ids);
    return { taskType: null, isWordOfDay: false };
  }
}

function poolRungForTask(taskType: PracticeTaskType): 1 | 2 | 3 | 4 {
  if (taskType === "meaning_recognition") return 1;
  if (taskType === "definition_match") return 2;
  if (taskType === "cloze") return 3;
  return 4;
}

function taskTypeForPoolRung(rung: PoolExercise["rung"]): PracticeTaskType {
  if (rung === 1) return "meaning_recognition";
  if (rung === 2) return "definition_match";
  if (rung === 3) return "cloze";
  return "meaning_to_word";
}

function fallbackTaskType(_rejected: PracticeTaskType): PracticeTaskType {
  return "define_in_own_words";
}

function hasValidatedAnswerList(values: readonly string[] | null, expected: string): boolean {
  if (!values || values.length < 1 || values.length > 4 || values.some((value) => !value.trim() || value.length > 120)) return false;
  const normalized = values.map(normalizeForMatch);
  return normalized.every(Boolean) && new Set(normalized).size === normalized.length &&
    normalized.includes(normalizeForMatch(expected));
}

export function isDefinitionalExample(example: string, target: string): boolean {
  const esc = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Defines the expression ("X means ...", "To X ... means ...") rather
  // than using it. A lone word "means" elsewhere does not disqualify.
  return new RegExp(`(^|\\bto\\s+)(${esc})\\b[^.!?]{0,40}\\b(means|is when|refers to)\\b`, "i").test(example)
    || new RegExp(`\\b(${esc})\\s+(means|refers to)\\b`, "i").test(example);
}

// "She doubt it": a model that copied the expression without its ending.
export function lacksVerbEnding(example: string, target: string): boolean {
  const words = normalizeForMatch(target).replace(/ /g, "\\W+");
  return new RegExp(`(?<!\\b(?:did|does|do|will|would|can|could|should|must|may|might|let|make|makes|made|help|helps|helped|see|saw|hear|heard|watch|watched|if|that)\\s+)\\b(?:he|she)\\s+${words}\\b`, "i").test(example);
}

function safePracticeExample(candidate: string | null | undefined, fallback: string | null | undefined, target: string, ...extra: Array<string | null | undefined>): string {
  for (const value of [candidate, fallback, ...extra]) {
    let example = (value?.trim() ?? "").replace(/[*_`]+/g, "");
    if ((example.match(/___/g) ?? []).length === 1) example = example.replace("___", target);
    if (isDefinitionalExample(example, target) || lacksVerbEnding(example, target)) continue;
    if (example && example.length <= 320 && !/_{2,}/.test(example) && containsPhraseForm(example, target) && /[.!?][\"')\]]?\s*$/.test(example)) return example;
  }
  return "";
}
// Every debrief needs a live example in the practised sense, also after "I
// don't know" and for old saved rows. Only material that already exists is
// used: the exercise, the judge's sentence, curated data, other prepared
// exercises for the word, and the sentence the learner saved it from.
function practiceExampleFor(db: DatabaseSync, item: ItemRow, input: {
  example?: string | null;
  sentence?: string | null;
  evaluation?: PracticeOutputEvaluation | null;
  taskType?: PracticeTaskType | null;
}): string {
  const word = String(item.word_text);
  const own = safePracticeExample(input.example, input.sentence, word, input.evaluation?.example,
    // A rewrite of a definition is a definition, not an example.
    input.taskType === "use_in_sentence" ? input.evaluation?.suggestedRewrite : null);
  if (own) return own;
  const curated = curatedExampleFor(word, String(item.meaning));
  if (curated) return curated;
  const prepared = db.prepare(`SELECT example FROM practice_exercise_pool
    WHERE learner_id = ? AND expression_id = ? AND example <> '' ORDER BY created_at DESC, id LIMIT 4`)
    .all(item.learner_id, item.expression_id) as Array<{ example: string }>;
  return safePracticeExample(null, null, word, ...prepared.map((row) => row.example), readSourceSentence(db, item));
}

// The sentence the learner saved the word from.
function readSourceSentence(db: DatabaseSync, item: ItemRow): string | null {
  const saved = db.prepare("SELECT source_sentence FROM expressions WHERE learner_id = ? AND id = ?")
    .get(item.learner_id, item.expression_id) as { source_sentence: string | null } | undefined;
  return saved?.source_sentence ?? null;
}

function fillPracticeExample(sentence: string, acceptedAnswers: readonly string[], target: string): { answer: string; example: string } | null {
  if ((sentence.match(/___/g) ?? []).length !== 1) return null;
  for (const answer of acceptedAnswers) {
    const example = safePracticeExample(sentence.replace("___", answer), null, target);
    if (example) return { answer, example };
  }
  return null;
}

function readPracticeWordData(
  db: DatabaseSync, learnerId: string, expressionId: string, word?: string, meaning?: string, ids: PracticeFailureIds = {},
) {
  const row = db.prepare(`SELECT origin, morphology, part_of_speech, collocations_json, confusables_json
    FROM practice_word_data WHERE learner_id = ? AND expression_id = ?`).get(learnerId, expressionId) as {
    origin: string | null; morphology: string | null; part_of_speech: string | null;
    collocations_json: string; confusables_json: string;
  } | undefined;
  // The notes of the starter set are checked by hand; a model's notes are not, so
  // they never replace them. Notes on another meaning would mislead.
  const entry = word === undefined ? undefined : starterEntry(word);
  const curated = entry && normalizeForMatch(entry.definition) === normalizeForMatch(meaning ?? "") ? entry : undefined;
  return {
    curated: Boolean(curated),
    origin: curated ? curated.origin ?? null : row?.origin ?? null,
    morphology: curated ? curated.morphology : row?.morphology ?? null,
    partOfSpeech: curated?.partOfSpeech ?? row?.part_of_speech ?? null,
    collocations: curated ? curated.collocations : row ? readWordNotes(row.collocations_json, ids) : [],
    confusables: curated?.confusables ?? (row ? readWordNotes(row.confusables_json, ids) : []),
    translation: word !== undefined && meaning !== undefined
      ? getCachedPracticeTranslation(db, {
          word,
          meaning,
          language: learnerTranslationLanguage(db, learnerId),
        })
      : null,
  };
}

function findMarkedExpression(sentence: string, word: string): { start: number; end: number } | null {
  const index = sentence.toLocaleLowerCase().indexOf(word.toLocaleLowerCase());
  if (index >= 0) return { start: index, end: index + word.length };
  // The sentence may use another form of it ("The alarm went off").
  return phraseRanges(sentence, word)[0] ?? null;
}

function safePracticeSituation(candidate: string, word: string): string {
  const situation = candidate.replace(/\s+/g, " ").trim();
  if (situation.length >= 20 && situation.length <= 320 && !leaksExpression(situation, word)) return situation;
  return templateSituation(word);
}

// senseTokens/shownSenseFor/otherSensesFor live in ./senses.

// Everything a hint for this task may be built from. Tasks that show the word
// ask for its meaning, so the meaning stays secret and the word does not.
// `suppressed`: the quality check refused a hint. Then nothing a model wrote is
// used; the checked notes of the starter set stay.
function hintDataFor(input: {
  taskType: PracticeTaskType; word: string; meaning: string; answer: string; acceptedAnswers: string[] | null;
  question: string; sentence: string; clue: string | null | undefined; suppressed: boolean;
  data: ReturnType<typeof readPracticeWordData>;
}): PracticeHintData {
  const { taskType, word, meaning, data, suppressed } = input;
  // A sentence task asks the learner to use the word, so its hints show a frame
  // with the word hidden, not a finished sentence to copy.
  const wordIsShown = taskType === "meaning_recognition" || taskType === "define_in_own_words";
  const notes = suppressed && !data.curated ? { origin: null, morphology: null, collocations: [], confusables: [] } : data;
  const example = curatedExampleFor(word, meaning);
  return {
    expression: word,
    answer: input.answer,
    acceptedAnswers: input.acceptedAnswers,
    meaning,
    question: input.question,
    sentence: input.sentence,
    origin: notes.origin,
    morphology: notes.morphology,
    collocations: notes.collocations,
    confusables: notes.confusables,
    translation: data.translation,
    clue: suppressed ? null : input.clue ?? null,
    wordIsShown,
    // An explanation task shows this sentence itself.
    contextExample: taskType === "meaning_recognition" ? example : null,
    gapExample: wordIsShown ? null : example,
    meaningIsSecret: taskType === "meaning_recognition" || taskType === "define_in_own_words",
  };
}

function validateAndStoreExercise(input: {
  exercise: PoolExercise;
  taskType: PracticeTaskType;
  isFallback?: boolean;
  suppressDerivedHints?: boolean;
  isWordOfDay?: boolean;
  word: string;
  meaning: string;
  reason: string;
  data: ReturnType<typeof readPracticeWordData>;
  familiarityQuestion: boolean;
  stuck: boolean;
}): StoredExercise {
  const { exercise, taskType, word, meaning, data } = input;
  const poolRung = poolRungForTask(taskType);
  if (exercise.rung !== poolRung) throw new UnusableExerciseError("invalid exercise rung");
  let sentence = exercise.sentence;
  let situation: string | null = exercise.situation ?? null;
  let prompt = exercise.prompt;
  let answer = exercise.answer;
  let example = exercise.example;
  let qualityDefinition: string | undefined;
  let acceptedAnswers: string[] | null = null;
  let options = taskAnswerMode(taskType) === "choice" ? exercise.options : null;
  if (taskType === "collocation_fill") {
    const fillAnswers = exercise.fillAnswers ?? [];
    const completed = fillPracticeExample(exercise.sentence, fillAnswers, word);
    if (!completed) throw new UnusableExerciseError("typed fill task needs a complete accepted answer list and a target example");
    sentence = exercise.sentence;
    answer = completed.answer;
    example = completed.example;
    acceptedAnswers = fillAnswers;
    // The gap alone can fit several expressions; the meaning makes it one.
    prompt = meaning;
  } else if (taskType === "definition_match") {
    qualityDefinition = exercise.sentence;
    // Show the exact candidate definition that passed the lexical-definition
    // check so the learner sees the same content the checker evaluated.
    sentence = exercise.sentence;
    prompt = "Choose the expression that matches this definition.";
  } else if (taskType === "meaning_to_word") {
    if (!exercise.acceptedAnswers?.length || !exercise.acceptedAnswers.some((value) => normalizeForMatch(value) === normalizeForMatch(word))) {
      throw new UnusableExerciseError("typed meaning task needs a validated accepted answer list");
    }
    acceptedAnswers = exercise.acceptedAnswers;
    prompt = meaning;
    sentence = "";
    answer = word;
  } else if (taskType === "context_recall") {
    if (!exercise.acceptedAnswers?.length || !exercise.acceptedAnswers.some((value) => normalizeForMatch(value) === normalizeForMatch(word))) {
      throw new UnusableExerciseError("typed context task needs a validated accepted answer list");
    }
    if (!exercise.context) throw new UnusableExerciseError("typed context task needs a separate context");
    acceptedAnswers = exercise.acceptedAnswers;
    // The situation alone can fit several expressions, so the meaning is shown
    // under it as the second clue that makes the answer one expression.
    prompt = meaning;
    sentence = exercise.context;
    answer = word;
  } else if (taskType === "example_completion") {
    const fillAnswers = exercise.fillAnswers ?? [];
    const completed = fillPracticeExample(exercise.sentence, fillAnswers, word);
    if (!completed || containsWord(sentence.replace("___", ""), word)) {
      throw new UnusableExerciseError("typed completion needs one hidden target gap and a complete answer list");
    }
    sentence = exercise.sentence;
    answer = completed.answer;
    example = completed.example;
    acceptedAnswers = fillAnswers;
    prompt = meaning;
  } else if (taskType === "define_in_own_words") {
    const split = shownSenseFor(word, meaning);
    prompt = split?.shown.example
      ? `${taskInstruction(taskType, word)} In this sentence it is used like this: \u201C${split.shown.example}\u201D`
      : split ? `${taskInstruction(taskType, word)} Here it means: ${split.shown.gloss}.`
      : taskInstruction(taskType, word);
    answer = word;
    sentence = "";
  } else if (taskType === "use_in_sentence") {
    prompt = taskInstruction(taskType, word);
    answer = word;
    // The fill-in sentence of the same exercise is a gap, not a situation.
    situation = safePracticeSituation(exercise.situation ?? exercise.context ?? "", word);
    sentence = "";
  }
  // The learner has to find this word, so no form of it may stand beside the gap.
  if (taskType === "cloze" && revealsPhrase(sentence, word)) throw new UnusableExerciseError("sentence shows the answer");
  if (taskType === "meaning_recognition" && pointsToAnotherSense(word, meaning, sentence)) {
    throw new UnusableExerciseError("sentence shows another sense");
  }
  // Also holds for tasks stored in the pool before these rules existed.
  if ((taskType === "meaning_recognition" || sentence.includes("___")) && givesMeaningAway(sentence, word, meaning)) {
    throw new UnusableExerciseError("sentence gives the meaning away");
  }
  if (sentence.includes("___") && !gapHasContext(sentence)) throw new UnusableExerciseError("gap has no context");
  if (taskAnswerMode(taskType) === "choice" && (!options || options.length !== 4)) {
    throw new UnusableExerciseError("choice task needs four options");
  }
  if (taskAnswerMode(taskType) !== "choice") options = null;
  const storedRung = taskType === "collocation_fill" ? 3 : poolRung;
  if (["definition_match", "collocation_fill", "meaning_to_word", "context_recall", "example_completion"].includes(taskType) &&
    (revealsPhrase(sentence, word) || containsWord(prompt, word))) throw new UnusableExerciseError("hidden exercise leaked target");
  const hintData = hintDataFor({
    taskType, word, meaning, answer, acceptedAnswers, question: prompt, sentence,
    clue: exercise.hint, suppressed: input.suppressDerivedHints === true, data,
  });
  const hintSteps = buildPracticeHintSteps(hintData);
  if (taskType === "meaning_to_word" && data.translation && hintSteps.length === 0 && !input.suppressDerivedHints) hintSteps.push("");
  if (hintSteps.some((hint) => hintStepLeaks(hint, hintData))) {
    throw new UnusableExerciseError("hint revealed answer");
  }
  const markedExpression = taskType === "meaning_recognition" ? findMarkedExpression(sentence, word) : null;
  const instruction = taskInstruction(taskType, word);
  const teachingNote = input.stuck
    ? buildStuckPracticeNote(hintData)
    : null;
  const parsedExercise = PracticeSessionExercise.safeParse({
    exerciseId: newId(),
    reason: input.reason,
    rung: storedRung,
    taskType,
    answerMode: taskAnswerMode(taskType),
    isFallback: input.isFallback ?? false,
    isWordOfDay: input.isWordOfDay === true,
    situation,
    sentence,
    prompt,
    instruction,
    markedExpression,
    options,
    hintLevel: 0,
    hintStepCount: hintSteps.length,
    familiarityQuestion: input.familiarityQuestion,
    familiarity: null,
    teachingNote,
  });
  if (!parsedExercise.success) throw new UnusableExerciseError("exercise does not fit the contract");
  const publicExercise = parsedExercise.data;
  return {
    ...exercise,
    acceptedAnswers,
    ...(input.suppressDerivedHints ? { suppressDerivedHints: true } : {}),
    expressionId: exercise.expressionId,
    rung: storedRung,
    taskType,
    sentence: publicExercise.sentence,
    prompt: publicExercise.prompt,
    answer,
    example,
    qualityDefinition,
    options: publicExercise.options,
    hintSteps,
    instruction,
    markedExpression,
    teachingNote,
    answerMode: publicExercise.answerMode,
    isFallback: publicExercise.isFallback ?? false,
    isWordOfDay: publicExercise.isWordOfDay,
    situation: publicExercise.situation ?? null,
    otherSenses: otherSensesFor(word, meaning),
  };
}

// Own-answer tasks show the word as the heading, so the question never repeats
// it. A sentence task shows the meaning to use. An explanation task shows the
// word in a sentence with that meaning, the phrase marked, and never the
// definition it asks for.
// Display only: the stored prompt stays what hints and grading were built on.
export function outputTaskPresentation(
  taskType: PracticeTaskType, word: string, meaning: string, hasSituation = false, otherContexts: readonly (string | null | undefined)[] = [],
): {
  sentence: string; markedExpression: { start: number; end: number } | null; prompt: string;
} {
  const none = { sentence: "", markedExpression: null };
  if (taskType !== "define_in_own_words") {
    return { ...none, sentence: meaning.trim(), prompt: hasSituation ? `Write one sentence about this with \u201C${word}\u201D.` : "Write one sentence with this expression." };
  }
  const context = curatedExampleFor(word, meaning)?.trim() || safePracticeExample(null, null, word, ...otherContexts.filter((sentence) =>
    sentence && !givesMeaningAway(sentence, word, meaning) && !pointsToAnotherSense(word, meaning, sentence)));
  if (!context) return { ...none, prompt: "What does it mean? Use your own words." };
  const markedExpression = findMarkedExpression(context, word);
  const shown = markedExpression ? context.slice(markedExpression.start, markedExpression.end) : word;
  return { sentence: context, markedExpression, prompt: `What does \u201C${shown}\u201D mean in this sentence?` };
}

function publicExercise(item: ItemRow, db: DatabaseSync) {
  const exercise = parseStoredExercise(item, db);
  const presentation = exercise.answerMode === "output"
    ? outputTaskPresentation(exercise.taskType, String(item.word_text), String(item.meaning),
        Boolean(exercise.isWordOfDay && exercise.situation?.trim()), [exercise.example, readSourceSentence(db, item)])
    : null;
  const choice = readTaskChoice(db, item.learner_id, item.expression_id, item.status === "answered" ? item.word_status : undefined);
  const hintLevel = Math.min(Number(item.hint_level ?? 0), exercise.hintSteps.length);
  return PracticeSessionExercise.parse({
    exerciseId: String(item.id),
    reason: String(item.why),
    rung: exercise.rung,
    taskType: exercise.taskType,
    answerMode: exercise.answerMode,
    isFallback: exercise.isFallback,
    isWordOfDay: exercise.isWordOfDay ?? false,
    situation: exercise.situation ?? null,
    sentence: presentation?.sentence ?? exercise.sentence,
    prompt: presentation?.prompt ?? exercise.prompt,
    instruction: exercise.instruction,
    markedExpression: presentation ? presentation.markedExpression : exercise.markedExpression,
    options: exercise.options,
    hintLevel,
    hintStepCount: exercise.hintSteps.length,
    hintBlocks: exercise.hintSteps.slice(0, hintLevel).map((text, index) => ({
      level: index + 1,
      text,
      ...(exercise.taskType === "meaning_to_word" && index === 0
        ? { translation: readPracticeWordData(db, item.learner_id, item.expression_id, item.word_text, item.meaning).translation }
        : {}),
    })),
    familiarityQuestion: choice.familiarityQuestion,
    familiarity: choice.familiarity,
    teachingNote: exercise.teachingNote,
  });
}

function findPendingFamiliarity(db: DatabaseSync, learnerId: string, sessionId: string) {
  const item = db.prepare(`SELECT i.* FROM practice_session_items i
    WHERE i.learner_id = ? AND i.session_id = ? AND i.status = 'answered'
      AND i.answer_json IS NOT NULL AND i.familiarity_rating IS NULL
      AND NOT EXISTS (SELECT 1 FROM practice_word_familiarity f
        WHERE f.learner_id = i.learner_id AND f.expression_id = i.expression_id)
    ORDER BY i.ordinal LIMIT 1`).get(learnerId, sessionId) as ItemRow | undefined;
  if (!item) return null;
  try {
    if (!readTaskChoice(db, learnerId, String(item.expression_id), item.word_status).familiarityQuestion) return null;
    return {
      exercise: publicExercise(item, db),
      answer: answerForCurrentTranslation(db, learnerId, item, JSON.parse(String(item.answer_json))),
    };
  } catch (error) {
    logPracticeFailure("ask_familiarity", error, { sessionId, itemId: String(item.id) });
    if (isDatabaseError(error)) throw error;
    // An optional question about an answered word never blocks the next task.
    return null;
  }
}

function answerForCurrentTranslation(db: DatabaseSync, learnerId: string, item: ItemRow, storedAnswer: unknown) {
  const answer = PracticeSessionAnswerView.parse(storedAnswer);
  // Old saved rows may carry rubric labels or stale lines in answer_json.
  // Rebuild them from the stored evaluation (never a new model call) and
  // strip the checklist from the learner-facing view.
  let storedEvaluation: PracticeOutputEvaluation | null = null;
  try {
    const rawEvaluation = (item as unknown as Record<string, unknown>).output_evaluation_json;
    if (typeof rawEvaluation === "string" && rawEvaluation) storedEvaluation = JSON.parse(rawEvaluation) as PracticeOutputEvaluation;
  } catch (error) {
    logPracticeFailure("read_stored_evaluation", error, { itemId: String(item.id) });
    storedEvaluation = null;
  }
  let storedExercise: ReturnType<typeof parseStoredExercise> | null = null;
  try {
    storedExercise = parseStoredExercise(item, db);
  } catch (error) {
    logPracticeFailure("read_stored_exercise", error, { itemId: String(item.id) });
    storedExercise = null;
  }
  const checklistForLines = storedEvaluation?.checklist ?? answer.checklist;
  const example = answer.example && isShowableStoredExample(answer.example, item)
    ? answer.example
    : practiceExampleFor(db, item, {
        example: storedExercise?.example,
        sentence: storedExercise?.sentence,
        evaluation: storedEvaluation,
        taskType: storedExercise?.taskType,
      });
  const needsCorrectAnswer = !answer.correctAnswer && !answer.correct && !answer.skipped
    && storedExercise?.answerMode === "choice" && storedExercise.answer;
  return PracticeSessionAnswerView.parse({
    ...answer,
    checklist: [],
    ...(example ? { example } : {}),
    ...(needsCorrectAnswer ? { correctAnswer: storedExercise!.answer } : {}),
    ...((item as unknown as Record<string, unknown>).dont_know === 1 ? { dontKnow: true } : {}),
    ...(answer.yourAnswer ? {} : !answer.dontKnow && String((item as unknown as Record<string, unknown>).submitted_answer ?? "").trim()
      ? { yourAnswer: String((item as unknown as Record<string, unknown>).submitted_answer).trim().slice(0, 500) }
      : {}),
    feedbackLines: buildPracticeFeedbackLines({
      verdict: answer.aiVerdict,
      correct: answer.correct,
      checklist: checklistForLines,
      feedback: answer.feedback,
      yourAnswer: answer.dontKnow ? undefined : (answer.yourAnswer ?? String((item as unknown as Record<string, unknown>).submitted_answer ?? "").trim().slice(0, 500)) || undefined,
      spellingCorrection: answer.spellingCorrection,
      suggestedRewrite: storedEvaluation?.suggestedRewrite,
      taskType: answer.taskType,
      gotIt: storedEvaluation?.gotIt,
      fix: storedEvaluation?.fix,
    }),
    translation: getCachedPracticeTranslation(db, {
      word: String(item.word_text),
      meaning: String(item.meaning),
      language: learnerTranslationLanguage(db, learnerId),
    }),
  });
}

function isShowableStoredExample(example: string, item: ItemRow): boolean {
  // Curated examples may use another form of the word ("went off").
  return safePracticeExample(example, null, String(item.word_text)) !== "" ||
    example === curatedExampleFor(String(item.word_text), String(item.meaning));
}

function parseStoredExercise(item: ItemRow, db: DatabaseSync = getDb()): StoredExercise {
  if (!item.exercise_json) throw new ConflictError();
  const raw = JSON.parse(item.exercise_json) as Partial<StoredExercise>;
  let rung = Math.min(4, Number(raw.rung)) as 1 | 2 | 3 | 4;
  const rawTaskType = raw.taskType ?? (raw.rung ? taskTypeForPoolRung(rung) : item.task_type);
  let taskType = isPracticeTaskType(String(rawTaskType)) ? String(rawTaskType) as PracticeTaskType : "meaning_recognition";
  const expression = String(item.word_text);
  const meaning = String(item.meaning);
  let answer = typeof raw.answer === "string" && raw.answer.trim()
    ? raw.answer
    : taskType === "meaning_recognition" ? meaning : expression;
  let acceptedAnswers = Array.isArray(raw.acceptedAnswers) && raw.acceptedAnswers.every((value) => typeof value === "string")
    ? raw.acceptedAnswers as string[] : null;
  let sentence = String(raw.sentence ?? "");
  let example = String(raw.example ?? "");
  let context = typeof raw.context === "string" ? raw.context : null;
  const isWordOfDay = raw.isWordOfDay === true;
  let situation = typeof raw.situation === "string" ? raw.situation : null;
  let prompt = String(raw.prompt ?? "");
  let instruction = String(raw.instruction ?? taskInstruction(taskType, expression));
  let isFallback = raw.isFallback === true;
  const acceptedTask = ["meaning_to_word", "context_recall", "collocation_fill", "example_completion"].includes(taskType);
  const targetAnswerTask = taskType === "meaning_to_word" || taskType === "context_recall";
  const listIsValid = hasValidatedAnswerList(acceptedAnswers, targetAnswerTask ? expression : answer);
  const fillFrameIsValid = taskType !== "collocation_fill" && taskType !== "example_completion"
    ? true
    : (sentence.match(/___/g) ?? []).length === 1 && !containsWord(sentence.replace("___", ""), expression) &&
      Boolean(fillPracticeExample(sentence, acceptedAnswers ?? [], expression)) &&
      normalizeForMatch(example) === normalizeForMatch(fillPracticeExample(sentence, acceptedAnswers ?? [], expression)?.example ?? "");
  if (acceptedTask && (!listIsValid || !fillFrameIsValid)) {
    taskType = fallbackTaskType(taskType);
    isFallback = true;
    rung = 4;
    answer = expression;
    sentence = "";
    example = "";
    context = null;
    acceptedAnswers = null;
    prompt = taskInstruction(taskType, expression);
    instruction = prompt;
  } else if (taskType === "definition_match") {
    // Newly prepared items retain the checked definition. Older stored items
    // have no qualityDefinition and fall back to the supplied lexical meaning.
    sentence = typeof raw.qualityDefinition === "string" && raw.qualityDefinition.trim()
      ? raw.qualityDefinition
      : meaning;
    prompt = "Choose the expression that matches this definition.";
    instruction = taskInstruction(taskType, expression);
  } else if (taskType === "meaning_to_word") {
    sentence = "";
    prompt = meaning;
  } else if (taskType === "context_recall") {
    sentence = context ?? "";
    prompt = meaning;
  } else if (taskType === "collocation_fill" || taskType === "example_completion") {
    prompt = meaning;
    instruction = taskInstruction(taskType, expression);
  }
  if (taskType === "use_in_sentence" && isWordOfDay) {
    situation = safePracticeSituation(situation ?? "", expression);
  }
  const trustedWordData = readPracticeWordData(db, item.learner_id, item.expression_id, expression, meaning,
    { sessionId: String(item.session_id), itemId: String(item.id) });
  const suppressDerivedHints = raw.suppressDerivedHints === true;
  const hintData = hintDataFor({
    taskType, word: expression, meaning, answer, acceptedAnswers: taskAnswerMode(taskType) === "typed" ? acceptedAnswers : null,
    question: prompt, sentence, clue: raw.hint, suppressed: suppressDerivedHints, data: trustedWordData,
  });
  // Hints are rebuilt from trusted word data so old persisted placeholder
  // steps cannot survive a reload.
  const hintSteps = buildPracticeHintSteps(hintData);
  if (taskType === "meaning_to_word" && trustedWordData.translation && hintSteps.length === 0 && !suppressDerivedHints) hintSteps.push("");
  return {
    ...(raw as StoredExercise),
    expressionId: String(raw.expressionId ?? item.expression_id),
    rung,
    taskType,
    sentence,
    context,
    prompt,
    acceptedAnswers: taskAnswerMode(taskType) === "typed" ? acceptedAnswers : null,
    instruction,
    markedExpression: raw.markedExpression ?? null,
    hintSteps,
    example: safePracticeExample(example, raw.sentence, expression),
    teachingNote: raw.teachingNote ?? null,
    answerMode: taskAnswerMode(taskType),
    options: taskAnswerMode(taskType) === "choice" ? raw.options ?? null : null,
    isFallback,
    isWordOfDay,
    situation,
  };
}

function getSession(db: DatabaseSync, learnerId: string, sessionId: string): SessionRow {
  const row = db.prepare("SELECT * FROM practice_sessions WHERE id = ? AND learner_id = ?").get(sessionId, learnerId) as SessionRow | undefined;
  if (!row) throw new NotFoundError();
  return row;
}

function getItem(db: DatabaseSync, learnerId: string, sessionId: string, exerciseId: string): ItemRow {
  const row = db.prepare(
    `SELECT * FROM practice_session_items WHERE id = ? AND learner_id = ? AND session_id = ?`,
  ).get(exerciseId, learnerId, sessionId) as ItemRow | undefined;
  if (!row) throw new NotFoundError();
  return row;
}

function countItems(db: DatabaseSync, learnerId: string, sessionId: string, condition: string): number {
  const row = db.prepare(
    `SELECT COUNT(*) AS count FROM practice_session_items WHERE learner_id = ? AND session_id = ? AND ${condition}`,
  ).get(learnerId, sessionId) as Row;
  return Number(row.count);
}

function hasRecentReveal(db: DatabaseSync, learnerId: string, expressionId: string, now: Date): boolean {
  const cutoff = new Date(now.getTime() - HIDDEN_CUE_AFTER_MS).toISOString();
  const sessionReveal = db.prepare(
    `SELECT 1 FROM practice_session_items WHERE learner_id = ? AND expression_id = ?
       AND ((status = 'answered' AND answered_at >= ?)
         OR (CASE WHEN json_valid(exercise_json) THEN CAST(json_extract(exercise_json, '$.rung') AS INTEGER) END BETWEEN 1 AND 3 AND issued_at >= ?)) LIMIT 1`,
  ).get(learnerId, expressionId, cutoff, cutoff);
  if (sessionReveal) return true;
  const shownTask = db.prepare(
    `SELECT 1 FROM practice_tasks WHERE learner_id = ? AND expression_id = ?
       AND cue = 'shown' AND created_at >= ? LIMIT 1`,
  ).get(learnerId, expressionId, cutoff);
  if (shownTask) return true;
  return Boolean(db.prepare(
    `SELECT 1 FROM attempts a JOIN practice_tasks t
       ON t.id = a.task_id AND t.learner_id = a.learner_id
     WHERE a.learner_id = ? AND t.expression_id = ? AND a.status = 'evaluated'
       AND COALESCE(a.evaluated_at, a.created_at) >= ? LIMIT 1`,
  ).get(learnerId, expressionId, cutoff));
}

// The promised return is a calendar promise, so it is computed from calendar
// days in the person's zone, never by rounding a sub-day delta up to "tomorrow". A return at most an
// hour away is imminent however the calendar date falls, so it can never be
// promised as "tomorrow" and then be available minutes later.
export function practiceReturnText(value: string, now: Date, timeZone = learnerTimeZone()): string {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return relativeReturnText(value, now);
  const deltaMs = at.getTime() - now.getTime();
  if (deltaMs <= RETURN_IMMINENT_MS) return "later today";
  const dayDiff = Math.round(
    (Date.parse(`${dayIn(at, timeZone)}T00:00:00.000Z`) - Date.parse(`${dayIn(now, timeZone)}T00:00:00.000Z`)) / (24 * 60 * 60 * 1000),
  );
  if (dayDiff <= 0) return "later today";
  return dayDiff === 1 ? "tomorrow" : `in ${dayDiff} days`;
}

function relativeReturnText(value: string, now: Date): string {
  const at = new Date(value);
  const deltaMs = at.getTime() - now.getTime();
  // A miss comes back within the hour (or has just come due): say so instead
  // of rounding a sub-day delta up to a day. Beyond that, whole calendar days.
  if (Number.isNaN(at.getTime()) || deltaMs <= RETURN_IMMINENT_MS) return "later today";
  return practiceReturnText(value, now);
}

// Answered words in session order for the finished-session screen. Unanswered
// items are excluded; unavailable answers are listed unchecked with no
// schedule or status movement. Read under the same transaction as the finish
// so the snapshot is stable and replays return identical words.
function buildFinishWords(
  tx: DatabaseSync,
  learnerId: string,
  sessionId: string,
  now: Date,
): NonNullable<FinishResponse["words"]> {
  const items = tx.prepare(
    `SELECT id, ordinal, expression_id, word_text, meaning, word_status, submitted_answer, answer_json, output_evaluation_json,
       answer_correct, hint_used, dont_know
     FROM practice_session_items
     WHERE learner_id = ? AND session_id = ? AND status = 'answered'
     ORDER BY ordinal`,
  ).all(learnerId, sessionId) as Array<{
    id: string; ordinal: number; expression_id: string; word_text: string; meaning: string;
    word_status: string; submitted_answer: string | null; answer_json: string | null; output_evaluation_json: string | null;
    answer_correct: number | null; hint_used: number; dont_know: number;
  }>;
  return items.slice(0, 8).map((item) => {
    const beforeStatus = String(item.word_status) as "learning" | "ready" | "active" | "hidden";
    // A skipped task changed nothing: the word keeps its state and stays due.
    if (item.answer_correct === null) {
      return {
        word: String(item.word_text),
        beforeStatus,
        status: beforeStatus,
        comesBackText: "Comes back next round",
        checked: false,
        outcome: "skipped" as const,
        note: "Skipped",
        ...finishDetails(item),
      };
    }
    if (isUnavailableFinishAnswer(tx, learnerId, String(item.id), item.answer_json, item.output_evaluation_json)) {
      return {
        word: String(item.word_text),
        beforeStatus,
        status: beforeStatus,
        comesBackText: "No schedule change",
        checked: false,
        outcome: "unchecked" as const,
        note: "We could not check it",
        ...finishDetails(item),
      };
    }
    const progress = tx.prepare(
      `SELECT status, next_at FROM word_progress WHERE learner_id = ? AND expression_id = ?`,
    ).get(learnerId, String(item.expression_id)) as { status: string; next_at: string | null } | undefined;
    const status = (progress ? String(progress.status) : beforeStatus) as "learning" | "ready" | "active" | "hidden";
    // A hidden word never comes back, so its calendar date must not leak in
    // as a "tomorrow" return; an imminent or same-day return reads better as
    // "later today" through the shared end-screen helper.
    const comesBackText = status === "hidden"
      ? "Hidden from practice"
      : progress?.next_at
        ? (nextRoundReturnText(String(progress.next_at), now) ?? relativeReturnText(String(progress.next_at), now))
        : "No schedule change";
    return {
      word: String(item.word_text),
      beforeStatus,
      status,
      comesBackText,
      checked: true,
      ...finishDetails(item),
      ...finishOutcome(item, isAlmostFinishAnswer(tx, learnerId, String(item.id), item.answer_json, item.output_evaluation_json)),
      ...(status === "hidden" ? { note: "Hidden from practice" } : {}),
    };
  });
}

// The meaning and example the learner already saw on the answer card.
function finishDetails(item: { id: string; meaning: string; answer_json: string | null }): { meaning?: string; example?: string } {
  const meaning = (finishAnswerVerdict(item.answer_json, "meaning", item.id) ?? String(item.meaning)).trim().slice(0, 500);
  const example = (finishAnswerVerdict(item.answer_json, "example", item.id) ?? "").trim().slice(0, 500);
  return { ...(meaning ? { meaning } : {}), ...(example ? { example } : {}) };
}

// The same three places the "correct" count reads, so a row never disagrees
// with the number in the title.
function isAlmostFinishAnswer(
  tx: DatabaseSync,
  learnerId: string,
  itemId: string,
  answerJson: string | null,
  outputEvaluationJson: string | null,
): boolean {
  if (finishAnswerVerdict(answerJson, "aiVerdict", itemId) === "almost") return true;
  if (finishAnswerVerdict(outputEvaluationJson, "verdict", itemId) === "almost") return true;
  return Boolean(tx.prepare(
    `SELECT 1 FROM word_practice_events WHERE id = ? AND learner_id = ? AND ai_verdict = 'almost'`,
  ).get(itemId, learnerId));
}

// What the learner did with this word when the mark beside it does not say it
// already. A right answer needs no words.
const CHOSE_ANOTHER = { wrong: "You chose another word" };
const WROTE_WORD = { almost: "Right word, wrong spelling", wrong: "You wrote another word" };
const FINISH_NOTES: Partial<Record<PracticeTaskType, { almost?: string; wrong: string }>> = {
  meaning_recognition: { wrong: "You chose another meaning" },
  definition_match: CHOSE_ANOTHER,
  cloze: CHOSE_ANOTHER,
  collocation_fill: WROTE_WORD,
  example_completion: WROTE_WORD,
  context_recall: WROTE_WORD,
  meaning_to_word: WROTE_WORD,
  define_in_own_words: { wrong: "You described something else" },
  use_in_sentence: { wrong: "The word does not fit your sentence" },
};

// An answer in the learner's own words can also miss by saying nothing or by
// leaving the word out.
function wrongAnswerNote(taskType: string, item: { word_text: string; submitted_answer: string | null }): string | undefined {
  if (!isPracticeTaskType(taskType)) return undefined;
  if (taskType === "define_in_own_words" || taskType === "use_in_sentence") {
    const written = item.submitted_answer?.trim();
    if (written === "") return "You left it blank";
    if (written && taskType === "use_in_sentence" && !usesExpression(written, item.word_text)) return "Your sentence does not have the word";
  }
  return FINISH_NOTES[taskType]?.wrong;
}

function finishOutcome(item: {
  id: string; word_text: string; submitted_answer: string | null;
  answer_correct: number | null; hint_used: number; dont_know: number; answer_json: string | null;
}, almost: boolean): { outcome: "correct" | "hinted" | "almost" | "missed"; note?: string } {
  const taskType = finishAnswerVerdict(item.answer_json, "taskType", item.id) ?? "";
  const almostNote = isPracticeTaskType(taskType) ? FINISH_NOTES[taskType]?.almost : undefined;
  const wrongNote = wrongAnswerNote(taskType, item);
  if (Number(item.dont_know) === 1) return { outcome: "missed", note: "You did not know it yet" };
  if (almost) return { outcome: "almost", ...(almostNote ? { note: almostNote } : {}) };
  if (Number(item.answer_correct) !== 1) return { outcome: "missed", ...(wrongNote ? { note: wrongNote } : {}) };
  return Number(item.hint_used) === 1 ? { outcome: "hinted", note: "With a hint" } : { outcome: "correct" };
}

// The one word of the round worth a line under the list. A word that keeps
// failing comes before one that goes well; a single miss says nothing. A rest
// is offered only while the word would return within the usual intervals.
function roundAdvice(tx: DatabaseSync, learnerId: string, sessionId: string, now: Date): PracticeRoundAdvice | undefined {
  const words = tx.prepare(
    `SELECT i.id, i.expression_id, i.word_text, p.status, p.next_at
     FROM practice_session_items i
     JOIN word_progress p ON p.expression_id = i.expression_id AND p.learner_id = i.learner_id
     WHERE i.learner_id = ? AND i.session_id = ? AND i.status = 'answered' AND i.answer_correct IS NOT NULL
       AND p.status <> 'hidden'
     ORDER BY i.ordinal`,
  ).all(learnerId, sessionId) as Array<{ id: string; expression_id: string; word_text: string; status: string; next_at: string | null }>;
  const lastAnswers = tx.prepare(
    `SELECT id, correct, used_hint, ai_verdict FROM word_practice_events
     WHERE learner_id = ? AND expression_id = ? AND (ai_verdict IS NULL OR ai_verdict <> 'unavailable')
     ORDER BY created_at DESC, rowid DESC LIMIT ${ADVICE_STREAK}`,
  );
  const longestTurn = now.getTime() + ACTIVE_SUCCESS_INTERVAL_DAYS * DAY_MS;
  let easy: PracticeRoundAdvice | undefined;
  for (const word of words) {
    const answers = lastAnswers.all(learnerId, word.expression_id) as Array<{
      id: string; correct: number; used_hint: number; ai_verdict: string | null;
    }>;
    // An answer that could not be checked says nothing new about the word.
    if (answers.length < ADVICE_STREAK || !answers.some((answer) => answer.id === word.id)) continue;
    const about = { expressionId: word.expression_id, word: word.word_text };
    if (answers.every((answer) => answer.correct === 0)) return { kind: "easier_task", ...about };
    if (!easy && word.status !== "active" && word.next_at !== null && Date.parse(word.next_at) <= longestTurn
      && answers.every((answer) => answer.correct === 1 && answer.used_hint === 0 && answer.ai_verdict !== "almost")) {
      easy = { kind: "less_often", ...about };
    }
  }
  return easy;
}

function finishAnswerVerdict(value: string | null, key: string, itemId: string): string | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    return typeof parsed[key] === "string" ? String(parsed[key]) : null;
  } catch (error) {
    logPracticeFailure("read_finished_answer", error, { itemId });
    return null;
  }
}

function isUnavailableFinishAnswer(
  tx: DatabaseSync,
  learnerId: string,
  itemId: string,
  answerJson: string | null,
  outputEvaluationJson: string | null,
): boolean {
  if (finishAnswerVerdict(answerJson, "aiVerdict", itemId) === "unavailable") return true;
  if (finishAnswerVerdict(outputEvaluationJson, "verdict", itemId) === "unavailable") return true;
  return Boolean(tx.prepare(
    `SELECT 1 FROM word_practice_events WHERE id = ? AND learner_id = ? AND ai_verdict = 'unavailable'`,
  ).get(itemId, learnerId));
}

// Used by the finished-session screen: the return text must match the actual
// availability moment, so an imminent return is never called "tomorrow".
function nextRoundReturnText(nextAt: string | null, now: Date): string | null {
  if (!nextAt) return null;
  const at = new Date(nextAt);
  if (Number.isNaN(at.getTime())) return null;
  return practiceReturnText(nextAt, now);
}

function containsWord(text: string, word: string): boolean {
  const escaped = word.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!escaped) return false;
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, "iu").test(text);
}
