import { DictationEditingRequest, type DictationEditingResponse } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { readBoundedText } from "@/server/bounded-body";
import { readDictationEditing, saveDictationEditing } from "@/server/dictation/settings";
import { errorResponse, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { readCheckResult } from "@/server/models/check-results";
import { readProviderKey } from "@/server/models/key-store";
import { keyFingerprint } from "@/server/models/provider-model-list";
import { choiceForTask, readModelPreferences } from "@/server/models/settings";

function withModelCheck(learnerId: string, settings: DictationEditingResponse): DictationEditingResponse {
  const choice = settings.model ?? choiceForTask(readModelPreferences(learnerId), "writing").primary;
  if (!choice) return settings;
  const key = readProviderKey(learnerId, choice.provider);
  const result = key && readCheckResult(learnerId, keyFingerprint(key), choice.provider, choice.model);
  return result ? { ...settings, modelCheck: { choice, result } } : settings;
}

export async function GET() {
  try {
    const { id } = await requireLearner();
    return jsonOk(withModelCheck(id, readDictationEditing(id)));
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
    return jsonOk(withModelCheck(learner.id, saveDictationEditing(learner.id, input)));
  } catch (error) {
    return errorResponse(error);
  }
}
