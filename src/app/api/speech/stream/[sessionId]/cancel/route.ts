import { requireLearner } from "@/server/auth/request";
import { jsonOk } from "@/server/http";
import {
  cancelSpeechStream,
  sessionFingerprintFromRequest,
  speechStreamErrorResponse,
} from "@/server/dictation/stream";

export async function POST(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
): Promise<Response> {
  try {
    const learner = await requireLearner();
    const fingerprint = sessionFingerprintFromRequest(request);
    const { sessionId } = await context.params;
    return jsonOk(await cancelSpeechStream(sessionId, learner, fingerprint), 202);
  } catch (error) {
    return speechStreamErrorResponse(error);
  }
}
