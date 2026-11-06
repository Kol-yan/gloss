import { SpeechStreamStartRequest } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { BodyTooLargeError, readBoundedBody } from "@/server/bounded-body";
import { InvalidRequestError } from "@/server/errors";
import { jsonError, jsonOk } from "@/server/http";
import {
  requestHasAllowedOrigin,
  sessionFingerprintFromRequest,
  speechStreamErrorResponse,
  startSpeechStream,
} from "@/server/dictation/stream";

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
      if (error instanceof BodyTooLargeError) return jsonError("invalid_request", 413);
      return jsonError("invalid_request");
    }
    const parsed = SpeechStreamStartRequest.safeParse(input);
    if (!parsed.success) throw new InvalidRequestError();
    return jsonOk(await startSpeechStream(learner, fingerprint, parsed.data), 201);
  } catch (error) {
    return speechStreamErrorResponse(error);
  }
}
