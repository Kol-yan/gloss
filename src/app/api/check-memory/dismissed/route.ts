import { CheckMemoryDismissRequest } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { readBoundedText } from "@/server/bounded-body";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { dismissFix, readDismissed } from "@/server/sentence-cache/decisions";

export async function GET(request: Request) {
  try {
    const learner = await requireLearner();
    const value = new URL(request.url).searchParams.get("since") ?? "0";
    const since = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(since)) return jsonError("invalid_request");
    return jsonOk(readDismissed(learner.id, since));
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();
    if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
      return jsonError("invalid_request");
    }
    let input;
    try {
      input = CheckMemoryDismissRequest.parse(JSON.parse(await readBoundedText(request, 1024)));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    return jsonOk(dismissFix(learner.id, input.decisionKey, input.knownEpoch));
  } catch (error) {
    return errorResponse(error);
  }
}
