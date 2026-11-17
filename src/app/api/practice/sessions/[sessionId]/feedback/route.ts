import { PracticeSessionFeedbackRequest, PracticeSessionFeedbackResponse } from "@/shared/contracts";
import { readBoundedJson } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { recordPracticeFeedback } from "@/server/practice/sessions";

export async function POST(request: Request, context: { params: Promise<{ sessionId: string }> }) {
  try {
    const learner = await requireLearner();
    const { sessionId } = await context.params;
    let input: PracticeSessionFeedbackRequest;
    try {
      input = PracticeSessionFeedbackRequest.parse(await readBoundedJson(request));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    return jsonOk(PracticeSessionFeedbackResponse.parse(recordPracticeFeedback(learner.id, sessionId, input)));
  } catch (error) {
    return errorResponse(error);
  }
}
