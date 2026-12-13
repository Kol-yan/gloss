import { EdgeWordsResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk } from "@/server/http";
import { edgeWords } from "@/server/learning/edge-words";

export async function GET() {
  try {
    const learner = await requireLearner();
    return jsonOk(EdgeWordsResponse.parse(edgeWords(learner)));
  } catch (error) {
    return errorResponse(error);
  }
}
