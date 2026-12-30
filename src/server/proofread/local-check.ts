import type { DatabaseSync } from "node:sqlite";
import { closeFailedCall, reserve, settle } from "../budget";
import type { AppConfig } from "../config";
import { immediate } from "../db";
import { ConflictError } from "../errors";
import { newId } from "../ids";
import { type TextRoute } from "../models/access";
import { chatWithRoute, type ModelCallReservationContext } from "../models/dispatch";
import { LocalModelError, ModelHttpError, ModelOutputError, ModelProviderPausedError, ModelTimeoutError } from "../models/errors";
import { LOCAL_MODEL_TIMEOUT_MS, LOCAL_PROVIDER, localProblemOf } from "../models/local-model";
import { BUILTIN_PROVIDER } from "../models/builtin/catalog";
import { isBuiltinFolderAway } from "../models/builtin/server";
import {
  LOCAL_PROOFREAD_MAX_CHARS, localProofreadMessages, localProofreadOutputLimit,
} from "../models/local-proofread-request";
import type { MetaChatResult } from "../models/meta";
import { requireTextEpoch } from "../privacy/text-epoch";
import type { ModelRequestTelemetry } from "../usage/request-telemetry";
import { localCorrection } from "./local-correction";
import { PROOFREAD_JSON_SCHEMA, type ProofreadOutput } from "./schema";

const DOWNGRADE_MS = 60 * 60 * 1000;
const MAX_DOWNGRADES = 256;
const legacyUntil = new Map<string, number>();

function routeKey(route: TextRoute): string {
  return JSON.stringify([route.baseUrl, route.model]);
}

export function rememberLegacyLocalProofread(route: TextRoute): void {
  const key = routeKey(route);
  legacyUntil.delete(key);
  legacyUntil.set(key, Date.now() + DOWNGRADE_MS);
  if (legacyUntil.size > MAX_DOWNGRADES) {
    const oldest = legacyUntil.keys().next().value;
    if (oldest !== undefined) legacyUntil.delete(oldest);
  }
}

export function canTryLocalProofread(route: TextRoute, misses: readonly string[]): boolean {
  return (route.provider === LOCAL_PROVIDER || route.provider === BUILTIN_PROVIDER) &&
    (route.provider === BUILTIN_PROVIDER || Boolean(route.baseUrl))
    && (legacyUntil.get(routeKey(route)) ?? 0) <= Date.now()
    && misses.every((text) => text.length <= LOCAL_PROOFREAD_MAX_CHARS);
}

type LocalCheck =
  | { answers: ProofreadOutput[]; result?: MetaChatResult; latencyMs: number }
  | { legacy: true; remember: boolean };

// Offline models get one short prompt per sentence. Each call uses its own
// zero-cost BYOK reservation and the same guarded transport as a JSON request.
export async function runLocalProofread(
  route: TextRoute, misses: readonly string[], withWords: boolean,
  deps: {
    db: DatabaseSync; config: AppConfig; now: Date; learnerId: string; epoch: number;
    telemetry: ModelRequestTelemetry; selection: NonNullable<ModelCallReservationContext["textSelection"]>;
    stillCurrent: () => boolean;
  },
): Promise<LocalCheck> {
  const { db, config, now, learnerId, epoch, selection } = deps;
  const started = performance.now();
  const signal = AbortSignal.timeout(LOCAL_MODEL_TIMEOUT_MS);
  const telemetry = { ...deps.telemetry, sentences: 1 };
  const answers: ProofreadOutput[] = [];
  let result: MetaChatResult | undefined;
  for (const text of misses) {
    if (signal.aborted) throw new LocalModelError("slow", Math.round(performance.now() - started));
    requireTextEpoch(learnerId, epoch, db);
    if (!deps.stillCurrent()) throw new ConflictError();
    const reservation = reserve({
      learnerId, requestId: newId(), kind: "proofread", role: "proofread", units: 1, maxCostMicros: 0,
    }, { db, config, now, telemetry });
    let corrected: string | undefined;
    try {
      result = await chatWithRoute({
        model: route.model, messages: localProofreadMessages(text), jsonSchema: PROOFREAD_JSON_SCHEMA,
        maxTokens: localProofreadOutputLimit(text), localProofread: true, signal,
      }, route, config, { db, now, telemetry, reservation, textEpoch: epoch,
        textSelection: { task: selection.task, primary: route } });
      corrected = result.content;
      immediate((tx) => settle(reservation.id, 0, { db: tx, now }), db);
      // An object is evidence of a formatting contract the small request
      // cannot use. Other unsuitable prose is simply dropped.
      if (corrected.trim() !== text && /^\s*(?:(?:\x60{3}(?:json)?\s*)?\{\s*"|sure!|(?:here is|here's) the corrected\b)/iu.test(corrected)) {
        return { legacy: true, remember: true };
      }
    } catch (error) {
      if (error instanceof ModelOutputError) {
        immediate((tx) => settle(reservation.id, 0, { db: tx, now }), db);
        if (error.reason === "reasoning_content") return { legacy: true, remember: true };
        if (error.reason !== "truncated" && error.reason !== "empty_content") throw error;
      } else {
        closeFailedCall(reservation.id, error, { db, now });
        if (error instanceof ModelHttpError && [400, 415, 422].includes(error.status)) {
          return { legacy: true, remember: true };
        }
        const problem = localProblemOf(error);
        if (selection.fallback && (problem || error instanceof ModelProviderPausedError || isBuiltinFolderAway(error))) {
          return { legacy: true, remember: false };
        }
        if (problem) {
          const latency = error instanceof ModelTimeoutError || error instanceof ModelHttpError ? error.latencyMs : 0;
          throw new LocalModelError(problem, latency);
        }
        throw error;
      }
    }
    const correction = corrected === undefined ? null : localCorrection(text, corrected);
    answers.push({
      corrections: correction ? [correction] : [], rewrites: [], improvements: [],
      localShort: true, ...(withWords ? { words: [] } : {}),
    });
  }
  return { answers, result, latencyMs: Math.round(performance.now() - started) };
}
