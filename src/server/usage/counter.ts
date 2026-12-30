import type { DatabaseSync } from "node:sqlite";
import { getDb, immediate } from "../db";
import { BUILTIN_PROVIDER } from "../models/builtin/catalog";
import type { UsageRecord } from "./index";

export interface DailyModelUsage {
  day: string;
  provider: string;
  task: "dictation" | "writing" | "practice";
  requests: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  audioSeconds: number | null;
  costMicros: number | null;
  unpricedRequests: number | null;
  priceStatus: "known" | "estimated" | "price unknown";
  cacheHitRate: number | null;
}

// The operation of a call that names none (older callers).
export const UNASSIGNED_ROLE = "unassigned";
const ROLE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

export interface ModelUsageInput {
  learnerId: string;
  provider: string;
  task: DailyModelUsage["task"];
  model: string;
  usage: UsageRecord | null;
  // The reservation role of the call, e.g. "proofread". Empty means UNASSIGNED_ROLE.
  role?: string;
  // The provider returned an answer. Defaults to true when usage was reported.
  answered?: boolean;
  // The attempt ran on the fallback route. Defaults to false.
  fallback?: boolean;
  // The answer reported token counts: needs usage and answered. Defaults to usage !== null.
  // false keeps usage for the daily totals (price, audio duration) and adds no tokens here.
  measured?: boolean;
  now?: Date;
  db?: DatabaseSync;
}

// One call is one provider attempt. Both aggregates are written in one
// transaction. Tokens count only measured answers, so an attempt without token
// counts adds nothing to the averages.
export function recordModelUsage(input: ModelUsageInput): void {
  if (!input.learnerId || !/^[a-z][a-z0-9_-]{0,31}$/.test(input.provider) || !input.model) {
    throw new TypeError("Invalid model usage identity");
  }
  const usage = input.usage;
  const role = input.role || UNASSIGNED_ROLE;
  const measured = input.measured ?? (usage !== null);
  const answered = input.answered ?? (usage !== null);
  if (!ROLE_PATTERN.test(role) || (measured && (usage === null || !answered))) {
    throw new TypeError("Invalid model usage flags");
  }
  // Only a measured answer adds tokens to the per-role table.
  const measuredUsage = measured ? usage : null;
  const fallback = input.fallback ?? false;
  // A model on the person's own computer is never billed.
  const unbilled = input.provider === "local" || input.provider === BUILTIN_PROVIDER;
  const unknown = !unbilled && (!usage || usage.costMicros === null);
  const estimated = usage?.costSource === "computed" && usage.priceStatus === "estimated";
  const cost = unbilled ? 0 : usage?.costMicros ?? 0;
  const unpricedRequests = unknown ? 1 : 0;
  const day = (input.now ?? new Date()).toISOString().slice(0, 10);
  immediate((tx) => {
    tx.prepare(`INSERT INTO model_usage_daily
      (learner_id, day, provider, task, requests, input_tokens, cache_read_tokens, output_tokens,
       audio_seconds, cost_micros, unpriced_requests, price_unknown, price_estimated)
      VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (learner_id, day, provider, task) DO UPDATE SET
        requests = requests + 1,
        input_tokens = input_tokens + excluded.input_tokens,
        cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
        output_tokens = output_tokens + excluded.output_tokens,
        audio_seconds = CASE WHEN audio_seconds IS NULL OR excluded.audio_seconds IS NULL
          THEN NULL ELSE audio_seconds + excluded.audio_seconds END,
        cost_micros = CASE WHEN cost_micros IS NULL AND unpriced_requests IS NULL THEN NULL
          ELSE COALESCE(cost_micros, 0) + excluded.cost_micros END,
        unpriced_requests = CASE WHEN unpriced_requests IS NULL THEN NULL
          ELSE unpriced_requests + excluded.unpriced_requests END,
        price_unknown = MAX(price_unknown, excluded.price_unknown),
        price_estimated = MAX(price_estimated, excluded.price_estimated)`)
      .run(input.learnerId, day, input.provider, input.task,
        usage?.inputTokens ?? 0, usage?.cacheReadTokens ?? 0, usage?.outputTokens ?? 0,
        usage?.audioSeconds ?? null, cost, unpricedRequests, unknown ? 1 : 0, estimated ? 1 : 0);
    // output_tokens here is the full output (reasoning included), so the
    // daily output_tokens plus reasoning_tokens of this table reconcile.
    tx.prepare(`INSERT INTO model_usage_role_daily
      (learner_id, day, provider, model, task, role, requests, answers, measured_responses,
       fallback_switches, input_tokens, cache_read_tokens, output_tokens, reasoning_tokens,
       audio_seconds, audio_unknown_requests)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (learner_id, day, provider, model, task, role) DO UPDATE SET
        requests = requests + 1,
        answers = answers + excluded.answers,
        measured_responses = measured_responses + excluded.measured_responses,
        fallback_switches = fallback_switches + excluded.fallback_switches,
        input_tokens = input_tokens + excluded.input_tokens,
        cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
        output_tokens = output_tokens + excluded.output_tokens,
        reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
        audio_seconds = audio_seconds + excluded.audio_seconds,
        audio_unknown_requests = audio_unknown_requests + excluded.audio_unknown_requests`)
      .run(input.learnerId, day, input.provider, input.model, input.task, role,
        answered ? 1 : 0, measured ? 1 : 0, fallback ? 1 : 0,
        measuredUsage?.inputTokens ?? 0, measuredUsage?.cacheReadTokens ?? 0,
        measuredUsage?.totalOutputTokens ?? 0, measuredUsage?.reasoningTokens ?? 0,
        usage?.audioSeconds ?? 0, input.task === "dictation" && (usage?.audioSeconds ?? null) === null ? 1 : 0);
  }, input.db ?? getDb());
}

export function readDailyModelUsage(
  learnerId: string,
  options: { day?: string; db?: DatabaseSync } = {},
): DailyModelUsage[] {
  if (!learnerId) throw new TypeError("learnerId is required");
  const rows = options.day
    ? (options.db ?? getDb()).prepare(`SELECT * FROM model_usage_daily WHERE learner_id = ? AND day = ?
        ORDER BY provider, task`).all(learnerId, options.day)
    : (options.db ?? getDb()).prepare(`SELECT * FROM model_usage_daily WHERE learner_id = ?
        ORDER BY day DESC, provider, task`).all(learnerId);
  return rows.map((row) => {
    const inputTokens = Number(row.input_tokens);
    const cacheReadTokens = Number(row.cache_read_tokens);
    const priceUnknown = Number(row.price_unknown) === 1;
    const priceEstimated = Number(row.price_estimated) === 1;
    const costMicros = row.cost_micros === null ? null : Number(row.cost_micros);
    const unpricedRequests = row.unpriced_requests === null ? null : Number(row.unpriced_requests);
    const incompleteLegacyTotal = priceUnknown && (costMicros === null || unpricedRequests === null);
    return {
      day: String(row.day),
      provider: String(row.provider),
      task: String(row.task) as DailyModelUsage["task"],
      requests: Number(row.requests),
      inputTokens,
      cacheReadTokens,
      outputTokens: Number(row.output_tokens),
      audioSeconds: row.audio_seconds === null ? null : Number(row.audio_seconds),
      costMicros,
      unpricedRequests,
      priceStatus: incompleteLegacyTotal ? "price unknown" : priceEstimated ? "estimated" : "known",
      cacheHitRate: inputTokens > 0 ? cacheReadTokens / inputTokens : null,
    };
  });
}

export interface RoleModelUsageTotal {
  role: string;
  provider: string;
  requests: number;
  answers: number;
  measuredResponses: number;
  fallbackSwitches: number;
  inputTokens: number;
  cacheReadTokens: number;
  // Full output, reasoning included.
  outputTokens: number;
  reasoningTokens: number;
  // (input + full output) per measured answer; null when no answer reported counts.
  averageTokens: number | null;
  // Speech sent, as far as its length is known, and the speech requests of unknown length.
  audioSeconds: number;
  audioUnknownRequests: number;
}

function monthRange(month: string): [string, string] {
  if (!MONTH_PATTERN.test(month)) throw new TypeError("month must be YYYY-MM");
  const start = `${month}-01`;
  const end = new Date(`${start}T00:00:00.000Z`);
  end.setUTCMonth(end.getUTCMonth() + 1);
  return [start, end.toISOString().split("T")[0]!];
}

// Sentences answered from engine writing memory in one UTC month. Only
// successful runs count. This number survives Forget my texts like the
// rest of the usage totals.
export function readMonthlyAnsweredFromMemory(
  learnerId: string,
  month: string,
  options: { db?: DatabaseSync } = {},
): number {
  if (!learnerId) throw new TypeError("learnerId is required");
  const [start, end] = monthRange(month);
  const row = (options.db ?? getDb()).prepare(`SELECT
      (SELECT COALESCE(SUM(cached_sentences), 0) FROM check_runs
        WHERE learner_id = ? AND status = 'ok' AND created_at >= ? AND created_at < ?)
      + (SELECT COALESCE(SUM(cached_sentences), 0) FROM detect_runs
        WHERE learner_id = ? AND status = 'ok' AND created_at >= ? AND created_at < ?)
      AS total`).get(learnerId, start, end, learnerId, start, end);
  return Number(row?.total ?? 0);
}

// One UTC month of one learner, per operation and provider. Models are
// summed into their provider, so a fallback model adds to its own provider.
export function readMonthlyRoleModelUsage(
  learnerId: string,
  month: string,
  options: { db?: DatabaseSync } = {},
): RoleModelUsageTotal[] {
  if (!learnerId) throw new TypeError("learnerId is required");
  const [start, end] = monthRange(month);
  const rows = (options.db ?? getDb()).prepare(`SELECT role, provider,
      SUM(requests) AS requests,
      SUM(answers) AS answers,
      SUM(measured_responses) AS measured_responses,
      SUM(fallback_switches) AS fallback_switches,
      SUM(input_tokens) AS input_tokens,
      SUM(cache_read_tokens) AS cache_read_tokens,
      SUM(output_tokens) AS output_tokens,
      SUM(reasoning_tokens) AS reasoning_tokens,
      SUM(audio_seconds) AS audio_seconds,
      SUM(audio_unknown_requests) AS audio_unknown_requests
    FROM model_usage_role_daily
    WHERE learner_id = ? AND day >= ? AND day < ?
    GROUP BY role, provider
    ORDER BY SUM(requests) DESC, role, provider`).all(learnerId, start, end);
  return rows.map((row) => {
    const measuredResponses = Number(row.measured_responses);
    const inputTokens = Number(row.input_tokens);
    const outputTokens = Number(row.output_tokens);
    return {
      role: String(row.role),
      provider: String(row.provider),
      requests: Number(row.requests),
      answers: Number(row.answers),
      measuredResponses,
      fallbackSwitches: Number(row.fallback_switches),
      inputTokens,
      cacheReadTokens: Number(row.cache_read_tokens),
      outputTokens,
      reasoningTokens: Number(row.reasoning_tokens),
      averageTokens: measuredResponses > 0 ? (inputTokens + outputTokens) / measuredResponses : null,
      audioSeconds: Number(row.audio_seconds),
      audioUnknownRequests: Number(row.audio_unknown_requests),
    };
  });
}
