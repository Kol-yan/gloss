import { OwnUseRequest, OwnUseResponse, TodayWordsResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk } from "@/server/http";
import { recordOwnUse, wordsOfTheDay } from "@/server/learning/today";

// Today's words with "used today" and the engine's reason, and the learned
// words the extension may count as own use.
export async function GET() {
  try {
    const learner = await requireLearner();
    return jsonOk(TodayWordsResponse.parse(wordsOfTheDay(learner)));
  } catch (error) {
    return errorResponse(error);
  }
}

// Own use found in the browser: word ids and a document id, never text.
export async function POST(request: Request) {
  try {
    const learner = await requireLearner();
    let input: OwnUseRequest;
    try {
      const raw = await request.text();
      if (raw.length > 16_000) return jsonError("invalid_request");
      input = OwnUseRequest.parse(JSON.parse(raw));
    } catch {
      return jsonError("invalid_request");
    }
    return jsonOk(OwnUseResponse.parse(recordOwnUse(learner, input)));
  } catch (error) {
    return errorResponse(error);
  }
}
