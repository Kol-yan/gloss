import { MAX_TEXT_LENGTH, WritingEvidenceRequest, WritingEvidenceResponse } from "@/shared/contracts";
import { readBoundedText } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { recordWriting } from "@/server/learning/service";

const MAX_BODY_BYTES = MAX_TEXT_LENGTH * 64 + 1000;

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();
    let input: WritingEvidenceRequest;
    try {
      const raw = await readBoundedText(request, MAX_BODY_BYTES);
      input = WritingEvidenceRequest.parse(JSON.parse(raw));
    } catch (error) { return requestBodyErrorResponse(error); }
    return jsonOk(WritingEvidenceResponse.parse(recordWriting(learner, input)));
  } catch (error) { return errorResponse(error); }
}
