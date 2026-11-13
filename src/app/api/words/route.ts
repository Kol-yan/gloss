import { WordsResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk } from "@/server/http";
import { listWords } from "@/server/learning/words";

export async function GET() {
  try {
    const learner = await requireLearner();
    return jsonOk(WordsResponse.parse(listWords(learner)));
  } catch (error) {
    return errorResponse(error);
  }
}
