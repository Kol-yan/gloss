export type UsageFormat = "openai" | "anthro\u0070ic" | "gemini" | "openrouter" | "mock" | "audio";
export type PriceStatus = "known" | "estimated" | "unknown";
export type CostSource = "reported" | "computed" | "unknown";

export interface PriceRate {
  // Micro-dollars per million tokens. Unknown prices use null, never zero.
  microsPerMillionTokens: number | null;
  unit: "micro-USD per million tokens";
  status: PriceStatus;
  sourceUrl: string;
  checkedOn: string;
}

export interface AudioPriceRate {
  // Micro-dollars per second; an hourly price gives a fraction.
  microsPerSecond: number | null;
  unit: "micro-USD per second";
  secondRounding: "floor" | "fractional";
  // The shortest time the provider bills for one request.
  minimumSeconds?: number;
  // A live connection is billed for its audio unless the provider bills the time it is open.
  billedTime?: "audio" | "connection";
  status: PriceStatus;
  sourceUrl: string;
  checkedOn: string;
}

export interface UsagePrice {
  model: string;
  unit: "micro-USD per million tokens";
  rates: {
    freshInput: PriceRate;
    cacheRead: PriceRate;
    cacheWrite: PriceRate;
    cacheWrite5m?: PriceRate;
    cacheWrite1h?: PriceRate;
    output: PriceRate;
    reasoning: PriceRate;
  };
  audio?: AudioPriceRate;
}

export interface UsageRecord {
  format: UsageFormat;
  // inputTokens is the effective input total. Its component buckets are disjoint.
  inputTokens: number;
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  toolUsePromptTokens: number;
  // outputTokens excludes reasoningTokens; their sum is totalOutputTokens.
  outputTokens: number;
  reasoningTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  // Null means a transcription response did not provide a duration.
  audioSeconds: number | null;
  // Provider cost is retained even when it is zero. Null means not reported or incomplete.
  reportedCostMicros: number | null;
  computedCostMicros: number | null;
  // The provider value wins when present; otherwise the known-rate calculation is used.
  costMicros: number | null;
  costSource: CostSource;
  priceStatus: PriceStatus;
  costDifferenceMicros: number | null;
  costDifferenceRatio: number | null;
  costMismatch: boolean;
}

export interface CacheHitStats {
  connectionId: string;
  cacheReadTokens: number;
  inputTokens: number;
  cacheHitRate: number | null;
}

export interface CacheHitSummary {
  connections: CacheHitStats[];
  total: Omit<CacheHitStats, "connectionId">;
}

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function optionalCount(record: RecordValue, key: string): number | null {
  if (record[key] === undefined || record[key] === null) return 0;
  return safeCount(record[key]);
}

function childRecord(parent: RecordValue, key: string): RecordValue | null {
  const value = parent[key];
  if (value === undefined || value === null) return {};
  return isRecord(value) ? value : null;
}

interface TokenParts {
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  toolUsePromptTokens?: number;
  outputTokens: number;
  reasoningTokens: number;
  audioSeconds?: number | null;
}

function makeRecord(
  format: UsageFormat,
  parts: TokenParts,
  reportedCostMicros: number | null,
): UsageRecord | null {
  const cacheWrite5mTokens = parts.cacheWrite5mTokens ?? 0;
  const cacheWrite1hTokens = parts.cacheWrite1hTokens ?? 0;
  const toolUsePromptTokens = parts.toolUsePromptTokens ?? 0;
  const cacheWriteTokens = parts.cacheWriteTokens;
  if (cacheWrite5mTokens + cacheWrite1hTokens > cacheWriteTokens) return null;

  const inputTokens = parts.freshInputTokens + parts.cacheReadTokens + cacheWriteTokens + toolUsePromptTokens;
  const totalOutputTokens = parts.outputTokens + parts.reasoningTokens;
  const totalTokens = inputTokens + totalOutputTokens;
  if (![inputTokens, totalOutputTokens, totalTokens].every(Number.isSafeInteger)) return null;
  if (parts.audioSeconds !== undefined && parts.audioSeconds !== null &&
    (!Number.isFinite(parts.audioSeconds) || parts.audioSeconds < 0)) return null;

  return {
    format,
    inputTokens,
    freshInputTokens: parts.freshInputTokens,
    cacheReadTokens: parts.cacheReadTokens,
    cacheWriteTokens,
    cacheWrite5mTokens,
    cacheWrite1hTokens,
    toolUsePromptTokens,
    outputTokens: parts.outputTokens,
    reasoningTokens: parts.reasoningTokens,
    totalOutputTokens,
    totalTokens,
    audioSeconds: parts.audioSeconds === undefined ? 0 : parts.audioSeconds,
    reportedCostMicros,
    computedCostMicros: null,
    costMicros: reportedCostMicros,
    costSource: reportedCostMicros === null ? "unknown" : "reported",
    priceStatus: "unknown",
    costDifferenceMicros: null,
    costDifferenceRatio: null,
    costMismatch: false,
  };
}

function reportedUsd(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function recordReportedCost(format: UsageFormat, usage: RecordValue): number | null {
  const cost = reportedUsd(usage.cost);
  if (cost === null) return null;
  if (format !== "openrouter" || usage.is_byok !== true) return usdValuesToMicros([cost]);
  const details = childRecord(usage, "cost_details");
  if (!details) return null;
  const upstream = reportedUsd(details.upstream_inference_cost);
  if (upstream === null) return null;
  return usdValuesToMicros([cost, upstream]);
}

// Reads a provider's reported USD amount without requiring valid token fields.
// The transport layer uses this so a malformed usage breakdown cannot discard
// a valid amount the provider has already billed.
export function reportedUsageCostMicros(format: UsageFormat, response: unknown): number | null {
  if (!isRecord(response)) return null;
  const usage = isRecord(response.usage) ? response.usage : null;
  return usage ? recordReportedCost(format, usage) : null;
}

function parseOpenAiUsage(format: "openai" | "openrouter" | "mock", envelope: RecordValue): UsageRecord | null {
  const strict = parseStrictOpenAiUsage(format, envelope);
  if (strict || format !== "openrouter") return strict;
  return parseCoarseOpenRouterUsage(envelope);
}

// OpenRouter routes one model through many upstream hosts, and some of them
// report a total, a cache bucket or a reasoning count that does not reconcile
// with the prompt and completion counts. The counts of the two main buckets
// are still what the host billed, so they are kept (without a breakdown)
// instead of dropping the whole answer from the learner's usage.
function parseCoarseOpenRouterUsage(envelope: RecordValue): UsageRecord | null {
  const usage = isRecord(envelope.usage) ? envelope.usage : null;
  if (!usage) return null;
  const prompt = safeCount(usage.prompt_tokens ?? usage.input_tokens);
  const completion = safeCount(usage.completion_tokens ?? usage.output_tokens);
  if (prompt === null || completion === null) return null;
  return makeRecord("openrouter", {
    freshInputTokens: prompt,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: completion,
    reasoningTokens: 0,
  }, recordReportedCost("openrouter", usage));
}

function parseStrictOpenAiUsage(format: "openai" | "openrouter" | "mock", envelope: RecordValue): UsageRecord | null {
  const usage = isRecord(envelope.usage) ? envelope.usage : null;
  if (!usage) return null;
  const prompt = safeCount(usage.prompt_tokens ?? usage.input_tokens);
  const completion = safeCount(usage.completion_tokens ?? usage.output_tokens);
  if (prompt === null || completion === null) return null;

  const promptDetails = childRecord(usage, "prompt_tokens_details");
  const completionDetails = childRecord(usage, "completion_tokens_details");
  if (!promptDetails || !completionDetails) return null;
  const cacheRead = optionalCount(promptDetails, "cached_tokens");
  const cacheWrite = optionalCount(promptDetails, "cache_write_tokens");
  const reasoning = optionalCount(completionDetails, "reasoning_tokens");
  if (cacheRead === null || cacheWrite === null || reasoning === null || cacheRead + cacheWrite > prompt || reasoning > completion) {
    return null;
  }

  const expectedTotal = prompt + completion;
  const total = optionalCount(usage, "total_tokens");
  if (total === null || (usage.total_tokens !== undefined && total !== expectedTotal)) return null;

  const record = makeRecord(format, {
    freshInputTokens: prompt - cacheRead - cacheWrite,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: completion - reasoning,
    reasoningTokens: reasoning,
  }, recordReportedCost(format, usage));
  return record;
}

function parseMessagesUsage(envelope: RecordValue): UsageRecord | null {
  const usage = isRecord(envelope.usage) ? envelope.usage : null;
  if (!usage) return null;
  const fresh = safeCount(usage.input_tokens);
  const cacheRead = optionalCount(usage, "cache_read_input_tokens");
  const cacheWrite = optionalCount(usage, "cache_creation_input_tokens");
  const outputTotal = safeCount(usage.output_tokens);
  const outputDetails = childRecord(usage, "output_tokens_details");
  if (fresh === null || cacheRead === null || cacheWrite === null || outputTotal === null || !outputDetails) return null;
  const reasoning = optionalCount(outputDetails, "thinking_tokens");
  if (reasoning === null || reasoning > outputTotal) return null;

  const cacheCreation = childRecord(usage, "cache_creation");
  if (!cacheCreation) return null;
  const write5m = optionalCount(cacheCreation, "ephemeral_5m_input_tokens");
  const write1h = optionalCount(cacheCreation, "ephemeral_1h_input_tokens");
  if (write5m === null || write1h === null || write5m + write1h > cacheWrite) return null;

  return makeRecord("anthro\u0070ic", {
    freshInputTokens: fresh,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    cacheWrite5mTokens: write5m,
    cacheWrite1hTokens: write1h,
    outputTokens: outputTotal - reasoning,
    reasoningTokens: reasoning,
  }, recordReportedCost("anthro\u0070ic", usage));
}

function parseGeminiUsage(envelope: RecordValue): UsageRecord | null {
  const usage = isRecord(envelope.usageMetadata) ? envelope.usageMetadata : null;
  if (!usage) return null;
  const prompt = safeCount(usage.promptTokenCount);
  const cacheRead = optionalCount(usage, "cachedContentTokenCount");
  const output = safeCount(usage.candidatesTokenCount);
  const reasoning = optionalCount(usage, "thoughtsTokenCount");
  const toolUse = optionalCount(usage, "toolUsePromptTokenCount");
  if (prompt === null || cacheRead === null || output === null || reasoning === null || toolUse === null || cacheRead > prompt) {
    return null;
  }
  const expectedTotal = prompt + toolUse + output + reasoning;
  const total = optionalCount(usage, "totalTokenCount");
  if (total === null || (usage.totalTokenCount !== undefined && total !== expectedTotal)) return null;
  return makeRecord("gemini", {
    freshInputTokens: prompt - cacheRead,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: 0,
    toolUsePromptTokens: toolUse,
    outputTokens: output,
    reasoningTokens: reasoning,
  }, recordReportedCost("gemini", usage));
}

function parseAudioUsage(envelope: RecordValue): UsageRecord | null {
  const audioSeconds = envelope.audioSeconds === undefined || envelope.audioSeconds === null
    ? null
    : typeof envelope.audioSeconds === "number" && Number.isFinite(envelope.audioSeconds) && envelope.audioSeconds >= 0
      ? envelope.audioSeconds
      : NaN;
  if (typeof audioSeconds === "number" && Number.isNaN(audioSeconds)) return null;
  const usage = isRecord(envelope.usage) ? envelope.usage : envelope;
  return makeRecord("audio", {
    freshInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    audioSeconds,
  }, recordReportedCost("audio", usage));
}

export function normalizeProviderUsage(
  format: UsageFormat,
  response: unknown,
  price?: UsagePrice,
): UsageRecord | null {
  if (!isRecord(response)) return null;
  let usage: UsageRecord | null;
  switch (format) {
    case "openai":
    case "openrouter":
    case "mock":
      usage = parseOpenAiUsage(format, response);
      break;
    case "anthro\u0070ic":
      usage = parseMessagesUsage(response);
      break;
    case "gemini":
      usage = parseGeminiUsage(response);
      break;
    case "audio":
      usage = parseAudioUsage(response);
      break;
  }
  return usage && price ? priceUsage(usage, price) : usage;
}

export function normalizeProviderAudioUsage(
  format: UsageFormat | "unknown" | undefined,
  response: unknown,
  price?: UsagePrice,
): UsageRecord | null {
  if (!isRecord(response)) return null;
  const durationMs = response.audioDurationMs;
  const nestedDuration = isRecord(response.usage) ? response.usage.seconds : undefined;
  const openRouterDuration = typeof nestedDuration === "number" && Number.isFinite(nestedDuration) && nestedDuration >= 0
    ? nestedDuration
    : response.duration;
  const audioSeconds = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
    ? durationMs / 1000
    : response.audioSeconds ?? (format === "openrouter" ? openRouterDuration : undefined);
  return normalizeProviderUsage("audio", { ...response, audioSeconds }, price);
}

interface DecimalValue {
  coefficient: bigint;
  scale: number;
}

function decimalValue(value: number): DecimalValue {
  if (!Number.isFinite(value) || value < 0) throw new RangeError("value must be finite and non-negative");
  const source = value.toString().toLowerCase();
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(source);
  if (!match) throw new RangeError("value must be a non-negative decimal number");
  const fraction = match[2] ?? "";
  const exponent = Number(match[3] ?? 0);
  let scale = fraction.length - exponent;
  let coefficient = BigInt(`${match[1]}${fraction}`);
  if (scale < 0) {
    coefficient *= BigInt(10) ** BigInt(-scale);
    scale = 0;
  }
  if (scale > 1000) throw new RangeError("decimal scale is too large");
  return { coefficient, scale };
}

function ceilDivide(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - BigInt(1)) / denominator;
}

function toSafeInteger(value: bigint): number {
  if (value < BigInt(0) || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("cost exceeds a safe integer");
  return Number(value);
}

// Converts one or more non-negative USD amounts to whole micro-dollars, rounding up once.
export function usdValuesToMicros(values: readonly number[]): number | null {
  try {
    const decimals = values.map(decimalValue);
    const scale = decimals.reduce((max, value) => Math.max(max, value.scale), 0);
    const total = decimals.reduce(
      (sum, value) => sum + value.coefficient * (BigInt(10) ** BigInt(scale - value.scale)),
      BigInt(0),
    );
    return toSafeInteger(ceilDivide(total * BigInt(1_000_000), BigInt(10) ** BigInt(scale)));
  } catch {
    return null;
  }
}

export function roundMicroDollarsUp(value: number): number {
  const decimal = decimalValue(value);
  return toSafeInteger(ceilDivide(decimal.coefficient, BigInt(10) ** BigInt(decimal.scale)));
}

export function tokenCostMicros(
  parts: readonly { tokens: number; microsPerMillionTokens: number }[],
): number {
  let numerator = BigInt(0);
  for (const { tokens, microsPerMillionTokens } of parts) {
    if (!Number.isSafeInteger(tokens) || tokens < 0 ||
      !Number.isSafeInteger(microsPerMillionTokens) || microsPerMillionTokens < 0) {
      throw new RangeError("token counts and rates must be non-negative safe integers");
    }
    numerator += BigInt(tokens) * BigInt(microsPerMillionTokens);
  }
  return toSafeInteger(ceilDivide(numerator, BigInt(1_000_000)));
}

export function usdPerMillionTokenCostMicros(
  parts: readonly { tokens: number; usdPerMillionTokens: number }[],
): number {
  const decimals = parts.map(({ tokens, usdPerMillionTokens }) => {
    if (!Number.isSafeInteger(tokens) || tokens < 0) {
      throw new RangeError("token counts must be non-negative safe integers");
    }
    return { tokens, rate: decimalValue(usdPerMillionTokens) };
  });
  const scale = decimals.reduce((max, part) => Math.max(max, part.rate.scale), 0);
  const numerator = decimals.reduce(
    (sum, part) => sum + BigInt(part.tokens) * part.rate.coefficient *
      (BigInt(10) ** BigInt(scale - part.rate.scale)),
    BigInt(0),
  );
  return toSafeInteger(ceilDivide(numerator, BigInt(10) ** BigInt(scale)));
}

export function asrCostWithSafetyMicros(seconds: number, usdPerMinute: number): number {
  const duration = decimalValue(seconds);
  const rate = decimalValue(usdPerMinute);
  const numerator = duration.coefficient * rate.coefficient * BigInt(1_000_000) * BigInt(5);
  const denominator = BigInt(10) ** BigInt(duration.scale + rate.scale) * BigInt(60) * BigInt(4);
  return toSafeInteger(ceilDivide(numerator, denominator));
}

export function multiplyMicroDollarsUp(value: number, numerator: number, denominator: number): number {
  if (!Number.isSafeInteger(numerator) || numerator < 0 || !Number.isSafeInteger(denominator) || denominator < 1) {
    throw new RangeError("ratio must contain safe non-negative integers and a positive denominator");
  }
  const decimal = decimalValue(value);
  const scaledNumerator = decimal.coefficient * BigInt(numerator);
  const scaledDenominator = (BigInt(10) ** BigInt(decimal.scale)) * BigInt(denominator);
  return toSafeInteger(ceilDivide(scaledNumerator, scaledDenominator));
}

interface CostCalculation {
  costMicros: number | null;
  priceStatus: PriceStatus;
}

function rateStatus(status: PriceStatus, rate: number | null): PriceStatus {
  return status === "unknown" || rate === null ? "unknown" : status;
}

function worseStatus(current: PriceStatus, next: PriceStatus): PriceStatus {
  if (current === "unknown" || next === "unknown") return "unknown";
  if (current === "estimated" || next === "estimated") return "estimated";
  return "known";
}

function addTokenCost(
  count: number,
  rate: PriceRate | undefined,
  total: { numerator: bigint; scale: number; status: PriceStatus; unknown: boolean },
): void {
  if (count === 0) return;
  const microsPerMillion = rate?.microsPerMillionTokens ?? null;
  const status = rateStatus(rate?.status ?? "unknown", microsPerMillion);
  total.status = worseStatus(total.status, status);
  if (microsPerMillion === null || status === "unknown") {
    total.unknown = true;
    return;
  }
  total.numerator += BigInt(count) * BigInt(microsPerMillion) * (BigInt(10) ** BigInt(total.scale));
}

function calculateUsageCost(record: UsageRecord, price: UsagePrice): CostCalculation {
  const billableAudioSeconds = record.audioSeconds === null
    ? null
    : Math.max(price.audio?.minimumSeconds ?? 0,
      price.audio?.secondRounding === "floor" ? Math.floor(record.audioSeconds) : record.audioSeconds);
  const audioRate = price.audio?.microsPerSecond ?? null;
  const rateValue = audioRate === null ? null : decimalValue(audioRate);
  const audioValue = billableAudioSeconds === null ? null : decimalValue(billableAudioSeconds);
  const audioScale = (audioValue?.scale ?? 0) + (rateValue?.scale ?? 0);
  const scale = Math.max(6, audioScale);
  const total = { numerator: BigInt(0), scale, status: "known" as PriceStatus, unknown: false };
  addTokenCost(record.freshInputTokens + record.toolUsePromptTokens, price.rates.freshInput, total);
  addTokenCost(record.cacheReadTokens, price.rates.cacheRead, total);

  if (record.cacheWrite5mTokens + record.cacheWrite1hTokens > 0) {
    const generic = price.rates.cacheWrite;
    addTokenCost(record.cacheWriteTokens - record.cacheWrite5mTokens - record.cacheWrite1hTokens, generic, total);
    addTokenCost(record.cacheWrite5mTokens,
      price.rates.cacheWrite5m ?? generic, total);
    addTokenCost(record.cacheWrite1hTokens,
      price.rates.cacheWrite1h ?? generic, total);
  } else {
    addTokenCost(record.cacheWriteTokens, price.rates.cacheWrite, total);
  }
  addTokenCost(record.outputTokens, price.rates.output, total);
  addTokenCost(record.reasoningTokens, price.rates.reasoning, total);

  if (billableAudioSeconds === null && record.format === "audio") {
    total.unknown = true;
    total.status = "unknown";
  } else if (billableAudioSeconds !== null && billableAudioSeconds > 0) {
    const status = rateStatus(price.audio?.status ?? "unknown", audioRate);
    total.status = worseStatus(total.status, status);
    if (!rateValue || status === "unknown" || !audioValue) {
      total.unknown = true;
    } else {
      total.numerator += audioValue.coefficient * rateValue.coefficient *
        (BigInt(10) ** BigInt(scale - audioScale)) * BigInt(1_000_000);
    }
  }

  if (total.unknown) return { costMicros: null, priceStatus: "unknown" };
  return {
    costMicros: toSafeInteger(ceilDivide(total.numerator, BigInt(1_000_000) * (BigInt(10) ** BigInt(scale)))),
    priceStatus: total.status,
  };
}

export function priceUsage(record: UsageRecord, price: UsagePrice): UsageRecord {
  const calculated = calculateUsageCost(record, price);
  const reportedCostMicros = record.reportedCostMicros;
  const costMicros = reportedCostMicros ?? calculated.costMicros;
  let differenceMicros: number | null = null;
  let differenceRatio: number | null = null;
  let mismatch = false;
  if (reportedCostMicros !== null && calculated.costMicros !== null) {
    differenceMicros = reportedCostMicros - calculated.costMicros;
    differenceRatio = calculated.costMicros === 0
      ? (differenceMicros === 0 ? 0 : null)
      : differenceMicros / calculated.costMicros;
    mismatch = calculated.costMicros === 0
      ? differenceMicros !== 0
      : BigInt(Math.abs(differenceMicros)) * BigInt(100) > BigInt(calculated.costMicros);
  }
  return {
    ...record,
    computedCostMicros: calculated.costMicros,
    costMicros,
    costSource: reportedCostMicros !== null ? "reported" : calculated.costMicros !== null ? "computed" : "unknown",
    priceStatus: calculated.priceStatus,
    costDifferenceMicros: differenceMicros,
    costDifferenceRatio: differenceRatio,
    costMismatch: mismatch,
  };
}

export function cacheHitRateByConnection(
  entries: readonly { connectionId: string; usage: Pick<UsageRecord, "cacheReadTokens" | "inputTokens"> }[],
): CacheHitSummary {
  const totals = new Map<string, { cacheReadTokens: number; inputTokens: number }>();
  for (const { connectionId, usage } of entries) {
    if (!Number.isSafeInteger(usage.cacheReadTokens) || usage.cacheReadTokens < 0 ||
      !Number.isSafeInteger(usage.inputTokens) || usage.inputTokens < 0 ||
      usage.cacheReadTokens > usage.inputTokens) {
      throw new RangeError("connection usage counts must be non-negative and cache reads cannot exceed input");
    }
    const current = totals.get(connectionId) ?? { cacheReadTokens: 0, inputTokens: 0 };
    current.cacheReadTokens += usage.cacheReadTokens;
    current.inputTokens += usage.inputTokens;
    if (!Number.isSafeInteger(current.cacheReadTokens) || !Number.isSafeInteger(current.inputTokens)) {
      throw new RangeError("connection usage totals exceed a safe integer");
    }
    totals.set(connectionId, current);
  }
  const connections = [...totals].map(([connectionId, totalsForConnection]) => ({
    connectionId,
    ...totalsForConnection,
    cacheHitRate: totalsForConnection.inputTokens === 0
      ? null
      : totalsForConnection.cacheReadTokens / totalsForConnection.inputTokens,
  }));
  const total = connections.reduce((sum, current) => ({
    cacheReadTokens: sum.cacheReadTokens + current.cacheReadTokens,
    inputTokens: sum.inputTokens + current.inputTokens,
  }), { cacheReadTokens: 0, inputTokens: 0 });
  if (!Number.isSafeInteger(total.cacheReadTokens) || !Number.isSafeInteger(total.inputTokens)) {
    throw new RangeError("overall usage totals exceed a safe integer");
  }
  return {
    connections,
    total: {
      ...total,
      cacheHitRate: total.inputTokens === 0 ? null : total.cacheReadTokens / total.inputTokens,
    },
  };
}

export { USAGE_PRICES, usagePriceForModel } from "./prices";
