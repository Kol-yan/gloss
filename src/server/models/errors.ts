// Errors raised by model adapters. None of them carries provider response
// bodies or learner text, so they are safe to log.

import type { UsageRecord } from "../usage";
import type { LocalProblem } from "@/shared/local-model-copy";
import { RateLimitedError } from "../errors";
import type { ReportedTask } from "./roles";

// Adapters return the normalized record. The aggregate pair remains required
// for older internal callers and tests that represent incomplete usage.
export type TokenUsage = Pick<UsageRecord, "inputTokens" | "outputTokens"> &
  Partial<Omit<UsageRecord, "inputTokens" | "outputTokens">>;

// The outcome of the call is unknown: the provider may have done the work and
// billed for it. The budget reservation must stay counted.
export class ModelTimeoutError extends Error {
  constructor(
    readonly reason: "timeout" | "aborted" | "network",
    readonly latencyMs: number,
  ) {
    super(`Model call outcome unknown (${reason})`);
    this.name = "ModelTimeoutError";
  }
}

// The provider answered with a non-2xx status: a definite failure, no work billed.
export class ModelHttpError extends Error {
  constructor(
    readonly status: number,
    readonly latencyMs: number,
    // The provider id when the transport knows it; used only to name the
    // provider in the "key not working" line, never shown raw.
    readonly providerId?: string,
  ) {
    super(`Model provider answered HTTP ${status}`);
    this.name = "ModelHttpError";
  }
}

// A provider-specific, documentation-backed exhaustion answer. The response
// body is intentionally reduced to a fixed code and never retained.
export class ModelQuotaError extends ModelHttpError {
  constructor(
    readonly provider: string,
    readonly answerCode: string,
    status: number,
    latencyMs: number,
    readonly retryAtMs?: number,
  ) {
    super(status, latencyMs);
    this.name = "ModelQuotaError";
  }
}

// A documented provider/model availability failure with no completed result.
// It can use a configured BYOK backup without exposing provider response text.
export class ModelUnavailableError extends ModelHttpError {
  constructor(
    readonly provider: string,
    readonly answerCode: string,
    status: number,
    latencyMs: number,
  ) {
    super(status, latencyMs);
    this.name = "ModelUnavailableError";
  }
}

// Zero data retention is on and no service that keeps nothing runs this model.
// The request is not repeated without the switch, and no fallback answers.
export const NO_PRIVATE_SERVICE_MESSAGE =
  "OpenRouter has no service with zero data retention for this model. Choose another model, or turn that off in Providers.";

export const MODEL_NOT_FOUND_PRIVATE_MESSAGE =
  "OpenRouter did not find this model with zero data retention on. Check its name, choose another model, or turn that off in Providers.";

export class ModelNoPrivateServiceError extends ModelHttpError {
  readonly reason: string;
  constructor(provider: string, latencyMs: number, dataPolicy: boolean) {
    super(404, latencyMs, provider);
    this.name = "ModelNoPrivateServiceError";
    this.reason = dataPolicy ? NO_PRIVATE_SERVICE_MESSAGE : MODEL_NOT_FOUND_PRIVATE_MESSAGE;
  }
}

// A provider's known Retry-After window, separate from the app's own
// concurrency limiter so only provider pauses trigger a model fallback.
export class ModelProviderPausedError extends RateLimitedError {
  // `status` is set only on the answer that started the pause; a later call
  // refused from the remembered pause carries none.
  constructor(readonly provider: string, retryAtMs: number, readonly status?: number) {
    super(0, retryAtMs);
    this.name = "ModelProviderPausedError";
  }
}

// The selected route could not answer and no second route completed. Reuse
// the existing pause contract so clients keep local checks available.
export class TaskModelUnavailableError extends RateLimitedError {
  constructor(readonly task: ReportedTask, readonly fallbackConfigured: boolean, retryAtMs: number) {
    super(0, retryAtMs);
    this.name = "TaskModelUnavailableError";
  }
}

// The provider answered, but the content is unusable (not JSON, wrong shape,
// truncated). The work was done and billed, so usage is kept for settling.
export class ModelOutputError extends Error {
  constructor(
    readonly reason: string,
    readonly usage: TokenUsage | null,
    readonly latencyMs: number,
    readonly servingProvider?: string,
    // The gloss provider id of the route that answered.
    readonly providerId?: string,
  ) {
    super(`Model output rejected (${reason})`);
    this.name = "ModelOutputError";
  }
}

// The local model failed and no fallback answered. It is no provider pause:
// the person can fix it now, so the answer says how.
export class LocalModelError extends ModelHttpError {
  constructor(readonly problem: LocalProblem, latencyMs = 0) {
    super(503, latencyMs, "local");
    this.name = "LocalModelError";
  }
}

export function localModelProblem(error: unknown): LocalProblem | null {
  if (error instanceof LocalModelError) return error.problem;
  return error instanceof ModelOutputError && error.providerId === "local" ? "format" : null;
}

// The configured route cannot run because its key is missing or its model is not usable.
export class ModelNotConfiguredError extends Error {
  constructor(readonly reason: "missing_key" | "model_not_selected" = "missing_key") {
    super(reason === "missing_key"
      ? "Model provider key is missing"
      : "No usable model is selected for this task");
    this.name = "ModelNotConfiguredError";
  }
}

// A hosted route cannot establish a cost bound for this model.
export class UnknownModelError extends Error {
  constructor(readonly model: string) {
    super(`No price configured for model ${model}`);
    this.name = "UnknownModelError";
  }
}
