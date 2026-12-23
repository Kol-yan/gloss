// Evaluation of one answer. The model reports facts about the answer; code
// computes the verdict, writes the evidence and schedules the next practice.
import type { DatabaseSync } from "node:sqlite";
import { hashText, normalizeText } from "@/lib/text";
import { otherSensesFor } from "./senses";
import { sanitizeIpa } from "@/lib/pronunciation";
import type { Evaluation, SubmitAttemptRequest, Verdict } from "@/shared/contracts";
import type { Learner } from "../auth/sessions";
import { reserve } from "../budget";
import { getConfig, type AppConfig } from "../config";
import { getDb, immediate, learnerScope, type Row } from "../db";
import type { ServerDeps } from "../deps";
import { ConflictError, NotFoundError } from "../errors";
import { newId } from "../ids";
import { staleBefore } from "../stale";
import {
  ModelHttpError,
  ModelOutputError,
  ModelTimeoutError,
} from "../models/errors";
import { estimateMaxCostMicros } from "../models/meta";
import { resolveProviderAccess, resolveTextRoute } from "../models/access";
import { runReservedChat } from "../models/reserved-chat";
import { EVALUATE_ATTEMPT_ROLE } from "../models/roles";
import { recordPracticeResult } from "./word-source";
import {
  buildEvaluationMessages,
  computeVerdict,
  EVALUATION_JSON_SCHEMA,
  parseEvaluation,
  RUBRIC_VERSION,
  tidyMessage,
  type RawEvaluation,
} from "./evaluation";
import { nextPracticeLabel } from "./labels";
import { isTranscriptEdited } from "./text";
import { HIDDEN_CUE_AFTER_MS } from "./recall";
import { logPracticeFailure } from "./log";

const UNAVAILABLE_MESSAGE =
  "We could not check this answer just now. It is saved, so you can try again.";

export interface AttemptDeps extends ServerDeps {
  config?: AppConfig;
}

export async function submitAttempt(
  learner: Learner,
  attemptId: string,
  input: SubmitAttemptRequest,
  deps: AttemptDeps = {},
): Promise<Evaluation> {
  const config = deps.config ?? getConfig();
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const access = resolveProviderAccess(learner.id, deps.providerAccess, db);
  const scope = learnerScope(learner.id, db);

  // An evaluation that never finished (the process died) must not lock the
  // attempt for ever: after two minutes it counts as failed and can be re-run.
  db.prepare(
    `UPDATE attempts SET status = 'failed'
     WHERE id = ? AND learner_id = ? AND status = 'evaluating'
       AND (evaluating_since IS NULL OR evaluating_since < ?)`,
  ).run(attemptId, learner.id, staleBefore(now));

  const attempt = scope.selectOne("attempts", { where: "id = :id", params: { id: attemptId } });
  if (!attempt) throw new NotFoundError();
  const task = scope.selectOne("practice_tasks", {
    where: "id = :id",
    params: { id: String(attempt.task_id) },
  });
  const expression = task
    ? scope.selectOne("expressions", {
        where: "id = :id",
        params: { id: String(task.expression_id) },
      })
    : undefined;
  if (!task || !expression) throw new NotFoundError();

  const answer = normalizeText(input.answer).trim();
  const answerHash = await hashText(answer);

  // The same answer on an evaluated attempt returns the stored result; a
  // different answer cannot rewrite history.
  if (attempt.status === "evaluated") {
    if (attempt.answer_hash !== answerHash) throw new ConflictError();
    return storedEvaluation(db, learner.id, attempt, expression, now);
  }
  assertSubmittable(attempt, task);

  // The smart tier judges the learner's answer.
  const route = resolveTextRoute(access, config, EVALUATE_ATTEMPT_ROLE.tier);
  const targetText = String(expression.text);
  const transcriptEdited =
    task.kind === "voice" &&
    isTranscriptEdited(String(attempt.raw_transcript ?? ""), answer, targetText);

  const messages = buildEvaluationMessages({
    situation: String(task.situation),
    expression: targetText,
    meaning: String(expression.meaning),
    answer,
  });
  const inputChars =
    messages.reduce((total, m) => total + m.content.length, 0) +
    JSON.stringify(EVALUATION_JSON_SCHEMA).length;
  // Throws for a model without a price: no cost bound, no call.
  const maxCostMicros = estimateMaxCostMicros(route.model, inputChars, EVALUATE_ATTEMPT_ROLE.maxTokens, route.price);

  // Reservation and the "evaluating" lock appear together or not at all; a
  // second submit while this one runs gets a conflict. A failed attempt may be
  // re-run, each time with a new reservation.
  const reservation = immediate((tx) => {
    const current = tx
      .prepare("SELECT status, raw_transcript FROM attempts WHERE id = ? AND learner_id = ?")
      .get(attemptId, learner.id);
    if (!current) throw new NotFoundError();
    assertSubmittable(current, task);
    const reserved = reserve(
      {
        learnerId: learner.id,
        kind: "evaluate",
        role: "evaluate_attempt",
        requestId: `${attemptId}:${newId()}`,
        units: 1,
        maxCostMicros,
      },
      { db: tx, now, config },
    );
    tx.prepare(
      `UPDATE attempts
       SET status = 'evaluating', evaluating_since = ?, answer = ?, answer_hash = ?,
           hint_used = ?, transcript_edited = ?
       WHERE id = ? AND learner_id = ?`,
    ).run(
      now.toISOString(),
      answer,
      answerHash,
      input.hintUsed ? 1 : 0,
      transcriptEdited ? 1 : 0,
      attemptId,
      learner.id,
    );
    return reserved;
  }, db);

  let raw: RawEvaluation;
  try {
    ({ value: raw } = await runReservedChat({
      db,
      now,
      config,
      reservation,
      providerAccess: access,
      tier: EVALUATE_ATTEMPT_ROLE.tier,
      chat: {
        messages,
        jsonSchema: EVALUATION_JSON_SCHEMA,
        maxTokens: EVALUATE_ATTEMPT_ROLE.maxTokens,
        reasoningEffort: EVALUATE_ATTEMPT_ROLE.reasoningEffort,
        temperature: EVALUATE_ATTEMPT_ROLE.temperature,
      },
      parse: parseEvaluation,
      settleUsageCost: true,
    }));
  } catch (error) {
    logPracticeFailure("evaluate_attempt", error);
    // Whatever went wrong, the attempt must not stay locked.
    db.prepare(
      "UPDATE attempts SET status = 'failed' WHERE id = ? AND learner_id = ? AND status = 'evaluating'",
    ).run(attemptId, learner.id);
    if (
      error instanceof ModelTimeoutError ||
      error instanceof ModelHttpError ||
      error instanceof ModelOutputError
    ) {
      // The learner's answer is kept; nothing is counted for or against them.
      return {
        attemptId,
        target: task.cue === "hidden" ? "" : targetText,
        ipa: task.cue === "hidden" ? null : sanitizeIpa(expression.ipa, targetText),
        verdict: "unavailable",
        message: UNAVAILABLE_MESSAGE,
        correction: null,
        targetUsed: false,
        transcriptEdited,
        nextPracticeLabel: null,
        retryAttemptId: attemptId,
        ...(otherSensesFor(targetText, String(expression.meaning)) ? { otherSenses: otherSensesFor(targetText, String(expression.meaning)) } : {}),
      };
    }
    throw error;
  }

  const verdict = computeVerdict(raw);
  const message = tidyMessage(raw.message, verdict);
  const correction = raw.correction.replace(/\s+/g, " ").trim() || null;
  const hintUsed = input.hintUsed;

  return immediate((tx) => {
    const nowIso = now.toISOString();
    // Issuing two tasks before either is scored must not turn a recent target
    // reveal into independent recall. Check under the same lock as the write,
    // before inserting this attempt's own evaluation.
    const recentReveal = tx.prepare(
      `SELECT 1 FROM attempts a
       JOIN practice_tasks t ON t.id = a.task_id AND t.learner_id = a.learner_id
       WHERE a.learner_id = ? AND t.expression_id = ? AND a.id != ?
         AND a.status = 'evaluated' AND COALESCE(a.evaluated_at, a.created_at) >= ?
       LIMIT 1`,
    ).get(learner.id, String(expression.id), attemptId,
      new Date(now.getTime() - HIDDEN_CUE_AFTER_MS).toISOString());
    const effectiveCue = attempt.previous_attempt_id === null && !recentReveal
      ? String(task.cue) : "shown";
    tx.prepare(
      `INSERT INTO evaluations
         (attempt_id, learner_id, verdict, task_completed, target_used, meaning_correct,
          form_correct, message, correction, model, rubric_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      attemptId,
      learner.id,
      verdict,
      flag(raw.task_completed),
      flag(raw.target_used),
      flag(raw.meaning_correct),
      flag(raw.form_correct),
      message,
      correction,
      route.model,
      RUBRIC_VERSION,
      nowIso,
    );
    tx.prepare(
      "UPDATE attempts SET status = 'evaluated', evaluated_at = ? WHERE id = ? AND learner_id = ?",
    ).run(nowIso, attemptId, learner.id);
    tx.prepare(
      `INSERT INTO evidence_events
         (id, learner_id, expression_id, attempt_id, kind, verdict, cue, hint_used,
          transcript_edited, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId(),
      learner.id,
      String(expression.id),
      attemptId,
      task.kind === "voice" ? "spoken_attempt" : "written_attempt",
      verdict,
      effectiveCue,
      flag(hintUsed),
      flag(transcriptEdited),
      nowIso,
    );

    // Only a task's first evaluated attempt updates the word engine; retries
    // remain evidence events and cannot duplicate the practice result.
    let nextPracticeAt = expression.next_practice_at === null ? null : String(expression.next_practice_at);
    if (attempt.previous_attempt_id === null) {
      const correct = verdict === "used_well";
      const usedHint = effectiveCue !== "hidden" || hintUsed || transcriptEdited;
      const schedule = recordPracticeResult({
        learnerId: learner.id,
        expressionId: String(expression.id),
        rung: task.kind === "voice" ? 6 : 5,
        productive: correct && effectiveCue === "hidden" && !hintUsed && !transcriptEdited,
        correct,
        usedHint,
        eventId: attemptId,
      }, { db: tx, now });
      nextPracticeAt = schedule.comesBackAt;
      tx.prepare("UPDATE expressions SET next_practice_at = ? WHERE id = ? AND learner_id = ?").run(
        nextPracticeAt,
        String(expression.id),
        learner.id,
      );
    }

    let retryAttemptId: string | null = null;
    if (verdict !== "used_well") {
      retryAttemptId = newId();
      tx.prepare(
        `INSERT INTO attempts (id, learner_id, task_id, previous_attempt_id, status, created_at)
         VALUES (?, ?, ?, ?, 'issued', ?)`,
      ).run(retryAttemptId, learner.id, String(task.id), attemptId, nowIso);
    }

    return {
      attemptId,
      target: targetText,
      ipa: sanitizeIpa(expression.ipa, targetText),
      verdict,
      message,
      correction,
      targetUsed: raw.target_used,
      transcriptEdited,
      nextPracticeLabel: nextPracticeAt ? nextPracticeLabel(new Date(nextPracticeAt), now) : null,
      retryAttemptId,
      ...(otherSensesFor(targetText, String(expression.meaning)) ? { otherSenses: otherSensesFor(targetText, String(expression.meaning)) } : {}),
    };
  }, db);
}

// An attempt can be submitted while it is open or after a failed evaluation.
// A voice attempt also needs something transcribed to confirm.
function assertSubmittable(
  attempt: Pick<Row, string>,
  task: Pick<Row, string>,
): void {
  const open =
    attempt.status === "issued" || attempt.status === "transcribed" || attempt.status === "failed";
  if (!open) throw new ConflictError();
  if (task.kind === "voice" && attempt.raw_transcript === null) throw new ConflictError();
}

function storedEvaluation(
  db: DatabaseSync,
  learnerId: string,
  attempt: Row,
  expression: Row,
  now: Date,
): Evaluation {
  const scope = learnerScope(learnerId, db);
  const stored = scope.selectOne("evaluations", {
    where: "attempt_id = :id",
    params: { id: String(attempt.id) },
  });
  if (!stored) throw new NotFoundError();
  const retry = scope.selectOne("attempts", {
    where: "previous_attempt_id = :id",
    params: { id: String(attempt.id) },
  });
  const next = expression.next_practice_at === null ? null : new Date(String(expression.next_practice_at));
  return {
    attemptId: String(attempt.id),
    target: String(expression.text),
    ipa: sanitizeIpa(expression.ipa, String(expression.text)),
    verdict: stored.verdict as Verdict,
    message: String(stored.message),
    correction: stored.correction === null ? null : String(stored.correction),
    targetUsed: stored.target_used === 1,
    transcriptEdited: attempt.transcript_edited === 1,
    nextPracticeLabel: next ? nextPracticeLabel(next, now) : null,
    retryAttemptId: retry ? String(retry.id) : null,
    ...(otherSensesFor(String(expression.text), String(expression.meaning)) ? { otherSenses: otherSensesFor(String(expression.text), String(expression.meaning)) } : {}),
  };
}

function flag(value: boolean): 0 | 1 {
  return value ? 1 : 0;
}
