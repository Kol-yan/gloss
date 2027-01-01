import { DictationResponse } from "@/shared/contracts";
import { scheduleAfterResponse } from "@/server/after-response";
import { requireLearner } from "@/server/auth/request";
import { BodyTooLargeError, readBoundedBody } from "@/server/bounded-body";
import { dictate } from "@/server/dictation/service";
import { recordDictationWordUses, recordSpeechEvidence } from "@/server/learning/service";
import { errorResponse, jsonError, jsonOk } from "@/server/http";
import { providerAccessForRequest, type RecordedSpeechRoute } from "@/server/models/access";
import { modelRequestClient } from "@/server/usage/request-telemetry";
import { MAX_DICTATION_UPLOAD_BYTES, MAX_DICTATION_WAV_BYTES } from "@/server/practice/wav";

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();

    // A declared length is required, so oversized uploads are refused before
    // a single byte is read; the stream is still counted while reading.
    const declared = request.headers.get("content-length");
    if (declared === null || !/^\d+$/.test(declared)) return jsonError("invalid_request");
    if (Number(declared) > MAX_DICTATION_UPLOAD_BYTES) return jsonError("invalid_request", 413);
    const contentType = request.headers.get("content-type") ?? "";
    if (!/^multipart\/form-data\s*;/i.test(contentType)) return jsonError("invalid_request");

    let audio: Uint8Array;
    let speechRoute: RecordedSpeechRoute | undefined;
    try {
      const body = await readBoundedBody(request, MAX_DICTATION_UPLOAD_BYTES);
      const form = await new Response(body as Uint8Array<ArrayBuffer>, {
        headers: { "content-type": contentType },
      }).formData();
      const route = form.get("speechRoute");
      if (route !== null && route !== "primary" && route !== "fallback") return jsonError("invalid_request");
      speechRoute = route ?? undefined;
      const file = form.get("audio");
      if (!(file instanceof Blob)) return jsonError("invalid_request");
      if (file.size > MAX_DICTATION_WAV_BYTES) return jsonError("invalid_request", 413);
      audio = new Uint8Array(await file.arrayBuffer());
    } catch (error) {
      if (error instanceof BodyTooLargeError) return jsonError("invalid_request", 413);
      return jsonError("invalid_request");
    }

    const result = await dictate(learner, audio, {
      providerAccess: providerAccessForRequest(learner, request),
      client: modelRequestClient(request.headers.get("x-gloss-client")),
      signal: request.signal,
      speechRoute,
    });
    // Validate the public shape before registering deferred work, so an
    // invalid response can never leave evidence behind.
    const response = DictationResponse.parse(result);
    const evidence = result.evidence;
    // Counted words are needed in this response, so their compact word-only
    // records are written synchronously. Expression-specific evidence stays
    // deferred and cannot delay or break dictation.
    if (evidence && !request.signal.aborted) {
      const rawEvidence = { ...evidence, finalText: evidence.rawText };
      try {
        response.countedWords = recordDictationWordUses(learner, rawEvidence);
      } catch {
        response.countedWords = [];
      }
      scheduleAfterResponse(async () => {
        try {
          if (request.signal.aborted) return;
          const current = await requireLearner();
          if (current.id !== learner.id) return;
          recordSpeechEvidence(current, rawEvidence);
        } catch {
          // Never surface evidence failures or log transcript content.
        }
      });
    }
    return jsonOk(response);
  } catch (error) {
    return errorResponse(error);
  }
}
