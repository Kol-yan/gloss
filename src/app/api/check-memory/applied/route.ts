import { CheckMemoryAppliedRequest } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { readBoundedText } from "@/server/bounded-body";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { recordAppliedFix } from "@/server/sentence-cache/proofread-memory";

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();
    if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
      return jsonError("invalid_request");
    }
    let input;
    try {
      input = CheckMemoryAppliedRequest.parse(JSON.parse(await readBoundedText(request, 100_000)));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    return jsonOk({ derived: recordAppliedFix(learner, input) });
  } catch (error) {
    return errorResponse(error);
  }
}
