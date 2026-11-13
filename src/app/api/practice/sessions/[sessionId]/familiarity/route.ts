import { PracticeSessionFamiliarityRequest, PracticeSessionFamiliarityResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk } from "@/server/http";
import { recordPracticeFamiliarity } from "@/server/practice/sessions";

export async function POST(request: Request, context: { params: Promise<{ sessionId: string }> }) {
  try {
    const learner = await requireLearner();
    const { sessionId } = await context.params;
    let input: PracticeSessionFamiliarityRequest;
    try {
      input = PracticeSessionFamiliarityRequest.parse(await request.json());
    } catch {
      return jsonError("invalid_request");
    }
    return jsonOk(PracticeSessionFamiliarityResponse.parse(recordPracticeFamiliarity(learner.id, sessionId, input)));
  } catch (error) {
    return errorResponse(error);
  }
}
