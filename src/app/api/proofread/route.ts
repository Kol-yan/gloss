import { ProofreadRequest, ProofreadResponse } from "@/shared/contracts";
import { readBoundedText } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { proofread } from "@/server/proofread/service";
import { providerAccessFromRequest } from "@/server/models/access";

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

    return jsonOk(ProofreadResponse.parse(await proofread(learner, input, {
      providerAccess: providerAccessFromRequest(request, learner),
    })));
  } catch (error) {
    return errorResponse(error);
  }
}
