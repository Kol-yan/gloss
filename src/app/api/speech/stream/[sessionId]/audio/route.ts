import { requireLearner } from "@/server/auth/request";
import { BodyTooLargeError, readBoundedBody } from "@/server/bounded-body";
import { jsonError, jsonOk } from "@/server/http";
import {
  acceptSpeechStreamAudio,
  beginSpeechStreamAudio,
  releaseSpeechStreamAudio,
  requestHasAllowedOrigin,
  sessionFingerprintFromRequest,
  speechStreamErrorResponse,
  SPEECH_STREAM_MAX_AUDIO_FRAME_BYTES,
} from "@/server/dictation/stream";

export async function POST(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
): Promise<Response> {
  if (!requestHasAllowedOrigin(request)) return jsonError("invalid_request", 403);
  const declared = request.headers.get("content-length");
  if (!declared || !/^\d+$/.test(declared)) return jsonError("invalid_request");
  if (Number(declared) < 1 || Number(declared) > SPEECH_STREAM_MAX_AUDIO_FRAME_BYTES) {
    return jsonError("invalid_request", 413);
  }
  if ((request.headers.get("content-type") ?? "").toLowerCase() !== "application/octet-stream") {
    return jsonError("invalid_request");
  }

  let lease: ReturnType<typeof beginSpeechStreamAudio> | null = null;
  try {
    const learner = await requireLearner();
    const fingerprint = sessionFingerprintFromRequest(request);
    const { sessionId } = await context.params;
    const sequenceHeader = request.headers.get("x-audio-sequence");
    if (!sequenceHeader || !/^\d+$/.test(sequenceHeader)) return jsonError("invalid_request");
    const sequence = Number(sequenceHeader);
    if (!Number.isSafeInteger(sequence)) return jsonError("invalid_request");
    lease = beginSpeechStreamAudio(sessionId, learner, fingerprint, sequence);
    const bytes = await readBoundedBody(request, SPEECH_STREAM_MAX_AUDIO_FRAME_BYTES);
    if (bytes.byteLength !== Number(declared)) return jsonError("invalid_request");
    return jsonOk(await acceptSpeechStreamAudio(lease, bytes), 202);
  } catch (error) {
    if (error instanceof BodyTooLargeError) return jsonError("invalid_request", 413);
    return speechStreamErrorResponse(error);
  } finally {
    if (lease) releaseSpeechStreamAudio(lease);
  }
}
