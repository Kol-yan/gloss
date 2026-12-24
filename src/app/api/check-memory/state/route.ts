import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk } from "@/server/http";
import { checkMemoryState } from "@/server/sentence-cache/proofread-memory";

export async function GET() {
  try {
    const learner = await requireLearner();
    return jsonOk(checkMemoryState(learner));
  } catch (error) {
    return errorResponse(error);
  }
}
