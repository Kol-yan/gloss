import { SpeechStreamStartRequest } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { readBoundedBody } from "@/server/bounded-body";
import { InvalidRequestError } from "@/server/errors";
import { jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import {
  requestHasAllowedOrigin,
  sessionFingerprintFromRequest,
  speechStreamErrorResponse,
  startSpeechStream,
} from "@/server/dictation/stream";
import { modelRequestClient } from "@/server/usage/request-telemetry";

const MAX_START_BODY_BYTES = 4 * 1024;

export async function POST(request: Request): Promise<Response> {
  if (!requestHasAllowedOrigin(request)) return jsonError("invalid_request", 403);
  try {
    const learner = await requireLearner();
    const fingerprint = sessionFingerprintFromRequest(request);
    let input: unknown;
    try {
      const body = await readBoundedBody(request, MAX_START_BODY_BYTES);
      input = JSON.parse(new TextDecoder().decode(body));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    const parsed = SpeechStreamStartRequest.safeParse(input);
    if (!parsed.success) throw new InvalidRequestError();
    return jsonOk(await startSpeechStream(learner, fingerprint, parsed.data, {
      client: modelRequestClient(request.headers.get("x-gloss-client")),
    }), 201);
  } catch (error) {
    return speechStreamErrorResponse(error);
  }
}
