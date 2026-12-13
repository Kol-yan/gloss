import { GrammarRewriteNextResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk } from "@/server/http";
import { rewriteForSession } from "@/server/grammar/rewrite";

// The session's one rewrite task, or none when no grammar point is due.
export async function GET(_request: Request, context: { params: Promise<{ sessionId: string }> }) {
  try {
    const learner = await requireLearner();
    const { sessionId } = await context.params;
    return jsonOk(GrammarRewriteNextResponse.parse({ task: rewriteForSession(learner, sessionId) }));
  } catch (error) {
    return errorResponse(error);
  }
}
