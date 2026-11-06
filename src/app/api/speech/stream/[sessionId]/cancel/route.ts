import { requireLearner } from "@/server/auth/request";
import { jsonError, jsonOk } from "@/server/http";
import {
  cancelSpeechStream,
  requestHasAllowedOrigin,
  sessionFingerprintFromRequest,
  speechStreamErrorResponse,
} from "@/server/dictation/stream";

export async function POST(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
): Promise<Response> {
  if (!requestHasAllowedOrigin(request)) return jsonError("invalid_request", 403);
  try {
    const learner = await requireLearner();
    const fingerprint = sessionFingerprintFromRequest(request);
    const { sessionId } = await context.params;
    return jsonOk(await cancelSpeechStream(sessionId, learner, fingerprint), 202);
  } catch (error) {
    return speechStreamErrorResponse(error);
  }
}
