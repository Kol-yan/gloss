import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { PRODUCT_SITE } from "@/lib/public-url";
import { isPresetModel } from "@/shared/ai-settings";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  HeldBackError,
  AiDisabledError,
  RateLimitedError,
} from "../errors";
import {
  ModelHttpError, ModelNoPrivateServiceError, ModelProviderPausedError, ModelQuotaError, ModelTimeoutError, ModelUnavailableError,
} from "../models/errors";
import { getProviderDescriptor, REASONING_EFFORTS, speechAddress } from "../models/catalog";
import { DICTATION_CLEANUP_MAX_COST_MICROS, DICTATION_CLEANUP_ROLE } from "../models/roles";
import { namesDataPolicy, outboundSchema, schemaInstruction } from "../models/chat-request";
import { overOpenConnection } from "../models/connection";
import { answeredStatus, documentedAvailabilityAnswer, documentedQuotaAnswer } from "../models/provider-answers";
import type { BudgetDeps, Reservation } from "./index";
import { isAiEnabled, recordProviderReportedCost } from "./index";
import { immediate } from "../db";
import { requireTextEpoch } from "../privacy/text-epoch";
import type { AppConfig } from "../config";
import type { SpeechPurpose } from "../models/meta-asr";
import { mockProviderFetch } from "../models/mock-provider";
import { createPinnedCustomFetcher, validateCustomAddress } from "../models/key-test";
import { listStoredKeys } from "../models/key-store";
import { mustHoldBack } from "../privacy/secret-filter";
import { wantsZeroRetention } from "../models/provider-options";
import { allowedLocalAddress, createLocalFetcher, LOCAL_PROVIDER, localAuthorization, localRoute } from "../models/local-model";
import { LOCAL_PROOFREAD_MAX_CHARS, localProofreadPayload } from "../models/local-proofread-request";
import { BUILTIN_MODELS, BUILTIN_PROVIDER } from "../models/builtin/catalog";
import { ownsBuiltinConnection } from "../models/builtin/server";
import { isEmbeddedLocalLearner } from "../auth/embedded-local-state";
import {
  asrCostMicros,
  asrPrice,
  estimateMaxCostMicros,
  textPrice,
  type AsrPrice,
  type TextPrice,
} from "../models/prices";
import {
  hostedFastRoute,
  providerKey,
} from "../models/access";
import { hasSavedModelPreferences, readModelPreferences } from "../models/settings";
import { InvalidWavError, MAX_AUDIO_SECONDS, MAX_DICTATION_AUDIO_SECONDS, parseWav } from "../practice/wav";
import { normalizeProviderAudioUsage, normalizeProviderUsage, reportedUsageCostMicros, type UsageRecord } from "../usage";
import {
  logModelRequest,
  parseRetryAfterSeconds,
  sanitizeModelRequestRole,
  type ModelRequestStatus,
} from "../usage/request-telemetry";
import { usagePriceForProviderModel } from "../usage/prices";
import { recordModelUsage } from "../usage/counter";
import {
  defaultTaskForRole,
  reportedTask,
  KEY_CHECK_SPEECH_ROLE_NAME,
  KEY_CHECK_TEXT_ROLE_NAME,
  MODEL_CHECK_ROLE_NAME,
  MODEL_CHECK_SPEECH_ROLE_NAME,
} from "../models/roles";

export type ModelProvider = string;
export type ModelOperation = "chat" | "asr";

export interface ProviderCallPolicy {
  provider: ModelProvider;
  operation: ModelOperation;
  model: string;
  apiKey: string;
  baseUrl?: string;
  price: TextPrice | AsrPrice;
  priceKnown?: boolean;
  task?: "dictation" | "writing" | "practice";
  // Decides whether a recording may name a language. A route that can carry one
  // refuses a request whose policy does not say.
  speechPurpose?: SpeechPurpose;
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  localProofread?: boolean;
  // A just-entered custom model list is accepted only by the text-key-check role.
  keyCheckModels?: readonly string[];
}

export interface BudgetedCallDeps extends BudgetDeps {
  db: DatabaseSync;
  now: Date;
  config: AppConfig;
  reservation: Reservation;
  providerCall: ProviderCallPolicy;
  dispatchKind?: "primary" | "fallback";
  textEpoch?: number;
  // Only for the check of a new key: its privacy switch is not saved yet.
  zeroRetention?: boolean;
}

interface BudgetedCallContext {
  reservationId: string;
  configRef: AppConfig;
  deps: BudgetedCallDeps;
  dispatchKind: "primary" | "fallback";
  // The person's OpenRouter switch, read once per call. A preset is outside it.
  zeroRetention: boolean;
  // Length of the audio in this request, read from the audio itself.
  audioSeconds?: number;
  // A request went out, and whether Usage has counted it.
  sent?: boolean;
  usageRecorded?: boolean;
  sonioxFileId?: string;
  sonioxTranscriptionId?: string;
  sonioxStatus?: string;
  sonioxTranscriptFetched?: boolean;
  sonioxFileDeleted?: boolean;
  sonioxTranscriptionDeleted?: boolean;
}

const calls = new AsyncLocalStorage<BudgetedCallContext>();
// One explicit retry, installed only by the verified desktop proofread route:
// the first writing BYOK attempt that claims its reservation may go out once
// despite a remembered provider pause. The pause itself stays in place, so
// later automatic checks keep respecting it.
const writingRetryPermits = new AsyncLocalStorage<{ used: boolean }>();

export function withWritingRetryPermit<T>(callback: () => T): T {
  return writingRetryPermits.run({ used: false }, callback);
}

function consumeWritingRetryPermit(context: BudgetedCallContext): boolean {
  const permit = writingRetryPermits.getStore();
  if (!permit || permit.used) return false;
  if (context.dispatchKind !== "primary") return false;
  if (context.deps.reservation.fundingSource !== "byok") return false;
  if (context.deps.reservation.role !== "proofread") return false;
  if (context.deps.providerCall.operation !== "chat") return false;
  if (context.deps.providerCall.task !== "writing") return false;
  permit.used = true;
  return true;
}

const CHAT_MAX_TOKENS = 4096;
const CHAT_MIN_TOKENS = 2048;
// A refused request does no work and costs nothing. The second repeat is for
// the person's own server, whose refusals gloss has to guess.
const MAX_REPEATS = 2;
// Requests one provider connection carries at once. Text checks go out while
// the person types, so they leave a place for what the person waits for:
// dictation, an answer in practice, a word.
const MAX_CONNECTION_REQUESTS = 3;
const MAX_CONNECTION_CHECKS = 2;
const ALLOWED_EFFORTS: ReadonlySet<unknown> = new Set(REASONING_EFFORTS);
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_PROVIDER_PAUSES = 2048;
const providerPauses = new Map<string, number>();
// Leaves room for the check's rules and a long exercise at the bound price;
// a real check costs a small fraction of this.
export const PRACTICE_QUALITY_MAX_COST_MICROS = 20_000;
export const PRACTICE_TRANSLATION_MAX_COST_MICROS = 10_000;
export const WORD_MEANING_MAX_COST_MICROS = 10_000;
export const KEY_CHECK_TEXT_MAX_COST_MICROS = 10_000;
export const KEY_CHECK_SPEECH_MAX_COST_MICROS = 10_000;
export const MODEL_CHECK_MAX_COST_MICROS = 10_000;

const ROLE_CONTRACTS: Record<string, { kind: string; operation: ModelOperation; maxTokens?: number; maxCostMicros?: number }> = {
  proofread: { kind: "proofread", operation: "chat", maxTokens: 4096 },
  learning: { kind: "detect", operation: "chat", maxTokens: 2048 },
  practice_pool: { kind: "practice", operation: "chat", maxTokens: 4096 },
  practice_quality: { kind: "practice", operation: "chat", maxTokens: 2048 },
  practice_translation: { kind: "practice", operation: "chat", maxTokens: 2048, maxCostMicros: PRACTICE_TRANSLATION_MAX_COST_MICROS },
  word_meaning: { kind: "practice", operation: "chat", maxTokens: 2048, maxCostMicros: WORD_MEANING_MAX_COST_MICROS },
  practice_output: { kind: "evaluate", operation: "chat", maxTokens: 4096 },
  dictation_cleanup: { kind: "proofread", operation: "chat", maxTokens: DICTATION_CLEANUP_ROLE.maxTokens,
    maxCostMicros: DICTATION_CLEANUP_MAX_COST_MICROS },
  [KEY_CHECK_TEXT_ROLE_NAME]: {
    kind: "detect", operation: "chat", maxTokens: 2048, maxCostMicros: KEY_CHECK_TEXT_MAX_COST_MICROS,
  },
  // One-shot compatibility probe for a model gloss has not checked. Its own
  // contract carries the full 2048-token output budget a reasoning model
  // needs; it never reuses the key-check role and its one-token sentinel.
  [MODEL_CHECK_ROLE_NAME]: {
    kind: "detect", operation: "chat", maxTokens: 2048, maxCostMicros: MODEL_CHECK_MAX_COST_MICROS,
  },
  [MODEL_CHECK_SPEECH_ROLE_NAME]: { kind: "asrSeconds", operation: "asr", maxCostMicros: MODEL_CHECK_MAX_COST_MICROS },
  [KEY_CHECK_SPEECH_ROLE_NAME]: {
    kind: "asrSeconds", operation: "asr", maxCostMicros: KEY_CHECK_SPEECH_MAX_COST_MICROS,
  },
  practice_speech: { kind: "asrSeconds", operation: "asr" },
  dictation_asr: { kind: "asrSeconds", operation: "asr" },
};

class ProviderRequestBlockedError extends Error {
  constructor() {
    super("Provider request is not authorized by an active budget reservation");
    this.name = "ProviderRequestBlockedError";
  }
}

// The async scope is installed only by the budget-owned model dispatcher. A
// test mock still passes through every authorization and ledger check below.
export function withBudgetedCall<T>(
  reservationId: string,
  deps: BudgetedCallDeps,
  callback: () => T,
): T {
  if (!reservationId || reservationId !== deps.reservation.id) throw new ProviderRequestBlockedError();
  if (!deps.db || !deps.now || !deps.config || !deps.providerCall) throw new ProviderRequestBlockedError();
  const policy = Object.freeze({ ...deps.providerCall, price: Object.freeze({ ...deps.providerCall.price }) });
  const reservation = Object.freeze({ ...deps.reservation });
  const config = freezeConfig(structuredClone(deps.config));
  const callDeps = { ...deps, reservation, now: new Date(deps.now.getTime()), config, providerCall: policy };
  return calls.run({ reservationId, configRef: deps.config, deps: callDeps,
    dispatchKind: deps.dispatchKind ?? "primary",
    zeroRetention: policy.provider === "openrouter" && !isPresetModel(policy.model) &&
      (deps.zeroRetention ?? wantsZeroRetention(reservation.learnerId, policy.provider, deps.db)),
  }, callback);
}

// What an OpenRouter request adds when the person asked for zero data
// retention. The transport refuses a request that lacks these fields while the
// switch is on, and one that carries them while it is off.
const ZERO_RETENTION_FIELDS = Object.freeze({ zdr: true, data_collection: "deny" });

export function zeroRetentionFields(): { zdr: true; data_collection: "deny" } | undefined {
  return calls.getStore()?.zeroRetention ? { zdr: true, data_collection: "deny" } : undefined;
}

export async function sendProviderRequest(
  url: string,
  init: RequestInit,
  options: {
    timeoutMs: number; signal?: AbortSignal; config: AppConfig; recordUsage?: boolean;
    // Asked after each refusal by the provider: the same request without the
    // settings it does not take, or null to accept the refusal.
    repeatWith?: (status: number, errorText: string) => { body: string; without: readonly string[] } | null;
  },
): Promise<{ bodyText: string; latencyMs: number }> {
  const context = calls.getStore();
  if (!context) throw new ProviderRequestBlockedError();
  if (options.config !== context.configRef) throw new ProviderRequestBlockedError();

  const request = snapshotRequest(init);
  const outbound = await inspectRequest(url, request, context);
  if (context.deps.reservation.role === "dictation_cleanup" && options.signal?.aborted) {
    throw new ModelTimeoutError("aborted", 0);
  }
  // Soniox maintenance steps (poll, transcript fetch, deletes) run with
  // recordUsage: false: they are not billable operations and leave no model
  // request line either.
  const silent = options.recordUsage === false;
  const emit = (status: ModelRequestStatus, usage: UsageRecord | null, retryAfterSeconds: number | null) => {
    if (!silent) emitTransportAttempt(context, status, usage, retryAfterSeconds);
  };
  const pausedUntil = context.deps.reservation.fundingSource === "byok" && !context.deps.config.modelMock
    ? providerPauseDeadline(context.deps.providerCall) : undefined;
  if (pausedUntil !== undefined && context.dispatchKind === "fallback") {
    emit("local_limit", null, retryDelaySeconds(pausedUntil));
    throw new ModelProviderPausedError(context.deps.providerCall.provider, pausedUntil);
  }
  try {
    claimReservation(context, outbound);
  } catch (error) {
    // A local concurrency cap or a budget state change since the
    // reservation: no provider attempt was sent.
    emit("local_limit", null, null);
    throw error;
  }
  // The claim above succeeded, so an explicit retry permit may be spent on
  // this attempt. Without one the remembered pause still refuses the send.
  if (pausedUntil !== undefined && !consumeWritingRetryPermit(context)) {
    markFallbackEligible(context, context.deps.providerCall.provider, new Date().toISOString());
    emit("local_limit", null, retryDelaySeconds(pausedUntil));
    throw new ModelProviderPausedError(context.deps.providerCall.provider, pausedUntil);
  }

  context.sent = true;
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const send = context.deps.config.modelMock ? mockProviderFetch
    : context.deps.providerCall.provider === "custom" ? createPinnedCustomFetcher()
      : context.deps.providerCall.provider === LOCAL_PROVIDER ? createLocalFetcher()
        : (address: string, init: RequestInit) => fetch(address, overOpenConnection(init));

  const dispatch = async (outgoing: RequestInit) => {
    try {
      return await send(url, { ...outgoing, redirect: "error", signal });
    } catch {
      markFallbackEligibleForRetry(context);
      if (options.recordUsage !== false) recordTransportUsage(context, "", { answered: false });
      emit("error", null, null);
      const reason = timeout.aborted ? "timeout" : options.signal?.aborted ? "aborted" : "network";
      throw new ModelTimeoutError(reason, elapsed());
    }
  };
  const readRefusal = async (refusal: Response) => {
    try {
      return await readLimitedText(refusal.body);
    } catch (error) {
      if (!silent) recordTransportUsage(context, "", { answered: false });
      emit(refusal.status === 429 ? "provider_limit" : "error", null, parseRetryAfterSeconds(refusal.headers.get("retry-after")));
      throw error;
    }
  };

  let response = await dispatch(request);
  let errorText = response.ok ? "" : await readRefusal(response);
  for (let repeats = 0; repeats < MAX_REPEATS && !response.ok && !options.signal?.aborted; repeats += 1) {
    const repeat = options.repeatWith?.(response.status, errorText) ?? null;
    if (!repeat) break;
    // A refused request did no work, so this is still the one paid request of
    // the reservation: the same checks, the same deadline, no second claim.
    const repeated = { ...request, body: repeat.body };
    try {
      const inspected = await inspectRequest(url, repeated, context);
      if (context.deps.reservation.role === "dictation_cleanup" && options.signal?.aborted) {
        throw new ModelHttpError(response.status, elapsed());
      }
      claimReservation(context, inspected, true);
    } catch (error) {
      if (!silent) recordTransportUsage(context, "", { answered: false });
      emit("error", null, null);
      throw error;
    }
    console.info(`[gloss] model request repeated provider=${context.deps.providerCall.provider} ` +
      `status=${response.status} without=${repeat.without.join(",")}`);
    response = await dispatch(repeated);
    errorText = response.ok ? "" : await readRefusal(response);
  }

  const status = answeredStatus(context.deps.providerCall.provider, response.status, errorText);
  let bodyText = "";
  const retryAfter = response.headers.get("retry-after");
  if (response.ok) {
    try {
      bodyText = await response.text();
    }
    catch {
      markFallbackEligibleForRetry(context);
      if (options.recordUsage !== false) recordTransportUsage(context, "", { answered: false });
      emit("error", null, null);
      const reason = timeout.aborted ? "timeout" : options.signal?.aborted ? "aborted" : "network";
      throw new ModelTimeoutError(reason, elapsed());
    }
    if (outbound.sonioxStep) updateSonioxContext(context, outbound.sonioxStep, bodyText);
    let usage: UsageRecord | null = null;
    if (options.recordUsage !== false) {
      recordTransportCost(context, bodyText);
      usage = recordTransportUsage(context, bodyText, { answered: true });
    }
    emit("ok", usage, null);
  } else if (!silent) recordTransportUsage(context, "", { answered: false });

  const latencyMs = elapsed();
  if (status < 200 || status >= 300) {
    let retryAtMs: number | undefined;
    if (status === 429 && retryAfter && context.deps.reservation.fundingSource === "byok" &&
      !context.deps.config.modelMock) {
      retryAtMs = rememberProviderPause(context.deps.providerCall, retryAfter);
    }
    // A local server answers 400 or 404 when the model is not there: nothing
    // was generated, and the fallback may answer.
    const localRefusal = context.deps.providerCall.provider === LOCAL_PROVIDER && status !== 401 && status !== 403;
    if (localRefusal || status === 429 || status >= 500 && status < 600) markFallbackEligibleForRetry(context);
    const quota = documentedQuotaAnswer(
      context.deps.providerCall.provider, status, errorText, response.headers, context.deps.providerCall.operation,
    );
    emit(quota !== null || status === 429 ? "provider_limit" : "error", null, parseRetryAfterSeconds(retryAfter));
    if (quota) {
      if (context.dispatchKind === "primary" && context.deps.reservation.fundingSource === "byok") {
        markFallbackEligible(context, context.deps.providerCall.provider, new Date().toISOString());
      }
      throw new ModelQuotaError(context.deps.providerCall.provider, quota, status, latencyMs, retryAtMs);
    }
    if (retryAtMs !== undefined) {
      throw new ModelProviderPausedError(context.deps.providerCall.provider, retryAtMs, status);
    }
    const unavailable = documentedAvailabilityAnswer(context.deps.providerCall.provider, status, errorText);
    if (unavailable) {
      if (context.dispatchKind === "primary" && context.deps.reservation.fundingSource === "byok") {
        markFallbackEligible(context, context.deps.providerCall.provider, new Date().toISOString());
      }
      throw new ModelUnavailableError(context.deps.providerCall.provider, unavailable, status, latencyMs);
    }
    if (status === 404 && context.zeroRetention) {
      throw new ModelNoPrivateServiceError(context.deps.providerCall.provider, latencyMs, namesDataPolicy(errorText));
    }
    throw new ModelHttpError(status, latencyMs, context.deps.providerCall.provider);
  }
  return { bodyText, latencyMs };
}

// Drops one remembered pause: the exact provider, key and model scope a
// choice just selected. Every other pause keeps its deadline.
export function clearProviderPause(provider: string, apiKey: string, model: string): void {
  providerPauses.delete(providerPauseIdentity({ provider, apiKey, model }));
}

function providerPauseIdentity(policy: Pick<ProviderCallPolicy, "provider" | "apiKey" | "model">): string {
  // Groq rate limits are per model, and OpenRouter documents a Retry-After on
  // HTTP 429 only when every upstream it tried for that model returned a retry
  // hint (https://openrouter.ai/docs/api_reference/limits). Another model on
  // the same key can serve the saved fallback while this model waits.
  const perModel = policy.provider === "groq" || policy.provider === "openrouter";
  const modelScope = perModel ? policy.model : "";
  return createHash("sha256").update(`${policy.provider}\u0000${policy.apiKey}\u0000${modelScope}`).digest("hex");
}

function providerConnectionIdentity(learnerId: string, policy: ProviderCallPolicy): string {
  return createHash("sha256")
    .update(`${learnerId}\u0000${policy.provider}\u0000${policy.apiKey}`)
    .digest("hex");
}

function providerPauseDeadline(policy: ProviderCallPolicy): number | undefined {
  const identity = providerPauseIdentity(policy);
  const until = providerPauses.get(identity);
  if (until === undefined) return undefined;
  if (until <= Date.now()) {
    providerPauses.delete(identity);
    return undefined;
  }
  return until;
}

function markFallbackEligibleForRetry(context: BudgetedCallContext): void {
  if (context.dispatchKind === "primary" && context.deps.reservation.fundingSource === "byok") {
    markFallbackEligible(context, context.deps.providerCall.provider, new Date().toISOString());
  }
}

function rememberProviderPause(policy: ProviderCallPolicy, retryAfter: string): number | undefined {
  const now = Date.now();
  const seconds = /^\d+$/.test(retryAfter) ? Number(retryAfter) : null;
  const requestedUntil = seconds === null ? Date.parse(retryAfter) : now + seconds * 1000;
  if (!Number.isFinite(requestedUntil) || requestedUntil <= now) return undefined;
  const until = Math.min(requestedUntil, now + MAX_RETRY_AFTER_MS);
  const identity = providerPauseIdentity(policy);
  if (!providerPauses.has(identity) && providerPauses.size >= MAX_PROVIDER_PAUSES) {
    const oldest = providerPauses.keys().next().value;
    if (oldest !== undefined) providerPauses.delete(oldest);
  }
  providerPauses.set(identity, until);
  return until;
}

async function readLimitedText(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (length <= 4096) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = 4097 - length;
      const part = value.subarray(0, remaining);
      chunks.push(part);
      length += part.length;
      if (length > 4096) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (length > 4096) return "";
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

export function markCurrentProviderFallbackEligible(error: ModelQuotaError | ModelUnavailableError): void {
  const context = calls.getStore();
  if (!context || context.deps.providerCall.provider !== error.provider ||
    context.deps.providerCall.operation !== "asr" || context.dispatchKind !== "primary" ||
    context.deps.reservation.fundingSource !== "byok") return;
  markFallbackEligible(context, error.provider, new Date().toISOString());
}

function snapshotRequest(init: RequestInit): RequestInit {
  const headers = new Headers(init.headers);
  let body = init.body;
  if (body instanceof FormData) {
    const copy = new FormData();
    for (const [name, value] of body.entries()) copy.append(name, value);
    body = copy;
  }
  return { method: init.method, headers, body, redirect: "error" };
}

function recordTransportCost(context: BudgetedCallContext, bodyText: string): void {
  let envelope: unknown;
  try {
    envelope = JSON.parse(bodyText);
  } catch {
    return;
  }
  if (!isRecord(envelope)) return;
  const format = getProviderDescriptor(context.deps.providerCall.provider)?.usageFormat;
  if (!format || format === "unknown") return;
  const costMicros = reportedUsageCostMicros(format, envelope);
  if (costMicros === null || costMicros <= 0) return;
  if (!Number.isSafeInteger(costMicros) || costMicros <= 0) return;
  recordProviderReportedCost(context.reservationId, costMicros, {
    db: context.deps.db,
    now: new Date(),
    config: context.deps.config,
  });
}

// Soniox takes several requests for one transcription and only the last one is
// counted. A transcription that fails earlier still counts as one request.
export function recordFailedTranscription(): void {
  const context = calls.getStore();
  if (!context?.sent || context.usageRecorded || context.deps.providerCall.operation !== "asr") return;
  recordTransportUsage(context, "", { answered: false });
}

function recordTransportUsage(
  context: BudgetedCallContext,
  bodyText: string,
  options: { answered: boolean },
): UsageRecord | null {
  let envelope: unknown;
  try { envelope = JSON.parse(bodyText); } catch { /* Count an unmetered successful response as unknown. */ }
  const policy = context.deps.providerCall;
  const format = policy.provider === LOCAL_PROVIDER || policy.provider === BUILTIN_PROVIDER
    ? "openai" : getProviderDescriptor(policy.provider)?.usageFormat;
  const price = usagePriceForProviderModel(policy.provider, policy.model);
  let usage: UsageRecord | null = null;
  if (options.answered && policy.operation === "asr") {
    const answer = isRecord(envelope) ? envelope : {};
    usage = normalizeProviderAudioUsage(format, answer, price);
    // Many providers do not repeat the duration. The sent audio is the same audio.
    if ((usage === null || usage.audioSeconds === null) && context.audioSeconds !== undefined) {
      usage = normalizeProviderAudioUsage(format,
        { ...answer, audioDurationMs: undefined, audioSeconds: context.audioSeconds }, price);
    }
  } else if (envelope !== undefined && format && format !== "unknown") {
    usage = normalizeProviderUsage(format, envelope, price);
  }
  const role = sanitizeModelRequestRole(context.deps.reservation.role);
  context.usageRecorded = true;
  recordModelUsage({
    learnerId: context.deps.reservation.learnerId,
    provider: policy.provider,
    task: policy.task ?? reportedTask(defaultTaskForRole(context.deps.reservation.role ?? "")),
    model: policy.model,
    usage,
    now: new Date(),
    db: context.deps.db,
    role,
    answered: options.answered,
    fallback: context.dispatchKind === "fallback",
    // Duration-only transcription answers carry no token usage to measure.
    measured: usage !== null && usage.format !== "audio",
  });
  return usage;
}

// One log line per provider attempt and per local refusal. Only counts and
// bounded labels: never text, keys, request ids or response bodies.
function emitTransportAttempt(
  context: BudgetedCallContext,
  status: ModelRequestStatus,
  usage: UsageRecord | null,
  retryAfterSeconds: number | null,
): void {
  const policy = context.deps.providerCall;
  logModelRequest({
    role: sanitizeModelRequestRole(context.deps.reservation.role),
    client: context.deps.telemetry?.client ?? "unknown",
    sentences: context.deps.telemetry?.sentences ?? 0,
    provider: policy.provider,
    model: policy.model,
    fallback: context.dispatchKind === "fallback" ? 1 : 0,
    inputTokens: usage?.inputTokens ?? 0,
    cachedTokens: usage?.cacheReadTokens ?? 0,
    outputTokens: usage?.totalOutputTokens ?? 0,
    status,
    retryAfterSeconds,
  });
}

function retryDelaySeconds(retryAtMs: number): number | null {
  const seconds = Math.ceil((retryAtMs - Date.now()) / 1000);
  return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : null;
}

interface InspectedRequest {
  maxCostMicros: number;
  units: number;
  sonioxStep?: SonioxStep;
}

// A job that is not finished yet; the guide names the two middle ones too:
// https://docs.soniox.com/api-reference/errors
export const SONIOX_PENDING: ReadonlySet<string> = new Set(["queued", "downloading", "processing", "transcribing"]);

type SonioxStep = "upload" | "create" | "poll" | "transcript" | "delete-transcription" | "delete-file";

async function inspectRequest(
  urlValue: string,
  init: RequestInit,
  context: BudgetedCallContext,
): Promise<InspectedRequest> {
  const { providerCall: policy, config } = context.deps;
  if (init.redirect !== "error") throw new ProviderRequestBlockedError();
  if (policy.operation === "asr" && policy.provider === "soniox") return inspectSonioxRequest(urlValue, init, context);
  if (init.method !== "POST") throw new ProviderRequestBlockedError();
  const url = new URL(urlValue);
  const expectedUrl = expectedProviderUrl(policy, config, context.deps.reservation.fundingSource);
  if (url.href !== expectedUrl || url.username || url.password || url.search || url.hash) {
    throw new ProviderRequestBlockedError();
  }
  const headers = new Headers(init.headers);
  const elevenLabsAsr = policy.provider === "elevenlabs" && policy.operation === "asr";
  const geminiAsr = policy.provider === "gemini-compatible" && policy.operation === "asr";
  if (elevenLabsAsr || geminiAsr) {
    if (headers.get(geminiAsr ? "x-goog-api-key" : "xi-api-key") !== policy.apiKey) throw new ProviderRequestBlockedError();
  } else if (headers.get("authorization") !==
    (policy.provider === LOCAL_PROVIDER ? localAuthorization(policy.apiKey).Authorization ?? null : `Bearer ${policy.apiKey}`)) {
    throw new ProviderRequestBlockedError();
  }
  const openRouterCompatible = getProviderDescriptor(policy.provider)?.protocol === "openrouter-compatible";
  const groqAsr = policy.provider === "groq" && policy.operation === "asr";
  const plainFormAsr = (policy.provider === "mistral" || policy.provider === "openai") && policy.operation === "asr";
  const vercelAsr = policy.provider === "vercel" && policy.operation === "asr";
  const allowedHeaders = new Set(elevenLabsAsr ? ["xi-api-key", "accept"] : geminiAsr ? ["x-goog-api-key", "content-type"] : groqAsr || plainFormAsr ? ["authorization", "accept"] : vercelAsr
    ? ["authorization", "content-type", "ai-gateway-protocol-version",
      "ai-transcription-model-specification-version", "ai-model-id"] : openRouterCompatible
    ? ["authorization", "accept", "content-type", "http-referer", "x-openrouter-title"]
    : policy.operation === "chat" ? ["authorization", "content-type"] : ["authorization", "accept"]);
  for (const [name, value] of headers) {
    if (!allowedHeaders.has(name)) throw new ProviderRequestBlockedError();
    if (name === "accept" && value !== "application/json") throw new ProviderRequestBlockedError();
    if (name === "content-type" && value !== "application/json") throw new ProviderRequestBlockedError();
    if (name === "http-referer" && value !== PRODUCT_SITE) throw new ProviderRequestBlockedError();
    if (name === "x-openrouter-title" && value !== "gloss") throw new ProviderRequestBlockedError();
  }
  if ((openRouterCompatible || geminiAsr) && policy.operation === "asr" &&
    headers.get("content-type") !== "application/json") throw new ProviderRequestBlockedError();
  if (vercelAsr && (headers.get("content-type") !== "application/json" ||
    headers.get("ai-gateway-protocol-version") !== "0.0.1" ||
    headers.get("ai-transcription-model-specification-version") !== "4" ||
    headers.get("ai-model-id") !== policy.model)) throw new ProviderRequestBlockedError();

  if (policy.operation === "chat") {
    if (typeof init.body !== "string" || headers.get("content-type") !== "application/json") {
      throw new ProviderRequestBlockedError();
    }
    const payload = parseJsonRecord(init.body);
    const role = context.deps.reservation.role ?? "";
    if (policy.localProofread) {
      const user = Array.isArray(payload.messages) ? payload.messages[1] : undefined;
      const text = isRecord(user) ? user.content : undefined;
      if ((policy.provider !== LOCAL_PROVIDER && policy.provider !== BUILTIN_PROVIDER) || role !== "proofread" ||
        context.deps.reservation.fundingSource !== "byok" || context.deps.reservation.maxCostMicros !== 0 ||
        typeof text !== "string" || !text.trim() || text.length > LOCAL_PROOFREAD_MAX_CHARS ||
        JSON.stringify(payload) !== JSON.stringify(localProofreadPayload(policy.model, text))) {
        throw new ProviderRequestBlockedError();
      }
    } else {
      validateChatPayload(payload, policy, role, context.zeroRetention);
    }
    const messages = payload.messages as { role: string; content: string }[];
    // The last look before any text leaves. Every service holds such text back
    // earlier, so this one only catches a path that forgot to. Learner text may
    // sit inside JSON, where a line break is written as an escape.
    if (mustHoldBack(context.deps.reservation.learnerId, messages.flatMap(({ content }) =>
      [content, content.replace(/\\[nrt"\\/]/gu, "  ")]), context.deps.db)) throw new HeldBackError();
    const responseFormat = payload.response_format as Record<string, unknown> | undefined;
    const requestSchema = isRecord(responseFormat?.json_schema) ? responseFormat.json_schema : undefined;
    const schema = policy.jsonSchema?.schema ?? requestSchema?.schema;
    const name = policy.jsonSchema?.name ?? requestSchema?.name;
    if (!policy.localProofread && (typeof name !== "string" || !isRecord(schema))) throw new ProviderRequestBlockedError();
    const inputChars = messages.reduce((n, message) => n + message.content.length, 0) +
      (!responseFormat || responseFormat.type === "json_object" ? 0 : JSON.stringify({ name, schema }).length);
    if (!Number.isSafeInteger(inputChars) || inputChars < 1 || inputChars > config.modelMaxInputChars) {
      throw new ProviderRequestBlockedError();
    }
    const maxTokens = Number(outputLimit(payload));
    const maxCostMicros = estimateMaxCostMicros(policy.model, inputChars, maxTokens, policy.price as TextPrice);
    return { maxCostMicros, units: maxTokens };
  }

  const audio = openRouterCompatible
    ? await inspectOpenRouterAudio(init.body, policy, context.zeroRetention)
    : policy.provider === "meta" && init.body instanceof FormData ? await inspectMetaAudio(init.body, policy)
      : groqAsr && init.body instanceof FormData ? await inspectGroqAudio(init.body, policy)
        : plainFormAsr && init.body instanceof FormData ? await inspectPlainFormAudio(init.body, policy)
          : elevenLabsAsr && init.body instanceof FormData ? await inspectElevenLabsAudio(init.body, policy)
            : vercelAsr ? await inspectVercelAudio(init.body)
              : geminiAsr ? await inspectGeminiAudio(init.body)
              : (() => { throw new ProviderRequestBlockedError(); })();
  context.audioSeconds = audio.seconds;
  const units = Math.ceil(audio.seconds);
  if (audio.seconds <= 0 || units > maxReservedAudioSeconds(context.deps.reservation.role)) {
    throw new ProviderRequestBlockedError();
  }
  const maxCostMicros = policy.priceKnown === false
    ? 0
    : asrCostMicros(policy.model, units, policy.price as AsrPrice);
  return { maxCostMicros, units };
}

async function inspectGroqAudio(body: FormData, policy: ProviderCallPolicy): Promise<AudioForm> {
  const entries = [...body.entries()];
  const values = new Map(entries.map(([key, value]) => [key, value]));
  if (entries.length !== 3 || new Set(entries.map(([key]) => key)).size !== 3 ||
    entries.some(([key]) => !["file", "model", "response_format"].includes(key)) ||
    values.get("model") !== policy.model || values.get("response_format") !== "json") {
    throw new ProviderRequestBlockedError();
  }
  return readAudio(values.get("file"));
}

// OpenAI and Mistral get the two required fields and nothing else.
async function inspectPlainFormAudio(body: FormData, policy: ProviderCallPolicy): Promise<AudioForm> {
  const entries = [...body.entries()];
  const values = new Map(entries.map(([key, value]) => [key, value]));
  if (entries.length !== 2 || new Set(entries.map(([key]) => key)).size !== 2 ||
    entries.some(([key]) => !["file", "model"].includes(key)) ||
    values.get("model") !== policy.model) {
    throw new ProviderRequestBlockedError();
  }
  return readAudio(values.get("file"));
}

async function inspectElevenLabsAudio(body: FormData, policy: ProviderCallPolicy): Promise<AudioForm> {
  const entries = [...body.entries()];
  const values = new Map(entries.map(([key, value]) => [key, value]));
  if (entries.length !== 2 || new Set(entries.map(([key]) => key)).size !== 2 ||
    entries.some(([key]) => !["file", "model_id"].includes(key)) ||
    values.get("model_id") !== policy.model) {
    throw new ProviderRequestBlockedError();
  }
  return readAudio(values.get("file"));
}

// One WAV recording and nothing beside it: no prompt and no other text.
async function inspectGeminiAudio(body: BodyInit | null | undefined): Promise<AudioForm> {
  if (typeof body !== "string") throw new ProviderRequestBlockedError();
  const audio = onlyValue(onlyItem(onlyValue(onlyItem(onlyValue(parseJsonRecord(body), "contents")), "parts")), "inlineData");
  if (!isRecord(audio) || Object.keys(audio).length !== 2 || audio.mimeType !== "audio/wav") throw new ProviderRequestBlockedError();
  return readBase64Audio(audio.data);
}

function onlyValue(value: unknown, key: string): unknown {
  if (!isRecord(value) || Object.keys(value).length !== 1 || !Object.hasOwn(value, key)) throw new ProviderRequestBlockedError();
  return value[key];
}

function onlyItem(value: unknown): unknown {
  if (!Array.isArray(value) || value.length !== 1) throw new ProviderRequestBlockedError();
  return value[0];
}

function readBase64Audio(encoded: unknown): AudioForm {
  if (typeof encoded !== "string" || !encoded) throw new ProviderRequestBlockedError();
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded) throw new ProviderRequestBlockedError();
  return readAudioBytes(new Uint8Array(bytes));
}

async function inspectVercelAudio(body: BodyInit | null | undefined): Promise<AudioForm> {
  if (typeof body !== "string") throw new ProviderRequestBlockedError();
  const payload = parseJsonRecord(body);
  if (Object.keys(payload).length !== 2 || Object.keys(payload).some((key) => key !== "audio" && key !== "mediaType") ||
    payload.mediaType !== "audio/wav") throw new ProviderRequestBlockedError();
  return readBase64Audio(payload.audio);
}

async function inspectSonioxRequest(
  urlValue: string,
  init: RequestInit,
  context: BudgetedCallContext,
): Promise<InspectedRequest> {
  const policy = context.deps.providerCall;
  const url = new URL(urlValue);
  const base = getProviderDescriptor("soniox")?.baseUrl;
  if (!base || url.origin !== "https://api.soniox.com" || !url.pathname.startsWith("/v1/") ||
    url.search || url.hash || url.username || url.password) {
    throw new ProviderRequestBlockedError();
  }
  const headers = new Headers(init.headers);
  if (headers.get("authorization") !== `Bearer ${policy.apiKey}`) throw new ProviderRequestBlockedError();
  for (const [name, value] of headers) {
    if (!["authorization", "accept", "content-type"].includes(name) ||
      (name === "accept" && value !== "application/json") ||
      (name === "content-type" && value !== "application/json")) throw new ProviderRequestBlockedError();
  }
  const path = url.pathname;
  let step: SonioxStep;
  if (init.method === "POST" && path === "/v1/files" && !context.sonioxFileId && !context.sonioxTranscriptionId) {
    step = "upload";
    if (!(init.body instanceof FormData)) throw new ProviderRequestBlockedError();
    const entries = [...init.body.entries()];
    if (entries.length !== 1 || entries[0][0] !== "file") throw new ProviderRequestBlockedError();
    const audio = await readAudio(entries[0][1]);
    context.audioSeconds = audio.seconds;
    return inspectedSoniox(step, audio.seconds, context);
  }
  if (init.method === "POST" && path === "/v1/transcriptions" && context.sonioxFileId && !context.sonioxTranscriptionId) {
    step = "create";
    if (headers.get("content-type") !== "application/json" || typeof init.body !== "string") {
      throw new ProviderRequestBlockedError();
    }
    const payload = parseJsonRecord(init.body);
    if (Object.keys(payload).length !== 2 || Object.keys(payload).some((key) => key !== "model" && key !== "file_id") ||
      payload.model !== policy.model || payload.file_id !== context.sonioxFileId) throw new ProviderRequestBlockedError();
    return inspectedSoniox(step, 0, context);
  }
  const id = context.sonioxTranscriptionId;
  if (id && path === `/v1/transcriptions/${id}` && init.method === "GET" && !init.body &&
    SONIOX_PENDING.has(context.sonioxStatus ?? "")) {
    step = "poll";
    return inspectedSoniox(step, 0, context);
  }
  if (id && path === `/v1/transcriptions/${id}/transcript` && init.method === "GET" && !init.body &&
    context.sonioxStatus === "completed" && !context.sonioxTranscriptFetched) {
    step = "transcript";
    return inspectedSoniox(step, 0, context);
  }
  if (id && path === `/v1/transcriptions/${id}` && init.method === "DELETE" && !init.body &&
    !context.sonioxTranscriptionDeleted) {
    step = "delete-transcription";
    return inspectedSoniox(step, 0, context);
  }
  if (context.sonioxFileId && path === `/v1/files/${context.sonioxFileId}` && init.method === "DELETE" && !init.body &&
    !context.sonioxFileDeleted) {
    step = "delete-file";
    return inspectedSoniox(step, 0, context);
  }
  throw new ProviderRequestBlockedError();
}

function inspectedSoniox(step: SonioxStep, seconds: number, context: BudgetedCallContext): InspectedRequest {
  const units = seconds > 0 ? Math.ceil(seconds) : Math.ceil(context.deps.reservation.units);
  const maxCostMicros = context.deps.providerCall.priceKnown === false
    ? 0
    : asrCostMicros(context.deps.providerCall.model, units, context.deps.providerCall.price as AsrPrice);
  return { maxCostMicros, units, sonioxStep: step };
}

function updateSonioxContext(context: BudgetedCallContext, step: SonioxStep, bodyText: string): void {
  if (step === "upload" || step === "create" || step === "poll") {
    let response: Record<string, unknown>;
    try { response = parseJsonRecord(bodyText); } catch { return; }
    if (step === "upload") {
      if (typeof response.id !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(response.id)) return;
      context.sonioxFileId = response.id;
    } else {
      if (typeof response.status !== "string" ||
        !(SONIOX_PENDING.has(response.status) || ["completed", "failed", "error"].includes(response.status))) return;
      if (step === "create") {
        if (typeof response.id !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(response.id)) return;
        context.sonioxTranscriptionId = response.id;
      } else if (response.id !== context.sonioxTranscriptionId) return;
      context.sonioxStatus = response.status;
    }
  } else if (step === "transcript") context.sonioxTranscriptFetched = true;
  else if (step === "delete-file") context.sonioxFileDeleted = true;
  else if (step === "delete-transcription") context.sonioxTranscriptionDeleted = true;
}

function validateChatPayload(
  payload: Record<string, unknown>, policy: ProviderCallPolicy, role: string, zeroRetention: boolean,
): void {
  const metaKeys = new Set(["model", "messages", "max_tokens", "max_completion_tokens", "reasoning_effort", "temperature", "response_format"]);
  const openRouterKeys = new Set([...metaKeys, "reasoning", "usage", "provider"]);
  const openRouterCompatible = getProviderDescriptor(policy.provider)?.protocol === "openrouter-compatible";
  const allowed = openRouterCompatible ? openRouterKeys : metaKeys;
  if (Object.keys(payload).some((key) => !allowed.has(key))) throw new ProviderRequestBlockedError();
  const limit = outputLimit(payload);
  if (payload.model !== policy.model || !Number.isInteger(limit) ||
    Number(limit) < CHAT_MIN_TOKENS || Number(limit) > CHAT_MAX_TOKENS) {
    throw new ProviderRequestBlockedError();
  }
  if (payload.temperature !== undefined && (typeof payload.temperature !== "number" ||
    !Number.isFinite(payload.temperature) || payload.temperature < 0 || payload.temperature > 2)) {
    throw new ProviderRequestBlockedError();
  }
  if (payload.reasoning_effort !== undefined && !ALLOWED_EFFORTS.has(payload.reasoning_effort)) {
    throw new ProviderRequestBlockedError();
  }
  if (!Array.isArray(payload.messages) || payload.messages.length === 0 || payload.messages.length > 8 ||
    !payload.messages.every((message) => isRecord(message) &&
      Object.keys(message).length === 2 && Object.hasOwn(message, "role") && Object.hasOwn(message, "content") &&
      ["system", "user", "assistant"].includes(String(message.role)) && typeof message.content === "string")) {
    throw new ProviderRequestBlockedError();
  }
  const format = payload.response_format;
  if (isRecord(format) && format.type === "json_object") {
    // Without a strict schema the instructions must carry it.
    const schema = policy.jsonSchema;
    const instruction = schema && schemaInstruction(schema);
    if (Object.keys(format).length !== 1 ||
      typeof schema?.name !== "string" || !isRecord(schema.schema) ||
      !(payload.messages as unknown[]).some((message) => isRecord(message) && message.role === "system" &&
        message.content === instruction)) throw new ProviderRequestBlockedError();
  } else if (!isRecord(format) || format.type !== "json_schema" || !isRecord(format.json_schema) ||
    Object.keys(format).length !== 2 || !Object.hasOwn(format, "type") || !Object.hasOwn(format, "json_schema") ||
    Object.keys(format.json_schema).length !== 3 || !Object.hasOwn(format.json_schema, "name") ||
    !Object.hasOwn(format.json_schema, "strict") || !Object.hasOwn(format.json_schema, "schema") ||
    format.json_schema.strict !== true || typeof format.json_schema.name !== "string" ||
    !isRecord(format.json_schema.schema) || (policy.jsonSchema !== undefined &&
      (format.json_schema.name !== policy.jsonSchema.name ||
        JSON.stringify(format.json_schema.schema) !== JSON.stringify(outboundSchema(policy.provider, policy.jsonSchema.schema))))) {
    throw new ProviderRequestBlockedError();
  }
  if (openRouterCompatible) {
    const provider = payload.provider;
    const isPreset = isPresetModel(policy.model);
    if (isPreset) {
      // A preset owns its whole routing: any provider block would
      // shallow-merge over it, so none may be sent.
      if (provider !== undefined) throw new ProviderRequestBlockedError();
    } else {
      if (!isRecord(provider) || provider.require_parameters !== true) {
        throw new ProviderRequestBlockedError();
      }
      // Routing is the person's own presets: no sort or price cap may be
      // injected, and the two privacy fields only while the person's own
      // switch is on, when they are required. Only the unchecked-model probe
      // pins a single upstream, and only the probe role may carry that flag.
      const probe = role === MODEL_CHECK_ROLE_NAME;
      const allowed = new Set(["require_parameters", ...(probe ? ["allow_fallbacks"] : []),
        ...(zeroRetention ? Object.keys(ZERO_RETENTION_FIELDS) : [])]);
      if (Object.keys(provider).some((key) => !allowed.has(key))) throw new ProviderRequestBlockedError();
      if (zeroRetention && !asksZeroRetention(provider)) throw new ProviderRequestBlockedError();
      if (probe && provider.allow_fallbacks !== false) throw new ProviderRequestBlockedError();
    }
    // Reasoning is absent only when the model refused the setting.
    if (payload.reasoning_effort !== undefined || (payload.reasoning !== undefined && (!isRecord(payload.reasoning) ||
      Object.keys(payload.reasoning).length !== 1 ||
      (payload.reasoning.enabled !== true && !ALLOWED_EFFORTS.has(payload.reasoning.effort))))) {
      throw new ProviderRequestBlockedError();
    }
    if (payload.usage !== undefined && (!isRecord(payload.usage) ||
      Object.keys(payload.usage).length !== 1 || payload.usage.include !== true)) {
      throw new ProviderRequestBlockedError();
    }
  }
}

// Exactly one name for the output limit: a request without it, or with two that
// could differ, never leaves.
function outputLimit(payload: Record<string, unknown>): unknown {
  if (payload.max_tokens !== undefined && payload.max_completion_tokens !== undefined) return undefined;
  return payload.max_completion_tokens ?? payload.max_tokens;
}

function asksZeroRetention(provider: Record<string, unknown>): boolean {
  return Object.entries(ZERO_RETENTION_FIELDS).every(([name, value]) => provider[name] === value);
}

interface AudioForm {
  seconds: number;
}

async function inspectMetaAudio(form: FormData, policy: ProviderCallPolicy): Promise<AudioForm> {
  const fields = [...form.entries()];
  const values = new Map(fields.map(([key, value]) => [key, value]));
  const allowed = ["request", "audio"];
  if (fields.length !== allowed.length || new Set(fields.map(([key]) => key)).size !== allowed.length ||
    fields.some(([key]) => !allowed.includes(key)) || allowed.some((key) => !values.has(key))) {
    throw new ProviderRequestBlockedError();
  }
  const request = values.get("request");
  if (!(request instanceof Blob) || request.type !== "application/json") throw new ProviderRequestBlockedError();
  const settings = parseJsonRecord(await request.text());
  if (settings.mode !== "PUSH_TO_TALK" || settings.model !== policy.model ||
    settings.audioEncoding !== "WAV" ||
    !namesRightLanguage(settings, "languageBias", '["English"]', policy)) throw new ProviderRequestBlockedError();
  return readAudio(values.get("audio"));
}

// Practice is in English and says so; a dictation leaves the field out, because
// the person may speak any language.
function namesRightLanguage(
  payload: Record<string, unknown>, field: string, english: string, policy: ProviderCallPolicy,
): boolean {
  if (policy.speechPurpose === "practice") return JSON.stringify(payload[field]) === english;
  return policy.speechPurpose === "dictation" && !Object.hasOwn(payload, field);
}

async function inspectOpenRouterAudio(
  body: BodyInit | null | undefined, policy: ProviderCallPolicy, zeroRetention: boolean,
): Promise<AudioForm> {
  if (typeof body !== "string") throw new ProviderRequestBlockedError();
  const payload = parseJsonRecord(body);
  if (Object.keys(payload).some((key) => !["model", "language", "input_audio", "provider"].includes(key)) ||
    payload.model !== policy.model || !namesRightLanguage(payload, "language", '"en"', policy) ||
    !isRecord(payload.input_audio) ||
    Object.keys(payload.input_audio).length !== 2 ||
    payload.input_audio.format !== "wav" || typeof payload.input_audio.data !== "string" ||
    !isRecord(payload.provider) || payload.provider.data_collection !== "deny" ||
    Object.keys(payload.provider).length !== (zeroRetention ? 2 : 1) || (zeroRetention && payload.provider.zdr !== true)) {
    throw new ProviderRequestBlockedError();
  }
  return readBase64Audio(payload.input_audio.data);
}

async function readAudio(value: FormDataEntryValue | null | undefined): Promise<AudioForm> {
  if (!(value instanceof Blob) || value.type !== "audio/wav") throw new ProviderRequestBlockedError();
  const bytes = new Uint8Array(await value.arrayBuffer());
  return readAudioBytes(bytes);
}

function readAudioBytes(bytes: Uint8Array): AudioForm {
  try {
    const parsed = parseWav(bytes, true);
    if (Buffer.compare(Buffer.from(bytes), Buffer.from(parsed.canonical)) !== 0) throw new ProviderRequestBlockedError();
    return { seconds: parsed.seconds };
  } catch (error) {
    if (error instanceof InvalidWavError) throw new ProviderRequestBlockedError();
    throw error;
  }
}

function parseJsonRecord(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (isRecord(parsed)) return parsed;
  } catch {
    // A malformed provider request must be refused before the transport runs.
  }
  throw new ProviderRequestBlockedError();
}

function expectedProviderUrl(policy: ProviderCallPolicy, config: AppConfig, fundingSource: string): string {
  if (policy.provider === "meta") {
    const baseUrl = fundingSource === "byok" ? getProviderDescriptor("meta")?.baseUrl : config.meta.baseUrl;
    if (!baseUrl) throw new ProviderRequestBlockedError();
    return `${baseUrl}${policy.operation === "chat" ? "/chat/completions" : "/asr/transcribe"}`;
  }
  if (policy.provider === "custom") {
    const baseUrl = policy.baseUrl ? validateCustomAddress(policy.baseUrl) : null;
    if (policy.operation !== "chat" || !baseUrl || baseUrl !== policy.baseUrl) {
      throw new ProviderRequestBlockedError();
    }
    return `${baseUrl}/chat/completions`;
  }
  if (policy.provider === LOCAL_PROVIDER) {
    const baseUrl = allowedLocalAddress(policy.baseUrl, config);
    if (policy.operation !== "chat" || !baseUrl || baseUrl !== policy.baseUrl) throw new ProviderRequestBlockedError();
    return `${baseUrl}/chat/completions`;
  }
  if (policy.provider === BUILTIN_PROVIDER) {
    const baseUrl = ownedBuiltinBaseUrl(policy.model, policy.baseUrl, policy.apiKey);
    if (policy.operation !== "chat" || !baseUrl) throw new ProviderRequestBlockedError();
    return `${baseUrl}/chat/completions`;
  }
  const baseUrl = getProviderDescriptor(policy.provider)?.baseUrl;
  if (!baseUrl || !getProviderDescriptor(policy.provider)?.enabled) throw new ProviderRequestBlockedError();
  if (policy.operation === "chat") return `${baseUrl}/chat/completions`;
  const address = speechAddress(policy.provider, policy.model);
  if (!address) throw new ProviderRequestBlockedError();
  return address;
}

// `repeat` is a repeat of a refused request: it needs the claim the first
// request made and takes no new one.
function claimReservation(context: BudgetedCallContext, outbound: InspectedRequest, repeat = false): void {
  const { db, config, reservation, providerCall } = context.deps;
  if (db.isTransaction) throw new ProviderRequestBlockedError();
  const sendTime = new Date();
  immediate((tx) => {
    if (context.deps.textEpoch !== undefined) requireTextEpoch(reservation.learnerId, context.deps.textEpoch, tx);
    const row = tx.prepare("SELECT * FROM usage_reservations WHERE id = ?").get(context.reservationId);
    if (!row) throw new ProviderRequestBlockedError();
    validateReservation(row, reservation, providerCall, outbound, config, db);
    const learner = tx.prepare("SELECT funding_source FROM learners WHERE id = ? AND deleted_at IS NULL").get(row.learner_id);
    if (!learner || learner.funding_source !== row.funding_source || row.funding_source !== reservation.fundingSource) {
      throw new ProviderRequestBlockedError();
    }
    if (row.funding_source !== "hosted" && row.funding_source !== "byok") throw new ProviderRequestBlockedError();
    if (row.status !== "reserved") throw new ProviderRequestBlockedError();
    const createdAt = new Date(String(row.created_at));
    if (!Number.isFinite(createdAt.getTime())) throw new ProviderRequestBlockedError();
    if (!isAiEnabled({ db: tx, config })) throw new AiDisabledError();

    const previous = tx.prepare("SELECT * FROM budget_dispatches WHERE reservation_id = ?")
      .get(context.reservationId);
    if (row.funding_source === "byok") {
      const connection = providerConnectionIdentity(String(row.learner_id), providerCall);
      const active = tx.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(r.role = 'proofread'), 0) AS checks FROM budget_dispatches d
        JOIN usage_reservations r ON r.id = d.reservation_id
        WHERE (d.provider_connection = ? OR d.fallback_connection = ?)
          AND r.status = 'reserved' AND r.id <> ?`)
        .get(connection, connection, context.reservationId);
      // The previous row found below is this same reservation's own primary
      // dispatch, already finished before the fallback runs: it must not
      // occupy a slot.
      if (Number(active?.n ?? 0) >= MAX_CONNECTION_REQUESTS ||
        row.role === "proofread" && Number(active?.checks ?? 0) >= MAX_CONNECTION_CHECKS) throw new RateLimitedError();
    }
    if (repeat || outbound.sonioxStep && outbound.sonioxStep !== "upload") {
      if (!previous) throw new ProviderRequestBlockedError();
      const connection = row.funding_source === "byok"
        ? providerConnectionIdentity(String(row.learner_id), providerCall) : providerCall.provider;
      if (context.dispatchKind === "primary") {
        if (previous.provider_connection !== connection || previous.fallback_dispatched_at) {
          throw new ProviderRequestBlockedError();
        }
      } else if (row.funding_source !== "byok" || previous.fallback_connection !== connection ||
        !previous.fallback_dispatched_at) {
        throw new ProviderRequestBlockedError();
      }
    } else if (context.dispatchKind === "primary") {
      if (previous) throw new ProviderRequestBlockedError();
      const connection = row.funding_source === "byok"
        ? providerConnectionIdentity(String(row.learner_id), providerCall) : providerCall.provider;
      tx.prepare("INSERT INTO budget_dispatches (reservation_id, dispatched_at, provider_connection) VALUES (?, ?, ?)")
        .run(context.reservationId, sendTime.toISOString(), connection);
    } else {
      if (row.funding_source !== "byok" || !previous || !previous.fallback_eligible_at || previous.fallback_dispatched_at) {
        throw new ProviderRequestBlockedError();
      }
      const connection = providerConnectionIdentity(String(row.learner_id), providerCall);
      tx.prepare(`UPDATE budget_dispatches SET fallback_dispatched_at = ?, fallback_connection = ?
        WHERE reservation_id = ? AND fallback_eligible_at IS NOT NULL AND fallback_dispatched_at IS NULL`)
        .run(sendTime.toISOString(), connection, context.reservationId);
    }
  }, db);
}

function markFallbackEligible(context: BudgetedCallContext, provider: ModelProvider, at: string): void {
  const { db, reservation } = context.deps;
  const connection = providerConnectionIdentity(reservation.learnerId, {
    ...context.deps.providerCall,
    provider,
  });
  immediate((tx) => {
    tx.prepare(`UPDATE budget_dispatches SET fallback_eligible_at = ? WHERE reservation_id = ?
      AND provider_connection = ? AND fallback_eligible_at IS NULL AND fallback_dispatched_at IS NULL`)
      .run(at, context.reservationId, connection);
  }, db);
}

function maxReservedAudioSeconds(role: string | undefined): number {
  return role === "dictation_asr" ? MAX_DICTATION_AUDIO_SECONDS : MAX_AUDIO_SECONDS;
}

function validateReservation(
  row: Record<string, SQLOutputValue>,
  reservation: Reservation,
  policy: ProviderCallPolicy,
  outbound: InspectedRequest,
  config: AppConfig,
  db: DatabaseSync,
): void {
  const learnerId = String(row.learner_id);
  const role = String(row.role);
  const contract = ROLE_CONTRACTS[role];
  if (String(row.id) !== reservation.id || learnerId !== reservation.learnerId ||
    Number(row.max_cost_micros) !== reservation.maxCostMicros || String(row.role) !== reservation.role ||
    !contract || String(row.kind) !== contract.kind || policy.operation !== contract.operation ||
    Number(row.max_cost_micros) < outbound.maxCostMicros) throw new ProviderRequestBlockedError();
  if (policy.operation === "chat" && !policy.localProofread && contract.maxTokens !== outbound.units) {
    throw new ProviderRequestBlockedError();
  }
  if (policy.operation === "asr" && (Number(row.units) < outbound.units || Number(row.units) > maxReservedAudioSeconds(role))) {
    throw new ProviderRequestBlockedError();
  }
  if (role === "practice_output" && Number(row.max_cost_micros) > config.practiceOutputMaxCostMicros) {
    throw new ProviderRequestBlockedError();
  }
  if (policy.provider === BUILTIN_PROVIDER && Number(row.max_cost_micros) !== 0) {
    throw new ProviderRequestBlockedError();
  }
  if (role === "practice_quality" && Number(row.max_cost_micros) > PRACTICE_QUALITY_MAX_COST_MICROS) {
    throw new ProviderRequestBlockedError();
  }
  if (contract.maxCostMicros !== undefined && Number(row.max_cost_micros) > contract.maxCostMicros) {
    throw new ProviderRequestBlockedError();
  }

  const source = String(row.funding_source);
  const canonicalPrice = resolveCanonicalPolicy(source, role, policy, config, db, learnerId);
  if (!samePrice(policy.price, canonicalPrice)) throw new ProviderRequestBlockedError();
}

function resolveCanonicalPolicy(
  fundingSource: string,
  role: string,
  policy: ProviderCallPolicy,
  config: AppConfig,
  db: DatabaseSync,
  learnerId: string,
): TextPrice | AsrPrice {
  if (policy.provider === BUILTIN_PROVIDER) {
    const choice = hasSavedModelPreferences(learnerId, db)
      ? readModelPreferences(learnerId, db).tasks.writing.primary : undefined;
    const modelIsBuiltIn = BUILTIN_MODELS.some((model) => model.id === policy.model);
    const zeroCost: TextPrice = { kind: "text", inputUsdPerMTok: 0, outputUsdPerMTok: 0 };
    if (fundingSource !== "byok" || role !== "proofread" || policy.operation !== "chat" || policy.task !== "writing" ||
      policy.priceKnown !== true || policy.price.kind !== "text" || policy.price.inputUsdPerMTok !== 0 ||
      policy.price.outputUsdPerMTok !== 0 || !modelIsBuiltIn || choice?.provider !== BUILTIN_PROVIDER ||
      choice.model !== policy.model || !isEmbeddedLocalLearner(learnerId, db, config) ||
      !ownedBuiltinBaseUrl(policy.model, policy.baseUrl, policy.apiKey)) {
      throw new ProviderRequestBlockedError();
    }
    return zeroCost;
  }

  if (policy.provider === "meta") {
    if (fundingSource === "hosted") {
      if (policy.apiKey !== config.meta.apiKey) throw new ProviderRequestBlockedError();
      if (policy.operation === "chat" && policy.model === config.meta.textModel) return textPrice(policy.model);
      if (policy.operation === "asr" && policy.model === config.meta.asrModel) return asrPrice(policy.model);
      throw new ProviderRequestBlockedError();
    }
    if (fundingSource !== "byok" || policy.apiKey === config.meta.apiKey || policy.apiKey === config.openRouter.apiKey) {
      throw new ProviderRequestBlockedError();
    }
    providerKey(policy.apiKey, "meta");
    // A BYOK learner may use a model gloss has not catalogued: the provider,
    // address and budget reservation are still pinned, only the model name is
    // the person's own choice. Hosted Meta routes stay on their configured
    // models (checked above).
    if (policy.operation === "chat" && isModelName(policy.model)) return policy.price;
    if (policy.operation === "asr" && isModelName(policy.model)) {
      return policy.price;
    }
    throw new ProviderRequestBlockedError();
  }

  if (fundingSource === "hosted") {
    if (policy.provider !== "openrouter" || policy.operation !== "chat") throw new ProviderRequestBlockedError();
    const route = hostedFastRoute(config);
    if (policy.model !== route.model || policy.apiKey !== config.openRouter.apiKey) throw new ProviderRequestBlockedError();
    return route.price;
  }

  if (policy.provider === "custom") {
    const stored = listStoredKeys(learnerId, { db }).find((item) => item.provider === "custom");
    const savedBaseUrl = stored?.address ? validateCustomAddress(stored.address) : null;
    const requestBaseUrl = policy.baseUrl ? validateCustomAddress(policy.baseUrl) : null;
    const zeroCost: TextPrice = { kind: "text", inputUsdPerMTok: 0, outputUsdPerMTok: 0 };
    const transientModels = policy.keyCheckModels;
    const transientModelListIsSafe = Array.isArray(transientModels) && transientModels.length > 0 &&
      transientModels.length <= 8 && transientModels.every((model) =>
        typeof model === "string" && /^[A-Za-z0-9@._:/-]{1,160}$/.test(model));
    if (role === KEY_CHECK_TEXT_ROLE_NAME && policy.operation === "chat" && policy.priceKnown === false &&
      requestBaseUrl === policy.baseUrl && transientModelListIsSafe && transientModels.includes(policy.model) &&
      policy.apiKey !== config.meta.apiKey && policy.apiKey !== config.openRouter.apiKey) {
      providerKey(policy.apiKey, "custom");
      return zeroCost;
    }
    if (policy.operation !== "chat" || policy.priceKnown !== false || !stored ||
      !savedBaseUrl || savedBaseUrl !== stored.address || requestBaseUrl !== savedBaseUrl ||
      !isModelName(policy.model) ||
      policy.apiKey === config.meta.apiKey || policy.apiKey === config.openRouter.apiKey) {
      throw new ProviderRequestBlockedError();
    }
    providerKey(policy.apiKey, "custom");
    return zeroCost;
  }

  if (fundingSource !== "byok" || policy.apiKey === config.meta.apiKey || policy.apiKey === config.openRouter.apiKey) {
    throw new ProviderRequestBlockedError();
  }
  providerKey(policy.apiKey, policy.provider);
  if (policy.provider === LOCAL_PROVIDER) {
    // Only the learner's own saved address, and only while it is still allowed.
    const saved = localRoute(listStoredKeys(learnerId, { db }), config);
    if (policy.operation !== "chat" || policy.priceKnown !== false || !saved || saved.baseUrl !== policy.baseUrl ||
      !isModelName(policy.model)) throw new ProviderRequestBlockedError();
    return { kind: "text", inputUsdPerMTok: 0, outputUsdPerMTok: 0 };
  }
  const descriptor = getProviderDescriptor(policy.provider);
  if (!descriptor?.enabled || !descriptor.verified) throw new ProviderRequestBlockedError();
  if (policy.operation === "chat" && descriptor.protocol === "unknown") {
    throw new ProviderRequestBlockedError();
  }
  // Same narrow BYOK acceptance as the Meta branch above: a connected
  // provider with a verified descriptor may serve a non-catalog model name.
  // Hosted bounds are unchanged (checked earlier in this function).
  if (policy.operation === "chat" && isModelName(policy.model)) {
    return policy.price as TextPrice;
  }
  if (policy.operation === "asr" && isModelName(policy.model)) {
    return policy.price;
  }
  throw new ProviderRequestBlockedError();
}

function samePrice(left: TextPrice | AsrPrice, right: TextPrice | AsrPrice): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "text" && right.kind === "text") {
    return left.inputUsdPerMTok === right.inputUsdPerMTok && left.outputUsdPerMTok === right.outputUsdPerMTok;
  }
  return left.kind === "asr" && right.kind === "asr" && left.usdPerMinute === right.usdPerMinute;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Model names accepted for BYOK non-catalog calls use the same shape the
// settings save validates: no secrets, paths or control characters.
function isModelName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9@._:/-]{1,160}$/.test(value);
}

function ownedBuiltinBaseUrl(model: string, baseUrl: string | undefined, apiKey: string): string | null {
  if (!baseUrl || !apiKey) return null;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || !parsed.port || parsed.pathname !== "/v1" ||
    parsed.username || parsed.password ||
    parsed.search || parsed.hash || parsed.href !== baseUrl || !ownsBuiltinConnection(model, baseUrl, apiKey)) {
    return null;
  }
  return baseUrl;
}

function freezeConfig(config: AppConfig): AppConfig {
  Object.freeze(config.meta);
  Object.freeze(config.openRouter);
  return Object.freeze(config);
}
