import { Evaluation, SubmitAttemptRequest } from "@/shared/contracts";
import { readBoundedJson } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { submitAttempt } from "@/server/practice/attempts";
import { providerAccessFromRequest } from "@/server/models/access";

export async function POST(request: Request, context: { params: Promise<{ attemptId: string }> }) {
  try {
    const learner = await requireLearner();
    const { attemptId } = await context.params;

    let input: SubmitAttemptRequest;
    try {
      input = SubmitAttemptRequest.parse(await readBoundedJson(request));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }

    return jsonOk(Evaluation.parse(await submitAttempt(learner, attemptId, input, {
      providerAccess: providerAccessFromRequest(request, learner),
    })));
  } catch (error) {
    return errorResponse(error);
  }
}
