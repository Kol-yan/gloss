import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  BudgetExhaustedError,
  AiDisabledError,
  RateLimitedError,
} from "../errors";
import { ModelHttpError, ModelQuotaError, ModelTimeoutError } from "../models/errors";
import { getModelDescriptor, getProviderDescriptor } from "../models/catalog";
import type { BudgetDeps, Reservation } from "./index";
import { getBudgetStatus, readFundedUntilMs, recordProviderReportedCost } from "./index";
import { immediate } from "../db";
import type { AppConfig } from "../config";
import { mockProviderFetch } from "../models/mock-provider";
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
import { InvalidWavError, parseWav } from "../practice/wav";
import { normalizeProviderAudioUsage, normalizeProviderUsage, reportedUsageCostMicros, type UsageRecord } from "../usage";
import { usagePriceForProviderModel } from "../usage/prices";
import { recordModelUsage } from "../usage/counter";
import { defaultTaskForRole } from "../models/roles";

export type ModelProvider = string;
export type ModelOperation = "chat" | "asr";

export interface ProviderCallPolicy {
  provider: ModelProvider;
  operation: ModelOperation;
  model: string;
  apiKey: string;
  price: TextPrice | AsrPrice;
  priceKnown?: boolean;
  task?: "dictation" | "writing" | "practice";
}

export interface BudgetedCallDeps extends BudgetDeps {
  db: DatabaseSync;
  now: Date;
  config: AppConfig;
  reservation: Reservation;
  providerCall: ProviderCallPolicy;
  dispatchKind?: "primary" | "fallback";
}

interface BudgetedCallContext {
  reservationId: string;
  configRef: AppConfig;
  deps: BudgetedCallDeps;
  dispatchKind: "primary" | "fallback";
}

const calls = new AsyncLocalStorage<BudgetedCallContext>();
const CHAT_MAX_TOKENS = 4096;
const CHAT_MIN_TOKENS = 2048;
const MAX_AUDIO_SECONDS = 60;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_PROVIDER_PAUSES = 2048;
const providerPauses = new Map<string, number>();
export const PRACTICE_QUALITY_MAX_COST_MICROS = 10_000;
export const PRACTICE_TRANSLATION_MAX_COST_MICROS = 10_000;
export const WORD_MEANING_MAX_COST_MICROS = 10_000;

const ROLE_CONTRACTS: Record<string, { kind: string; operation: ModelOperation; maxTokens?: number; maxCostMicros?: number }> = {
  proofread: { kind: "proofread", operation: "chat", maxTokens: 4096 },
  detect: { kind: "detect", operation: "chat", maxTokens: 2048 },
  learning: { kind: "detect", operation: "chat", maxTokens: 2048 },
  build_practice: { kind: "evaluate", operation: "chat", maxTokens: 4096 },
  practice_pool: { kind: "detect", operation: "chat", maxTokens: 4096 },
  practice_quality: { kind: "detect", operation: "chat", maxTokens: 2048 },
  practice_translation: { kind: "detect", operation: "chat", maxTokens: 2048, maxCostMicros: PRACTICE_TRANSLATION_MAX_COST_MICROS },
  word_meaning: { kind: "detect", operation: "chat", maxTokens: 2048, maxCostMicros: WORD_MEANING_MAX_COST_MICROS },
  evaluate_attempt: { kind: "evaluate", operation: "chat", maxTokens: 4096 },
  practice_output: { kind: "evaluate", operation: "chat", maxTokens: 4096 },
  dictation_cleanup: { kind: "proofread", operation: "chat", maxTokens: 2048 },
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
    dispatchKind: deps.dispatchKind ?? "primary" }, callback);
}

export async function sendProviderRequest(
  url: string,
  init: RequestInit,
  options: { timeoutMs: number; signal?: AbortSignal; config: AppConfig },
): Promise<{ bodyText: string; latencyMs: number }> {
  const context = calls.getStore();
  if (!context) throw new ProviderRequestBlockedError();
  if (options.config !== context.configRef) throw new ProviderRequestBlockedError();

  const request = snapshotRequest(init);
  const outbound = await inspectRequest(url, request, context.deps.providerCall, context.deps.config,
    context.deps.reservation.fundingSource);
  if (context.deps.reservation.fundingSource === "byok" && !context.deps.config.modelMock) {
    enforceProviderPause(context.deps.providerCall);
  }
  claimReservation(context, outbound);

  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const send = context.deps.config.modelMock ? mockProviderFetch : fetch;

  let status: number;
  let bodyText = "";
  let errorText = "";
  let retryAfter: string | null = null;
  let errorHeaders: Headers | undefined;
  try {
    const response = await send(url, { ...request, redirect: "error", signal });
    status = response.status;
    retryAfter = response.headers.get("retry-after");
    if (response.ok) {
      bodyText = await response.text();
      recordTransportCost(context, bodyText);
      recordTransportUsage(context, bodyText);
    }
    else {
      errorHeaders = response.headers;
      errorText = await readLimitedText(response.body);
      recordTransportUsage(context, "");
    }
  } catch {
    const reason = timeout.aborted ? "timeout" : options.signal?.aborted ? "aborted" : "network";
    throw new ModelTimeoutError(reason, elapsed());
  }

  const latencyMs = elapsed();
  if (status < 200 || status >= 300) {
    if (status === 429 && retryAfter && context.deps.reservation.fundingSource === "byok" &&
      !context.deps.config.modelMock) {
      rememberProviderPause(context.deps.providerCall, retryAfter);
    }
    const quota = documentedQuotaAnswer(context.deps.providerCall.provider, status, errorText, errorHeaders);
    if (quota) {
      if (context.dispatchKind === "primary" && context.deps.reservation.fundingSource === "byok") {
        markFallbackEligible(context, context.deps.providerCall.provider, new Date().toISOString());
      }
      throw new ModelQuotaError(context.deps.providerCall.provider, quota, status, latencyMs);
    }
    throw new ModelHttpError(status, latencyMs);
  }
  return { bodyText, latencyMs };
}

function providerPauseIdentity(policy: ProviderCallPolicy): string {
  return createHash("sha256").update(`${policy.provider}\u0000${policy.apiKey}`).digest("hex");
}

function providerConnectionIdentity(learnerId: string, policy: ProviderCallPolicy): string {
  return createHash("sha256")
    .update(`${learnerId}\u0000${policy.provider}\u0000${policy.apiKey}`)
    .digest("hex");
}

function enforceProviderPause(policy: ProviderCallPolicy): void {
  const identity = providerPauseIdentity(policy);
  const until = providerPauses.get(identity);
  if (until === undefined) return;
  if (until <= Date.now()) {
    providerPauses.delete(identity);
    return;
  }
  throw new RateLimitedError();
}

function rememberProviderPause(policy: ProviderCallPolicy, retryAfter: string): void {
  const now = Date.now();
  const seconds = /^\d+$/.test(retryAfter) ? Number(retryAfter) : null;
  const requestedUntil = seconds === null ? Date.parse(retryAfter) : now + seconds * 1000;
  if (!Number.isFinite(requestedUntil) || requestedUntil <= now) return;
  const until = Math.min(requestedUntil, now + MAX_RETRY_AFTER_MS);
  const identity = providerPauseIdentity(policy);
  if (!providerPauses.has(identity) && providerPauses.size >= MAX_PROVIDER_PAUSES) {
    const oldest = providerPauses.keys().next().value;
    if (oldest !== undefined) providerPauses.delete(oldest);
  }
  providerPauses.set(identity, until);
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

export function documentedQuotaAnswer(
  provider: ModelProvider,
  status: number,
  bodyText: string,
  headers?: Headers,
): string | null {
  if (provider === "groq" && status === 429 && headers?.get("x-ratelimit-remaining-requests")?.trim() === "0") {
    return "groq_daily_request_quota";
  }
  let body: unknown;
  try { body = JSON.parse(bodyText); } catch { return null; }
  if (!isRecord(body) || !isRecord(body.error)) return null;
  const error = body.error;
  if (provider === "openrouter" && status === 402 && error.code === 402 && isRecord(error.metadata)) {
    const source = error.metadata.limit_source;
    if (source === "openrouter_credits" && error.metadata.reason === "weight_exceeds_budget") return null;
    if (source === "openrouter_credits" || source === "openrouter_key_limit") return String(source);
  }
  if (provider === "gemini-compatible" && status === 402 &&
    (error.code === "payment_required" || error.code === "RESOURCE_EXHAUSTED" ||
      error.status === "RESOURCE_EXHAUSTED")) {
    return "gemini_prepaid_credits";
  }
  if (provider === "gemini-compatible" && status === 429 && error.code === "quota_exceeded") {
    return "gemini_daily_quota";
  }
  if (provider === "groq" && status === 400 && error.code === "blocked_api_access") {
    return "groq_monthly_spend_limit";
  }
  return null;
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

function recordTransportUsage(context: BudgetedCallContext, bodyText: string): void {
  let envelope: unknown;
  try { envelope = JSON.parse(bodyText); } catch { /* Count an unmetered successful response as unknown. */ }
  const policy = context.deps.providerCall;
  const format = getProviderDescriptor(policy.provider)?.usageFormat;
  const price = usagePriceForProviderModel(policy.provider, policy.model);
  let usage: UsageRecord | null = null;
  if (envelope !== undefined && isRecord(envelope) && policy.operation === "asr") {
    usage = normalizeProviderAudioUsage(format, envelope, price);
  } else if (envelope !== undefined && format && format !== "unknown") {
    usage = normalizeProviderUsage(format, envelope, price);
  }
  recordModelUsage({
    learnerId: context.deps.reservation.learnerId,
    provider: policy.provider,
    task: policy.task ?? defaultTaskForRole(context.deps.reservation.role ?? ""),
    model: policy.model,
    usage,
    now: new Date(),
    db: context.deps.db,
  });
}

interface InspectedRequest {
  maxCostMicros: number;
  units: number;
}

async function inspectRequest(
  urlValue: string,
  init: RequestInit,
  policy: ProviderCallPolicy,
  config: AppConfig,
  fundingSource: string,
): Promise<InspectedRequest> {
  if (init.method !== "POST" || init.redirect !== "error") {
    throw new ProviderRequestBlockedError();
  }
  const url = new URL(urlValue);
  const expectedUrl = expectedProviderUrl(policy, config, fundingSource);
  if (url.href !== expectedUrl || url.username || url.password || url.search || url.hash) {
    throw new ProviderRequestBlockedError();
  }
  const headers = new Headers(init.headers);
  if (headers.get("authorization") !== `Bearer ${policy.apiKey}`) throw new ProviderRequestBlockedError();
  if (policy.provider === "groq" && policy.operation !== "chat") throw new ProviderRequestBlockedError();
  const openRouterCompatible = getProviderDescriptor(policy.provider)?.protocol === "openrouter-compatible";
  const allowedHeaders = new Set(openRouterCompatible
    ? ["authorization", "accept", "content-type", "http-referer", "x-openrouter-title"]
    : policy.operation === "chat" ? ["authorization", "content-type"] : ["authorization", "accept"]);
  for (const [name, value] of headers) {
    if (!allowedHeaders.has(name)) throw new ProviderRequestBlockedError();
    if (name === "accept" && value !== "application/json") throw new ProviderRequestBlockedError();
    if (name === "content-type" && value !== "application/json") throw new ProviderRequestBlockedError();
    if (name === "http-referer" && value !== config.publicUrl) throw new ProviderRequestBlockedError();
    if (name === "x-openrouter-title" && value !== "gloss") throw new ProviderRequestBlockedError();
  }
  if (openRouterCompatible && policy.operation === "asr" &&
    headers.get("content-type") !== "application/json") throw new ProviderRequestBlockedError();

  if (policy.operation === "chat") {
    if (typeof init.body !== "string" || headers.get("content-type") !== "application/json") {
      throw new ProviderRequestBlockedError();
    }
    const payload = parseJsonRecord(init.body);
    validateChatPayload(payload, policy);
    const messages = payload.messages as { role: string; content: string }[];
    const schemaObject = (payload.response_format as Record<string, unknown>).json_schema as Record<string, unknown>;
    const schema = schemaObject.schema;
    const name = schemaObject.name;
    if (typeof name !== "string" || !isRecord(schema)) throw new ProviderRequestBlockedError();
    const inputChars = messages.reduce((n, message) => n + message.content.length, 0) +
      JSON.stringify({ name, schema }).length;
    if (!Number.isSafeInteger(inputChars) || inputChars < 1 || inputChars > config.modelMaxInputChars) {
      throw new ProviderRequestBlockedError();
    }
    const maxTokens = Number(payload.max_tokens);
    const maxCostMicros = estimateMaxCostMicros(policy.model, inputChars, maxTokens, policy.price as TextPrice);
    return { maxCostMicros, units: maxTokens };
  }

  const audio = openRouterCompatible
    ? await inspectOpenRouterAudio(init.body, policy)
    : policy.provider === "meta" && init.body instanceof FormData ? await inspectMetaAudio(init.body, policy)
      : (() => { throw new ProviderRequestBlockedError(); })();
  const units = Math.ceil(audio.seconds);
  if (audio.seconds <= 0 || audio.seconds > MAX_AUDIO_SECONDS || units > MAX_AUDIO_SECONDS) {
    throw new ProviderRequestBlockedError();
  }
  const maxCostMicros = policy.priceKnown === false
    ? 0
    : asrCostMicros(policy.model, units, policy.price as AsrPrice);
  return { maxCostMicros, units };
}

function validateChatPayload(payload: Record<string, unknown>, policy: ProviderCallPolicy): void {
  const metaKeys = new Set(["model", "messages", "max_tokens", "reasoning_effort", "temperature", "response_format"]);
  const openRouterKeys = new Set([...metaKeys, "reasoning", "usage", "provider"]);
  const openRouterCompatible = getProviderDescriptor(policy.provider)?.protocol === "openrouter-compatible";
  const allowed = openRouterCompatible ? openRouterKeys : metaKeys;
  if (Object.keys(payload).some((key) => !allowed.has(key))) throw new ProviderRequestBlockedError();
  if (payload.model !== policy.model || !Number.isInteger(payload.max_tokens) ||
    Number(payload.max_tokens) < CHAT_MIN_TOKENS || Number(payload.max_tokens) > CHAT_MAX_TOKENS) {
    throw new ProviderRequestBlockedError();
  }
  if (payload.temperature !== undefined && (typeof payload.temperature !== "number" ||
    !Number.isFinite(payload.temperature) || payload.temperature < 0 || payload.temperature > 2)) {
    throw new ProviderRequestBlockedError();
  }
  if (payload.reasoning_effort !== undefined &&
    !["minimal", "low", "medium", "high", "xhigh", "max"].includes(String(payload.reasoning_effort))) {
    throw new ProviderRequestBlockedError();
  }
  if (!Array.isArray(payload.messages) || payload.messages.length === 0 || payload.messages.length > 8 ||
    !payload.messages.every((message) => isRecord(message) &&
      Object.keys(message).length === 2 && Object.hasOwn(message, "role") && Object.hasOwn(message, "content") &&
      ["system", "user", "assistant"].includes(String(message.role)) && typeof message.content === "string")) {
    throw new ProviderRequestBlockedError();
  }
  const format = payload.response_format;
  if (!isRecord(format) || format.type !== "json_schema" || !isRecord(format.json_schema) ||
    Object.keys(format).length !== 2 || !Object.hasOwn(format, "type") || !Object.hasOwn(format, "json_schema") ||
    Object.keys(format.json_schema).length !== 3 || !Object.hasOwn(format.json_schema, "name") ||
    !Object.hasOwn(format.json_schema, "strict") || !Object.hasOwn(format.json_schema, "schema") ||
    format.json_schema.strict !== true || typeof format.json_schema.name !== "string" ||
    !isRecord(format.json_schema.schema)) throw new ProviderRequestBlockedError();
  if (openRouterCompatible) {
    const provider = payload.provider;
    if (!isRecord(provider) || provider.require_parameters !== true || provider.data_collection !== "deny") {
      throw new ProviderRequestBlockedError();
    }
    const providerKeys = new Set(["require_parameters", "data_collection", "max_price", "allow_fallbacks", "sort"]);
    if (Object.keys(provider).some((key) => !providerKeys.has(key)) ||
      (policy.priceKnown !== false && (!isRecord(provider.max_price) || Object.keys(provider.max_price).length !== 2 ||
        !Object.hasOwn(provider.max_price, "prompt") || !Object.hasOwn(provider.max_price, "completion"))) ||
      (policy.priceKnown === false && Object.hasOwn(provider, "max_price"))) {
      throw new ProviderRequestBlockedError();
    }
    if (payload.reasoning !== undefined && (!isRecord(payload.reasoning) ||
      Object.keys(payload.reasoning).length !== 1 || payload.reasoning.effort !== "low")) {
      throw new ProviderRequestBlockedError();
    }
    if (payload.usage !== undefined && (!isRecord(payload.usage) ||
      Object.keys(payload.usage).length !== 1 || payload.usage.include !== true)) {
      throw new ProviderRequestBlockedError();
    }
    if (provider.allow_fallbacks !== undefined && provider.allow_fallbacks !== true) throw new ProviderRequestBlockedError();
    if (provider.sort !== undefined && provider.sort !== "throughput") throw new ProviderRequestBlockedError();
    if (policy.priceKnown !== false) {
      const maxPrice = provider.max_price as Record<string, unknown>;
      const price = policy.price as TextPrice;
      if (typeof maxPrice.prompt !== "number" || maxPrice.prompt <= 0 || maxPrice.prompt > price.inputUsdPerMTok ||
        typeof maxPrice.completion !== "number" || maxPrice.completion <= 0 || maxPrice.completion > price.outputUsdPerMTok) {
        throw new ProviderRequestBlockedError();
      }
    }
  }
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
    settings.audioEncoding !== "WAV" || !Array.isArray(settings.languageBias) ||
    !settings.languageBias.includes("English")) throw new ProviderRequestBlockedError();
  return readAudio(values.get("audio"));
}

async function inspectOpenRouterAudio(body: BodyInit | null | undefined, policy: ProviderCallPolicy): Promise<AudioForm> {
  if (typeof body !== "string") throw new ProviderRequestBlockedError();
  const payload = parseJsonRecord(body);
  if (Object.keys(payload).length !== 4 ||
    Object.keys(payload).some((key) => !["model", "language", "input_audio", "provider"].includes(key)) ||
    payload.model !== policy.model || payload.language !== "en" || !isRecord(payload.input_audio) ||
    Object.keys(payload.input_audio).length !== 2 ||
    payload.input_audio.format !== "wav" || typeof payload.input_audio.data !== "string" ||
    !isRecord(payload.provider) || Object.keys(payload.provider).length !== 1 || payload.provider.data_collection !== "deny") {
    throw new ProviderRequestBlockedError();
  }
  const encoded = payload.input_audio.data;
  const bytes = Buffer.from(encoded, "base64");
  if (!encoded || bytes.toString("base64") !== encoded) throw new ProviderRequestBlockedError();
  return readAudioBytes(new Uint8Array(bytes));
}

async function readAudio(value: FormDataEntryValue | null | undefined): Promise<AudioForm> {
  if (!(value instanceof Blob) || value.type !== "audio/wav") throw new ProviderRequestBlockedError();
  const bytes = new Uint8Array(await value.arrayBuffer());
  return readAudioBytes(bytes);
}

function readAudioBytes(bytes: Uint8Array): AudioForm {
  try {
    const parsed = parseWav(bytes);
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
  const baseUrl = getProviderDescriptor(policy.provider)?.baseUrl;
  if (!baseUrl || !getProviderDescriptor(policy.provider)?.enabled) throw new ProviderRequestBlockedError();
  return `${baseUrl}${policy.operation === "chat" ? "/chat/completions" : "/audio/transcriptions"}`;
}

function claimReservation(context: BudgetedCallContext, outbound: InspectedRequest): void {
  const { db, config, reservation, providerCall } = context.deps;
  if (db.isTransaction) throw new ProviderRequestBlockedError();
  const sendTime = new Date();
  immediate((tx) => {
    const row = tx.prepare("SELECT * FROM usage_reservations WHERE id = ?").get(context.reservationId);
    if (!row) throw new ProviderRequestBlockedError();
    validateReservation(row, reservation, providerCall, outbound, config);
    const learner = tx.prepare("SELECT funding_source FROM learners WHERE id = ? AND deleted_at IS NULL").get(row.learner_id);
    if (!learner || learner.funding_source !== row.funding_source || row.funding_source !== reservation.fundingSource) {
      throw new ProviderRequestBlockedError();
    }
    if (row.funding_source !== "hosted" && row.funding_source !== "byok") throw new ProviderRequestBlockedError();
    if (row.status !== "reserved") throw new ProviderRequestBlockedError();
    const createdAt = new Date(String(row.created_at));
    if (!Number.isFinite(createdAt.getTime())) throw new ProviderRequestBlockedError();
    const sendDay = new Date(Date.UTC(sendTime.getUTCFullYear(), sendTime.getUTCMonth(), sendTime.getUTCDate())).toISOString();
    if (createdAt.toISOString().slice(0, 10) !== sendDay.slice(0, 10)) throw new BudgetExhaustedError();

    const status = getBudgetStatus({ db: tx, now: sendTime, config });
    if (!status.switchOn) throw new AiDisabledError();
    if (row.funding_source === "hosted") {
      if (sendTime.getTime() >= readFundedUntilMs(config) || status.spentMicros > status.ceilingMicros ||
        status.periodSpentMicros > status.periodCeilingMicros) throw new BudgetExhaustedError();
    }

    const previous = tx.prepare("SELECT * FROM budget_dispatches WHERE reservation_id = ?")
      .get(context.reservationId);
    if (row.funding_source === "byok") {
      const connection = providerConnectionIdentity(String(row.learner_id), providerCall);
      const active = tx.prepare(`SELECT COUNT(*) AS n FROM budget_dispatches d
        JOIN usage_reservations r ON r.id = d.reservation_id
        WHERE (d.provider_connection = ? OR d.fallback_connection = ?)
          AND r.status = 'reserved' AND r.id <> ?`)
        .get(connection, connection, context.reservationId);
      const currentOnConnection = context.dispatchKind === "fallback" &&
        previous?.provider_connection === connection ? 1 : 0;
      if (Number(active?.n ?? 0) + currentOnConnection >= 2) throw new RateLimitedError();
    }
    if (context.dispatchKind === "primary") {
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

function validateReservation(
  row: Record<string, SQLOutputValue>,
  reservation: Reservation,
  policy: ProviderCallPolicy,
  outbound: InspectedRequest,
  config: AppConfig,
): void {
  const learnerId = String(row.learner_id);
  const role = String(row.role);
  const contract = ROLE_CONTRACTS[role];
  if (String(row.id) !== reservation.id || learnerId !== reservation.learnerId ||
    Number(row.max_cost_micros) !== reservation.maxCostMicros || String(row.role) !== reservation.role ||
    !contract || String(row.kind) !== contract.kind || policy.operation !== contract.operation ||
    Number(row.max_cost_micros) < outbound.maxCostMicros) throw new ProviderRequestBlockedError();
  if (policy.operation === "chat" && contract.maxTokens !== outbound.units) throw new ProviderRequestBlockedError();
  if (policy.operation === "asr" && (Number(row.units) < outbound.units || Number(row.units) > MAX_AUDIO_SECONDS)) {
    throw new ProviderRequestBlockedError();
  }
  if (role === "practice_output" && Number(row.max_cost_micros) > config.practiceOutputMaxCostMicros) {
    throw new ProviderRequestBlockedError();
  }
  if (role === "practice_quality" && Number(row.max_cost_micros) > PRACTICE_QUALITY_MAX_COST_MICROS) {
    throw new ProviderRequestBlockedError();
  }
  if (contract.maxCostMicros !== undefined && Number(row.max_cost_micros) > contract.maxCostMicros) {
    throw new ProviderRequestBlockedError();
  }

  const source = String(row.funding_source);
  const canonicalPrice = resolveCanonicalPolicy(source, policy, config);
  if (!samePrice(policy.price, canonicalPrice)) throw new ProviderRequestBlockedError();
}

function resolveCanonicalPolicy(
  fundingSource: string,
  policy: ProviderCallPolicy,
  config: AppConfig,
): TextPrice | AsrPrice {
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
    if (policy.operation === "chat" && getModelDescriptor("meta", policy.model)?.verified) return policy.price;
    if (policy.operation === "asr" && getModelDescriptor("meta", policy.model)?.tasks.includes("Dictation")) {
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

  if (fundingSource !== "byok" || policy.apiKey === config.meta.apiKey || policy.apiKey === config.openRouter.apiKey) {
    throw new ProviderRequestBlockedError();
  }
  providerKey(policy.apiKey, policy.provider);
  const descriptor = getProviderDescriptor(policy.provider);
  if (!descriptor?.enabled || !descriptor.verified || descriptor.protocol === "unknown" ||
    (policy.operation === "asr" && descriptor.usageFormat === "unknown")) throw new ProviderRequestBlockedError();
  if (policy.operation === "chat" && getModelDescriptor(policy.provider, policy.model)?.verified) {
    return policy.price as TextPrice;
  }
  if (policy.operation === "asr" && getModelDescriptor(policy.provider, policy.model)?.tasks.includes("Dictation")) {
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

function freezeConfig(config: AppConfig): AppConfig {
  Object.freeze(config.meta);
  Object.freeze(config.openRouter);
  return Object.freeze(config);
}
