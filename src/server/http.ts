// Response helpers for route handlers. Messages are short and safe to show to
// a learner; provider details and stack traces never reach them.
import { unstable_rethrow } from "next/navigation";
import { MODEL_SETUP_ERROR_MESSAGES, modelSetupErrorMessage, type ApiError, type ApiErrorCode } from "@/shared/contracts";
import { LOCAL_PROBLEM_MESSAGES } from "@/shared/local-model-copy";
import { AI_SWITCHED_OFF } from "@/shared/provider-key-copy";
import { HELD_BACK_MESSAGE } from "@/shared/writing/secrets";
import { BodyTooLargeError } from "./bounded-body";
import { getProviderDescriptor } from "./models/catalog";
import {
  AiDisabledError,
  CostLimitError,
  ConflictError,
  HeldBackError,
  InvalidRequestError,
  NotFoundError,
  RateLimitedError,
  TextsForgottenError,
  UnauthorizedError,
} from "./errors";
import {
  ModelHttpError,
  ModelNoPrivateServiceError,
  ModelNotConfiguredError,
  ModelQuotaError,
  ModelOutputError,
  ModelTimeoutError,
  ModelUnavailableError,
  localModelProblem,
  TaskModelUnavailableError,
  UnknownModelError,
} from "./models/errors";
import { BuiltinModelError } from "./models/builtin/server";

const DEFAULT_STATUS: Record<ApiErrorCode, number> = {
  unauthorized: 401,
  not_found: 404,
  invalid_request: 400,
  conflict: 409,
  texts_forgotten: 409,
  rate_limited: 429,
  ai_disabled: 503,
  provider_key_missing: 503,
  model_not_selected: 503,
  provider_key_rejected: 503,
  model_unavailable: 502,
  builtin_model_unavailable: 503,
  internal: 500,
};

const MESSAGES: Record<ApiErrorCode, string> = {
  unauthorized: "Open Settings to set up AI and keep going.",
  not_found: "We could not find that.",
  invalid_request: "That request was not valid.",
  conflict: "That changed in the meantime. Please try again.",
  texts_forgotten: "Writing checks were cleared. Choose text to check again.",
  rate_limited: "Please wait a moment before trying again.",
  ai_disabled: AI_SWITCHED_OFF,
  ...MODEL_SETUP_ERROR_MESSAGES,
  model_unavailable: "The cloud checker is not available right now. Please try again.",
  builtin_model_unavailable: "The model on this Mac is not available. Open Settings, Models.",
  internal: "Something went wrong on our side. Please try again.",
};

// User-specific responses must never be stored by a shared cache.
const NO_STORE = { "Cache-Control": "no-store" } as const;

export function jsonOk<T>(body: T, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

export function jsonError(
  code: ApiErrorCode,
  status: number = DEFAULT_STATUS[code],
  message: string = MESSAGES[code],
  retryAt?: number,
  providerPause?: { task: "dictation" | "writing" | "practice"; fallbackConfigured: boolean },
  provider?: string,
): Response {
  const body: ApiError = { error: {
    code,
    message,
    ...(retryAt === undefined ? {} : { retryAt }),
    ...(providerPause ?? {}),
    ...(provider === undefined ? {} : { provider }),
  } };
  return Response.json(body, { status, headers: NO_STORE });
}

export function requestBodyTooLargeResponse(): Response {
  return jsonError("invalid_request", 413, "Request body is too large.");
}

export function requestBodyErrorResponse(error: unknown): Response {
  return error instanceof BodyTooLargeError
    ? requestBodyTooLargeResponse()
    : jsonError("invalid_request");
}

export function modelSetupErrorCode(error: unknown):
  | "provider_key_missing"
  | "model_not_selected"
  | "provider_key_rejected"
  | undefined {
  if (error instanceof ModelNotConfiguredError) {
    return error.reason === "model_not_selected" ? "model_not_selected" : "provider_key_missing";
  }
  if (error instanceof UnknownModelError) return "model_not_selected";
  if (error instanceof ModelHttpError && (error.status === 401 || error.status === 403)) {
    return "provider_key_rejected";
  }
  return undefined;
}

// Maps any thrown value to a response. Known errors get their own code;
// framework control-flow errors are rethrown; everything else is logged (see
// logUnexpected) and answered with a generic 500 `internal`, never with the
// error's text.
export function errorResponse(error: unknown): Response {
  if (error instanceof BodyTooLargeError) return requestBodyTooLargeResponse();
  if (error instanceof UnauthorizedError) return jsonError("unauthorized");
  if (error instanceof TaskModelUnavailableError) {
    return jsonError("rate_limited", 429, undefined, error.retryAtMs, {
      task: error.task,
      fallbackConfigured: error.fallbackConfigured,
    });
  }
  if (error instanceof BuiltinModelError) {
    return jsonError("builtin_model_unavailable", 503, error.message);
  }
  if (error instanceof ModelQuotaError && error.provider === "builtin") {
    return jsonError("builtin_model_unavailable", 503, new BuiltinModelError("failed").message);
  }
  if (error instanceof RateLimitedError) {
    return jsonError("rate_limited", 429, undefined, error.retryAtMs);
  }
  if (error instanceof CostLimitError) return jsonError("model_unavailable");
  if (error instanceof AiDisabledError) return jsonError("ai_disabled");
  if (error instanceof NotFoundError) return jsonError("not_found");
  if (error instanceof ConflictError) return jsonError("conflict");
  if (error instanceof TextsForgottenError) {
    const body: ApiError = { error: {
      code: "texts_forgotten",
      message: error.legacy ? "Update gloss to check writing again." : MESSAGES.texts_forgotten,
      textEpoch: error.epoch,
    } };
    return jsonOk(body, 409);
  }
  if (error instanceof HeldBackError) return jsonError("invalid_request", 400, HELD_BACK_MESSAGE);
  if (error instanceof InvalidRequestError) return jsonError("invalid_request");

  if (error instanceof ModelNotConfiguredError || error instanceof UnknownModelError) {
    logUnexpected(error);
    const code = modelSetupErrorCode(error)!;
    return jsonError(code, DEFAULT_STATUS[code], modelSetupErrorMessage(code) ?? MESSAGES[code]);
  }
  const localProblem = localModelProblem(error);
  if (localProblem) {
    console.warn("[gloss] local model failed:", localProblem);
    const body: ApiError = { error: { code: "model_unavailable", message: LOCAL_PROBLEM_MESSAGES[localProblem], localProblem } };
    return Response.json(body, { status: 503, headers: NO_STORE });
  }
  if (error instanceof ModelTimeoutError) {
    console.warn("[gloss] model request incomplete:", error.reason, error.latencyMs);
    return jsonError("model_unavailable", 503);
  }
  if (error instanceof ModelQuotaError && error.status === 429 && error.retryAtMs !== undefined) {
    return jsonError("rate_limited", 429, undefined, error.retryAtMs);
  }
  if (error instanceof ModelHttpError) {
    if (error.providerId === "builtin" || error instanceof ModelUnavailableError && error.provider === "builtin") {
      return jsonError("builtin_model_unavailable", 503, new BuiltinModelError("failed").message);
    }
    console.warn("[gloss] model provider status:", error.status);
    const code = modelSetupErrorCode(error);
    if (code) {
      const name = code === "provider_key_rejected" && error.providerId
        ? getProviderDescriptor(error.providerId)?.name : undefined;
      return jsonError(code, DEFAULT_STATUS[code],
        modelSetupErrorMessage(code) ?? MESSAGES[code], undefined, undefined, name);
    }
    if (error instanceof ModelNoPrivateServiceError) return jsonError("model_unavailable", 503, error.reason);
    return jsonError("model_unavailable", 503);
  }
  if (error instanceof ModelOutputError) {
    if (error.providerId === "builtin") {
      return jsonError("builtin_model_unavailable", 503, new BuiltinModelError("failed").message);
    }
    const reasons = new Set(["truncated", "empty_content", "envelope_not_json", "invalid_output"]);
    console.warn("[gloss] model output rejected:", reasons.has(error.reason) ? error.reason : "invalid_output");
    return jsonError("model_unavailable", 502);
  }

  // Next signals prerender bail-outs and redirects by throwing; those must
  // reach the framework, not become a 500.
  unstable_rethrow(error);
  logUnexpected(error);
  return jsonError("internal");
}

// Unexpected exceptions may contain learner text or credentials from a lower
// layer. Never log their message, stack or arbitrary object fields.
function logUnexpected(error: unknown): void {
  if (!(error instanceof Error)) {
    console.error("[gloss] unexpected non-error thrown:", typeof error);
    return;
  }
  console.error("[gloss] unexpected server error");
}
