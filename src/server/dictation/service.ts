// Dictation transcribes the recording, then edits the result if available.
import { createHash } from "node:crypto";
import type { DictationEditingResponse, DictationResponse } from "@/shared/contracts";
import type { Learner } from "../auth/sessions";
import { closeFailedCall, reserve, settle } from "../budget";
import { getConfig, type AppConfig } from "../config";
import { getDb, immediate } from "../db";
import { speechDocumentId } from "./evidence";
import { cleanDictationFinal, editingFailed } from "./editing";
import type { ServerDeps } from "../deps";
import { InvalidRequestError } from "../errors";
import { newId } from "../ids";
import { textEpoch } from "../privacy/text-epoch";
import type { ModelRequestClient } from "../usage/request-telemetry";
import { resolveProviderAccess, speechModel, type RecordedSpeechRoute } from "../models/access";
import { transcribeWithAccess } from "../models/dispatch";
import { asrCostMicros } from "../models/prices";
import { InvalidWavError, parseWav } from "../practice/wav";
import { saveDictationHistory } from "./history";
import { readDictationEditing } from "./settings";

export interface DictationDeps extends ServerDeps {
  config?: AppConfig;
  // Originating client for the model request log; "unknown" when absent.
  client?: ModelRequestClient;
  signal?: AbortSignal;
  speechRoute?: RecordedSpeechRoute;
}

// The public response plus the raw evidence the route may journal after the
// response has been sent. `evidence` never leaves the server.
export interface DictationResult extends DictationResponse {
  evidence: { rawText: string; documentId: string } | null;
}

export { buildCleanupMessages, DICTATION_CLEANUP_VERSION, DICTATION_JSON_SCHEMA, parseCleanup } from "./cleanup-guard";
export { cleanDictationFinal } from "./editing";

export async function dictate(
  learner: Learner,
  audio: Uint8Array,
  deps: DictationDeps = {},
): Promise<DictationResult> {
  const config = deps.config ?? getConfig();
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const textEpochAtStart = textEpoch(learner.id, db);

  let info;
  try {
    info = parseWav(audio, true);
  } catch (error) {
    if (error instanceof InvalidWavError) throw new InvalidRequestError(error.message);
    throw error;
  }

  // Canonical bytes, not the upload envelope, identify one dictation. The
  // same upload replayed keeps the same identity; a new recording differs.
  const documentId = speechDocumentId(createHash("sha256").update(info.canonical).digest("hex"));
  const access = resolveProviderAccess(learner.id, deps.providerAccess, db);
  const model = speechModel(access, config, db, deps.speechRoute);
  const units = Math.ceil(info.seconds);
  // Throws for a model without a price: no cost bound, no call.
  const maxCostMicros = asrCostMicros(model, units);
  const telemetry = { client: deps.client ?? "unknown" as const, sentences: 0 };
  const reservation = immediate(
    (tx) =>
      reserve(
        { learnerId: learner.id, kind: "asrSeconds", role: "dictation_asr", requestId: `dictation:${newId()}`, units, maxCostMicros },
        { db: tx, now, config, telemetry },
      ),
    db,
  );

  // Durations only, so a slow path can be found without logging any content.
  const started = performance.now();
  let result;
  try {
    result = await transcribeWithAccess({ model, audio: info.canonical, purpose: "dictation" }, access, config, { reservation, db, now }, deps.speechRoute);
  } catch (error) {
    closeFailedCall(reservation.id, error, { db, now });
    throw error;
  }
  immediate((tx) => settle(reservation.id, maxCostMicros, { db: tx, now }), db);

  const transcribeMs = Math.round(performance.now() - started);
  const rawText = result.text.trim();
  const durationSeconds = info.seconds;
  if (!rawText) {
    console.info(`[gloss] dictation timings transcribe=${transcribeMs}ms cleanup=skipped`);
    return { text: "", rawText: "", cleaned: false, durationSeconds, countedWords: [], evidence: null };
  }

  const cleanupStarted = performance.now();
  let settings: DictationEditingResponse | undefined;
  try {
    settings = readDictationEditing(learner.id, db, access);
  } catch {
    console.info("[gloss] dictation editing fallback code=settings_unavailable");
  }
  let text: string | null = null;
  let reason: string | null = null;
  if (settings) {
    try {
      text = await cleanDictationFinal(learner.id, rawText, access, {
        config, db, now: deps.now ?? new Date(), signal: deps.signal,
        textEpoch: textEpochAtStart, settings, onFallback: (why) => { reason = why; },
        ...(deps.client ? { client: deps.client } : {}),
      });
    } catch {
      text = null;
    }
  }
  const cleanupMs = Math.round(performance.now() - cleanupStarted);
  console.info(`[gloss] dictation timings transcribe=${transcribeMs}ms cleanup=${cleanupMs}ms cleaned=${text !== null}`);
  const finalText = text ?? rawText;
  if (settings && !deps.signal?.aborted) {
    try {
      saveDictationHistory({
        learnerId: learner.id,
        recordingId: `batch:${documentId}`,
        rawText,
        finalText,
        level: settings.level,
        textEpoch: textEpochAtStart,
      }, { db, config, now: (deps.now ?? new Date()).getTime() });
    } catch {
      console.error("[gloss] dictation history write failed");
    }
  }
  return { text: finalText, rawText, cleaned: text !== null,
    ...(settings?.enabled && text === null && editingFailed(reason) ? { unedited: true } : {}), durationSeconds, countedWords: [], evidence: { rawText, documentId } };
}
