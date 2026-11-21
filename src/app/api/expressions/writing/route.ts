import {
  AppLearningEventsRequest,
  AppLearningEventsResponse,
  MAX_TEXT_LENGTH,
  WritingEvidenceRequest,
  WritingEvidenceResponse,
} from "@/shared/contracts";
import { readBoundedText } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { recordAppLearningEvents, recordWriting } from "@/server/learning/service";

const MAX_BODY_BYTES = MAX_TEXT_LENGTH * 64 + 1000;

function isAppEventsBody(value: unknown): value is { events: unknown } {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, "events");
}

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();
    let body: unknown;
    try {
      body = JSON.parse(await readBoundedText(request, MAX_BODY_BYTES));
    } catch (error) { return requestBodyErrorResponse(error); }

    // The Mac app sends word ids, kinds, UTC days, optional occurrence times
    // and program kinds. The extension keeps its legacy document text path below.
    if (isAppEventsBody(body)) {
      let input: AppLearningEventsRequest;
      try { input = AppLearningEventsRequest.parse(body); }
      catch (error) { return requestBodyErrorResponse(error); }
      return jsonOk(AppLearningEventsResponse.parse(recordAppLearningEvents(learner, input)));
    }

    let input: WritingEvidenceRequest;
    try { input = WritingEvidenceRequest.parse(body); }
    catch (error) { return requestBodyErrorResponse(error); }
    return jsonOk(WritingEvidenceResponse.parse(recordWriting(learner, input)));
  } catch (error) { return errorResponse(error); }
}
