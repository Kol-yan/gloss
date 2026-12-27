// What a provider's refusal means, from its own error pages. The answer body is
// read here and reduced to a status and a fixed code; it is never kept or shown.
// Pages checked December 26, 2026:
// https://developers.openai.com/api/docs/guides/error-codes
// https://openrouter.ai/docs/api_reference/errors-and-debugging
// https://ai.google.dev/gemini-api/docs/api-errors
// https://console.groq.com/docs/errors
// https://inference-docs.cerebras.ai/support/error
// https://docs.mistral.ai/resources/error-glossary
// https://api-docs.deepseek.com/quick_start/error_codes
// https://dev.meta.ai/docs/error-handling
// https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions
// https://docs.soniox.com/api-reference/errors

const OPENAI_CREDIT_CODES = new Set([
  "insufficient_quota", "credit_balance_exhausted", "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded", "api_key_spend_limit_exceeded", "organization_usage_limit_exceeded",
]);
const OPENROUTER_BUDGETS = new Set([
  "openrouter_key_limit", "openrouter_guardrail_budget", "openrouter_workspace_budget",
]);
// Providers whose pages give 402 one meaning: the account has no credit left.
const DOCUMENTED_402: ReadonlySet<string> = new Set(["cerebras", "deepseek", "mistral"]);

/** The status the answer stands for. Some providers send a general status and
 * tell the real reason in the body. */
export function answeredStatus(provider: string, status: number, bodyText: string): number {
  if (provider === "gemini-compatible" && status === 400 && /API[ _]KEY[ _](?:NOT[ _]VALID|INVALID)/i.test(bodyText)) return 401;
  if (provider === "openrouter" && status === 402 && /"openrouter_in_flight_budget"/.test(bodyText)) return 429;
  if (status !== 400) return status;
  let body: unknown;
  try { body = JSON.parse(bodyText); } catch { return status; }
  const item = Array.isArray(body) ? body[0] : body;
  if (!isRecord(item)) return status;
  const error = isRecord(item.error) ? item.error : item;
  const names = [error.code, error.type].map(String);
  const missing = names.some((name) => name === "model_not_found" || name === "invalid_model") ||
    (provider === "mistral" && names.includes("1500"));
  return missing ? 404 : status;
}

/** Whether a quota answer is a short limit on requests, not an empty balance. */
export function isRequestLimit(status: number, answerCode: string): boolean {
  return status === 429 && !answerCode.startsWith("openai_") && answerCode !== "quota_for_entity_exceeded";
}

export function documentedQuotaAnswer(
  provider: string,
  status: number,
  bodyText: string,
  headers?: Headers,
  operation?: "chat" | "asr",
): string | null {
  if (provider === "groq" && operation === "asr" && status === 429) return "groq_audio_rate_limit";
  if (provider === "groq" && status === 429 && headers?.get("x-ratelimit-remaining-requests")?.trim() === "0") {
    return "groq_daily_request_quota";
  }
  let body: unknown;
  try { body = JSON.parse(bodyText); } catch { return null; }
  if (!isRecord(body)) return null;
  const error = isRecord(body.error) ? body.error : {};
  if (provider === "soniox" && [402, 429].includes(status) &&
    ["organization_balance_exhausted", "organization_monthly_budget_exhausted",
      "project_monthly_budget_exhausted", "limit_exceeded"].includes(String(body.error_type ?? error.code))) {
    return String(body.error_type ?? error.code);
  }
  if (provider === "vercel" && [402, 429].includes(status) &&
    ["quota_for_entity_exceeded", "rate_limit_exceeded"].includes(String(error.code))) {
    return String(error.code);
  }
  if (provider === "vercel" && status === 402) return "vercel_no_credit";
  // OpenAI reports an empty balance and a reached spending limit as 429, like a
  // short rate limit; only the code tells them apart.
  if (provider === "openai" && status === 429) {
    const code = [error.code, error.type].map(String).find((value) => OPENAI_CREDIT_CODES.has(value));
    if (code) return `openai_${code}`;
  }
  if (DOCUMENTED_402.has(provider) && status === 402) return `${provider}_no_credit`;
  // A limit the person or their workspace set for the key.
  if (provider === "openrouter" && status === 403 && isRecord(error.metadata) &&
    OPENROUTER_BUDGETS.has(String(error.metadata.limit_source))) return String(error.metadata.limit_source);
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

export function documentedAvailabilityAnswer(provider: string, status: number, bodyText: string): string | null {
  if (provider === "groq" && [498, 500, 502, 503].includes(status)) return `groq_http_${status}`;
  if (status === 503) return `${provider}_service_unavailable`;
  if (provider === "soniox") {
    try {
      const body: unknown = JSON.parse(bodyText);
      if (isRecord(body)) {
        const errorType = String(body.error_type);
        if ((status === 500 && errorType === "internal_error") ||
          ["model_not_available", "service_unavailable"].includes(errorType)) {
          return errorType;
        }
      }
    } catch { /* Use the generic provider failure for non-JSON answers. */ }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
