import { after } from "next/server";
import { PracticeSessionNextResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk } from "@/server/http";
import { providerAccessForRequest } from "@/server/models/access";
import { continuePracticePreparation, hasPreparationWork, nextPracticeExercise } from "@/server/practice/sessions";

export async function GET(request: Request, context: { params: Promise<{ sessionId: string }> }) {
  try {
    const learner = await requireLearner();
    const { sessionId } = await context.params;
    const next = PracticeSessionNextResponse.parse(nextPracticeExercise(learner.id, sessionId));
    // A word added to an open round after it was fully prepared has nothing else to start its
    // preparation: the learner waiting here would otherwise wait forever.
    if (next.status === "waiting" && hasPreparationWork(learner.id, sessionId)) {
      const providerAccess = providerAccessForRequest(learner, request);
      after(async () => continuePracticePreparation(learner.id, sessionId, providerAccess));
    }
    return jsonOk(next);
  } catch (error) {
    return errorResponse(error);
  }
}
