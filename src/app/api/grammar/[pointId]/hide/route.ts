import { GrammarHideResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk } from "@/server/http";
import { hideGrammarPoint } from "@/server/grammar/mistakes";

// "Not for me": the point leaves practice and the list.
export async function POST(_request: Request, context: { params: Promise<{ pointId: string }> }) {
  try {
    const learner = await requireLearner();
    const { pointId } = await context.params;
    hideGrammarPoint(learner, pointId);
    return jsonOk(GrammarHideResponse.parse({ hidden: true }));
  } catch (error) {
    return errorResponse(error);
  }
}
