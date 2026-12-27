import { after } from "next/server";
import { PracticeSessionReadiness } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk } from "@/server/http";
import { preparationAccess } from "@/server/practice/preparation-access";
import { continuePracticePreparation, hasPreparationWork, practiceSessionReadiness, startPracticeRound } from "@/server/practice/sessions";

export async function GET(request: Request, context: { params: Promise<{ sessionId: string }> }) {
  try {
    const learner = await requireLearner();
    const { sessionId } = await context.params;
    const providerAccess = hasPreparationWork(learner.id, sessionId) ? preparationAccess(learner, request) : null;
    startPracticeRound(learner.id, sessionId, { preparing: Boolean(providerAccess) });
    if (providerAccess && hasPreparationWork(learner.id, sessionId)) {
      after(async () => continuePracticePreparation(learner.id, sessionId, providerAccess));
    }
    return jsonOk(PracticeSessionReadiness.parse(practiceSessionReadiness(learner.id, sessionId)));
  } catch (error) {
    return errorResponse(error);
  }
}
