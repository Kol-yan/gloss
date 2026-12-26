// Classifies a bounded set of sentences with a fast model. Inputs are hashed
// and validated before reservation; only hashes and model decisions persist.
import type { DatabaseSync } from "node:sqlite";
import {
  DetectResponse,
  MAX_DETECT_LOCAL_RANGES,
  MAX_DETECT_SENTENCES,
  MAX_DETECT_TOTAL_TEXT_LENGTH,
  type DetectLocalRange,
  type DetectRequest,
  type DetectResponse as DetectResponseType,
} from "@/shared/contracts";
import { hashText, normalizeText, plainSpaces, splitSentences } from "@/lib/text";
import { sentencesInLanguages } from "@/shared/writing/check-languages";
import { sentencesWithSecrets } from "@/shared/writing/secrets";
import { keepsSecrets } from "../privacy/secret-filter";
import { readCheckLanguages } from "../proofread/check-languages";
import type { Learner } from "../auth/sessions";
import { closeFailedCall, getQuotaUsage, markUnknown, releaseUndispatchedReservation, reserve, settle, type Reservation } from "../budget";
import { getConfig, type AppConfig } from "../config";
import { getDb, immediate, learnerScope, type Row } from "../db";
import type { ServerDeps } from "../deps";
import { ConflictError, InvalidRequestError, TextsForgottenError } from "../errors";
import { ModelHttpError, ModelOutputError, ModelTimeoutError } from "../models/errors";
import { estimateMaxCostMicros, type MetaChatResult } from "../models/meta";
import { resolveProviderAccess, resolveTextRoute, type ProviderAccess, type TextRoute } from "../models/access";
import { chatWithRoute, selectTextModelRoute } from "../models/dispatch";
import { settledTextCostMicros } from "../models/prices";
import { DETECT_ROLE } from "../models/roles";
import { planSentenceResults } from "../sentence-cache";
import { sentenceContexts } from "../sentence-cache/context";
import { canonicalizeRanges } from "@/shared/writing/sentence-detect";
import { requireRunEpoch, requireTextEpoch } from "../privacy/text-epoch";
import { sweepExpiredText } from "../privacy/text-storage";
import { replayHashForDb } from "../privacy/replay-crypto";
import { staleBefore } from "../stale";
import { sanitizeModelRequestModel, type ModelRequestClient, type ModelRequestTelemetry } from "../usage/request-telemetry";
import { buildDetectMessages } from "./prompt";
import { DETECT_JSON_SCHEMA, parseDetectOutput, type DetectDecision } from "./schema";

export interface DetectDeps extends ServerDeps {
  config?: AppConfig;
  providerAccess?: ProviderAccess;
  // The client that sent the request, from the X-Gloss-Client header.
  client?: ModelRequestClient;
}

interface NormalizedSentence {
  hash: string;
  text: string;
  localRanges: DetectLocalRange[];
}

function inputKey({ text, localRanges }: NormalizedSentence): string {
  return JSON.stringify([plainSpaces(text), localRanges]);
}

// The sentences are searched as one text: a key block can run across several.
function heldSentences(learnerId: string, sentences: readonly NormalizedSentence[], db: DatabaseSync): Set<number> {
  if (!keepsSecrets(learnerId, db)) return new Set();
  let start = 0;
  const positions = sentences.map(({ text }, index) => {
    const position = { index, start, end: start + text.length, text };
    start = position.end + 1;
    return position;
  });
  const held = sentencesWithSecrets(sentences.map(({ text }) => text).join("\n"), positions);
  return new Set(positions.filter((position) => held.has(position.start)).map(({ index }) => index));
}

export async function detect(
  learner: Learner,
  input: DetectRequest,
  deps: DetectDeps = {},
): Promise<DetectResponseType> {
  const config = deps.config ?? getConfig();
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const epoch = requireTextEpoch(learner.id, input.knownEpoch, db);
  const sentences = await normalizeAndValidate(input);
  const digest = await hashText(JSON.stringify(sentences.map(({ hash, text, localRanges }) => ({
    hash,
    text,
    localRanges,
  }))));
  const fingerprint = replayHashForDb(digest, db);
  sweepExpiredText(db, db.location() ?? ":memory:", now.getTime());
  requireTextEpoch(learner.id, epoch, db);

  const scope = learnerScope(learner.id, db);
  const prior = scope.selectOne("detect_runs", {
    where: "request_id = :requestId",
    params: { requestId: input.requestId },
  });
  if (prior) {
    requireRunEpoch(prior.text_epoch, epoch);
    return replayOrConflict(prior, learner, input.requestId, fingerprint, db, now);
  }

  const access = resolveProviderAccess(learner.id, deps.providerAccess, db);
  const route = resolveTextRoute(access, config, DETECT_ROLE.tier);
  const selection = selectTextModelRoute(route, "detect", access.apiKey === undefined ? "hosted" : "byok", db);
  const planned = selection.primary;
  const contexts = sentenceContexts(db, learner.id, "detect", access.apiKey !== undefined, {
    provider: planned.provider, model: planned.model, mode: "detect",
  }, [buildDetectMessages([])[0].content, DETECT_JSON_SCHEMA, planned.baseUrl]);
  // Sentences outside the learner's languages, and those with a key or a card
  // number, are answered here with zeros.
  const held = heldSentences(learner.id, sentences, db);
  const covered = sentencesInLanguages(sentences.map(({ text }) => text), readCheckLanguages(learner.id, db))
    .map((chosen, index) => chosen && !held.has(index));
  const inputs = new Map(sentences.flatMap((sentence, index) => covered[index]
    ? [[inputKey(sentence), { ...sentence, text: plainSpaces(sentence.text) }] as const] : []));
  const keys = [...inputs.keys()];
  const reuse = planSentenceResults<Omit<DetectDecision, "sentence_index">>({
    db, learnerId: learner.id, epoch, ...contexts, now: deps.now,
    factAnswer: () => ({ needs_correction: 0, needs_clarity: 0, needs_word_choice: 0 }),
  }, keys);
  const sent = reuse.misses.length;
  const cached = keys.length - sent;
  const messages = buildDetectMessages(reuse.misses.map((key) => inputs.get(key)!));
  const telemetry: ModelRequestTelemetry = { client: deps.client ?? "unknown", sentences: sent };
  if (reuse.migrated > 0) {
    console.info(`[gloss] sentence memory migrated=${reuse.migrated} role=detect client=${telemetry.client}`);
  }
  const runId = crypto.randomUUID();
  const started = performance.now();
  let reservation: Reservation | undefined;
  let result: MetaChatResult | undefined;
  let maxCostMicros = 0;
  let settledCostMicros = 0;
  let runStarted = false;

  try {
    if (sent > 0) {
      const inputChars = messages.reduce((total, message) => total + message.content.length, 0) +
        JSON.stringify(DETECT_JSON_SCHEMA).length;
      maxCostMicros = estimateMaxCostMicros(planned.model, inputChars, DETECT_ROLE.maxTokens, planned.price);
    }
    reservation = immediate((tx) => {
      requireTextEpoch(learner.id, epoch, tx);
      const previous = learnerScope(learner.id, tx).selectOne("detect_runs", {
        where: "request_id = :requestId", params: { requestId: input.requestId },
      });
      if (previous) {
        requireRunEpoch(previous.text_epoch, epoch);
        throw new ConflictError();
      }
      const reserved = sent === 0 ? undefined : reserve({
        learnerId: learner.id, kind: "detect", role: "detect", requestId: input.requestId, units: 1, maxCostMicros,
      }, { db: tx, now, config, telemetry });
      if (reserved?.replay) throw new ConflictError();
      tx.prepare(`INSERT INTO detect_runs
        (id, learner_id, request_id, fingerprint, provider, model, status, created_at, text_epoch, cached_sentences, sent_sentences)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`)
        .run(runId, learner.id, input.requestId, fingerprint, planned.provider, planned.model,
          now.toISOString(), epoch, cached, sent);
      return reserved;
    }, db);
    runStarted = true;

    if (reservation) {
      result = await chatWithRoute({
        model: planned.model, messages, jsonSchema: DETECT_JSON_SCHEMA,
        maxTokens: DETECT_ROLE.maxTokens, temperature: DETECT_ROLE.temperature,
      }, route, config, { reservation, db, now, telemetry, textEpoch: epoch, textSelection: selection });
      settledCostMicros = settledTextCostMicros(planned.price, result.usage, maxCostMicros);
      requireTextEpoch(learner.id, epoch, db);
      const answers = parseDetectOutput(result.content, sent);
      if (!answers) throw new ModelOutputError("invalid_output", result.usage, result.latencyMs, result.servingProvider, result.answeredBy.provider);
      reuse.commit(new Map(reuse.misses.map((key, index) => {
        const { needs_correction, needs_clarity, needs_word_choice } = answers[index];
        return [key, { needs_correction, needs_clarity, needs_word_choice }];
      })), sanitizeModelRequestModel(result.answeredBy.provider, result.answeredBy.model));
    }

    const found = await reuse.results();
    const answers = sentences.map((sentence, index) => covered[index]
      ? found[keys.indexOf(inputKey(sentence))] : { needs_correction: 0, needs_clarity: 0, needs_word_choice: 0 });
    requireTextEpoch(learner.id, epoch, db);
    if (!contexts.stillCurrent() || answers.some((answer) => answer === null)) throw new ConflictError();
    const latencyMs = result?.latencyMs ?? Math.round(performance.now() - started);
    const response = immediate((tx) => {
      requireTextEpoch(learner.id, epoch, tx);
      if (reservation) settle(reservation.id, settledCostMicros, { db: tx, now });
      const reply = DetectResponse.parse({
        requestId: input.requestId,
        sentences: answers.map((answer, index) => ({ ...answer, hash: sentences[index].hash })),
        quota: getQuotaUsage(learner, { db: tx, now }).detect,
      });
      tx.prepare(`UPDATE detect_runs
        SET status = 'ok', latency_ms = ?, serving_provider = ?, settled_cost_micros = ?, response_json = ?
        WHERE id = ? AND learner_id = ?`).run(
        latencyMs, result?.servingProvider ?? null, settledCostMicros, JSON.stringify(reply), runId, learner.id,
      );
      return reply;
    }, db);

    console.info("[gloss] detect served", JSON.stringify({
      provider: result?.answeredBy.provider ?? planned.provider,
      model: sanitizeModelRequestModel(result?.answeredBy.provider ?? planned.provider, result?.answeredBy.model ?? planned.model),
      latencyMs, settledCostMicros,
    }));
    console.info(`[gloss] sentence reuse role=detect client=${telemetry.client} cached=${cached} sent=${sent}`);
    return response;
  } catch (error) {
    const latencyMs = result?.latencyMs ?? (error instanceof ModelHttpError || error instanceof ModelTimeoutError ||
      error instanceof ModelOutputError ? error.latencyMs : Math.round(performance.now() - started));
    if (runStarted) {
      if (reservation && !result) {
        closeFailedRun({ db, now, reservation, runId, learnerId: learner.id, route: planned, maxCostMicros }, error, latencyMs);
      } else {
        immediate((tx) => {
          if (reservation) settle(reservation.id, settledCostMicros, { db: tx, now });
          updateRun(tx, runId, learner.id, "failed", latencyMs, result?.servingProvider, settledCostMicros);
        }, db);
      }
    }
    console.info("[gloss] detect failed", JSON.stringify({
      provider: result?.answeredBy.provider ?? planned.provider,
      model: sanitizeModelRequestModel(planned.provider, planned.model), latencyMs,
      settledCostMicros: result ? settledCostMicros : error instanceof ModelHttpError ? 0 : null,
      maxCostMicros,
      status: error instanceof ModelTimeoutError ? "unknown" : "failed",
    }));
    requireTextEpoch(learner.id, epoch, db);
    throw error;
  } finally {
    reuse.commit(new Map());
  }
}

async function normalizeAndValidate(input: DetectRequest): Promise<NormalizedSentence[]> {
  if (!input || !Array.isArray(input.sentences) || input.sentences.length < 1 || input.sentences.length > MAX_DETECT_SENTENCES) {
    throw new InvalidRequestError();
  }

  const sentences: NormalizedSentence[] = [];
  const hashes = new Set<string>();
  let totalLength = 0;
  for (const sentence of input.sentences) {
    if (!sentence || typeof sentence.text !== "string" || typeof sentence.hash !== "string") {
      throw new InvalidRequestError();
    }
    const text = normalizeText(sentence.text);
    totalLength += text.length;
    if (
      !text.trim() ||
      totalLength > MAX_DETECT_TOTAL_TEXT_LENGTH ||
      splitSentences(text).length !== 1
    ) throw new InvalidRequestError();

    const localRanges = sentence.localRanges ?? [];
    if (!Array.isArray(localRanges) || localRanges.length > MAX_DETECT_LOCAL_RANGES) {
      throw new InvalidRequestError();
    }
    const checkedRanges: DetectLocalRange[] = [];
    for (const range of localRanges) {
      if (
        !range ||
        !Number.isInteger(range.start) ||
        !Number.isInteger(range.end) ||
        range.start < 0 ||
        range.end <= range.start ||
        range.end > text.length ||
        !isUtf16Boundary(text, range.start) ||
        !isUtf16Boundary(text, range.end)
      ) throw new InvalidRequestError();
      checkedRanges.push({ start: range.start, end: range.end });
    }

    const actualHash = await hashText(text);
    if (!/^[a-f0-9]{64}$/.test(sentence.hash) || sentence.hash !== actualHash || hashes.has(actualHash)) {
      throw new InvalidRequestError();
    }
    hashes.add(actualHash);
    sentences.push({ hash: actualHash, text, localRanges: canonicalizeRanges(checkedRanges) });
  }
  return sentences;
}

function isUtf16Boundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}

function replayOrConflict(
  prior: Row,
  learner: Learner,
  requestId: string,
  fingerprint: string,
  db: DatabaseSync,
  now: Date,
): DetectResponseType {
  if (prior.fingerprint !== fingerprint) throw new ConflictError();

  if (prior.status === "pending" && String(prior.created_at) < staleBefore(now)) {
    immediate((tx) => {
      const scope = learnerScope(learner.id, tx);
      const current = scope.selectOne("detect_runs", {
        where: "request_id = :requestId",
        params: { requestId },
      });
      if (!current || current.status !== "pending" || String(current.created_at) >= staleBefore(now)) return;
      tx.prepare("UPDATE detect_runs SET status = 'unknown' WHERE id = ? AND learner_id = ? AND status = 'pending'")
        .run(String(current.id), learner.id);
      const reservation = scope.selectOne("usage_reservations", {
        where: "kind = 'detect' AND request_id = :requestId",
        params: { requestId },
      });
      if (reservation?.status === "reserved") markUnknown(String(reservation.id), { db: tx, now });
    }, db);
  }

  const current = learnerScope(learner.id, db).selectOne("detect_runs", {
    where: "request_id = :requestId",
    params: { requestId },
  });
  if (!current || current.fingerprint !== fingerprint || current.status !== "ok" || typeof current.response_json !== "string") {
    throw new ConflictError();
  }

  try {
    const cached = DetectResponse.parse(JSON.parse(current.response_json));
    if (cached.requestId !== requestId) throw new Error("invalid cached response");
    return { ...cached, quota: getQuotaUsage(learner, { db, now }).detect };
  } catch {
    throw new ConflictError();
  }
}

interface Bookkeeping {
  db: DatabaseSync;
  now: Date;
  reservation: Reservation;
  runId: string;
  learnerId: string;
  route: TextRoute;
  maxCostMicros: number;
}

function closeFailedRun(b: Bookkeeping, error: unknown, latencyMs: number): void {
  immediate((tx) => {
    const deps = { db: tx, now: b.now };
    if (error instanceof TextsForgottenError && releaseUndispatchedReservation(b.reservation.id, tx)) {
      updateRun(tx, b.runId, b.learnerId, "failed", latencyMs, undefined, 0);
    } else if (error instanceof ModelHttpError) {
      closeFailedCall(b.reservation.id, error, deps);
      updateRun(tx, b.runId, b.learnerId, "failed", latencyMs, undefined, 0);
    } else if (error instanceof ModelOutputError) {
      const settledCostMicros = settledTextCostMicros(b.route.price, error.usage, b.maxCostMicros);
      settle(b.reservation.id, settledCostMicros, deps);
      updateRun(tx, b.runId, b.learnerId, "failed", latencyMs, error.servingProvider, settledCostMicros);
    } else {
      closeFailedCall(b.reservation.id, error, deps);
      updateRun(
        tx,
        b.runId,
        b.learnerId,
        error instanceof ModelTimeoutError ? "unknown" : "failed",
        latencyMs,
      );
    }
  }, b.db);
}

function updateRun(
  db: DatabaseSync,
  runId: string,
  learnerId: string,
  status: "failed" | "unknown",
  latencyMs: number,
  servingProvider?: string,
  settledCostMicros?: number,
): void {
  db.prepare(
    `UPDATE detect_runs SET status = ?, latency_ms = ?, serving_provider = ?, settled_cost_micros = ?
     WHERE id = ? AND learner_id = ?`,
  ).run(status, latencyMs, servingProvider ?? null, settledCostMicros ?? null, runId, learnerId);
}
