import { requireTextEpoch } from "@/server/privacy/text-epoch";
import { DetectRequest, DetectResponse, MAX_DETECT_TOTAL_TEXT_LENGTH, type DetectRequest as DetectRequestType } from "@/shared/contracts";
import { readBoundedText } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { detect } from "@/server/detect/service";
import { providerAccessForRequest } from "@/server/models/access";
import { modelRequestClient } from "@/server/usage/request-telemetry";

const MAX_BODY_BYTES = MAX_DETECT_TOTAL_TEXT_LENGTH * 16 + 20_000;

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();

    let input: DetectRequestType;
    try {
      const raw = await readBoundedText(request, MAX_BODY_BYTES);
      input = DetectRequest.parse(JSON.parse(raw));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }

    requireTextEpoch(learner.id, input.knownEpoch);
    return jsonOk(DetectResponse.parse(await detect(learner, input, {
      providerAccess: providerAccessForRequest(learner, request),
      client: modelRequestClient(request.headers.get("x-gloss-client")),
    })));
  } catch (error) {
    return errorResponse(error);
  }
}
