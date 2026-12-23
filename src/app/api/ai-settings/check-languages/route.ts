import { CheckLanguagesRequest, CheckLanguagesResponse } from "@/shared/contracts";
import { CHECK_LANGUAGES } from "@/shared/writing/check-languages";
import type { Learner } from "@/server/auth/sessions";
import { requireLearner } from "@/server/auth/request";
import { readBoundedText } from "@/server/bounded-body";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { readCheckLanguages, saveCheckLanguages } from "@/server/proofread/check-languages";
import { checkMemoryState } from "@/server/sentence-cache/proofread-memory";

function answer(learner: Learner) {
  return jsonOk(CheckLanguagesResponse.parse({
    languages: readCheckLanguages(learner.id), available: CHECK_LANGUAGES, ...checkMemoryState(learner),
  }));
}

export async function GET() {
  try {
    return answer(await requireLearner());
  } catch (error) {
    return errorResponse(error);
  }
}

// The extension saves this setting too, so the origin is not required to be
// our own page; a JSON body keeps other sites out, because the browser asks
// this server first and it never allows them.
export async function PUT(request: Request) {
  try {
    const learner = await requireLearner();
    if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
      return jsonError("invalid_request");
    }
    let input;
    try {
      input = CheckLanguagesRequest.parse(JSON.parse(await readBoundedText(request, 1024)));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    saveCheckLanguages(learner.id, input.languages);
    return answer(learner);
  } catch (error) {
    return errorResponse(error);
  }
}
