import { requireLearner } from "@/server/auth/request";
import { jsonError, jsonOk } from "@/server/http";
import {
  pollSpeechStreamEvents,
  requestHasAllowedOrigin,
  sessionFingerprintFromRequest,
  speechStreamErrorResponse,
} from "@/server/dictation/stream";

export async function GET(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
): Promise<Response> {
  if (!requestHasAllowedOrigin(request)) return jsonError("invalid_request", 403);
  try {
    const learner = await requireLearner();
    const fingerprint = sessionFingerprintFromRequest(request);
    const { sessionId } = await context.params;
    const url = new URL(request.url);
    const after = readQueryInteger(url.searchParams.get("after"), 0);
    const waitMs = readQueryInteger(url.searchParams.get("waitMs"), 20_000);
    if (after === null || waitMs === null) return jsonError("invalid_request");
    return jsonOk(await pollSpeechStreamEvents(
      sessionId,
      learner,
      fingerprint,
      after,
      waitMs,
      request.signal,
    ));
  } catch (error) {
    return speechStreamErrorResponse(error);
  }
}

function readQueryInteger(value: string | null, fallback: number): number | null {
  const raw = value ?? String(fallback);
  if (!/^\d+$/.test(raw)) return null;
  const number = Number(raw);
  return Number.isSafeInteger(number) ? number : null;
}
