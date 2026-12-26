import { PrivateTextRequest, PrivateTextResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { readBoundedText } from "@/server/bounded-body";
import { errorResponse, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { keepsSecrets, saveKeepsSecrets } from "@/server/privacy/secret-filter";

export async function GET() {
  try {
    const learner = await requireLearner();
    return jsonOk(PrivateTextResponse.parse({ keepSecrets: keepsSecrets(learner.id) }));
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const learner = await requireLearner();
    let input;
    try {
      input = PrivateTextRequest.parse(JSON.parse(await readBoundedText(request, 256)));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    saveKeepsSecrets(learner.id, input.keepSecrets);
    return jsonOk(PrivateTextResponse.parse({ keepSecrets: keepsSecrets(learner.id) }));
  } catch (error) {
    return errorResponse(error);
  }
}
