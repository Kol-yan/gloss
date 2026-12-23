import { z } from "zod";
import { ApiError, CefrLevel, OnboardingCompletionResponse, WordCheckAnswersResponse, WordCheckResponse, type OnboardingLevelGroup, type WordCheckAnswerInput } from "@/shared/contracts";
import type { ApiResult } from "@/features/api/client";
import { setupMessage } from "@/shared/provider-key-copy";
import { getAccessSnapshot, getRequestProviderKey } from "@/features/api/access-store";
import { livePracticeSessionClient } from "@/lib/practice-session-client";
import type { PracticeSessionPrepareRequest } from "@/shared/contracts";

// Word check answers are local; the final answer starts practice preparation.
async function request<S extends z.ZodType>(path: string, schema: S, body?: unknown, includeProviderKey = false): Promise<ApiResult<z.infer<S>>> {
  try {
    const providerKey = includeProviderKey ? getRequestProviderKey() : "";
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (providerKey) headers["X-Gloss-Provider-Key"] = providerKey;
    const response = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      credentials: "same-origin", cache: "no-store",
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const content: unknown = await response.json();
    if (providerKey && JSON.stringify(content)?.includes(providerKey)) {
      return { ok: false, code: "bad_response", message: "We couldn't save that. Please try again." };
    }
    if (!response.ok) {
      const failure = ApiError.safeParse(content);
      if (failure.success) {
        const { code, message } = failure.data.error;
        return { ok: false, code, message: setupMessage(code, getAccessSnapshot().session?.keySource) ?? (code === "internal" ? "We couldn't save that. Please try again." : message) };
      }
      return { ok: false, code: response.status === 401 ? "unauthorized" : "bad_response", message: "We couldn't save that. Please try again." };
    }
    const parsed = schema.safeParse(content);
    if (parsed.success) return { ok: true, data: parsed.data };
    return { ok: false, code: "bad_response", message: "We couldn't save that. Please try again." };
  } catch {
    return { ok: false, code: "network", message: "We couldn't connect. Check your connection and try again." };
  }
}

// Translation language is optional so older callers keep the original body;
// the onboarding Level screen always supplies it.
export const onboardingClient = {
  level: (level: OnboardingLevelGroup, translationLanguage?: string) =>
    request(
      "/api/onboarding/level",
      CefrLevel,
      translationLanguage === undefined ? { level } : { level, translationLanguage },
    ),
  round: () => request("/api/onboarding/word-check", WordCheckResponse),
  answer: (answers: WordCheckAnswerInput[]) => request("/api/onboarding/word-check", WordCheckAnswersResponse, { answers }),
  preparePractice: (input: PracticeSessionPrepareRequest) => livePracticeSessionClient.prepare(input),
  complete: () => request("/api/onboarding/complete", OnboardingCompletionResponse, {}, true),
};
export type OnboardingClient = typeof onboardingClient;
