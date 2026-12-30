import type { DatabaseSync } from "node:sqlite";
import { splitSentences } from "@/lib/text";
import { dictionaryKey } from "@/shared/writing/dictionary";
import { editDistance } from "@/shared/writing/word-distance";
import type { DictationEditingLevel, DictationEditingResponse } from "@/shared/contracts";
import type { Learner } from "../auth/sessions";
import { closeFailedCall, reserve } from "../budget";
import { getConfig, type AppConfig } from "../config";
import { getDb } from "../db";
import {
  AiDisabledError, CostLimitError, HeldBackError, RateLimitedError, TextsForgottenError,
} from "../errors";
import { newId } from "../ids";
import { resolveProviderAccess, type ProviderAccess } from "../models/access";
import { schemaInstruction } from "../models/chat-request";
import { selectDictationCleanupRoute } from "../models/dispatch";
import { ModelNotConfiguredError, ModelOutputError, ModelQuotaError, ModelTimeoutError, TaskModelUnavailableError } from "../models/errors";
import { estimateMaxCostMicros } from "../models/meta";
import { runReservedChat } from "../models/reserved-chat";
import { DICTATION_CLEANUP_MAX_COST_MICROS, DICTATION_CLEANUP_ROLE } from "../models/roles";
import { keepsSecrets, mustHoldBack } from "../privacy/secret-filter";
import { requireTextEpoch, textEpoch } from "../privacy/text-epoch";
import { readDictionary } from "../proofread/dictionary";
import type { ModelRequestClient } from "../usage/request-telemetry";
import { buildCleanupMessages, DICTATION_JSON_SCHEMA, parseCleanup, resolveDictationMode } from "./cleanup-guard";
import { readDictationEditing } from "./settings";

const MAX_TRANSCRIPT_CHARS = 6000;
const MAX_SPELLINGS = 12;
const SHORT_DEADLINE_MS = 2500;
const MAX_DEADLINE_MS = 8000;

export function dictationEditingDeadlineMs(length: number): number {
  return Math.min(MAX_DEADLINE_MS, SHORT_DEADLINE_MS + Math.max(0, length - 280));
}

export function relevantDictationSpellings(transcript: string, dictionary: readonly string[]): string[] {
  const tokens = new Set((transcript.match(/[\p{L}\p{M}]+(?:['’\-][\p{L}\p{M}]+)*/gu) ?? []).map(dictionaryKey));
  const prefixes = new Map<string, string[]>();
  for (const word of tokens) {
    if (word.length < 4 || word.length > 64) continue;
    const prefix = word.slice(0, 2);
    const bucket = prefixes.get(prefix) ?? [];
    bucket.push(word);
    prefixes.set(prefix, bucket);
  }
  const exact: string[] = [];
  const near: string[] = [];
  let comparisonsLeft = 512;
  for (const spelling of dictionary) {
    const key = dictionaryKey(spelling);
    if (tokens.has(key)) exact.push(spelling);
    else if (key.length >= 4 && comparisonsLeft > 0 && near.length < MAX_SPELLINGS) {
      for (const word of prefixes.get(key.slice(0, 2)) ?? []) {
        if (Math.abs(word.length - key.length) > 2) continue;
        if (comparisonsLeft === 0) break;
        comparisonsLeft -= 1;
        if (editDistance(word, key) <= (key.length < 6 ? 1 : 2)) {
          near.push(spelling);
          break;
        }
      }
    }
    if (exact.length >= MAX_SPELLINGS) break;
  }
  return [...exact, ...near].slice(0, MAX_SPELLINGS);
}

interface CleanupDeps {
  config: AppConfig;
  db: DatabaseSync;
  now: Date;
  client?: ModelRequestClient;
  signal?: AbortSignal;
  requestId?: string;
  level?: DictationEditingLevel;
  instructions?: string;
  settings?: DictationEditingResponse;
  textEpoch?: number;
  /** Hears why the words stay as heard. */
  onFallback?: (reason: string) => void;
}

/** The person turned editing on and has no text model. That lasts, and Settings
 * show it on the Dictation page, so a dictation does not report it each time. */
export function editingFailed(reason: string | null): boolean {
  return reason !== "no_model";
}

function logged(reason: string): null {
  console.info(`[gloss] dictation editing fallback code=${reason}`);
  return null;
}

function failureReason(error: unknown): string {
  if (error instanceof HeldBackError) return "private_text";
  if (error instanceof AiDisabledError) return "ai_disabled";
  if (error instanceof TextsForgottenError) return "texts_forgotten";
  if (error instanceof CostLimitError ||
    error instanceof RateLimitedError || error instanceof ModelQuotaError) return "limit";
  if (error instanceof TaskModelUnavailableError) return "model_unavailable";
  if (error instanceof ModelNotConfiguredError) return "no_model";
  if (error instanceof ModelOutputError) return "refused";
  if (error instanceof ModelTimeoutError && error.reason === "timeout") return "deadline";
  return "model_error";
}

// Return as soon as the shared deadline expires. The signal reaches the
// primary, any retry, and the fallback. The reserved call owns settlement
// even when the result has already been returned to the caller.
export async function cleanDictationFinal(
  learnerId: string,
  transcript: string,
  access: ProviderAccess | (() => ProviderAccess),
  deps: CleanupDeps,
): Promise<string | null> {
  return edit(learnerId, transcript, access, deps, (reason) => {
    deps.onFallback?.(reason);
    return logged(reason);
  });
}

async function edit(
  learnerId: string,
  transcript: string,
  access: ProviderAccess | (() => ProviderAccess),
  deps: CleanupDeps,
  fallback: (reason: string) => null,
): Promise<string | null> {
  if (!transcript.trim()) return null;
  if (transcript.length > MAX_TRANSCRIPT_CHARS) return fallback("input_limit");
  const { db, config, now } = deps;
  const duration = dictationEditingDeadlineMs(transcript.length);
  const deadline = performance.now() + duration;
  const timeout = new AbortController();
  const signal = deps.signal ? AbortSignal.any([timeout.signal, deps.signal]) : timeout.signal;
  if (signal.aborted) return fallback("cancelled");

  const timer = setTimeout(() => timeout.abort(), duration);
  let onAbort: (() => void) | undefined;
  const expired = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const withinDeadline = () => {
    if (performance.now() >= deadline) timeout.abort();
    return !signal.aborted;
  };
  try {
    const settings = deps.settings ?? readDictationEditing(learnerId, db, access);
    const level = deps.level ?? settings.level;
    if (!settings.enabled) return fallback("disabled");
    const mode = deps.instructions === undefined
      ? settings.modes.find(({ id }) => id === level) ?? resolveDictationMode(level)
      : resolveDictationMode(level, deps.instructions);
    if (!mode.text) return fallback("no_instructions");
    const instructions = mode.changed ? mode.text : "";
    const epoch = deps.textEpoch === undefined ? textEpoch(learnerId, db) : requireTextEpoch(learnerId, deps.textEpoch, db);
    if (mustHoldBack(learnerId, [transcript, instructions], db)) return fallback("private_text");
    const spellings = relevantDictationSpellings(transcript, readDictionary(learnerId, db))
      .filter((spelling) => !mustHoldBack(learnerId, [spelling], db));
    const resolved = resolveProviderAccess(learnerId, typeof access === "function" ? access() : access, db);
    const textSelection = selectDictationCleanupRoute(resolved, config, db, settings.model);
    const messages = buildCleanupMessages(transcript, instructions, spellings, level);
    const inputChars = messages.reduce((total, message) => total + message.content.length, 0) +
      Math.max(JSON.stringify(DICTATION_JSON_SCHEMA).length, schemaInstruction(DICTATION_JSON_SCHEMA).length);
    const { tier, maxTokens, temperature } = DICTATION_CLEANUP_ROLE;
    const { model, price } = textSelection.primary;
    const maxCostMicros = estimateMaxCostMicros(model, inputChars, maxTokens, price);
    if (maxCostMicros > DICTATION_CLEANUP_MAX_COST_MICROS) return fallback("limit");
    if (!withinDeadline()) return fallback(timeout.signal.aborted ? "deadline" : "cancelled");
    const telemetry = { client: deps.client ?? "unknown" as const, sentences: splitSentences(transcript).length };
    const keepSecrets = keepsSecrets(learnerId, db);
    const reservation = reserve({
      learnerId, kind: "proofread", role: "dictation_cleanup",
      requestId: `dictation-cleanup:${deps.requestId ?? newId()}`, units: 1, maxCostMicros,
    }, { db, now, config, telemetry });
    if (reservation.replay) return fallback("duplicate");
    if (!withinDeadline()) {
      closeFailedCall(reservation.id, new ModelTimeoutError("aborted", 0), { db, now });
      return fallback(timeout.signal.aborted ? "deadline" : "cancelled");
    }
    const editing = runReservedChat({
      db, now, config, reservation, tier, textSelection, telemetry, textEpoch: epoch,
      chat: { messages, jsonSchema: DICTATION_JSON_SCHEMA, maxTokens, temperature, signal },
      parse: (content) => parseCleanup(content, transcript, {
        level, basicGuard: mode.changed, spellings, keepSecrets,
      }),
    });
    const result = await Promise.race([editing, expired]);
    if (!result || !withinDeadline()) return fallback(timeout.signal.aborted ? "deadline" : "cancelled");
    requireTextEpoch(learnerId, epoch, db);
    return result.value;
  } catch (error) {
    return fallback(timeout.signal.aborted ? "deadline" : signal.aborted ? "cancelled" : failureReason(error));
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export async function editDictation(
  learner: Pick<Learner, "id">, requestId: string, rawText: string, access: ProviderAccess, signal?: AbortSignal,
  level?: DictationEditingLevel, instructions?: string,
): Promise<{ text: string; cleaned: boolean }> {
  const text = await cleanDictationFinal(learner.id, rawText, access, {
    config: getConfig(), db: getDb(), now: new Date(), requestId, signal, level, instructions,
  });
  return { text: text ?? rawText, cleaned: text !== null };
}
