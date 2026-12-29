// Speech-to-text for the final own-sentence task of a practice session. The
// transcript goes back to the learner, who can edit it before answering. The audio is validated, paid for in advance (asrSeconds),
// sent to the provider from memory and dropped.
import type { TranscribeResponse } from "@/shared/contracts";
import type { Learner } from "../auth/sessions";
import { closeFailedCall, reserve, settle } from "../budget";
import { getConfig, type AppConfig } from "../config";
import { getDb, immediate } from "../db";
import type { ServerDeps } from "../deps";
import { ConflictError, InvalidRequestError, NotFoundError } from "../errors";
import { newId } from "../ids";
import {
  ModelHttpError,
  ModelOutputError,
  UnknownModelError,
} from "../models/errors";
import { resolveProviderAccess, speechModel } from "../models/access";
import { transcribeWithAccess } from "../models/dispatch";
import { asrCostMicros } from "../models/prices";
import { InvalidWavError, parseWav } from "./wav";
import { logPracticeFailure } from "./log";

export interface SpeechDeps extends ServerDeps {
  config?: AppConfig;
}

// `attemptId` is the exercise the recording answers.
export async function transcribeAttempt(
  learner: Learner,
  attemptId: string,
  audio: Uint8Array,
  deps: SpeechDeps = {},
): Promise<TranscribeResponse> {
  const config = deps.config ?? getConfig();
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();

  // Ownership and state come first; nothing is paid for or sent before they pass.
  const item = db.prepare(`SELECT i.ordinal, i.status, i.task_type, s.total, s.status AS session_status
    FROM practice_session_items AS i
    JOIN practice_sessions AS s ON s.id = i.session_id AND s.learner_id = i.learner_id
    WHERE i.id = ? AND i.learner_id = ?`)
    .get(attemptId, learner.id) as {
      ordinal: number; status: string; task_type: string; total: number; session_status: string;
    } | undefined;
  if (!item) throw new NotFoundError();
  if (item.task_type !== "use_in_sentence" || Number(item.ordinal) !== Number(item.total) - 1) {
    throw new InvalidRequestError("Not the final own-sentence task");
  }
  if (item.status !== "issued" || item.session_status !== "ready") throw new ConflictError();

  let info;
  try {
    info = parseWav(audio);
  } catch (error) {
    logPracticeFailure("read_audio", error, { itemId: attemptId });
    if (error instanceof InvalidWavError) throw new InvalidRequestError(error.message);
    throw error;
  }

  const access = resolveProviderAccess(learner.id, deps.providerAccess, db);
  const model = speechModel(access, config, db);
  const units = Math.ceil(info.seconds);
  // Throws for a model without a price: no cost bound, no call.
  const maxCostMicros = asrCostMicros(model, units);

  // Every recording is its own reservation: recording again is a new charge.
  const reservation = immediate(
    (tx) =>
      reserve(
        {
          learnerId: learner.id,
          kind: "asrSeconds",
          role: "practice_speech",
          requestId: `${attemptId}:${newId()}`,
          units,
          maxCostMicros,
        },
        { db: tx, now, config },
      ),
    db,
  );

  let result;
  try {
    // Only the canonical file leaves the server, never the raw upload.
    result = await transcribeWithAccess({ model, audio: info.canonical, purpose: "practice" }, access, config, { reservation, db, now });
  } catch (error) {
    logPracticeFailure("transcribe", error, { itemId: attemptId });
    closeFailedCall(reservation.id, error, { db, now });
    throw error;
  }

  // Settle at the full reservation. The provider's reported duration may never
  // lower the charge below the seconds that were reserved, and it cannot raise
  // it above them; a longer report than reserved means the sent audio did not
  // match what was measured, which should not happen with a canonical file.
  if (result.durationMs !== null && Math.ceil(result.durationMs / 1000) > units) {
    console.warn(
      `[gloss] speech-to-text reported ${result.durationMs} ms for ${units} reserved seconds`,
    );
  }
  settle(reservation.id, maxCostMicros, { db, now });

  return { attemptId, text: result.text, durationSeconds: info.seconds };
}
