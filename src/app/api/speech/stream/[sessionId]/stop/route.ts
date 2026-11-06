import { SpeechStreamStopRequest } from "@/shared/contracts";
import { requireLearner } from "@/server/auth/request";
import { BodyTooLargeError, readBoundedBody } from "@/server/bounded-body";
import { InvalidRequestError } from "@/server/errors";
import { jsonError, jsonOk } from "@/server/http";
import {
  requestHasAllowedOrigin,
  sessionFingerprintFromRequest,
  speechStreamErrorResponse,
  stopSpeechStream,
} from "@/server/dictation/stream";

const MAX_CONTROL_BODY_BYTES = 1024;

export async function POST(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
): Promise<Response> {
  if (!requestHasAllowedOrigin(request)) return jsonError("invalid_request", 403);
  try {
    const learner = await requireLearner();
    const fingerprint = sessionFingerprintFromRequest(request);
    const { sessionId } = await context.params;
    let input: unknown;
    try {
      const body = await readBoundedBody(request, MAX_CONTROL_BODY_BYTES);
      input = JSON.parse(new TextDecoder().decode(body));
    } catch (error) {
      if (error instanceof BodyTooLargeError) return jsonError("invalid_request", 413);
      return jsonError("invalid_request");
    }
    const parsed = SpeechStreamStopRequest.safeParse(input);
    if (!parsed.success) throw new InvalidRequestError();
    return jsonOk(await stopSpeechStream(sessionId, learner, fingerprint, parsed.data), 202);
  } catch (error) {
    return speechStreamErrorResponse(error);
  }
}
