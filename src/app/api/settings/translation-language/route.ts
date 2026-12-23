import { TranslationLanguageRequest, TranslationLanguageResponse } from "@/shared/contracts";
import { readBoundedText } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { recordTranslationLanguage } from "@/server/learning/onboarding/word-check";

const MAX_BODY_BYTES = 1024;

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();
    const raw = await readBoundedText(request, MAX_BODY_BYTES);
    let input;
    try {
      input = TranslationLanguageRequest.parse(JSON.parse(raw));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    return jsonOk(TranslationLanguageResponse.parse({
      translationLanguage: recordTranslationLanguage(learner.id, input.translationLanguage),
    }));
  } catch (error) {
    return errorResponse(error);
  }
}
