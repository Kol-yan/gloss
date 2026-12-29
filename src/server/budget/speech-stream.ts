import type { DatabaseSync } from "node:sqlite";
import type { Reservation } from "./index";
import { getBudgetStatus, readFundedUntilMs } from "./index";
import { immediate } from "../db";
import type { AppConfig } from "../config";
import { AiDisabledError, BudgetExhaustedError, ConflictError, UnauthorizedError } from "../errors";
import { asrCostMicros } from "../models/prices";
import type { SpeechStreamFundingSource, SpeechStreamProviderId } from "../models/speech-stream-provider";
import { normalizeProviderAudioUsage } from "../usage";
import { recordModelUsage } from "../usage/counter";
import { usagePriceForProviderModel } from "../usage/prices";

export const SPEECH_STREAM_ROLE = "dictation_stream_asr";
export const SPEECH_STREAM_MODEL = "muse-voice-transcribe-1.0";

export interface SpeechStreamDispatchClaim {
  readonly reservationId: string;
  readonly learnerId: string;
  readonly streamId: string;
  readonly audioSeconds: number;
  readonly maxCostMicros: number;
  readonly fundingSource: SpeechStreamFundingSource;
  readonly provider: SpeechStreamProviderId;
  readonly model: string;
}

const issuedClaims = new WeakSet<object>();

export interface SpeechStreamSessionUsage {
  learnerId: string;
  provider: SpeechStreamProviderId;
  model: string;
  // Speech sent to the provider.
  audioSeconds: number;
  // How long the connection was open. Some providers bill this time instead.
  connectedSeconds: number;
  // False when the session broke or was cancelled before its final text.
  answered: boolean;
  // The provider got no speech or refused the key, so the known price is zero.
  unbilled?: boolean;
  // The operation in Usage; a live dictation unless a key is being tested.
  role?: string;
}

export function billsConnectionTime(provider: SpeechStreamProviderId, model: string): boolean {
  return usagePriceForProviderModel(provider, model)?.audio?.billedTime === "connection";
}

// One live session is one request in Usage, however many ten-second blocks it
// reserved. A session without a final text keeps its duration, but nobody
// knows what the provider charged for it, so its price stays unknown.
export function recordSpeechStreamUsage(
  session: SpeechStreamSessionUsage,
  deps: { db: DatabaseSync; now: Date },
): void {
  const price = usagePriceForProviderModel(session.provider, session.model);
  const billedSeconds = session.unbilled ? 0
    : billsConnectionTime(session.provider, session.model) ? session.connectedSeconds : session.audioSeconds;
  const usage = normalizeProviderAudioUsage(
    "audio", { audioSeconds: billedSeconds }, session.answered || session.unbilled ? price : undefined,
  );
  recordModelUsage({
    learnerId: session.learnerId,
    provider: session.provider,
    task: "dictation",
    model: session.model,
    role: session.role ?? SPEECH_STREAM_ROLE,
    usage: usage && { ...usage, audioSeconds: session.audioSeconds },
    answered: session.answered,
    measured: false,
    now: deps.now,
    db: deps.db,
  });
}

// The claim is committed before opening the provider socket or sending audio.
// Model adapters accept only objects issued by this function, so raw callers
// cannot bypass the durable one-time dispatch ledger.
export function claimSpeechStreamDispatch(
  reservation: Reservation,
  streamId: string,
  deps: {
    db: DatabaseSync;
    config: AppConfig;
    now: Date;
    provider?: SpeechStreamProviderId;
    model?: string;
  },
): SpeechStreamDispatchClaim {
  if (deps.db.isTransaction || !streamId) throw new ConflictError();

  const provider = deps.provider ?? "meta";
  const model = deps.model ?? SPEECH_STREAM_MODEL;
  const fundingSource = reservation.fundingSource;
  const hostedRoute = fundingSource === "hosted" && provider === "meta" && model === SPEECH_STREAM_MODEL &&
    reservation.maxCostMicros === asrCostMicros(SPEECH_STREAM_MODEL, reservation.units);
  const byokRoute = fundingSource === "byok" && reservation.maxCostMicros === 0 && (
    (provider === "meta" && model === SPEECH_STREAM_MODEL) ||
    (provider === "soniox" && model === "stt-rt-v6") ||
    (provider === "elevenlabs" && model === "scribe_v3_live") ||
    (provider === "vercel" && model === "microsoft/mai-transcribe-2-streaming")
  );
  if (!hostedRoute && !byokRoute) throw new ConflictError();

  const claim = immediate((tx) => {
    const row = tx.prepare("SELECT * FROM usage_reservations WHERE id = ?").get(reservation.id);
    if (!row || String(row.learner_id) !== reservation.learnerId ||
      String(row.kind) !== "asrSeconds" || String(row.role) !== SPEECH_STREAM_ROLE ||
      String(row.funding_source) !== fundingSource ||
      !String(row.request_id).startsWith(`speech-stream:${streamId}:block:`) ||
      String(row.status) !== "reserved" || Number(row.units) !== reservation.units ||
      Number(row.max_cost_micros) !== reservation.maxCostMicros ||
      (fundingSource === "hosted" &&
        Number(row.max_cost_micros) !== asrCostMicros(SPEECH_STREAM_MODEL, Number(row.units))) ||
      (fundingSource === "byok" && Number(row.max_cost_micros) !== 0)) {
      throw new ConflictError();
    }

    const learner = tx.prepare(
      "SELECT funding_source FROM learners WHERE id = ? AND deleted_at IS NULL",
    ).get(reservation.learnerId);
    if (!learner || learner.funding_source !== fundingSource) throw new UnauthorizedError();

    const budget = getBudgetStatus({ db: tx, now: deps.now, config: deps.config });
    if (!budget.switchOn) throw new AiDisabledError();
    if (fundingSource === "hosted" && (budget.expired || budget.spentMicros > budget.ceilingMicros ||
      budget.periodSpentMicros > budget.periodCeilingMicros || deps.now.getTime() >= readFundedUntilMs(deps.config))) {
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
      fundingSource,
      provider,
      model,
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
