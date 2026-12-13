import { GrammarRewriteAnswerRequest, GrammarRewriteAnswerResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { readBoundedJson } from "@/server/bounded-body";
import { errorResponse, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { answerRewrite } from "@/server/grammar/rewrite";

export async function POST(request: Request, context: { params: Promise<{ taskId: string }> }) {
  try {
    const learner = await requireLearner();
    const { taskId } = await context.params;
    let input: GrammarRewriteAnswerRequest;
    try {
      input = GrammarRewriteAnswerRequest.parse(await readBoundedJson(request));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    return jsonOk(GrammarRewriteAnswerResponse.parse(answerRewrite(learner, taskId, input.answer)));
  } catch (error) {
    return errorResponse(error);
  }
}
