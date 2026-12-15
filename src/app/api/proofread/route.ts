import { requireTextEpoch } from "@/server/privacy/text-epoch";
import { ProofreadRequest, ProofreadResponse } from "@/shared/contracts";
import { readBoundedText } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { proofread } from "@/server/proofread/service";
import { providerAccessForLearner } from "@/server/models/access";
import { modelRequestClient } from "@/server/usage/request-telemetry";

// The text is capped at 6000 UTF-16 units; this also caps its JSON envelope.
const MAX_BODY_BYTES = 100_000;

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();

    let input: ProofreadRequest;
    try {
      const raw = await readBoundedText(request, MAX_BODY_BYTES);
      input = ProofreadRequest.parse(JSON.parse(raw));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }

    requireTextEpoch(learner.id, input.knownEpoch);
    return jsonOk(ProofreadResponse.parse(await proofread(learner, input, {
      providerAccess: providerAccessForLearner(learner),
      client: modelRequestClient(request.headers.get("x-gloss-client")),
    })));
  } catch (error) {
    return errorResponse(error);
  }
}
