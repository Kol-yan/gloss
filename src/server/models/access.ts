import { isConnectionKey, isProviderKey } from "@/shared/provider-key";
import { getModelDescriptor, getProviderDescriptor, MODEL_CATALOG, PROVIDER_CATALOG, type ProviderId } from "./catalog";
import type { DatabaseSync } from "node:sqlite";
import type { Learner } from "../auth/sessions";
import type { AppConfig } from "../config";
import { getDb } from "../db";
import { AiDisabledError, UnauthorizedError } from "../errors";
import { ModelNotConfiguredError, UnknownModelError } from "./errors";
import { FAST_MODEL_DEFAULT, FAST_PRICE_DEFAULT, MODEL_PRICES, textPrice, type TextPrice } from "./prices";

export type FundingSource = "hosted" | "byok";
export type ByokProvider = ProviderId;
export type ProviderAccess =
  | { provider: "meta"; learnerId?: string; apiKey?: string; connections?: Partial<Record<ByokProvider, string>> }
  | { provider: ByokProvider; apiKey: string; connections?: Partial<Record<ByokProvider, string>>; learnerId?: string };

export const PROVIDER_KEY_HEADER = "X-Gloss-Provider-Key";
export const PROVIDER_ID_HEADER = "X-Gloss-Provider";
export const PROVIDER_KEYS_HEADER = "X-Gloss-Provider-Keys";
// BYOK models. A visitor's fast tier is the default fast model; the operator's
// configured fast model and its price apply to operator-funded calls only.
export const OPENROUTER_FAST_MODEL = FAST_MODEL_DEFAULT;
export const OPENROUTER_TEXT_MODEL = "meta/muse-spark-1.3";
export const OPENROUTER_ASR_MODEL = "meta/muse-voice-transcribe-1.0";

export function fundingSource(learnerId: string, db: DatabaseSync = getDb()): FundingSource {
  const row = db.prepare("SELECT funding_source FROM learners WHERE id = ? AND deleted_at IS NULL").get(learnerId);
  if (!row) throw new UnauthorizedError();
  if (row.funding_source !== "hosted" && row.funding_source !== "byok") throw new AiDisabledError();
  return row.funding_source;
}

export function providerKey(value: string | null | undefined, provider: ByokProvider = "openrouter"): string {
  const key = value?.trim() ?? "";
  const valid = provider === "openrouter" ? isProviderKey(key) : isConnectionKey(key);
  if (!valid) throw new AiDisabledError();
  return key;
}

// Database funding wins over caller objects and request headers. In particular,
// a BYOK learner can never fall through to the operator's configured Meta key.
export function resolveProviderAccess(
  learnerId: string,
  supplied: ProviderAccess | undefined,
  db: DatabaseSync = getDb(),
): ProviderAccess {
  if (fundingSource(learnerId, db) === "hosted") return { provider: "meta", learnerId };
  if (!supplied || !getProviderDescriptor(supplied.provider)) throw new AiDisabledError();
  const connections: Partial<Record<ByokProvider, string>> = {};
  for (const [provider, key] of Object.entries(supplied.connections ?? {})) {
    if (!getProviderDescriptor(provider)) throw new AiDisabledError();
    connections[provider] = providerKey(key, provider);
  }
  if (!supplied.apiKey) throw new AiDisabledError();
  const apiKey = providerKey(supplied.apiKey, supplied.provider);
  connections[supplied.provider] = apiKey;
  return { provider: supplied.provider, apiKey, connections, learnerId };
}

export function providerAccessFromRequest(request: Request, learner: Learner): ProviderAccess {
  if (fundingSource(learner.id) === "hosted") return { provider: "meta" };
  const provider = request.headers.get(PROVIDER_ID_HEADER)?.trim() || "openrouter";
  if (!getProviderDescriptor(provider)) throw new AiDisabledError();
  const connections = readConnectionKeys(request.headers.get(PROVIDER_KEYS_HEADER));
  const apiKey = providerKey(request.headers.get(PROVIDER_KEY_HEADER), provider);
  return { provider, apiKey, connections: { ...connections, [provider]: apiKey }, learnerId: learner.id };
}

function readConnectionKeys(value: string | null): Partial<Record<ByokProvider, string>> {
  if (!value) return {};
  if (value.length > 4096) throw new AiDisabledError();
  let decoded: unknown;
  try { decoded = JSON.parse(value); } catch { throw new AiDisabledError(); }
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) throw new AiDisabledError();
  const entries = Object.entries(decoded);
  if (entries.length > PROVIDER_CATALOG.length) throw new AiDisabledError();
  const result: Partial<Record<ByokProvider, string>> = {};
  for (const [provider, key] of entries) {
    if (!getProviderDescriptor(provider) || typeof key !== "string") {
      throw new AiDisabledError();
    }
    result[provider] = providerKey(key, provider);
  }
  return result;
}

// Text jobs run on one of two tiers. "fast" is a cheap open-weight model for
// routine work; "smart" is Meta Muse Spark for judging learner answers.
export type ModelTier = "fast" | "smart";

// Where one text call goes, resolved before any money is reserved so that a
// misconfiguration fails without a reservation. `price` is the cost bound used
// for the reservation and for settling when the provider reports no cost.
export type TextRoute =
  | { tier: ModelTier; provider: "meta"; model: string; price: TextPrice; priceKnown?: boolean;
      apiKey?: string; connections?: Partial<Record<ByokProvider, string>>; learnerId?: string }
  | { tier: ModelTier; provider: ByokProvider; model: string; price: TextPrice; priceKnown?: boolean;
      apiKey: string; connections?: Partial<Record<ByokProvider, string>>; learnerId?: string };

// Funding decides who pays; hosted tiers retain their configured routes while
// BYOK task preferences choose a model from the learner's own connections.
export function resolveTextRoute(access: ProviderAccess, config: AppConfig, tier: ModelTier): TextRoute {
  if (access.apiKey) {
    const descriptor = getProviderDescriptor(access.provider);
    const task = tier === "fast" ? "Writing" : "Practice";
    const defaultOpenRouterModel = access.provider === "openrouter"
      ? tier === "fast" ? OPENROUTER_FAST_MODEL : OPENROUTER_TEXT_MODEL
      : undefined;
    const model = (defaultOpenRouterModel
      ? getModelDescriptor(access.provider, defaultOpenRouterModel)
      : undefined) ?? MODEL_CATALOG.find((item) => item.provider === access.provider && item.tasks.includes(task)) ??
      MODEL_CATALOG.find((item) => item.provider === access.provider);
    if (!descriptor?.enabled || !descriptor.verified || !model?.verified) throw new ModelNotConfiguredError();
    return { tier, provider: access.provider, model: model.model, ...byokPrice(model.model), apiKey: access.apiKey,
      connections: access.connections, learnerId: access.learnerId };
  }
  if (tier === "smart") {
    if (!config.meta.apiKey) throw new ModelNotConfiguredError();
    return { tier, provider: "meta", model: config.meta.textModel, price: textPrice(config.meta.textModel),
      learnerId: access.learnerId };
  }

  let apiKey: string;
  try {
    apiKey = providerKey(config.openRouter.apiKey);
  } catch {
    throw new ModelNotConfiguredError();
  }
  const route = hostedFastRoute(config);
  return {
    tier,
    provider: "openrouter",
    model: route.model,
    apiKey,
    price: route.price,
    priceKnown: true,
    learnerId: access.learnerId,
  };
}

const UNKNOWN_PRICE_BOUND: TextPrice = Object.freeze({ kind: "text", inputUsdPerMTok: 0, outputUsdPerMTok: 0 });

function byokPrice(model: string): { price: TextPrice; priceKnown: boolean } {
  void model;
  return { price: UNKNOWN_PRICE_BOUND, priceKnown: false };
}

export function resolveByokTextRoute(
  provider: ByokProvider,
  model: string,
  tier: ModelTier,
  apiKey: string,
  connections: Partial<Record<ByokProvider, string>> | undefined,
  learnerId: string | undefined,
): TextRoute {
  return { tier, provider, model, ...byokPrice(model), apiKey, connections, learnerId };
}

// Hosted OpenRouter routing must use a model or preset with a published local
// price. An unpriced opaque preset or a manually asserted low price cannot
// establish a hard cap; the known gpt-oss preset uses the gpt-oss bound.
export function hostedFastRoute(config: AppConfig): { model: string; price: TextPrice } {
  const model = config.openRouter.fastModel;
  const base = model === `${FAST_MODEL_DEFAULT}:floor` || model === `${FAST_MODEL_DEFAULT}:nitro`
    ? FAST_PRICE_DEFAULT
    : Object.hasOwn(MODEL_PRICES, model) && MODEL_PRICES[model]?.kind === "text"
      ? textPrice(model)
      : undefined;
  if (!base) throw new UnknownModelError(model);
  const priceIn = config.openRouter.fastPriceInUsdPerM ?? base.inputUsdPerMTok;
  const priceOut = config.openRouter.fastPriceOutUsdPerM ?? base.outputUsdPerMTok;
  if (priceIn < base.inputUsdPerMTok || priceOut < base.outputUsdPerMTok) throw new UnknownModelError(model);
  return { model, price: { kind: "text", inputUsdPerMTok: priceIn, outputUsdPerMTok: priceOut } };
}

export function speechModel(access: ProviderAccess, config: AppConfig): string {
  if (access.provider === "openrouter") return OPENROUTER_ASR_MODEL;
  if (access.provider !== "meta") throw new ModelNotConfiguredError();
  if (!access.apiKey && !config.meta.apiKey) throw new ModelNotConfiguredError();
  return config.meta.asrModel;
}
