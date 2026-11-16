import { createHash } from "node:crypto";
import { after } from "next/server";
import { providerAccessFromRequest } from "@/server/models/access";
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
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return jsonError("invalid_request");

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
    const providerAccess = providerAccessFromRequest(request, learner);
    const session = findActivePracticeSession(learner.id) ?? preparePracticeSession(learner, {
      requestId: onboardingPracticeRequestId(learner.id),
    });
    if (session && hasPreparationWork(learner.id, session.sessionId)) {
      after(async () => continuePracticePreparation(learner.id, session.sessionId, providerAccess));
    }
    return jsonOk(OnboardingCompletionResponse.parse({ completed: true }));
  } catch (error) {
    return errorResponse(error);
  }
}
