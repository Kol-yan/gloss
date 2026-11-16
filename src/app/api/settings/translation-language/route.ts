import { TranslationLanguageRequest, TranslationLanguageResponse } from "@/shared/contracts";
import { isSameOriginPost } from "@/server/auth/origin";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk } from "@/server/http";
import { recordTranslationLanguage } from "@/server/learning/onboarding/word-check";

export async function POST(request: Request) {
  try {
    if (!isSameOriginPost(request)) return jsonError("invalid_request", 403);
    const learner = await requireLearner();
    const raw = await request.text();
    if (raw.length > 1024) return jsonError("invalid_request");
    let input;
    try {
      input = TranslationLanguageRequest.parse(JSON.parse(raw));
    } catch {
      return jsonError("invalid_request");
    }
    return jsonOk(TranslationLanguageResponse.parse({
      translationLanguage: recordTranslationLanguage(learner.id, input.translationLanguage),
    }));
  } catch (error) {
    return errorResponse(error);
  }
}
