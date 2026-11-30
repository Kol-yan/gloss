import { WordStatusRequest, WordStatusResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { readBoundedJson } from "@/server/bounded-body";
import { errorResponse, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { setWordStatus } from "@/server/learning/priority";

export async function POST(request: Request, context: { params: Promise<{ expressionId: string }> }) {
  try {
    const learner = await requireLearner();
    const { expressionId } = await context.params;
    let input: WordStatusRequest;
    try {
      input = WordStatusRequest.parse(await readBoundedJson(request));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    const result = setWordStatus({ learnerId: learner.id, expressionId, status: input.status });
    return jsonOk(WordStatusResponse.parse(result));
  } catch (error) {
    return errorResponse(error);
  }
}
