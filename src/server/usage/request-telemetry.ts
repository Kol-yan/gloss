import { getModelDescriptor, getProviderDescriptor } from "../models/catalog";
import { MODEL_CHECK_SPEECH_ROLE_NAME, ROLE_DEFAULT_TASK } from "../models/roles";

// Which product sent a model-backed request. The label comes from the optional
// X-Gloss-Client header and is the only client metadata stored with a check
// run. Any other header value becomes "unknown", so arbitrary header text never
// reaches the database or the logs.
export const MODEL_REQUEST_CLIENT_HEADER = "X-Gloss-Client";

export const MODEL_REQUEST_CLIENTS = ["desktop", "extension", "web", "unknown"] as const;
export type ModelRequestClient = (typeof MODEL_REQUEST_CLIENTS)[number];

// What the budget layer may record about one model call besides its outcome.
export interface ModelRequestTelemetry {
  client: ModelRequestClient;
  // Sentences the model was asked to check. Explicit client boundaries count as sent.
  sentences: number;
}

export function modelRequestClient(value: string | null): ModelRequestClient {
  return (MODEL_REQUEST_CLIENTS as readonly string[]).includes(value ?? "")
    ? (value as ModelRequestClient)
    : "unknown";
}

export type ModelRequestStatus = "ok" | "provider_limit" | "local_limit" | "error";

export interface ModelRequestLogEntry {
  role: string;
  client: ModelRequestClient;
  sentences: number;
  provider: string;
  model: string;
  fallback: 0 | 1;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  status: ModelRequestStatus;
  retryAfterSeconds: number | null;
}

// One line per provider attempt and per local refusal. Counts and bounded
// labels only: never text, keys, request ids or response bodies.
export function logModelRequest(entry: ModelRequestLogEntry): void {
  const provider = entry.provider === "-" ? "-" : sanitizeModelRequestProvider(entry.provider);
  const model = entry.model === "-" ? "-" : sanitizeModelRequestModel(provider, entry.model);
  console.info(
    `[gloss] model request role=${sanitizeModelRequestRole(entry.role)} client=${entry.client} sentences=${entry.sentences} ` +
      `provider=${provider} model=${model} fallback=${entry.fallback} ` +
      `input_tokens=${entry.inputTokens} cached_tokens=${entry.cachedTokens} ` +
      `output_tokens=${entry.outputTokens} status=${entry.status} ` +
      `retry_after_s=${entry.retryAfterSeconds ?? "-"}`,
  );
}

const MODEL_PATTERN = /^[A-Za-z0-9@._:/-]{1,160}$/;

// Internal role names pass through; anything else is counted under one label.
export function sanitizeModelRequestRole(role: string | null | undefined): string {
  return role && (role === MODEL_CHECK_SPEECH_ROLE_NAME || Object.prototype.hasOwnProperty.call(ROLE_DEFAULT_TASK, role))
    ? role : "unassigned";
}

function sanitizeModelRequestProvider(provider: string): string {
  return getProviderDescriptor(provider)?.id ?? "-";
}

// The exact routed model is kept in the learner's aggregate. Diagnostic
// logs reuse only verified catalog labels, including for configured models.
export function sanitizeModelRequestModel(provider: string, model: string): string {
  return MODEL_PATTERN.test(model) && getModelDescriptor(provider, model)?.verified ? model : "unlisted";
}

export function parseRetryAfterSeconds(value: string | null | undefined, nowMs = Date.now()): number | null {
  const trimmed = value?.trim() ?? "";
  const seconds = /^\d+$/.test(trimmed) ? Number(trimmed) : Math.ceil((Date.parse(trimmed) - nowMs) / 1000);
  return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : null;
}

