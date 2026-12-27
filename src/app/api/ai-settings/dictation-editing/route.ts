import { DictationEditingRequest, type DictationEditingResponse, type DictationEditingSettings } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { readBoundedText } from "@/server/bounded-body";
import { DICTATION_LEVEL_INSTRUCTIONS } from "@/server/dictation/cleanup-guard";
import { readDictationEditing, saveDictationEditing } from "@/server/dictation/settings";
import { errorResponse, jsonOk, requestBodyErrorResponse } from "@/server/http";

const answer = (settings: DictationEditingSettings) =>
  jsonOk<DictationEditingResponse>({ ...settings, fixedInstructions: DICTATION_LEVEL_INSTRUCTIONS });

export async function GET() {
  try {
    return answer(readDictationEditing((await requireLearner()).id));
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const learner = await requireLearner();
    let input;
    try {
      input = DictationEditingRequest.parse(JSON.parse(await readBoundedText(request, 16 * 1024)));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    return answer(saveDictationEditing(learner.id, input));
  } catch (error) {
    return errorResponse(error);
  }
}
