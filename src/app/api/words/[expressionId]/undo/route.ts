import { WordStatusResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk } from "@/server/http";
import { undoWordMove } from "@/server/learning/priority";

// Puts a word back where the server saw it before its last hand move. The
// request carries no state: the server holds the snapshot.
export async function POST(_request: Request, context: { params: Promise<{ expressionId: string }> }) {
  try {
    const learner = await requireLearner();
    const { expressionId } = await context.params;
    const result = undoWordMove({ learnerId: learner.id, expressionId });
    return jsonOk(WordStatusResponse.parse(result));
  } catch (error) {
    return errorResponse(error);
  }
}
