import { scheduleAfterResponse } from "@/server/after-response";
import { requireLearner } from "@/server/auth/request";
import { jsonError, jsonOk } from "@/server/http";
import {
  pollSpeechStreamEvents,
  requestHasAllowedOrigin,
  sessionFingerprintFromRequest,
  speechStreamErrorResponse,
  takeSpeechEvidence,
} from "@/server/dictation/stream";
import { recordSpeechEvidence } from "@/server/learning/service";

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
    const result = await pollSpeechStreamEvents(
      sessionId,
      learner,
      fingerprint,
      after,
      waitMs,
      request.signal,
    );
    // The desktop client stops polling as soon as it sees Final, so this
    // response (not a later acknowledgement) is the delivery point. Journal
    // only after it has been sent; a replay finds nothing left to take.
    if (result.events.some((event) => event.type === "Final") && !request.signal.aborted) {
      scheduleAfterResponse(async () => {
        try {
          if (request.signal.aborted) return;
          const current = await requireLearner();
          if (current.id !== learner.id) return;
          const evidence = takeSpeechEvidence(sessionId, current, fingerprint);
          if (evidence) recordSpeechEvidence(current, evidence);
        } catch {
          // Evidence must never affect the delivered transcript.
        }
      });
    }
    return jsonOk(result);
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
