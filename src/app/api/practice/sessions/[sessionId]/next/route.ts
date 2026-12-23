import { after } from "next/server";
import { PracticeSessionNextResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk } from "@/server/http";
import { logPracticeFailure } from "@/server/practice/log";
import { preparationAccess } from "@/server/practice/preparation-access";
import { continuePracticePreparation, hasPreparationWork, practiceSessionReadiness, waitForPracticeExercise } from "@/server/practice/sessions";

export async function GET(request: Request, context: { params: Promise<{ sessionId: string }> }) {
  try {
    const learner = await requireLearner();
    const { sessionId } = await context.params;
    // Preparation starts here and not after the response: a word added to an
    // open round, or a restarted server, has nothing else to start it, and the
    // learner is waiting now. Without a key, a round that has started goes on
    // with stand-ins.
    const providerAccess = hasPreparationWork(learner.id, sessionId) ? preparationAccess(
      learner, request, practiceSessionReadiness(learner.id, sessionId).canStart,
    ) : null;
    if (providerAccess) {
      const work = continuePracticePreparation(learner.id, sessionId, providerAccess)
        .catch((error: unknown) => logPracticeFailure("continue_preparation", error, { sessionId }));
      after(() => work);
    }
    const next = PracticeSessionNextResponse.parse(await waitForPracticeExercise(
      learner.id, sessionId, { preparing: Boolean(providerAccess), signal: request.signal },
    ));
    return jsonOk(next);
  } catch (error) {
    return errorResponse(error);
  }
}
