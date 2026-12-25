import { WordStatusResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk } from "@/server/http";
import { restWord } from "@/server/learning/priority";

// "Show it less often": the word rests for a while. Undo goes through the undo
// route next to this one.
export async function POST(_request: Request, context: { params: Promise<{ expressionId: string }> }) {
  try {
    const learner = await requireLearner();
    const { expressionId } = await context.params;
    return jsonOk(WordStatusResponse.parse(restWord({ learnerId: learner.id, expressionId })));
  } catch (error) {
    return errorResponse(error);
  }
}
