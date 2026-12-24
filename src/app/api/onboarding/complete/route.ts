import { createHash } from "node:crypto";
import { after } from "next/server";
import { readBoundedText } from "@/server/bounded-body";
import { ModelNotConfiguredError } from "@/server/models/errors";
import { providerAccessForRequest, type ProviderAccess } from "@/server/models/access";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk } from "@/server/http";
import { completeOnboarding } from "@/server/learning/onboarding/completion";
import {
  continuePracticePreparation,
  findActivePracticeSession,
  hasPreparationWork,
  preparePracticeSession,
} from "@/server/practice/sessions";
import { OnboardingCompletionRequest, OnboardingCompletionResponse } from "@/shared/contracts";

const MAX_BODY_BYTES = 128;

function onboardingPracticeRequestId(learnerId: string): string {
  const hex = createHash("sha256").update(`onboarding-practice:${learnerId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();
    const raw = await readBoundedText(request, MAX_BODY_BYTES);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return jsonError("invalid_request");
    }
    if (!OnboardingCompletionRequest.safeParse(body).success) {
      return jsonError("invalid_request");
    }

    completeOnboarding(learner.id);
    let providerAccess: ProviderAccess;
    try {
      providerAccess = providerAccessForRequest(learner, request);
    } catch (error) {
      // Onboarding is done either way; practice itself then asks for the key.
      if (!(error instanceof ModelNotConfiguredError)) throw error;
      return jsonOk(OnboardingCompletionResponse.parse({ completed: true }));
    }
    const session = findActivePracticeSession(learner.id) ?? preparePracticeSession(learner, {
      requestId: onboardingPracticeRequestId(learner.id),
    }, { providerAccess });
    if (session && hasPreparationWork(learner.id, session.sessionId)) {
      after(async () => continuePracticePreparation(learner.id, session.sessionId, providerAccess));
    }
    return jsonOk(OnboardingCompletionResponse.parse({ completed: true }));
  } catch (error) {
    return errorResponse(error);
  }
}
