import { scheduleAfterResponse } from "@/server/after-response";
import { isSameOriginPost } from "@/server/auth/origin";
import { requireLearner } from "@/server/auth/request";
import { jsonError, jsonOk } from "@/server/http";
import {
  pollSpeechStreamEvents,
  peekSpeechEvidence,
  sessionFingerprintFromRequest,
  speechStreamErrorResponse,
  takeSpeechEvidence,
} from "@/server/dictation/stream";
import { recordDictationWordUses, recordSpeechEvidence } from "@/server/learning/service";

export async function GET(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
): Promise<Response> {
  // Reading events also counts the dictated words, so this read is checked like a change.
  if (!isSameOriginPost(request)) return jsonError("invalid_request", 403);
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
    // The desktop client stops polling as soon as it sees Final. Add counted
    // words before returning; keep expression-specific evidence deferred so a
    // cancellation can still revoke that journal write.
    const finalEvent = result.events.find((event) => event.type === "Final");
    if (finalEvent?.type === "Final" && !request.signal.aborted) {
      const evidence = peekSpeechEvidence(sessionId, learner, fingerprint);
      if (evidence) {
        try {
          finalEvent.countedWords = recordDictationWordUses(learner, {
            ...evidence,
            finalText: evidence.rawText,
          });
        } catch {
          finalEvent.countedWords = [];
        }
      }
      scheduleAfterResponse(async () => {
        try {
          if (request.signal.aborted) return;
          const current = await requireLearner();
          if (current.id !== learner.id) return;
          const evidence = takeSpeechEvidence(sessionId, current, fingerprint);
          if (evidence) recordSpeechEvidence(current, { ...evidence, finalText: evidence.rawText });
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
