import type { DatabaseSync } from "node:sqlite";
import type { Reservation } from "./index";
import { getBudgetStatus, readFundedUntilMs } from "./index";
import { immediate } from "../db";
import type { AppConfig } from "../config";
import { AiDisabledError, BudgetExhaustedError, ConflictError, UnauthorizedError } from "../errors";
import { asrCostMicros } from "../models/prices";

export const SPEECH_STREAM_ROLE = "dictation_stream_asr";
export const SPEECH_STREAM_MODEL = "muse-voice-transcribe-1.0";

export interface SpeechStreamDispatchClaim {
  readonly reservationId: string;
  readonly learnerId: string;
  readonly streamId: string;
  readonly audioSeconds: number;
  readonly maxCostMicros: number;
}

const issuedClaims = new WeakSet<object>();

// The claim is committed before opening the provider socket or sending audio.
// Model adapters accept only objects issued by this function, so raw callers
// cannot bypass the durable one-time dispatch ledger.
export function claimSpeechStreamDispatch(
  reservation: Reservation,
  streamId: string,
  deps: { db: DatabaseSync; config: AppConfig; now: Date },
): SpeechStreamDispatchClaim {
  if (deps.db.isTransaction || !streamId) throw new ConflictError();

  const claim = immediate((tx) => {
    const row = tx.prepare("SELECT * FROM usage_reservations WHERE id = ?").get(reservation.id);
    if (!row || String(row.learner_id) !== reservation.learnerId ||
      String(row.kind) !== "asrSeconds" || String(row.role) !== SPEECH_STREAM_ROLE ||
      String(row.funding_source) !== "hosted" || reservation.fundingSource !== "hosted" ||
      !String(row.request_id).startsWith(`speech-stream:${streamId}:block:`) ||
      String(row.status) !== "reserved" || Number(row.units) !== reservation.units ||
      Number(row.max_cost_micros) !== reservation.maxCostMicros ||
      Number(row.max_cost_micros) !== asrCostMicros(SPEECH_STREAM_MODEL, Number(row.units))) {
      throw new ConflictError();
    }

    const learner = tx.prepare(
      "SELECT funding_source FROM learners WHERE id = ? AND deleted_at IS NULL",
    ).get(reservation.learnerId);
    if (!learner || learner.funding_source !== "hosted") throw new UnauthorizedError();

    const budget = getBudgetStatus({ db: tx, now: deps.now, config: deps.config });
    if (!budget.switchOn) throw new AiDisabledError();
    if (budget.expired || budget.spentMicros > budget.ceilingMicros ||
      budget.periodSpentMicros > budget.periodCeilingMicros || deps.now.getTime() >= readFundedUntilMs(deps.config)) {
      throw new BudgetExhaustedError();
    }

    if (tx.prepare("SELECT 1 FROM budget_dispatches WHERE reservation_id = ?").get(reservation.id)) {
      throw new ConflictError();
    }
    tx.prepare("INSERT INTO budget_dispatches (reservation_id, dispatched_at) VALUES (?, ?)")
      .run(reservation.id, deps.now.toISOString());
    return {
      reservationId: reservation.id,
      learnerId: reservation.learnerId,
      streamId,
      audioSeconds: reservation.units,
      maxCostMicros: reservation.maxCostMicros,
    };
  }, deps.db);

  const frozen = Object.freeze(claim);
  issuedClaims.add(frozen);
  return frozen;
}

export function isSpeechStreamDispatchClaim(value: unknown): value is SpeechStreamDispatchClaim {
  return typeof value === "object" && value !== null && issuedClaims.has(value);
}

// Provider adapters take ownership of each claim once. A reservation cannot
// then be reused to open another connection or extend another stream.
export function consumeSpeechStreamDispatchClaim(value: unknown): SpeechStreamDispatchClaim | null {
  if (!isSpeechStreamDispatchClaim(value)) return null;
  issuedClaims.delete(value);
  return value;
}
