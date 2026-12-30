// Cloud proofreading of one text: idempotency, budget reservation, the model
// call and bookkeeping. The model call happens outside any database
// transaction; the reservation and the final write are each atomic.
import type { DatabaseSync } from "node:sqlite";
import { hashText, normalizeText, plainSpaces, splitSentences, type Sentence } from "@/lib/text";
import { checkedText, inlineIn, keepsInline, sentencesToCheck } from "@/shared/writing/checked-text";
import { sentencesWithSecrets } from "@/shared/writing/secrets";
import { isPresetModel } from "@/shared/ai-settings";
import { sanitizeIpa } from "@/lib/pronunciation";
import {
  NO_QUOTA,
  MAX_TEXT_LENGTH,
  type ProofreadRequest,
  type ProofreadResponse,
  type Suggestion,
} from "@/shared/contracts";
import type { Learner } from "../auth/sessions";
import { closeFailedCall, releaseUndispatchedReservation, reserve, settle, type Reservation } from "../budget";
import { getConfig, type AppConfig } from "../config";
import { getDb, immediate, learnerScope, type Row } from "../db";
import type { ServerDeps } from "../deps";
import { ConflictError, InvalidRequestError, RateLimitedError, TextsForgottenError } from "../errors";
import { sanitizeModelRequestModel, type ModelRequestClient, type ModelRequestTelemetry } from "../usage/request-telemetry";
import { requireRunEpoch, requireTextEpoch } from "../privacy/text-epoch";
import { keepsSecrets } from "../privacy/secret-filter";
import { sweepExpiredText } from "../privacy/text-storage";
import { replayHashForDb } from "../privacy/replay-crypto";
import { newId } from "../ids";
import { staleBefore } from "../stale";
import { ModelHttpError, ModelNotConfiguredError, ModelOutputError, ModelTimeoutError } from "../models/errors";
import { estimateMaxCostMicros, type MetaChatResult } from "../models/meta";
import { fundingSource, resolveProviderAccess, resolveTextRoute } from "../models/access";
import { chatWithRoute, selectTextModelRoute } from "../models/dispatch";
import { settledTextCostMicros, type TextPrice } from "../models/prices";
import { PROOFREAD_ROLE } from "../models/roles";
import { planSentenceResults } from "../sentence-cache";
import { filterDismissedFixes, withoutDismissedWords } from "../sentence-cache/decisions";
import { checkMemoryState, memoryRevisions } from "../sentence-cache/proofread-memory";
import { missMessages, proofreadContexts, readProofreadMisses, resolveSentenceAnswers } from "./sentence-results";
import { offerableWords, readMyWords, wordsForText, type MyWord } from "../learning/my-words";
import { buildProofreadMessages } from "./prompt";
import { readCheckLanguages } from "./check-languages";
import { resolveProofread, type ProofreadMode } from "./edits";
import { asWordOffers } from "./word-offers";
import { PROOFREAD_JSON_SCHEMA, PROOFREAD_WORDS_JSON_SCHEMA, parseProofreadOutput, type ProofreadOutput } from "./schema";
import { canTryLocalProofread, rememberLegacyLocalProofread, runLocalProofread } from "./local-check";

export interface ProofreadDeps extends ServerDeps {
  config?: AppConfig;
  // "verify" is for re-checking text that was already corrected: only
  // definite mistakes are reported, and an unchanged sentence has none.
  // The default checks fully and also offers optional improvements.
  mode?: ProofreadMode;
  // The client that sent the request, from the X-Gloss-Client header.
  client?: ModelRequestClient;
}

const emptyProofreadAnswer = (): ProofreadOutput => ({ corrections: [], rewrites: [], improvements: [] });

// The words a check may offer this learner. A verification offers nothing.
function wordsToOffer(db: DatabaseSync, learnerId: string, mode: ProofreadMode, now: Date): MyWord[] {
  if (mode === "verify") return [];
  return withoutDismissedWords(db, learnerId, offerableWords(readMyWords(db, learnerId, now)), now);
}

// An answer from before the sentence was checked for the learner's words. It
// is shown as it is and replaced once, like an answer of the prompt before.
const lacksWords = (words: readonly MyWord[]) => words.length
  ? (answer: ProofreadOutput) => answer.words === undefined && answer.rebased === undefined
  : undefined;

function sentenceMemory(sentences: readonly Sentence[], answers: readonly (ProofreadOutput | null)[], facts?: ReadonlySet<string>) {
  return sentences.flatMap<{ index: number; source: "fact" | "derived" }>(({ text }, index) => {
    if (facts?.has(text)) return [{ index, source: "fact" as const }];
    if (answers[index]?.rebased) return [{ index, source: "derived" as const }];
    return [];
  });
}

// What this request may ask about: prose in the learner's languages without a
// key or a card number, with plain spaces. The clients decide the same on the
// device; this keeps an older client from sending the rest to a model. Sentences
// named by the client come without the text around them (`alone`). `merge` puts
// an empty answer in place of every sentence left out.
function coveredSentences(db: DatabaseSync, learnerId: string, text: string, sentences: readonly Sentence[], alone: boolean) {
  const plain = sentences.map((sentence) => ({ ...sentence, text: plainSpaces(sentence.text) }));
  const held = keepsSecrets(learnerId, db) ? sentencesWithSecrets(text, sentences) : new Set<number>();
  const languages = readCheckLanguages(learnerId, db);
  const starts = alone ? null : checkedText(plainSpaces(text), languages).starts;
  const chosen = starts ? plain.map(({ start }) => starts.has(start))
    : sentencesToCheck(plain.map((sentence) => sentence.text), languages);
  const covered = chosen.map((yes, index) => yes && !held.has(sentences[index]!.start));
  return {
    plain,
    heldBack: held.size > 0,
    inputs: plain.filter((_, index) => covered[index]).map(({ text }) => text),
    merge(answers: readonly (ProofreadOutput | null)[]): (ProofreadOutput | null)[] {
      let next = 0;
      return covered.map((asked) => asked ? answers[next++] : emptyProofreadAnswer());
    },
  };
}

// Fixes are found in the text with plain spaces; the client compares them with
// the text it holds. Both have the same length. A fix that would change a link
// or a piece of code is dropped.
function fromText(text: string, sentences: readonly Sentence[], suggestions: Suggestion[]): Suggestion[] {
  const inline = inlineIn(sentences);
  return suggestions.filter((fix) => keepsInline(text, inline, fix)).map((fix) => ({ ...fix, original: text.slice(fix.start, fix.end) }));
}

export async function proofread(
  learner: Learner,
  input: ProofreadRequest,
  deps: ProofreadDeps = {},
): Promise<ProofreadResponse> {
  if (input.memoryOnly) return memoryOnlyProofread(learner, input, deps);
  const mode = deps.mode ?? "check";
  const text = normalizeText(input.text);
  const sentences = requestSentences(text, input.sentences);
  return runCheckJob(learner, input, {
    purpose: "proofread",
    kind: "proofread",
    role: PROOFREAD_ROLE,
    messages: buildProofreadMessages(sentences, mode),
    jsonSchema: PROOFREAD_JSON_SCHEMA,
    // The explicit client boundaries are what the model checked, even when
    // they differ from the split of the text.
    sentenceCount: sentences.length,
    reuse: { mode, sentences },
    parse: (content) => {
      const output = parseProofreadOutput(content);
      return output ? resolveProofread(sentences, output, mode) : null;
    },
  }, deps);
}

function requestSentences(text: string, requested: string[] | undefined) {
  if (!requested) return splitSentences(text);
  const sentences = requested.map((sentence) => normalizeText(sentence));
  if (sentences.some((sentence, index) => sentence !== requested[index]) || sentences.join(" ") !== text) {
    throw new InvalidRequestError();
  }
  let start = 0;
  return sentences.map((sentence, index) => {
    const range = { index, start, end: start + sentence.length, text: sentence };
    start = range.end + (index < sentences.length - 1 ? 1 : 0);
    return range;
  });
}

// Memory-only lookups are answered strictly from the engine sentence memory:
// no budget reservation, no model call and no in-flight join. A run row records
// the lookup with sent_sentences = 0 and only the actual hits. Replays of the
// same request id are rejected because the unknown list is not persisted.
const MEMORY_ONLY_REQUEST_PREFIX = "memory-only:";

async function memoryOnlyProofread(
  learner: Learner,
  input: ProofreadRequest,
  deps: ProofreadDeps,
): Promise<ProofreadResponse> {
  if (input.fresh || !input.sentences?.length || !input.memoryOnly) throw new InvalidRequestError();
  const config = deps.config ?? getConfig();
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const epoch = requireTextEpoch(learner.id, input.knownEpoch, db);
  const mode = deps.mode ?? "check";
  const text = normalizeText(input.text);
  const sentences = requestSentences(text, input.sentences);
  if (text.length > MAX_TEXT_LENGTH || sentences.length === 0) throw new InvalidRequestError();
  const textHash = await hashText(text);
  const replayDigest = replayHashForDb(textHash, db);
  sweepExpiredText(db, db.location() ?? ":memory:", now.getTime());
  requireTextEpoch(learner.id, epoch, db);

  const requestKey = `${MEMORY_ONLY_REQUEST_PREFIX}${input.requestId}`;
  const recorded = learnerScope(learner.id, db).selectOne("check_runs", {
    where: "request_id = :requestId",
    params: { requestId: requestKey },
  });
  if (recorded) throw new ConflictError();

  // The memory context needs the planned route and task settings. Without a
  // configured route there is no context to match, so every sentence is
  // unknown; the lookup still answers without a model call.
  let planned: { provider: string; model: string; baseUrl?: string } | undefined;
  let contexts: ReturnType<typeof proofreadContexts> | undefined;
  try {
    const access = resolveProviderAccess(learner.id, deps.providerAccess, db);
    const route = resolveTextRoute(access, config, PROOFREAD_ROLE.tier, db);
    const byok = fundingSource(learner.id, db) === "byok";
    const selection = selectTextModelRoute(route, "proofread", byok ? "byok" : "hosted", db);
    planned = selection.primary;
    contexts = proofreadContexts(db, learner.id, byok, planned, mode);
  } catch (error) {
    if (!(error instanceof ModelNotConfiguredError)) throw error;
  }

  const started = performance.now();
  const covered = coveredSentences(db, learner.id, text, sentences, true);
  const words = wordsToOffer(db, learner.id, mode, now);
  const reuse = contexts && planSentenceResults<ProofreadOutput>({
    db, learnerId: learner.id, epoch, ...contexts, now, readOnly: true, factAnswer: emptyProofreadAnswer,
    stale: lacksWords(words),
  }, covered.inputs);
  const found = reuse ? await reuse.results() : covered.inputs.map(() => null);
  const results = covered.merge(found);
  requireTextEpoch(learner.id, epoch, db);
  if (contexts && !contexts.stillCurrent()) throw new ConflictError();

  const cached = found.filter((answer) => answer !== null).length;
  const unknown = results.flatMap((answer, index) => (answer === null ? [index] : []));
  // Answers from before rewrites are shown as they are; the client may add
  // these sentences to a later request it sends anyway.
  const outdated = covered.plain.flatMap(({ text: sentence }, index) => (reuse?.outdated.has(sentence) ? [index] : []));
  const resolved = fromText(text, sentences, resolveSentenceAnswers(
    covered.plain,
    results.map((answer) => answer ?? emptyProofreadAnswer()),
    mode,
    words,
  ));
  const runId = newId();
  const latencyMs = Math.round(performance.now() - started);
  const client = deps.client ?? "unknown";
  const reply = immediate((tx) => {
    requireTextEpoch(learner.id, epoch, tx);
    if (contexts && !contexts.stillCurrent()) throw new ConflictError();
    if (tx.prepare("SELECT 1 FROM check_runs WHERE learner_id = ? AND request_id = ?").get(learner.id, requestKey)) {
      throw new ConflictError();
    }
    tx.prepare(`INSERT INTO check_runs
      (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at,
       purpose, client, text_epoch, cached_sentences, sent_sentences, latency_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', ?, 'proofread', ?, ?, ?, 0, ?)`).run(
      runId, learner.id, requestKey, replayDigest, text.length, planned?.provider ?? "-", planned?.model ?? "-",
      now.toISOString(), client === "unknown" ? null : client, epoch, cached, latencyMs,
    );
    const suggestions = filterDismissedFixes(tx, learner.id, sentences, resolved, now);
    insertSuggestions(tx, runId, learner.id, suggestions);
    return { suggestions, ...memoryRevisions(tx, learner.id, epoch, contexts?.context) };
  }, db);

  if (reuse && reuse.migrated > 0) {
    console.info(`[gloss] sentence memory migrated=${reuse.migrated} role=proofread client=${client}`);
  }
  console.info(`[gloss] sentence reuse role=proofread client=${client} cached=${cached} sent=0`);
  return {
    checkRunId: runId, textHash, unknown, ...(outdated.length ? { outdated } : {}), ...(covered.heldBack ? { heldBack: true } : {}), ...reply,
    sentenceMemory: sentenceMemory(covered.plain, results, reuse ? reuse.facts : undefined),
    quota: NO_QUOTA,
  };
}

// Both jobs share atomic reservation, persistence and decision handling. Only
// the Learning entry point can supply a personal expression list in messages.
export interface CheckJob {
  purpose: "proofread" | "learning";
  kind: "proofread" | "detect";
  role: { tier: "fast"; maxTokens: number; reasoningEffort?: "low"; temperature: number };
  messages: { role: "system" | "user" | "assistant"; content: string }[];
  jsonSchema: { name: string; schema: Record<string, unknown> };
  // Sentences the model is asked to check. Defaults to the split of the text.
  sentenceCount?: number;
  reuse?: { mode: ProofreadMode; sentences: Sentence[] };
  parse: (content: string) => Suggestion[] | null;
}

export async function runCheckJob(
  learner: Learner,
  input: ProofreadRequest,
  job: CheckJob,
  deps: ProofreadDeps = {},
): Promise<ProofreadResponse> {
  const config = deps.config ?? getConfig();
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const epoch = requireTextEpoch(learner.id, input.knownEpoch, db);

  const text = normalizeText(input.text);
  const sentences = splitSentences(text);
  // Normalization can lengthen text in rare cases; whitespace-only text has
  // nothing to check.
  if (text.length > MAX_TEXT_LENGTH || sentences.length === 0) throw new InvalidRequestError();
  const textHash = await hashText(text);
  const replayDigest = replayHashForDb(textHash, db);
  sweepExpiredText(db, db.location() ?? ":memory:", now.getTime());
  requireTextEpoch(learner.id, epoch, db);

  // A retry with the same request id gets the stored result, never a second call.
  const scope = learnerScope(learner.id, db);
  const existing = scope.selectOne("check_runs", {
    where: "request_id = :requestId",
    params: { requestId: input.requestId },
  });
  if (existing) {
    requireRunEpoch(existing.text_epoch, epoch);
    if (existing.purpose !== job.purpose) throw new ConflictError();
    // A run still 'pending' after two minutes was abandoned by a dead process:
    // record it as failed. Its reservation is swept to 'unknown' by the next
    // reservation, so the cost stays counted.
    if (existing.status === "pending" && String(existing.created_at) < staleBefore(now)) {
      db.prepare(
        "UPDATE check_runs SET status = 'failed' WHERE id = ? AND learner_id = ? AND status = 'pending'",
      ).run(String(existing.id), learner.id);
    }
    if (existing.text_hash !== replayDigest || existing.status !== "ok") throw new ConflictError();
    const checkRunId = String(existing.id);
    const stored = storedSuggestions(db, learner.id, checkRunId);
    return {
      checkRunId,
      textHash,
      suggestions: job.reuse
        ? filterDismissedFixes(db, learner.id, job.reuse.sentences,
          asWordOffers(stored, readMyWords(db, learner.id, now)), now)
        : stored.map((suggestion) => ({ ...suggestion, origin: "learning" as const })),
      ...(job.reuse && coveredSentences(db, learner.id, text, job.reuse.sentences, input.sentences !== undefined).heldBack ? { heldBack: true } : {}),
      ...(job.reuse ? checkMemoryState(learner, { ...deps, db }) : {}),
      quota: NO_QUOTA,
    };
  }

  // Routine job: the fast tier. Throws before any reservation when it cannot
  // be served (no key, or a model without a cost bound).
  const access = resolveProviderAccess(learner.id, deps.providerAccess, db);
  const route = resolveTextRoute(access, config, job.role.tier, db);
  // An opaque preset cannot guarantee that this operation never uses Spark.
  if (job.purpose === "learning" && (/spark/i.test(route.model) || isPresetModel(route.model))) {
    throw new ModelNotConfiguredError("model_not_selected");
  }
  const byok = fundingSource(learner.id, db) === "byok";
  const selection = job.reuse ? selectTextModelRoute(route, job.purpose, byok ? "byok" : "hosted", db) : undefined;
  const planned = selection?.primary ?? route;
  const contexts = job.reuse && proofreadContexts(db, learner.id, byok, planned, job.reuse.mode);
  const covered = job.reuse && coveredSentences(db, learner.id, text, job.reuse.sentences, input.sentences !== undefined);
  const words = job.reuse ? wordsToOffer(db, learner.id, job.reuse.mode, now) : [];
  const reuse = covered && contexts && planSentenceResults<ProofreadOutput>({
    db, learnerId: learner.id, epoch, ...contexts, forceFresh: input.fresh, now: deps.now, factAnswer: emptyProofreadAnswer,
    stale: lacksWords(words),
  }, covered.inputs);
  const sent = reuse ? reuse.misses.length : job.sentenceCount ?? sentences.length;
  const cached = (covered?.inputs.length ?? job.sentenceCount ?? sentences.length) - sent;
  // One request: the words that may fit travel with the sentences to check.
  const named = reuse ? wordsForText(words, reuse.misses) : [];
  const messages = reuse && job.reuse ? missMessages(reuse.misses, job.reuse.mode, named) : job.messages;
  const jsonSchema = named.length ? PROOFREAD_WORDS_JSON_SCHEMA : job.jsonSchema;
  const runId = newId();
  const telemetry: ModelRequestTelemetry = { client: deps.client ?? "unknown", sentences: sent };
  if (reuse && reuse.migrated > 0) {
    console.info(`[gloss] sentence memory migrated=${reuse.migrated} role=${job.purpose} client=${telemetry.client}`);
  }
  const started = performance.now();
  let reservation: Reservation | undefined;
  let result: MetaChatResult | undefined;
  let localLatencyMs: number | undefined;
  let maxCostMicros = 0;
  let settledCostMicros = 0;
  let runStarted = false;

  try {
    if (sent > 0) {
      const inputChars = messages.reduce((total, message) => total + message.content.length, 0) +
        JSON.stringify(jsonSchema).length;
      maxCostMicros = estimateMaxCostMicros(planned.model, inputChars, job.role.maxTokens, planned.price);
    }
    reservation = immediate((tx) => {
      requireTextEpoch(learner.id, epoch, tx);
      const prior = tx.prepare("SELECT text_epoch FROM check_runs WHERE learner_id = ? AND request_id = ?")
        .get(learner.id, input.requestId);
      if (prior) {
        requireRunEpoch(prior.text_epoch, epoch);
        throw new ConflictError();
      }
      const reserved = sent === 0 ? undefined : reserve({
        learnerId: learner.id,
        kind: job.kind,
        role: job.purpose,
        requestId: input.requestId,
        units: 1,
        maxCostMicros,
      }, { db: tx, now, config, telemetry });
      if (reserved?.replay) throw new ConflictError();
      tx.prepare(`INSERT INTO check_runs
        (id, learner_id, request_id, text_hash, text_length, provider, model, status, created_at,
         purpose, client, text_epoch, cached_sentences, sent_sentences)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`).run(
        runId, learner.id, input.requestId, replayDigest, text.length, planned.provider, planned.model,
        now.toISOString(), job.purpose, telemetry.client === "unknown" ? null : telemetry.client, epoch, cached, sent,
      );
      return reserved;
    }, db);
    runStarted = true;

    let parsed: Suggestion[] | null = null;
    if (reservation) {
      const local = selection && contexts && reuse && reservation.fundingSource === "byok" &&
        canTryLocalProofread(planned, reuse.misses)
        ? await runLocalProofread(planned, reuse.misses, words.length > 0, {
          db, config, now, learnerId: learner.id, epoch, telemetry, selection, stillCurrent: contexts.stillCurrent,
        }) : null;
      if (local && "answers" in local) {
        result = local.result;
        localLatencyMs = local.latencyMs;
      } else {
        result = await chatWithRoute({
          model: planned.model, messages, jsonSchema,
          maxTokens: job.role.maxTokens, temperature: job.role.temperature, reasoningEffort: job.role.reasoningEffort,
        }, route, config, { reservation, db, now, telemetry, textEpoch: epoch, textSelection: selection });
        settledCostMicros = settledTextCostMicros(planned.price, result.usage, maxCostMicros);
      }
      requireTextEpoch(learner.id, epoch, db);
      if (reuse) {
        const answers = local && "answers" in local ? local.answers
          : result && readProofreadMisses(result.content, sent, words.length > 0);
        if (!answers) throw new ModelOutputError("invalid_output", result?.usage ?? null, result?.latencyMs ?? 0, result?.servingProvider, result?.answeredBy.provider);
        if (local && "legacy" in local && local.remember && result?.answeredBy.provider === planned.provider &&
          result.answeredBy.model === planned.model) rememberLegacyLocalProofread(planned);
        reuse.commit(new Map(reuse.misses.map((sentence, index) => [sentence, answers[index]])),
          sanitizeModelRequestModel(result?.answeredBy.provider ?? planned.provider, result?.answeredBy.model ?? planned.model));
      } else if (result) {
        parsed = job.parse(result.content);
        if (!parsed) throw new ModelOutputError("invalid_output", result.usage, result.latencyMs, result.servingProvider, result.answeredBy.provider);
      }
    }

    let memory: ReturnType<typeof sentenceMemory> | undefined;
    if (reuse && covered && job.reuse) {
      const answers = covered.merge(await reuse.results());
      requireTextEpoch(learner.id, epoch, db);
      if (!contexts?.stillCurrent() || answers.some((answer) => answer === null)) throw new ConflictError();
      parsed = fromText(text, covered.plain, resolveSentenceAnswers(covered.plain, answers as ProofreadOutput[], job.reuse.mode, words));
      memory = sentenceMemory(covered.plain, answers, reuse.facts);
    }

    const latencyMs = localLatencyMs ?? result?.latencyMs ?? Math.round(performance.now() - started);
    const reply = immediate((tx) => {
      requireTextEpoch(learner.id, epoch, tx);
      const suggestions = job.reuse
        ? filterDismissedFixes(tx, learner.id, job.reuse.sentences, parsed ?? [], now)
        : (parsed ?? []).map((suggestion) => ({ ...suggestion, origin: "learning" as const }));
      insertSuggestions(tx, runId, learner.id, suggestions);
      updateRun(tx, runId, learner.id, "ok", latencyMs, result?.servingProvider, settledCostMicros,
        result?.usage?.cacheReadTokens ?? null);
      if (reservation) settle(reservation.id, settledCostMicros, { db: tx, now });
      return {
        suggestions,
        ...(job.reuse ? memoryRevisions(tx, learner.id, epoch, contexts ? contexts.context : undefined) : {}),
      };
    }, db);

    console.info("[gloss] check served", JSON.stringify({
      purpose: job.purpose,
      provider: result?.answeredBy.provider ?? planned.provider,
      model: sanitizeModelRequestModel(result?.answeredBy.provider ?? planned.provider, result?.answeredBy.model ?? planned.model),
      latencyMs, settledCostMicros,
    }));
    console.info(`[gloss] sentence reuse role=${job.purpose} client=${telemetry.client} cached=${cached} sent=${sent}`);
    return { checkRunId: runId, textHash, ...(covered && covered.heldBack ? { heldBack: true } : {}), ...reply, ...(memory?.length ? { sentenceMemory: memory } : {}),
      quota: NO_QUOTA };
  } catch (error) {
    const latencyMs = result?.latencyMs ?? Math.round(performance.now() - started);
    if (runStarted) {
      if (reservation && !result) {
        closeFailedRun({ db, now, reservation, runId, learnerId: learner.id, price: planned.price, maxCostMicros }, error, latencyMs);
      } else {
        immediate((tx) => {
          if (reservation) settle(reservation.id, settledCostMicros, { db: tx, now });
          updateRun(tx, runId, learner.id, "failed", latencyMs, result?.servingProvider, settledCostMicros,
            result?.usage?.cacheReadTokens ?? null);
        }, db);
      }
    }
    requireTextEpoch(learner.id, epoch, db);
    throw error;
  } finally {
    reuse?.commit(new Map());
  }
}

function insertSuggestions(db: DatabaseSync, runId: string, learnerId: string, suggestions: Suggestion[]): void {
  const insert = db.prepare(
    `INSERT INTO suggestions
       (id, check_run_id, learner_id, "start", "end", original, replacement, category, reason,
        meaning_change, meaning, ipa, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
  );
  for (const s of suggestions) {
    insert.run(s.id, runId, learnerId, s.start, s.end, s.original, s.replacement, s.category,
      s.reason, s.meaningChange ? 1 : 0, s.meaning, s.ipa ?? null);
  }
}

interface Bookkeeping {
  db: DatabaseSync;
  now: Date;
  reservation: Reservation;
  runId: string;
  learnerId: string;
  price: TextPrice;
  maxCostMicros: number;
}

// Settles the reservation and closes the check run after a failed call:
// - outcome unknown (timeout, dropped connection): keep counting max cost;
// - provider refused the request: nothing was billed, cost 0;
// - unusable output: the work was billed, so use reported usage or max cost.
function closeFailedRun(b: Bookkeeping, error: unknown, latencyMs: number): void {
  immediate((tx) => {
    const deps = { db: tx, now: b.now };
    if (error instanceof TextsForgottenError && releaseUndispatchedReservation(b.reservation.id, tx)) {
      updateRun(tx, b.runId, b.learnerId, "failed", latencyMs, undefined, 0);
    } else if (error instanceof ModelHttpError || error instanceof RateLimitedError) {
      closeFailedCall(b.reservation.id, error, deps);
      updateRun(tx, b.runId, b.learnerId, "failed", latencyMs, undefined, 0);
    } else if (error instanceof ModelOutputError) {
      const settledCostMicros = settledTextCostMicros(b.price, error.usage, b.maxCostMicros);
      settle(b.reservation.id, settledCostMicros, deps);
      updateRun(tx, b.runId, b.learnerId, "failed", latencyMs, error.servingProvider, settledCostMicros,
        error.usage?.cacheReadTokens ?? null);
    } else {
      // ModelTimeoutError or anything unexpected: the provider may have done
      // the work, unless the request never left.
      closeFailedCall(b.reservation.id, error, deps);
      const status = error instanceof ModelTimeoutError ? "unknown" : "failed";
      updateRun(tx, b.runId, b.learnerId, status, latencyMs);
    }
  }, b.db);
}

function updateRun(
  db: DatabaseSync,
  runId: string,
  learnerId: string,
  status: "ok" | "failed" | "unknown",
  latencyMs: number,
  servingProvider?: string,
  settledCostMicros?: number,
  // Provider-reported cached input tokens; null when the provider reported no usage.
  cachedTokens: number | null = null,
): void {
  db.prepare(
    `UPDATE check_runs SET status = ?, latency_ms = ?, serving_provider = ?, settled_cost_micros = ?, cached_tokens = ?
     WHERE id = ? AND learner_id = ?`,
  ).run(status, latencyMs, servingProvider ?? null, settledCostMicros ?? null, cachedTokens, runId, learnerId);
}

function storedSuggestions(db: DatabaseSync, learnerId: string, runId: string): Suggestion[] {
  const rows: Row[] = learnerScope(learnerId, db).select("suggestions", {
    where: "check_run_id = :runId",
    params: { runId },
    orderBy: "start",
  });
  return rows.map((row) => ({
    id: String(row.id),
    source: "ai",
    category: row.category as Suggestion["category"],
    start: Number(row.start),
    end: Number(row.end),
    original: String(row.original),
    replacement: String(row.replacement),
    reason: String(row.reason),
    meaningChange: row.meaning_change === 1,
    meaning: row.meaning === null ? null : String(row.meaning),
    ipa: row.category === "expression" ? sanitizeIpa(row.ipa, String(row.replacement)) : null,
  }));
}
