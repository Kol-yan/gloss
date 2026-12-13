import { GrammarPointsResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk } from "@/server/http";
import { listGrammarPoints } from "@/server/grammar/mistakes";

export async function GET() {
  try {
    const learner = await requireLearner();
    return jsonOk(GrammarPointsResponse.parse({ points: listGrammarPoints(learner) }));
  } catch (error) {
    return errorResponse(error);
  }
}
