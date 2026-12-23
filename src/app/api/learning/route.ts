import { requireTextEpoch } from "@/server/privacy/text-epoch";
import { LearningRequest, LearningResponse, MAX_TEXT_LENGTH } from "@/shared/contracts";
import { readBoundedText } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { learning } from "@/server/learning/service";
import { providerAccessForRequest } from "@/server/models/access";
import { modelRequestClient } from "@/server/usage/request-telemetry";

const MAX_BODY_BYTES = MAX_TEXT_LENGTH * 8 + 1000;

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();
    let input: LearningRequest;
    try {
      const raw = await readBoundedText(request, MAX_BODY_BYTES);
      input = LearningRequest.parse(JSON.parse(raw));
    } catch (error) { return requestBodyErrorResponse(error); }
    requireTextEpoch(learner.id, input.knownEpoch);
    return jsonOk(LearningResponse.parse(await learning(learner, input, {
      providerAccess: providerAccessForRequest(learner, request),
      client: modelRequestClient(request.headers.get("x-gloss-client")),
    })));
  } catch (error) { return errorResponse(error); }
}
