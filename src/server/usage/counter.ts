import type { DatabaseSync } from "node:sqlite";
import { getDb, immediate } from "../db";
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
  priceStatus: "known" | "estimated" | "price unknown";
  cacheHitRate: number | null;
}

export function recordModelUsage(input: {
  learnerId: string;
  provider: string;
  task: DailyModelUsage["task"];
  model: string;
  usage: UsageRecord | null;
  now?: Date;
  db?: DatabaseSync;
}): void {
  if (!input.learnerId || !/^[a-z][a-z0-9_-]{0,31}$/.test(input.provider) || !input.model) {
    throw new TypeError("Invalid model usage identity");
  }
  const usage = input.usage;
  const unknown = !usage || usage.costMicros === null || usage.priceStatus === "unknown";
  const estimated = usage?.priceStatus === "estimated";
  const cost = usage?.costMicros ?? null;
  const day = (input.now ?? new Date()).toISOString().slice(0, 10);
  immediate((tx) => {
    tx.prepare(`INSERT INTO model_usage_daily
      (learner_id, day, provider, task, requests, input_tokens, cache_read_tokens, output_tokens,
       audio_seconds, cost_micros, price_unknown, price_estimated)
      VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (learner_id, day, provider, task) DO UPDATE SET
        requests = requests + 1,
        input_tokens = input_tokens + excluded.input_tokens,
        cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
        output_tokens = output_tokens + excluded.output_tokens,
        audio_seconds = CASE WHEN audio_seconds IS NULL OR excluded.audio_seconds IS NULL
          THEN NULL ELSE audio_seconds + excluded.audio_seconds END,
        cost_micros = CASE WHEN cost_micros IS NULL OR excluded.cost_micros IS NULL
          THEN NULL ELSE cost_micros + excluded.cost_micros END,
        price_unknown = MAX(price_unknown, excluded.price_unknown),
        price_estimated = MAX(price_estimated, excluded.price_estimated)`)
      .run(input.learnerId, day, input.provider, input.task,
        usage?.inputTokens ?? 0, usage?.cacheReadTokens ?? 0, usage?.outputTokens ?? 0,
        usage?.audioSeconds ?? null,
        cost, unknown ? 1 : 0, estimated ? 1 : 0);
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
    return {
      day: String(row.day),
      provider: String(row.provider),
      task: String(row.task) as DailyModelUsage["task"],
      requests: Number(row.requests),
      inputTokens,
      cacheReadTokens,
      outputTokens: Number(row.output_tokens),
      audioSeconds: row.audio_seconds === null ? null : Number(row.audio_seconds),
      costMicros: priceUnknown || row.cost_micros === null ? null : Number(row.cost_micros),
      priceStatus: priceUnknown ? "price unknown" : priceEstimated ? "estimated" : "known",
      cacheHitRate: inputTokens > 0 ? cacheReadTokens / inputTokens : null,
    };
  });
}
