import { DictionaryRequest, DictionaryResponse } from "@/shared/contracts";
import type { Learner } from "@/server/auth/sessions";
import { requireLearner } from "@/server/auth/request";
import { readBoundedText } from "@/server/bounded-body";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";
import { NotFoundError } from "@/server/errors";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { changeDictionary, readDictionary } from "@/server/proofread/dictionary";

// Two full lists of the longest words fit.
const MAX_BODY_BYTES = 2 * 1024 * 1024;

// The dictionary is shared on one computer only. Every other server answers
// "not found", so no client can hand it the words, whatever address it uses.
async function learnerOnThisComputer(): Promise<Learner> {
  const learner = await requireLearner();
  if (!isEmbeddedLocalModeActive(getConfig())) throw new NotFoundError();
  return learner;
}

const answer = (learner: Learner, words: string[]) => jsonOk(DictionaryResponse.parse({ id: learner.id, words }));

export async function GET() {
  try {
    const learner = await learnerOnThisComputer();
    return answer(learner, readDictionary(learner.id));
  } catch (error) {
    return errorResponse(error);
  }
}

// The extension changes the list too; see check-languages for why a JSON body
// is enough to keep other sites out.
export async function POST(request: Request) {
  try {
    const learner = await learnerOnThisComputer();
    if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
      return jsonError("invalid_request");
    }
    let input;
    try {
      input = DictionaryRequest.parse(JSON.parse(await readBoundedText(request, MAX_BODY_BYTES)));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    return answer(learner, changeDictionary(learner.id, input));
  } catch (error) {
    return errorResponse(error);
  }
}
