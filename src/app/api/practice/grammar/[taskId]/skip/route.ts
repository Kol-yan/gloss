import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk } from "@/server/http";
import { skipRewrite } from "@/server/grammar/rewrite";

export async function POST(_request: Request, context: { params: Promise<{ taskId: string }> }) {
  try {
    const learner = await requireLearner();
    const { taskId } = await context.params;
    skipRewrite(learner, taskId);
    return jsonOk({ skipped: true });
  } catch (error) {
    return errorResponse(error);
  }
}
