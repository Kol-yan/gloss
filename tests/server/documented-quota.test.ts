import { describe, expect, it } from "vitest";
import { documentedQuotaAnswer } from "@/server/budget/provider-request";

function headers(remainingRequests?: string): Headers {
  const value = new Headers();
  if (remainingRequests !== undefined) value.set("x-ratelimit-remaining-requests", remainingRequests);
  return value;
}

describe("documented provider quota answers", () => {
  it("recognizes OpenRouter credits exhaustion from its documented limit source", () => {
    const body = JSON.stringify({ error: {
      code: 402,
      message: "Provider returned a documented credits limit.",
      metadata: { limit_source: "openrouter_credits" },
    } });
    expect(documentedQuotaAnswer("openrouter", 402, body)).toBe("openrouter_credits");
  });

  it("does not treat OpenRouter weight_exceeds_budget as exhausted credits", () => {
    const body = JSON.stringify({ error: {
      code: 402,
      metadata: { limit_source: "openrouter_credits", reason: "weight_exceeds_budget" },
    } });
    expect(documentedQuotaAnswer("openrouter", 402, body)).toBeNull();
  });

  it("does not treat undocumented OpenRouter 402 messages as credit exhaustion", () => {
    const body = JSON.stringify({ error: { code: 402, message: "Insufficient credits." } });
    expect(documentedQuotaAnswer("openrouter", 402, body)).toBeNull();
  });

  it("recognizes Gemini prepay exhaustion by the documented payment_required code", () => {
    const body = JSON.stringify({ error: { code: "payment_required" } });
    expect(documentedQuotaAnswer("gemini-compatible", 402, body)).toBe("gemini_prepaid_credits");
  });

  it("recognizes Gemini daily quota but not its documented temporary rate limits", () => {
    expect(documentedQuotaAnswer("gemini-compatible", 429,
      JSON.stringify({ error: { code: "quota_exceeded" } }))).toBe("gemini_daily_quota");
    expect(documentedQuotaAnswer("gemini-compatible", 429,
      JSON.stringify({ error: { code: "rate_limit_exceeded" } }))).toBeNull();
    expect(documentedQuotaAnswer("gemini-compatible", 429,
      JSON.stringify({ error: { code: "too_many_requests" } }))).toBeNull();
  });

  it("recognizes the documented Groq monthly spend cap", () => {
    const body = JSON.stringify({ error: { code: "blocked_api_access" } });
    expect(documentedQuotaAnswer("groq", 400, body)).toBe("groq_monthly_spend_limit");
  });

  it("recognizes Groq daily exhaustion only when the documented remaining header is zero", () => {
    expect(documentedQuotaAnswer("groq", 429, "", headers("0"))).toBe("groq_daily_request_quota");
    expect(documentedQuotaAnswer("groq", 429, "", headers("12"))).toBeNull();
    expect(documentedQuotaAnswer("groq", 429, "", headers())).toBeNull();
  });

  it("does not treat Meta billing setup errors as documented quota exhaustion", () => {
    const body = JSON.stringify({ error: {
      message: "Billing account issue.",
      type: "billing_error",
      code: "billing_not_configured",
    } });
    expect(documentedQuotaAnswer("meta", 402, body)).toBeNull();
  });
});
