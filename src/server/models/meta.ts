// Adapter for the Meta model API (OpenAI-style chat completions). This is the
// only place that talks to the provider. One call, no retries, no fallback to
// another provider: a failed call is reported and the budget reservation
// decides what it cost.
import { getConfig, type AppConfig } from "../config";
import {
  ModelNotConfiguredError,
  type TokenUsage,
} from "./errors";
import type { ReasoningEffort } from "./catalog";
import { textPrice } from "./prices";
import { openAiCompatibleChat } from "./openai-compatible";
export { estimateMaxCostMicros } from "./prices";

export const MIN_MAX_TOKENS = 2048;
export const DEFAULT_TIMEOUT_MS = 20_000;

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface MetaChatInput {
  model: string;
  messages: ChatMessage[];
  // Keep the schema flat: the provider rejects recursive schemas.
  jsonSchema: { name: string; schema: Record<string, unknown> };
  maxTokens: number;
  localProofread?: boolean;
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
  signal?: AbortSignal;
  // Overrides the default provider deadline: practice calls a person waits for
  // use a shorter one, offline benches a longer one.
  timeoutMs?: number;
  // Bounds the whole call, a fallback included. A local model has its own,
  // longer limit instead (see chatWithRoute).
  totalTimeoutMs?: number;
}

export interface MetaChatResult {
  content: string;
  // Null when the provider did not report usage in a shape we recognise.
  usage: TokenUsage | null;
  latencyMs: number;
  // OpenRouter reports which upstream provider served the request.
  servingProvider?: string;
  answeredBy: { provider: string; model: string };
}

export interface MetaChatOptions {
  config?: AppConfig;
  timeoutMs?: number;
}

export async function metaChat(
  input: MetaChatInput,
  options: MetaChatOptions = {},
): Promise<MetaChatResult> {
  const config = options.config ?? getConfig();
  const { apiKey } = config.meta;
  if (!apiKey) throw new ModelNotConfiguredError();
  textPrice(input.model);
  const route = { tier: "smart", provider: "meta", model: input.model, price: textPrice(input.model) } as const;
  return openAiCompatibleChat({ ...input, timeoutMs: options.timeoutMs ?? input.timeoutMs }, route, config);
}
