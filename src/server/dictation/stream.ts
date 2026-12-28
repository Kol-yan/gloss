import type { DatabaseSync } from "node:sqlite";
import type { ModelRequestClient } from "../usage/request-telemetry";
import { hashToken } from "../auth/tokens";
import { getSessionCookieName, type Learner } from "../auth/sessions";
import { getBudgetStatus, getQuotaUsage, isAiEnabled, markUnknown, reserve, settle, settleUnbilled } from "../budget";
import {
  billsConnectionTime,
  claimSpeechStreamDispatch,
  recordSpeechStreamUsage,
  SPEECH_STREAM_MODEL,
  SPEECH_STREAM_ROLE,
} from "../budget/speech-stream";
import { getConfig, type AppConfig } from "../config";
import { getDb } from "../db";
import type { DictationEditingResponse } from "@/shared/contracts";
import {
  AiDisabledError,
  BudgetExhaustedError,
  ConflictError,
  InvalidRequestError,
  NotFoundError,
  QuotaExceededError,
  RateLimitedError,
  UnauthorizedError,
} from "../errors";
import { newId } from "../ids";
import { fundingSource, liveDictationSelection, providerAccessForLearner } from "../models/access";
import { errorResponse } from "../http";
import { cleanDictationFinal } from "./editing";
import { saveDictationHistory } from "./history";
import { readDictationEditing } from "./settings";
import { isProviderKeyRejected } from "../models/speech-stream-provider";
import {
  MAX_STREAM_TRANSCRIPT_BYTES,
  metaRealtimeSpeechProvider,
  type MetaRealtimeSocketFactory,
} from "../models/meta-realtime-asr";
import { sonioxRealtimeSpeechProvider } from "../models/soniox-realtime-asr";
import { elevenLabsRealtimeSpeechProvider } from "../models/elevenlabs-realtime-asr";
import { vercelRealtimeSpeechProvider } from "../models/vercel-realtime-asr";
import type {
  SpeechFailureReason,
  SpeechStreamFundingSource,
  SpeechStreamProviderConnection,
  SpeechStreamProviderEvent,
  SpeechStreamProviderOpenInput,
  SpeechStreamProviderSelection,
} from "../models/speech-stream-provider";
import type { SpeechStreamProviderSocketFactory } from "../models/speech-stream-provider";
import { asrCostMicros } from "../models/prices";
import { textEpoch } from "../privacy/text-epoch";
import {
  modelSetupErrorMessage,
  type SpeechStreamAudioEncoding,
  type SpeechStreamAudioResponse,
  type SpeechStreamControlResponse,
  type SpeechStreamErrorCode,
  type SpeechStreamEvent,
  type SpeechStreamEventsResponse,
  type SpeechStreamStartRequest,
  type SpeechStreamStartResponse,
  type SpeechStreamStopRequest,
} from "@/shared/contracts";

const REGISTRY_KEY = Symbol.for("gloss.speech.stream.registry.v1");
const RESERVATION_CHUNK_SECONDS = 10;
const MAX_ACTIVE_STREAMS = 8;
const MAX_STREAM_SESSIONS = 72;
export const SPEECH_STREAM_MAX_AUDIO_FRAME_BYTES = 16 * 1024;
const MAX_REALTIME_LEAD_SECONDS = 2;
const MAX_PENDING_STOP_FRAMES = 4;
const MAX_EVENT_BUFFER_BYTES = 600 * 1024;
const MAX_EVENT_WAIT_MS = 20_000;
const MAX_EVENT_WAITERS_PER_SESSION = 2;
const MAX_PENDING_PROVIDER_EVENTS = 8;
const STOP_DRAIN_TIMEOUT_MS = 3_000;
const FINAL_TIMEOUT_MS = 15_000;
const IDLE_TIMEOUT_MS = 30_000;
const MAX_WALL_GRACE_MS = 30_000;
const AUTH_CHECK_INTERVAL_MS = 1_000;
const TERMINAL_RETENTION_MS = 10 * 60_000;

const ERROR_MESSAGES: Record<SpeechStreamErrorCode, string> = {
  batch_transcription_required: "Live dictation is unavailable with your own key. Transcribe after stopping.",
  ai_disabled: "Cloud dictation is switched off right now.",
  budget_exhausted: "The hosted dictation budget is unavailable right now.",
  quota_exceeded: "Today's audio allowance is used up.",
  rate_limited: "Please wait a moment before trying dictation again.",
  invalid_audio: "This audio frame could not be used.",
  invalid_sequence: "Audio arrived out of order. Please stop and try again.",
  duration_limit: "This dictation reached its time limit.",
  audio_incomplete: "Some audio did not reach the server. Please try again.",
  provider_key_rejected: modelSetupErrorMessage("provider_key_rejected")!,
  provider_unavailable: "Live dictation is not available right now. Please try again.",
  session_expired: "Your session ended. Sign in again to continue dictation.",
  internal: "Dictation could not continue. Please try again.",
};

type StreamStatus = "starting" | "ready" | "stopping" | "final" | "error" | "cancelled";

interface StreamState {
  sessionId: string;
  recordingId: string;
  learnerId: string;
  textEpoch: number;
  cleanupAbort: AbortController | null;
  fundingSource: SpeechStreamFundingSource;
  provider: SpeechStreamProviderSelection["provider"];
  model: string;
  sessionFingerprint: string;
  client: ModelRequestClient;
  db: DatabaseSync;
  config: AppConfig;
  audioEncoding: SpeechStreamAudioEncoding;
  maxDurationSeconds: number;
  startedMono: number;
  lastActivityMono: number;
  audioBytes: number;
  // Some speech may have reached the provider.
  audioSent: boolean;
  // The provider has recognized something, so it has worked on the speech.
  transcribed: boolean;
  nextAudioSequence: number;
  reservedSeconds: number;
  reservations: Array<{ id: string; status: string; maxCostMicros: number }>;
  inFlightAudio: boolean;
  status: StreamStatus;
  failureCode: SpeechStreamErrorCode | null;
  connection: SpeechStreamProviderConnection | null;
  stopLastSequence: number | null;
  stopResolver: (() => void) | null;
  stopDrainTimer: ReturnType<typeof setTimeout> | null;
  finalTimer: ReturnType<typeof setTimeout> | null;
  durationTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  authTimer: ReturnType<typeof setInterval> | null;
  retentionTimer: ReturnType<typeof setTimeout> | null;
  providerQueue: SpeechStreamProviderEvent[];
  processingProviderEvents: boolean;
  providerDrainWaiters: Array<() => void>;
  closeQueued: boolean;
  closedAfterFinal: boolean;
  finalReceived: boolean;
  pendingFinalText: string | null;
  // Raw transcript held only until the final response has been sent, then
  // taken by the deferred evidence callback. Cancellation clears it.
  evidenceText: string | null;
  finalEventId: number | null;
  nextEventId: number;
  events: SpeechStreamEvent[];
  waiters: Set<() => void>;
  finalAcknowledged: boolean;
  // The session is counted in Usage once, whichever way it ends.
  usageRecorded: boolean;
}

interface StreamRegistry {
  byId: Map<string, StreamState>;
  byRecording: Map<string, string>;
  createSocket?: MetaRealtimeSocketFactory;
  openProvider?: (
    selection: SpeechStreamProviderSelection,
    input: SpeechStreamProviderOpenInput,
    options: { createSocket?: SpeechStreamProviderSocketFactory; mock?: boolean },
  ) => Promise<SpeechStreamProviderConnection>;
  monotonicNow: () => number;
  cleanFinal?: (
    learnerId: string,
    transcript: string,
    deps: { config: AppConfig; db: DatabaseSync; now: Date; client?: ModelRequestClient },
  ) => Promise<string | null>;
}

interface GlobalRegistryHost {
  [key: symbol]: unknown;
}

export class SpeechStreamHttpError extends Error {
  constructor(
    readonly code: SpeechStreamErrorCode,
    readonly status: number,
  ) {
    super(ERROR_MESSAGES[code]);
    this.name = "SpeechStreamHttpError";
  }
}

export function speechStreamErrorResponse(error: unknown): Response {
  if (error instanceof SpeechStreamHttpError) {
    return Response.json({ type: "Error", code: error.code, message: error.message }, {
      status: error.status,
      headers: { "Cache-Control": "no-store" },
    });
  }
  return errorResponse(error);
}

export interface SpeechAudioLease {
  readonly state: StreamState;
  readonly sequence: number;
  released: boolean;
}

export function sessionFingerprintFromRequest(request: Request): string {
  const cookieName = getSessionCookieName(undefined, request.headers.get("host") ?? new URL(request.url).host);
  const cookie = request.headers.get("cookie");
  if (!cookie) throw new UnauthorizedError();
  const entry = cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${cookieName}=`));
  if (!entry) throw new UnauthorizedError();
  const value = entry.slice(cookieName.length + 1);
  if (!value) throw new UnauthorizedError();
  try {
    return hashToken(decodeURIComponent(value));
  } catch {
    throw new UnauthorizedError();
  }
}

export async function startSpeechStream(
  learner: Learner,
  fingerprint: string,
  input: SpeechStreamStartRequest,
  options: { client?: ModelRequestClient } = {},
): Promise<SpeechStreamStartResponse> {
  const registry = getRegistry();
  const recordingKey = `${learner.id}:${input.recordingId}`;
  const priorId = registry.byRecording.get(recordingKey);
  if (priorId) {
    const prior = registry.byId.get(priorId);
    if (prior && prior.sessionFingerprint === fingerprint) return startResponse(prior);
    throw new NotFoundError();
  }

  const active = [...registry.byId.values()].filter((state) => isActive(state.status));
  if (active.length >= MAX_ACTIVE_STREAMS || active.some((state) => state.learnerId === learner.id)) {
    throw new SpeechStreamHttpError("rate_limited", 429);
  }

  const db = getDb();
  const config = getConfig();
  const now = new Date();
  const capturedTextEpoch = textEpoch(learner.id, db);
  const learnerFunding = fundingSource(learner.id, db);
  if (learnerFunding === "hosted" && !config.meta.apiKey && !config.modelMock) throw new AiDisabledError();
  const budget = getBudgetStatus({ db, now, config });
  if (!budget.switchOn) throw new AiDisabledError();
  if (learnerFunding === "hosted" && budget.expired) throw new BudgetExhaustedError();

  const selection: SpeechStreamProviderSelection = learnerFunding === "hosted"
    ? { provider: "meta", model: SPEECH_STREAM_MODEL, credential: config.meta.apiKey ?? "" }
    : liveDictationSelection(learner.id, db) ?? (() => {
      throw new SpeechStreamHttpError("batch_transcription_required", 409);
    })();

  const quota = getQuotaUsage(learner, { db, now, config }).asrSeconds;
  const remaining = Math.max(0, quota.limit - quota.used);
  const maxDurationSeconds = Math.min(input.maxDurationSeconds, remaining);
  if (maxDurationSeconds < 1) throw new QuotaExceededError("asrSeconds", quota.used, quota.limit);
  if (!reserveRegistrySlot(registry)) throw new SpeechStreamHttpError("rate_limited", 429);

  const sessionId = newId();
  const startedMono = registry.monotonicNow();
  const initialUnits = Math.min(RESERVATION_CHUNK_SECONDS, maxDurationSeconds);
  const initialMaxCostMicros = learnerFunding === "hosted"
    ? asrCostMicros(selection.model, initialUnits)
    : 0;
  const reservation = reserve({
    learnerId: learner.id,
    kind: "asrSeconds",
    role: SPEECH_STREAM_ROLE,
    requestId: streamRequestId(sessionId, 0),
    units: initialUnits,
    maxCostMicros: initialMaxCostMicros,
  }, { db, now, config });
  const claim = claimSpeechStreamDispatch(reservation, sessionId, {
    db, config, now, provider: selection.provider, model: selection.model,
  });

  const state: StreamState = {
    sessionId,
    recordingId: input.recordingId,
    learnerId: learner.id,
    textEpoch: capturedTextEpoch,
    cleanupAbort: null,
    fundingSource: learnerFunding,
    provider: selection.provider,
    model: selection.model,
    sessionFingerprint: fingerprint,
    client: options.client ?? "unknown",
    db,
    config,
    audioEncoding: input.audioEncoding,
    maxDurationSeconds,
    startedMono,
    lastActivityMono: startedMono,
    audioBytes: 0,
    audioSent: false,
    transcribed: false,
    nextAudioSequence: 0,
    reservedSeconds: initialUnits,
    reservations: [{ id: reservation.id, status: reservation.status, maxCostMicros: reservation.maxCostMicros }],
    inFlightAudio: false,
    status: "starting",
    failureCode: null,
    connection: null,
    stopLastSequence: null,
    stopResolver: null,
    stopDrainTimer: null,
    finalTimer: null,
    durationTimer: null,
    idleTimer: null,
    authTimer: null,
    retentionTimer: null,
    providerQueue: [],
    processingProviderEvents: false,
    providerDrainWaiters: [],
    closeQueued: false,
    closedAfterFinal: false,
    finalReceived: false,
    pendingFinalText: null,
    evidenceText: null,
    finalEventId: null,
    nextEventId: 0,
    events: [],
    waiters: new Set(),
    finalAcknowledged: false,
    usageRecorded: false,
  };
  registry.byId.set(sessionId, state);
  registry.byRecording.set(recordingKey, sessionId);
  startAuthMonitor(state);

  try {
    const providerInput: SpeechStreamProviderOpenInput = {
      provider: selection.provider,
      model: selection.model,
      fundingSource: learnerFunding,
      sessionId,
      learnerId: learner.id,
      credential: selection.credential,
      audioEncoding: input.audioEncoding,
      initialClaim: claim,
      beforeAudioSend: () => assertStreamCanContinue(state),
      onEvent: (event) => queueProviderEvent(state, event),
    };
    const providerOptions = {
      ...(selection.provider === "meta" && registry.createSocket ? { createSocket: registry.createSocket } : {}),
      ...(selection.provider === "meta" && config.modelMock ? { mock: true } : {}),
    };
    const connection = registry.openProvider && learnerFunding === "byok"
      ? await registry.openProvider(selection, providerInput, providerOptions)
      : await openSpeechProvider(selection, providerInput, providerOptions);
    state.connection = connection;
    state.startedMono = registry.monotonicNow();
    state.lastActivityMono = state.startedMono;
    await drainProviderEvents(state);
    if (state.status === "error" || state.status === "cancelled") {
      throw new SpeechStreamHttpError(state.failureCode ?? "provider_unavailable", 503);
    }
    state.status = "ready";
    appendEvent(state, {
      type: "Ready",
      recordingId: state.recordingId,
      audioEncoding: state.audioEncoding,
      maxDurationSeconds: state.maxDurationSeconds,
    });
    scheduleActiveTimers(state);
    return startResponse(state);
  } catch (error) {
    if (isProviderKeyRejected(error)) state.failureCode ??= "provider_key_rejected";
    closeUnfinishedReservations(state);
    recordStreamUsage(state, false);
    stopTimers(state);
    state.connection?.close();
    removeState(registry, state);
    const code = state.failureCode ?? "provider_unavailable";
    throw new SpeechStreamHttpError(code, 503);
  }
}

export function beginSpeechStreamAudio(
  sessionId: string,
  learner: Learner,
  fingerprint: string,
  sequence: number,
): SpeechAudioLease {
  const state = requireOwnedState(sessionId, learner, fingerprint);
  if ((state.status !== "ready" && state.status !== "stopping") || state.inFlightAudio) {
    throw new SpeechStreamHttpError("invalid_sequence", 409);
  }
  if (!Number.isSafeInteger(sequence) || sequence !== state.nextAudioSequence ||
    (state.stopLastSequence !== null && sequence > state.stopLastSequence)) {
    throw new SpeechStreamHttpError("invalid_sequence", 409);
  }
  state.inFlightAudio = true;
  state.lastActivityMono = getRegistry().monotonicNow();
  resetIdleTimer(state);
  return { state, sequence, released: false };
}

export async function acceptSpeechStreamAudio(
  lease: SpeechAudioLease,
  frame: Uint8Array,
): Promise<SpeechStreamAudioResponse> {
  const state = lease.state;
  if (lease.released || state.status === "cancelled" || state.status === "error") {
    throw new SpeechStreamHttpError("provider_unavailable", 409);
  }
  if (frame.byteLength === 0 || frame.byteLength > SPEECH_STREAM_MAX_AUDIO_FRAME_BYTES || frame.byteLength % 2 !== 0) {
    throw new SpeechStreamHttpError("invalid_audio", 413);
  }
  if (lease.sequence !== state.nextAudioSequence) throw new SpeechStreamHttpError("invalid_sequence", 409);

  assertStreamCanContinue(state);
  const bps = bytesPerSecond(state.audioEncoding);
  const projectedBytes = state.audioBytes + frame.byteLength;
  const projectedSeconds = projectedBytes / bps;
  const elapsedSeconds = Math.max(0, (getRegistry().monotonicNow() - state.startedMono) / 1000);
  if (projectedBytes > state.maxDurationSeconds * bps) {
    await failStream(state, "duration_limit");
    throw new SpeechStreamHttpError("duration_limit", 413);
  }
  if (projectedSeconds > elapsedSeconds + MAX_REALTIME_LEAD_SECONDS) {
    await failStream(state, "rate_limited");
    throw new SpeechStreamHttpError("rate_limited", 429);
  }

  try {
    await ensureAudioCoverage(state, projectedSeconds);
    assertStreamCanContinue(state);
    if (!state.connection) throw new Error("Speech provider is unavailable");
    state.audioSent = true;
    await state.connection.sendAudio(frame);
  } catch (error) {
    if (error instanceof SpeechStreamHttpError) throw error;
    if (error instanceof QuotaExceededError) {
      await failStream(state, "quota_exceeded");
      throw new SpeechStreamHttpError("quota_exceeded", 429);
    }
    if (error instanceof AiDisabledError) {
      await failStream(state, "ai_disabled");
      throw new SpeechStreamHttpError("ai_disabled", 503);
    }
    if (error instanceof BudgetExhaustedError) {
      await failStream(state, "budget_exhausted");
      throw new SpeechStreamHttpError("budget_exhausted", 503);
    }
    if (error instanceof RateLimitedError) {
      await failStream(state, "rate_limited");
      throw new SpeechStreamHttpError("rate_limited", 429);
    }
    await failStream(state, "provider_unavailable");
    throw new SpeechStreamHttpError("provider_unavailable", 503);
  }

  state.audioBytes = projectedBytes;
  state.nextAudioSequence += 1;
  state.lastActivityMono = getRegistry().monotonicNow();
  if (state.audioBytes >= state.maxDurationSeconds * bps && state.status === "ready") {
    state.status = "stopping";
    state.stopLastSequence = lease.sequence;
  }
  resetIdleTimer(state);
  return { acceptedThrough: lease.sequence };
}

export function releaseSpeechStreamAudio(lease: SpeechAudioLease): void {
  if (lease.released) return;
  lease.released = true;
  lease.state.inFlightAudio = false;
  maybeEndStreamAfterDrain(lease.state);
}

export async function pollSpeechStreamEvents(
  sessionId: string,
  learner: Learner,
  fingerprint: string,
  after: number,
  waitMs: number,
  signal?: AbortSignal,
): Promise<SpeechStreamEventsResponse> {
  const state = requireOwnedState(sessionId, learner, fingerprint);
  if (!Number.isSafeInteger(after) || after < 0 || after > state.nextEventId ||
    !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > MAX_EVENT_WAIT_MS) {
    throw new InvalidRequestError();
  }

  acknowledgeEvents(state, after);
  let events = eventsAfter(state, after);
  if (!events.length && waitMs > 0 && state.status !== "cancelled" && !signal?.aborted) {
    if (state.waiters.size >= MAX_EVENT_WAITERS_PER_SESSION) throw new RateLimitedError();
    await waitForEvent(state, waitMs, signal);
    acknowledgeEvents(state, after);
    events = eventsAfter(state, after);
  }
  return {
    events,
    nextEventId: events.length ? events[events.length - 1]!.id : after,
  };
}

export async function stopSpeechStream(
  sessionId: string,
  learner: Learner,
  fingerprint: string,
  input: SpeechStreamStopRequest,
): Promise<SpeechStreamControlResponse> {
  const state = requireOwnedState(sessionId, learner, fingerprint);
  if (state.status === "cancelled") throw new ConflictError();
  if (state.status === "final" || state.status === "error") return { status: "stopping" };
  if (state.stopLastSequence !== null) {
    if (state.stopLastSequence !== input.lastAudioSequence) throw new ConflictError();
    await waitForDrain(state);
    return { status: "stopping" };
  }

  const lastAccepted = state.nextAudioSequence - 1;
  if (input.lastAudioSequence < lastAccepted || input.lastAudioSequence > lastAccepted + MAX_PENDING_STOP_FRAMES) {
    throw new SpeechStreamHttpError("invalid_sequence", 409);
  }
  if (state.status !== "ready") throw new ConflictError();
  state.status = "stopping";
  state.stopLastSequence = input.lastAudioSequence;
  state.lastActivityMono = getRegistry().monotonicNow();
  if (state.closedAfterFinal) {
    if (input.lastAudioSequence === lastAccepted && !state.inFlightAudio) {
      void finishStream(state, true).catch(() => failStream(state, "provider_unavailable"));
    } else {
      await failStream(state, "audio_incomplete");
    }
    return { status: "stopping" };
  }
  state.stopDrainTimer = setTimeout(() => {
    if (state.status === "stopping" && state.stopLastSequence !== null &&
      state.nextAudioSequence <= state.stopLastSequence) {
      void failStream(state, "audio_incomplete");
      resolveStop(state);
    }
  }, STOP_DRAIN_TIMEOUT_MS);
  state.stopDrainTimer.unref?.();
  maybeEndStreamAfterDrain(state);
  await waitForDrain(state);
  return { status: "stopping" };
}

export async function cancelSpeechStream(
  sessionId: string,
  learner: Learner,
  fingerprint: string,
): Promise<SpeechStreamControlResponse> {
  const state = requireOwnedState(sessionId, learner, fingerprint);
  if (state.status !== "cancelled") {
    state.status = "cancelled";
    state.events = [];
    state.evidenceText = null;
    state.finalEventId = null;
    stopTimers(state);
    state.connection?.close();
    closeUnfinishedReservations(state);
    recordStreamUsage(state, false);
    resolveStop(state);
    notifyWaiters(state);
    scheduleRetention(state);
  }
  return { status: "cancelled" };
}

// The final event has been delivered to the client. Take its raw transcript
// once for deferred journaling. A cancelled, errored or reclaimed stream
// yields nothing, and a replay after the first take yields nothing.
export function takeSpeechEvidence(
  sessionId: string,
  learner: Learner,
  fingerprint: string,
): { rawText: string; documentId: string } | null {
  const evidence = peekSpeechEvidence(sessionId, learner, fingerprint);
  if (!evidence) return null;
  const state = getRegistry().byId.get(sessionId);
  if (!state || state.learnerId !== learner.id || state.sessionFingerprint !== fingerprint || state.status !== "final") return null;
  state.evidenceText = null;
  return evidence;
}

// Read the final transcript for synchronous response decoration without
// consuming the deferred evidence slot. Cancellation can still revoke the
// journal write until the after-response callback takes it.
export function peekSpeechEvidence(
  sessionId: string,
  learner: Learner,
  fingerprint: string,
): { rawText: string; documentId: string } | null {
  const state = getRegistry().byId.get(sessionId);
  if (!state || state.learnerId !== learner.id || state.sessionFingerprint !== fingerprint) return null;
  if (state.status !== "final" || !state.evidenceText) return null;
  return { rawText: state.evidenceText, documentId: `speech:${state.recordingId}` };
}

export function installSpeechStreamTestRuntime(options: {
  createSocket?: MetaRealtimeSocketFactory;
  openProvider?: StreamRegistry["openProvider"];
  monotonicNow?: () => number;
  cleanFinal?: StreamRegistry["cleanFinal"];
}): void {
  const registry = getRegistry();
  registry.createSocket = options.createSocket;
  registry.openProvider = options.openProvider;
  registry.monotonicNow = options.monotonicNow ?? (() => performance.now());
  registry.cleanFinal = options.cleanFinal;
}

export function resetSpeechStreamRegistry(): void {
  const registry = getRegistry();
  for (const state of registry.byId.values()) {
    stopTimers(state);
    state.connection?.close();
    resolveStop(state);
    notifyWaiters(state);
  }
  registry.byId.clear();
  registry.byRecording.clear();
  registry.createSocket = undefined;
  registry.openProvider = undefined;
  registry.cleanFinal = undefined;
  registry.monotonicNow = () => performance.now();
}

export function sweepSpeechStreamSessions(): void {
  const registry = getRegistry();
  for (const state of registry.byId.values()) {
    if (!sessionStillActive(state)) void failStream(state, "session_expired", true);
  }
}

async function ensureAudioCoverage(state: StreamState, projectedSeconds: number): Promise<void> {
  assertStreamCanContinue(state);
  const learner = {
    id: state.learnerId,
    displayName: "",
    quotaProfile: quotaProfileFor(state),
  } satisfies Learner;
  const now = new Date();
  const usage = getQuotaUsage(learner, { db: state.db, now, config: state.config }).asrSeconds;
  let available = Math.max(0, usage.limit - usage.used);

  while (projectedSeconds > state.reservedSeconds) {
    const units = Math.min(
      RESERVATION_CHUNK_SECONDS,
      state.maxDurationSeconds - state.reservedSeconds,
      available,
    );
    if (units < 1) throw new QuotaExceededError("asrSeconds", usage.used, usage.limit);

    const blockIndex = state.reservations.length;
    const reservation = reserve({
      learnerId: state.learnerId,
      kind: "asrSeconds",
      role: SPEECH_STREAM_ROLE,
      requestId: streamRequestId(state.sessionId, blockIndex),
      units,
      maxCostMicros: state.fundingSource === "hosted" ? asrCostMicros(state.model, units) : 0,
    }, { db: state.db, now, config: state.config });
    const claim = claimSpeechStreamDispatch(reservation, state.sessionId, {
      db: state.db,
      config: state.config,
      now,
      provider: state.provider,
      model: state.model,
    });
    if (!state.connection) throw new Error("Speech provider is unavailable");
    state.connection.extendCoverage(claim);
    state.reservations.push({ id: reservation.id, status: reservation.status, maxCostMicros: reservation.maxCostMicros });
    state.reservedSeconds += units;
    available -= units;
  }
}

function assertStreamCanContinue(state: StreamState): void {
  if (!sessionStillActive(state)) {
    void failStream(state, "session_expired", true);
    throw new SpeechStreamHttpError("session_expired", 401);
  }
  if (!isAiEnabled({ db: state.db, config: state.config })) {
    void failStream(state, "ai_disabled", true);
    throw new SpeechStreamHttpError("ai_disabled", 503);
  }
  if (fundingSource(state.learnerId, state.db) !== state.fundingSource) {
    void failStream(state, "batch_transcription_required", true);
    throw new SpeechStreamHttpError("batch_transcription_required", 409);
  }
  if (state.fundingSource === "hosted") {
    const status = getBudgetStatus({ db: state.db, now: new Date(), config: state.config });
    if (status.expired) {
      void failStream(state, "budget_exhausted", true);
      throw new SpeechStreamHttpError("budget_exhausted", 503);
    }
  }
}

async function openSpeechProvider(
  selection: SpeechStreamProviderSelection,
  input: SpeechStreamProviderOpenInput,
  options: { createSocket?: SpeechStreamProviderSocketFactory; mock?: boolean },
): Promise<SpeechStreamProviderConnection> {
  if (selection.provider === "meta") return metaRealtimeSpeechProvider.open(input, options);
  if (selection.provider === "soniox") return sonioxRealtimeSpeechProvider.open(input, options);
  if (selection.provider === "elevenlabs") return elevenLabsRealtimeSpeechProvider.open(input, options);
  return vercelRealtimeSpeechProvider.open(input, options);
}

function queueProviderEvent(state: StreamState, event: SpeechStreamProviderEvent): void {
  if (state.status === "cancelled" || state.status === "error") return;
  if (state.closeQueued && event.type !== "closed") return;
  if (event.type === "transcript" && event.transcript) state.transcribed = true;
  if (event.type === "closed") {
    if (state.closeQueued) return;
    state.closeQueued = true;
  }
  if (event.type === "transcript") {
    if (state.finalReceived || state.providerQueue.some((item) => item.type === "transcript" && item.final)) return;
    if (!event.final) {
      const previousPartial = state.providerQueue.findIndex((item) => item.type === "transcript" && !item.final);
      if (previousPartial >= 0) {
        state.providerQueue[previousPartial] = event;
        return;
      }
    } else {
      state.providerQueue = state.providerQueue.filter((item) => item.type !== "transcript" || item.final);
    }
  }
  if (event.type === "failure") {
    const priorFailureIndex = state.providerQueue.findIndex((item) => item.type === "failure");
    if (priorFailureIndex >= 0) {
      const priorFailure = state.providerQueue[priorFailureIndex];
      if (priorFailure?.type === "failure" && event.reason === "provider_key_rejected" &&
        priorFailure.reason !== "provider_key_rejected") {
        state.providerQueue[priorFailureIndex] = event;
      }
      return;
    }
  }
  if (state.providerQueue.length >= MAX_PENDING_PROVIDER_EVENTS) {
    void failStream(state, "provider_unavailable");
    return;
  }
  state.providerQueue.push(event);
  void drainProviderEvents(state);
}

async function drainProviderEvents(state: StreamState): Promise<void> {
  if (state.processingProviderEvents) {
    await new Promise<void>((resolve) => state.providerDrainWaiters.push(resolve));
    return;
  }
  state.processingProviderEvents = true;
  try {
    while (state.providerQueue.length) {
      const event = state.providerQueue.shift()!;
      try {
        await handleProviderEvent(state, event);
      } catch {
        await failStream(state, "provider_unavailable");
      }
    }
  } finally {
    state.processingProviderEvents = false;
    for (const resolve of state.providerDrainWaiters.splice(0)) resolve();
  }
}

async function handleProviderEvent(state: StreamState, event: SpeechStreamProviderEvent): Promise<void> {
  if (state.status === "cancelled" || state.status === "error") return;
  if (event.type === "failure") {
    if (hasWholeText(state)) await finishStream(state, false);
    else await failStream(state, dictationFailure(event.reason));
    return;
  }
  if (event.type === "closed") {
    // The text is out already, after a failure that came before this close.
    if (state.status === "final") return;
    if (event.code === 1000 && state.finalReceived && state.status === "ready") {
      // The close can win the race with the stop request. Keep the
      // transcript, but edit only after stop names the last audio frame.
      state.closedAfterFinal = true;
      return;
    }
    if (event.code === 1000 && state.finalReceived) await finishStream(state, true);
    else if (hasWholeText(state)) await finishStream(state, false);
    else await failStream(state, "provider_unavailable");
    return;
  }

  if (event.type !== "transcript" || state.finalReceived || state.status === "stopping" && !state.connection) return;
  if (Buffer.byteLength(event.transcript, "utf8") > MAX_STREAM_TRANSCRIPT_BYTES) {
    await failStream(state, "provider_unavailable");
    return;
  }
  if (!event.final) {
    appendEvent(state, { type: "Partial", text: event.transcript });
    return;
  }

  state.finalReceived = true;
  state.pendingFinalText = event.transcript.trim();
}

// The provider sent its finished text for everything the person said. A
// connection that breaks after that takes nothing away from the text.
function hasWholeText(state: StreamState): boolean {
  return state.status === "stopping" && Boolean(state.pendingFinalText) &&
    state.nextAudioSequence - 1 === state.stopLastSequence;
}

// `closedNormally` is false when the end broke off: what the provider bills
// then is not known.
async function finishStream(state: StreamState, closedNormally: boolean): Promise<void> {
  clearTimeout(state.finalTimer ?? undefined);
  clearTimeout(state.durationTimer ?? undefined);
  clearTimeout(state.idleTimer ?? undefined);
  clearTimeout(state.stopDrainTimer ?? undefined);
  state.finalTimer = null;
  state.durationTimer = null;
  state.idleTimer = null;
  state.stopDrainTimer = null;
  if (closedNormally) settleReservations(state);
  else markReservationsUnknown(state);
  recordStreamUsage(state, true);
  await emitFinalTranscript(state);
  if (isCancelledOrErrored(state)) return;
  if (!closedNormally) state.connection?.close();
  state.connection = null;
  stopActiveTimers(state);
  scheduleRetention(state);
}

async function emitFinalTranscript(state: StreamState): Promise<void> {
  if (state.pendingFinalText === null || state.status === "cancelled") return;
  const rawText = state.pendingFinalText;
  let settings: DictationEditingResponse | undefined;
  if (rawText && sessionStillActive(state)) {
    try {
      settings = readDictationEditing(state.learnerId, state.db);
    } catch {
      console.info("[gloss] dictation editing fallback code=settings_unavailable");
    }
  }
  let cleanedText: string | null = null;
  if (rawText && settings && sessionStillActive(state)) {
    const custom = getRegistry().cleanFinal;
    const abort = new AbortController();
    state.cleanupAbort = abort;
    const deps = {
      config: state.config, db: state.db, now: new Date(), client: state.client, signal: abort.signal,
      textEpoch: state.textEpoch, settings,
    };
    try {
      cleanedText = custom
        ? await custom(state.learnerId, rawText, deps)
        : await cleanDictationFinal(state.learnerId, rawText,
          () => providerAccessForLearner({ id: state.learnerId }, { db: state.db }), deps);
    } catch {
      cleanedText = null;
    } finally {
      state.cleanupAbort = null;
    }
  }
  if (isCancelledOrErrored(state)) return;
  if (!sessionStillActive(state)) {
    state.status = "cancelled";
    state.events = [];
    state.finalEventId = null;
    markReservationsUnknown(state);
    state.connection?.close();
    stopActiveTimers(state);
    notifyWaiters(state);
    scheduleRetention(state);
    return;
  }
  if (state.status !== "stopping") return;
  if (cleanedText !== null && Buffer.byteLength(cleanedText, "utf8") > MAX_STREAM_TRANSCRIPT_BYTES) {
    cleanedText = null;
  }
  if (settings) {
    try {
      saveDictationHistory({
        learnerId: state.learnerId,
        recordingId: `live:${state.recordingId}`,
        rawText,
        finalText: cleanedText ?? rawText,
        level: settings.level,
        textEpoch: state.textEpoch,
      }, { db: state.db, config: state.config });
    } catch {
      console.error("[gloss] dictation history write failed");
    }
  }
  state.status = "final";
  const finalEvent: SpeechStreamEvent = {
    id: nextEventId(state),
    type: "Final",
    text: cleanedText ?? rawText,
    rawText,
    cleaned: cleanedText !== null,
    ...(rawText && settings?.enabled && cleanedText === null ? { unedited: true } : {}),
    durationSeconds: Math.min(state.maxDurationSeconds, state.audioBytes / bytesPerSecond(state.audioEncoding)),
    countedWords: [],
  };
  state.events = state.events.filter((item) => item.type !== "Partial");
  appendExistingEvent(state, finalEvent);
  state.evidenceText = rawText;
  state.finalEventId = finalEvent.id;
  scheduleRetention(state);
}

function isCancelledOrErrored(state: StreamState): boolean {
  return state.status === "cancelled" || state.status === "error";
}

async function failStream(
  state: StreamState,
  code: SpeechStreamErrorCode,
  suppressEvents = false,
): Promise<void> {
  if (state.status === "cancelled" || state.status === "error") return;
  if (state.status === "final") {
    markReservationsUnknown(state);
    state.connection?.close();
    stopActiveTimers(state);
    return;
  }
  state.status = "error";
  state.failureCode = code;
  state.evidenceText = null;
  stopActiveTimers(state);
  state.connection?.close();
  closeUnfinishedReservations(state);
  recordStreamUsage(state, false);
  if (suppressEvents) state.events = [];
  else appendEvent(state, { type: "Error", code, message: ERROR_MESSAGES[code] });
  resolveStop(state);
  notifyWaiters(state);
  scheduleRetention(state);
}

function maybeEndStreamAfterDrain(state: StreamState): void {
  if (state.status !== "stopping" || state.inFlightAudio || state.stopLastSequence === null) return;
  if (state.nextAudioSequence - 1 !== state.stopLastSequence) return;
  if (!state.connection) {
    void failStream(state, "provider_unavailable");
    resolveStop(state);
    return;
  }
  clearTimeout(state.stopDrainTimer ?? undefined);
  state.stopDrainTimer = null;
  void state.connection.endStream().then(() => {
    if (state.status === "stopping" && !state.finalTimer) {
      state.finalTimer = setTimeout(() => {
        // Through the queue, so it never runs beside an event being handled.
        if (state.status === "stopping") queueProviderEvent(state, { type: "failure" });
      }, FINAL_TIMEOUT_MS);
      state.finalTimer.unref?.();
    }
    resolveStop(state);
  }).catch(() => {
    void failStream(state, "provider_unavailable");
    resolveStop(state);
  });
}

async function waitForDrain(state: StreamState): Promise<void> {
  if (state.stopLastSequence === null ||
    (state.nextAudioSequence - 1 === state.stopLastSequence && !state.inFlightAudio && state.finalTimer)) return;
  await new Promise<void>((resolve) => {
    const previous = state.stopResolver;
    state.stopResolver = () => {
      previous?.();
      resolve();
    };
  });
}

function resolveStop(state: StreamState): void {
  const resolve = state.stopResolver;
  state.stopResolver = null;
  resolve?.();
}

function appendEvent(
  state: StreamState,
  event: Omit<Extract<SpeechStreamEvent, { type: "Ready" }>, "id"> |
    Omit<Extract<SpeechStreamEvent, { type: "Partial" }>, "id"> |
    Omit<Extract<SpeechStreamEvent, { type: "Error" }>, "id">,
): void {
  if (state.status === "cancelled") return;
  if (event.type === "Partial") state.events = state.events.filter((item) => item.type !== "Partial");
  appendExistingEvent(state, { ...event, id: nextEventId(state) } as SpeechStreamEvent);
}

function appendExistingEvent(state: StreamState, event: SpeechStreamEvent): void {
  if (state.status === "cancelled") return;
  const next = [...state.events, event];
  const bytes = next.reduce((total, item) => total + Buffer.byteLength(JSON.stringify(item), "utf8"), 0);
  if (bytes > MAX_EVENT_BUFFER_BYTES) {
    void failStream(state, "provider_unavailable");
    return;
  }
  state.events = next;
  notifyWaiters(state);
}

function nextEventId(state: StreamState): number {
  state.nextEventId += 1;
  return state.nextEventId;
}

function eventsAfter(state: StreamState, after: number): SpeechStreamEvent[] {
  return state.status === "cancelled" ? [] : state.events.filter((event) => event.id > after);
}

function acknowledgeEvents(state: StreamState, after: number): void {
  state.events = state.events.filter((event) => event.id > after);
  if (state.finalEventId !== null && after >= state.finalEventId) {
    state.finalAcknowledged = true;
    state.finalEventId = null;
    scheduleRetention(state);
  }
  if (state.status === "error" && state.events.length === 0) scheduleRetention(state);
}

function notifyWaiters(state: StreamState): void {
  for (const wake of [...state.waiters]) wake();
}

function requireOwnedState(sessionId: string, learner: Learner, fingerprint: string): StreamState {
  const state = getRegistry().byId.get(sessionId);
  if (!state || state.learnerId !== learner.id || state.sessionFingerprint !== fingerprint) throw new NotFoundError();
  return state;
}

function scheduleActiveTimers(state: StreamState): void {
  state.durationTimer = setTimeout(
    () => void failStream(state, "duration_limit"),
    state.maxDurationSeconds * 1000 + MAX_WALL_GRACE_MS,
  );
  state.durationTimer.unref?.();
  resetIdleTimer(state);
}

function resetIdleTimer(state: StreamState): void {
  clearTimeout(state.idleTimer ?? undefined);
  if (!isActive(state.status)) return;
  state.idleTimer = setTimeout(() => void failStream(state, "provider_unavailable"), IDLE_TIMEOUT_MS);
  state.idleTimer.unref?.();
}

function startAuthMonitor(state: StreamState): void {
  state.authTimer = setInterval(() => {
    if (!sessionStillActive(state)) void failStream(state, "session_expired", true);
  }, AUTH_CHECK_INTERVAL_MS);
  state.authTimer.unref?.();
}

function sessionStillActive(state: StreamState): boolean {
  try {
    return Boolean(state.db.prepare(
      "SELECT 1 FROM sessions s JOIN learners l ON l.id = s.learner_id WHERE s.token_hash = ? AND s.expires_at > ? AND l.deleted_at IS NULL",
    ).get(state.sessionFingerprint, new Date().toISOString()));
  } catch {
    return false;
  }
}

function stopActiveTimers(state: StreamState): void {
  state.cleanupAbort?.abort();
  clearTimeout(state.durationTimer ?? undefined);
  clearTimeout(state.idleTimer ?? undefined);
  clearTimeout(state.finalTimer ?? undefined);
  clearTimeout(state.stopDrainTimer ?? undefined);
  if (state.authTimer) clearInterval(state.authTimer);
  state.durationTimer = null;
  state.idleTimer = null;
  state.finalTimer = null;
  state.stopDrainTimer = null;
  state.authTimer = null;
}

function stopTimers(state: StreamState): void {
  stopActiveTimers(state);
  clearTimeout(state.retentionTimer ?? undefined);
  state.retentionTimer = null;
}

function scheduleRetention(state: StreamState): void {
  if (state.retentionTimer) clearTimeout(state.retentionTimer);
  state.retentionTimer = setTimeout(() => removeState(getRegistry(), state), TERMINAL_RETENTION_MS);
  state.retentionTimer.unref?.();
}

function reserveRegistrySlot(registry: StreamRegistry): boolean {
  while (registry.byId.size >= MAX_STREAM_SESSIONS) {
    const evictable = [...registry.byId.values()].find((state) =>
      state.status === "error" || state.status === "cancelled" ||
      (state.status === "final" && state.finalAcknowledged),
    );
    if (!evictable) return false;
    removeState(registry, evictable);
  }
  return true;
}

// While dictating, a person can act on a refused key. An empty balance or a
// limit at the provider reads as the provider being away; the key test in
// settings names them.
function dictationFailure(reason: SpeechFailureReason | undefined): SpeechStreamErrorCode {
  return reason === "provider_key_rejected" || reason === "model_access" ? "provider_key_rejected" : "provider_unavailable";
}

function markReservationsUnknown(state: StreamState): void {
  for (const reservation of state.reservations) {
    try {
      markUnknown(reservation.id, { db: state.db, now: new Date(), config: state.config });
    } catch {
      // A ledger failure cannot make an uncertain provider charge disappear.
    }
  }
}

// A session without a final text. It cost nothing when the provider refused the
// key at the start or got no speech, except where the open connection itself is billed.
// Anything else may have been billed.
function unbilledReason(state: StreamState): "not_sent" | "refused" | null {
  if (state.failureCode === "provider_key_rejected" && !state.transcribed) return "refused";
  if (state.audioSent) return null;
  return state.connection && billsConnectionTime(state.provider, state.model) ? null : "not_sent";
}

function closeUnfinishedReservations(state: StreamState): void {
  const reason = unbilledReason(state);
  if (!reason) return markReservationsUnknown(state);
  for (const reservation of state.reservations) {
    try {
      settleUnbilled(reservation.id, reason, { db: state.db, now: new Date() });
    } catch {
      // The reservation keeps holding its maximum.
    }
  }
}

function recordStreamUsage(state: StreamState, answered: boolean): void {
  if (state.usageRecorded) return;
  state.usageRecorded = true;
  try {
    recordSpeechStreamUsage({
      learnerId: state.learnerId,
      provider: state.provider,
      model: state.model,
      audioSeconds: state.audioBytes / bytesPerSecond(state.audioEncoding),
      connectedSeconds: Math.max(0, (getRegistry().monotonicNow() - state.startedMono) / 1000),
      answered,
      unbilled: !answered && unbilledReason(state) !== null,
    }, { db: state.db, now: new Date() });
  } catch (error) {
    // Counting never costs the person their text.
    console.warn(`[gloss] live dictation was not counted: ${error instanceof Error ? error.name : "unknown"}`);
  }
}

function settleReservations(state: StreamState): void {
  for (const reservation of state.reservations) {
    try {
      settle(reservation.id, reservation.maxCostMicros, {
        db: state.db,
        now: new Date(),
        config: state.config,
      });
    } catch {
      markUnknown(reservation.id, { db: state.db, now: new Date(), config: state.config });
    }
  }
}

function startResponse(state: StreamState): SpeechStreamStartResponse {
  return {
    sessionId: state.sessionId,
    recordingId: state.recordingId,
    audioEncoding: state.audioEncoding,
    maxDurationSeconds: state.maxDurationSeconds,
  };
}

function isActive(status: StreamStatus): boolean {
  return status === "starting" || status === "ready" || status === "stopping";
}

function bytesPerSecond(encoding: SpeechStreamAudioEncoding): number {
  return encoding === "PCM_16KHZ" ? 32_000 : 48_000;
}

function streamRequestId(sessionId: string, block: number): string {
  return `speech-stream:${sessionId}:block:${block}`;
}

function quotaProfileFor(state: StreamState): Learner["quotaProfile"] {
  const row = state.db.prepare("SELECT quota_profile FROM learners WHERE id = ?").get(state.learnerId);
  const profile = row?.quota_profile;
  return profile === "guest" || profile === "pilot" || profile === "judge" || profile === "owner"
    ? profile
    : "guest";
}

function removeState(registry: StreamRegistry, state: StreamState): void {
  stopTimers(state);
  state.evidenceText = null;
  registry.byId.delete(state.sessionId);
  registry.byRecording.delete(`${state.learnerId}:${state.recordingId}`);
  notifyWaiters(state);
}

function getRegistry(): StreamRegistry {
  const host = globalThis as unknown as GlobalRegistryHost;
  let registry = host[REGISTRY_KEY] as StreamRegistry | undefined;
  if (!registry) {
    registry = {
      byId: new Map(),
      byRecording: new Map(),
      monotonicNow: () => performance.now(),
    };
    host[REGISTRY_KEY] = registry;
  }
  return registry;
}

function waitForEvent(state: StreamState, waitMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", finish);
      state.waiters.delete(finish);
      resolve();
    };
    const timer = setTimeout(finish, waitMs);
    timer.unref?.();
    state.waiters.add(finish);
    if (signal) {
      signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted) finish();
    }
  });
}

