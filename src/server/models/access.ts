import { isConnectionKey, isProviderKey } from "@/shared/provider-key";
import { getModelDescriptor, getProviderDescriptor, MODEL_CATALOG, type ProviderId } from "./catalog";
import type { DatabaseSync } from "node:sqlite";
import type { Learner } from "../auth/sessions";
import type { AppConfig } from "../config";
import { getDb } from "../db";
import { AiDisabledError, UnauthorizedError } from "../errors";
import { ModelNotConfiguredError, UnknownModelError } from "./errors";
import { listStoredKeys, readProviderKey, type KeyStoreOptions } from "./key-store";
import { FAST_MODEL_DEFAULT, FAST_PRICE_DEFAULT, MODEL_PRICES, textPrice, type TextPrice } from "./prices";
import { hasSavedModelPreferences, readModelPreferences } from "./settings";

export type FundingSource = "hosted" | "byok";
export type ByokProvider = ProviderId;
export type ProviderAccess =
  | { provider: "meta"; learnerId?: string; apiKey?: string; connections?: Partial<Record<ByokProvider, string>> }
  | { provider: ByokProvider; apiKey: string; connections?: Partial<Record<ByokProvider, string>>; learnerId?: string };

export const PROVIDER_KEY_HEADER = "X-Gloss-Provider-Key";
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

// Database funding wins over caller-supplied access. A BYOK learner can never
// fall through to the operator's configured Meta key.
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

export function providerAccessForLearner(
  learner: Learner,
  options: KeyStoreOptions = {},
): ProviderAccess {
  // BYOK connections come only from sealed keys belonging to this learner;
  // request headers cannot provide or replace a model-provider key.
  const db = options.db ?? getDb();
  if (fundingSource(learner.id, db) === "hosted") return { provider: "meta", learnerId: learner.id };

  const stored = listStoredKeys(learner.id, { ...options, db });
  const connections: Partial<Record<ByokProvider, string>> = {};
  for (const item of stored) {
    if (!getProviderDescriptor(item.provider)) continue;
    const key = readProviderKey(learner.id, item.provider, { ...options, db });
    if (!key) continue;
    try {
      connections[item.provider] = providerKey(key, item.provider);
    } catch {
      // A malformed or unreadable saved key is treated as missing.
    }
  }
  const provider = Object.keys(connections).sort()[0] as ByokProvider | undefined;
  if (!provider) throw new AiDisabledError();
  const apiKey = connections[provider];
  if (!apiKey) throw new AiDisabledError();
  return resolveProviderAccess(learner.id, {
    provider,
    apiKey,
    connections,
    learnerId: learner.id,
  }, db);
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

export function speechModel(access: ProviderAccess, config: AppConfig, db: DatabaseSync = getDb()): string {
  if (access.learnerId && access.apiKey && hasSavedModelPreferences(access.learnerId, db)) {
    const choice = readModelPreferences(access.learnerId, db).tasks.dictation.primary;
    const provider = choice.provider;
    if (provider !== "meta" && provider !== "openrouter") throw new ModelNotConfiguredError();
    const descriptor = getProviderDescriptor(provider);
    const model = getModelDescriptor(provider, choice.model);
    const apiKey = access.connections?.[provider] ?? (access.provider === provider ? access.apiKey : undefined);
    if (!descriptor?.enabled || !descriptor.verified || !descriptor.baseUrl || !model?.verified ||
      !model.tasks.includes("Dictation") || !apiKey) {
      throw new ModelNotConfiguredError();
    }
    return choice.model;
  }
  return resolveSpeechAccess(access, config).model;
}

export function resolveSpeechAccess(
  access: ProviderAccess,
  config: AppConfig,
): { provider: "meta" | "openrouter"; model: string; apiKey: string } {
  // BYOK's generic access provider can be text-only while speech uses another saved connection.
  const candidates = new Set<"meta" | "openrouter">();
  if (access.provider === "meta" || access.provider === "openrouter") candidates.add(access.provider);
  candidates.add("openrouter");
  candidates.add("meta");
  for (const provider of candidates) {
    const apiKey = access.connections?.[provider] ?? (access.provider === provider ? access.apiKey : undefined);
    if (apiKey) {
      return {
        provider,
        model: provider === "openrouter" ? OPENROUTER_ASR_MODEL : config.meta.asrModel,
        apiKey,
      };
    }
  }
  // Only hosted access has no learner key and may use the operator's Meta key.
  if (access.provider === "meta" && !access.apiKey && config.meta.apiKey) {
    return { provider: "meta", model: config.meta.asrModel, apiKey: config.meta.apiKey };
  }
  throw new ModelNotConfiguredError();
}
