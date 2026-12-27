import { after } from "next/server";
import {
  PracticeSessionActiveResponse,
  PracticeSessionPrepareRequest,
  PracticeSessionReadiness,
} from "@/shared/contracts";
import { readBoundedJson } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { preparationAccess } from "@/server/practice/preparation-access";
import {
  continuePracticePreparation,
  findActivePracticeSession,
  hasPreparationWork,
  preparePracticeSession,
  practiceSessionReadiness,
  startPracticeRound,
} from "@/server/practice/sessions";

export async function GET(request: Request) {
  try {
    const learner = await requireLearner();
    const session = findActivePracticeSession(learner.id);
    if (session && hasPreparationWork(learner.id, session.sessionId)) {
      const providerAccess = preparationAccess(learner, request);
      if (providerAccess) after(async () => continuePracticePreparation(learner.id, session.sessionId, providerAccess));
    }
    return jsonOk(PracticeSessionActiveResponse.parse({ session }));
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();
    let input: PracticeSessionPrepareRequest;
    try {
      input = PracticeSessionPrepareRequest.parse(await readBoundedJson(request));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    const providerAccess = preparationAccess(learner, request);
    const readiness = preparePracticeSession(learner, input, { providerAccess: providerAccess ?? undefined });
    if (!providerAccess && readiness.status === "preparing") {
      startPracticeRound(learner.id, readiness.sessionId, { preparing: false });
      return jsonOk(PracticeSessionReadiness.parse(practiceSessionReadiness(learner.id, readiness.sessionId)));
    }
    if (providerAccess && (readiness.status === "preparing" || (readiness.status === "ready" && readiness.ready < readiness.total))) {
      after(async () => continuePracticePreparation(learner.id, readiness.sessionId, providerAccess));
    }
    return jsonOk(PracticeSessionReadiness.parse(readiness));
  } catch (error) {
    return errorResponse(error);
  }
}
