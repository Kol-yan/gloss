import { RecordMistakeRequest, RecordMistakeResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { readBoundedJson } from "@/server/bounded-body";
import { errorResponse, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { forgetMistake, recordMistake } from "@/server/grammar/mistakes";

// An accepted correction counts as one mistake. Nothing here calls a model.
export async function POST(request: Request) {
  try {
    const learner = await requireLearner();
    let input: RecordMistakeRequest;
    try {
      input = RecordMistakeRequest.parse(await readBoundedJson(request));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    return jsonOk(RecordMistakeResponse.parse(recordMistake(learner, input)));
  } catch (error) {
    return errorResponse(error);
  }
}

// Undo: the accepted correction was taken back, so it no longer counts.
export async function DELETE(request: Request) {
  try {
    const learner = await requireLearner();
    const suggestionId = new URL(request.url).searchParams.get("suggestionId") ?? "";
    if (suggestionId.length === 0 || suggestionId.length > 100) return jsonOk({ forgotten: false });
    forgetMistake(learner, suggestionId);
    return jsonOk({ forgotten: true });
  } catch (error) {
    return errorResponse(error);
  }
}
