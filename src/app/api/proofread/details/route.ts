import { ProofreadDetailsRequest, ProofreadDetailsResponse } from "@/shared/contracts";
import { readBoundedText } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { providerAccessForRequest } from "@/server/models/access";
import { modelRequestClient } from "@/server/usage/request-telemetry";
import { proofreadDetails } from "@/server/proofread/details";

const MAX_BODY_BYTES = 16_000;

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();
    if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
      return jsonError("invalid_request");
    }
    let input: ProofreadDetailsRequest;
    try {
      input = ProofreadDetailsRequest.parse(JSON.parse(await readBoundedText(request, MAX_BODY_BYTES)));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }

    const details = await proofreadDetails(
      learner.id,
      input,
      () => providerAccessForRequest(learner, request),
      { client: modelRequestClient(request.headers.get("x-gloss-client")) },
    );
    return jsonOk(ProofreadDetailsResponse.parse(details));
  } catch (error) {
    return errorResponse(error);
  }
}
