import { PracticeSessionHintRequest, PracticeSessionHintResponse } from "@/shared/contracts";
import { readBoundedJson } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { getPracticeHint } from "@/server/practice/sessions";

export async function POST(request: Request, context: { params: Promise<{ sessionId: string }> }) {
  try {
    const learner = await requireLearner();
    const { sessionId } = await context.params;
    let input: PracticeSessionHintRequest;
    try {
      input = PracticeSessionHintRequest.parse(await readBoundedJson(request));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    return jsonOk(PracticeSessionHintResponse.parse(getPracticeHint(learner.id, sessionId, input.exerciseId)));
  } catch (error) {
    return errorResponse(error);
  }
}
