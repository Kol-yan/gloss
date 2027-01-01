import { isConnectionKey, isProviderKey } from "@/shared/provider-key";
import { getModelDescriptor, getProviderDescriptor, MODEL_CATALOG, type ProviderId } from "./catalog";
import type { DatabaseSync } from "node:sqlite";
import type { Learner } from "../auth/sessions";
import { isEmbeddedLocalLearner } from "../auth/embedded-local-state";
import { getConfig, isEmbeddedLocalModeActive, type AppConfig } from "../config";
import { getDb } from "../db";
import { AiDisabledError, UnauthorizedError } from "../errors";
import { ModelNotConfiguredError, UnknownModelError } from "./errors";
import { listStoredKeys, readProviderKey, type KeyStoreOptions } from "./key-store";
import { validateCustomAddress } from "./key-test";
import { isLocalKey, LOCAL_PROVIDER, storedLocalRoute } from "./local-model";
import { FAST_MODEL_DEFAULT, FAST_PRICE_DEFAULT, MODEL_PRICES, textPrice, type TextPrice } from "./prices";
import { hasSavedModelPreferences, readModelPreferences, type ModelChoice, type TaskModelChoice } from "./settings";
import { BUILTIN_MODELS, BUILTIN_PROVIDER } from "./builtin/catalog";

export type FundingSource = "hosted" | "byok";
export type ByokProvider = ProviderId;
export type LiveDictationProvider = "meta" | "soniox" | "vercel" | "elevenlabs";

export interface LiveDictationSelection {
  provider: LiveDictationProvider;
  model: string;
  credential: string;
}

export interface CustomProviderRoute {
  baseUrl: string;
  models: readonly string[];
}
export type ProviderAccess =
  | { provider: "meta"; learnerId?: string; apiKey?: string; connections?: Partial<Record<ByokProvider, string>>;
      custom?: CustomProviderRoute; local?: CustomProviderRoute; fromBrowser?: boolean }
  | { provider: "builtin"; learnerId: string; apiKey?: never; connections?: never; custom?: never; local?: never;
      fromBrowser?: never }
  | { provider: ByokProvider; apiKey: string; connections?: Partial<Record<ByokProvider, string>>;
      learnerId?: string; custom?: CustomProviderRoute; local?: CustomProviderRoute;
      // The key came with this request (see providerAccessForRequest). Model
      // choices left over from removed saved keys do not apply to it.
      fromBrowser?: boolean };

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
  const valid = provider === "openrouter" ? isProviderKey(key)
    : provider === LOCAL_PROVIDER ? isLocalKey(key) : isConnectionKey(key);
  if (!valid) throw new ModelNotConfiguredError("missing_key");
  return key;
}

// Providers whose address belongs to the learner's saved row, not the catalog.
const OWN_ADDRESS_PROVIDERS: ReadonlySet<string> = new Set(["custom", LOCAL_PROVIDER]);

// Database funding wins over caller-supplied access. A BYOK learner can never
// fall through to the operator's configured Meta key.
export function resolveProviderAccess(
  learnerId: string,
  supplied: ProviderAccess | undefined,
  db: DatabaseSync = getDb(),
): ProviderAccess {
  if (fundingSource(learnerId, db) === "hosted") return { provider: "meta", learnerId };
  if (supplied?.provider === BUILTIN_PROVIDER) {
    if (!builtinChoiceAllowed(learnerId, db) || "apiKey" in supplied || "connections" in supplied ||
      "custom" in supplied || "local" in supplied || "fromBrowser" in supplied) {
      throw new ModelNotConfiguredError("model_not_selected");
    }
    return { provider: BUILTIN_PROVIDER, learnerId };
  }
  const storedCustom = customRouteFromStored(learnerId, db);
  const storedLocal = storedLocalRoute(learnerId, db, getConfig());
  if (!supplied) {
    if (builtinChoiceAllowed(learnerId, db)) return { provider: BUILTIN_PROVIDER, learnerId };
    throw new ModelNotConfiguredError("missing_key");
  }
  if ((!getProviderDescriptor(supplied.provider) && !OWN_ADDRESS_PROVIDERS.has(supplied.provider)) ||
    (supplied.provider === "custom" && !storedCustom) || (supplied.provider === LOCAL_PROVIDER && !storedLocal)) {
    throw new ModelNotConfiguredError("model_not_selected");
  }
  const connections: Partial<Record<ByokProvider, string>> = {};
  for (const [provider, key] of Object.entries(supplied.connections ?? {})) {
    if (OWN_ADDRESS_PROVIDERS.has(provider)) continue;
    if (!getProviderDescriptor(provider)) throw new ModelNotConfiguredError("model_not_selected");
    connections[provider] = providerKey(key, provider);
  }
  if (!supplied.apiKey) throw new ModelNotConfiguredError("missing_key");
  const apiKey = providerKey(supplied.apiKey, supplied.provider);
  connections[supplied.provider] = apiKey;
  const customKey = supplied.provider === "custom" ? apiKey : supplied.connections?.custom;
  if (customKey && !storedCustom) throw new ModelNotConfiguredError("model_not_selected");
  if (customKey && storedCustom) connections.custom = providerKey(customKey, "custom");
  const localKey = supplied.provider === LOCAL_PROVIDER ? apiKey : supplied.connections?.[LOCAL_PROVIDER];
  if (localKey && storedLocal) connections[LOCAL_PROVIDER] = providerKey(localKey, LOCAL_PROVIDER);
  return { provider: supplied.provider, apiKey, connections, learnerId, ...(storedCustom ? { custom: storedCustom } : {}),
    ...(storedLocal ? { local: storedLocal } : {}),
    ...(supplied.fromBrowser ? { fromBrowser: true } : {}) };
}

// Whether this learner's key stays in the browser and comes with each request.
// A saved key counts even when it cannot be read or was rejected: it is still
// managed where it was saved. The Mac app's engine never takes a browser key.
export function usesBrowserKey(learnerId: string, options: KeyStoreOptions = {}): boolean {
  const db = options.db ?? getDb();
  return fundingSource(learnerId, db) === "byok" &&
    !(options.embeddedLocalMode ?? isEmbeddedLocalModeActive(getConfig())) &&
    listStoredKeys(learnerId, { db }).length === 0;
}

// The access for one request. A key from the browser lives in this returned
// value only: callers pass it to the work they do for the same learner, and it
// is never written to the database, a cache or a log. The header changes
// nothing for a learner whose key does not come from the browser.
export function providerAccessForRequest(
  learner: Learner,
  request: Request,
  options: KeyStoreOptions = {},
): ProviderAccess {
  const db = options.db ?? getDb();
  if (!usesBrowserKey(learner.id, { ...options, db })) return providerAccessForLearner(learner, options);
  const key = request.headers.get(PROVIDER_KEY_HEADER);
  if (isOperatorKey(key, getConfig())) throw new ModelNotConfiguredError("missing_key");
  return browserKeyAccess(learner.id, key, db);
}

// The budget guard refuses to send the operator's key for a BYOK learner, so
// such a key could never work here, even when its owner typed it.
export function isOperatorKey(key: string | null, config: AppConfig): boolean {
  const value = key?.trim();
  return Boolean(value) && (value === config.openRouter.apiKey || value === config.meta.apiKey);
}

function browserKeyAccess(learnerId: string, key: string | null, db: DatabaseSync): ProviderAccess {
  return resolveProviderAccess(learnerId, { provider: "openrouter", apiKey: providerKey(key), fromBrowser: true }, db);
}

// The same route without a key, for work that only needs to know which model
// would answer. No request may be sent with it.
export function browserKeyRouteAccess(learnerId: string, db: DatabaseSync = getDb()): ProviderAccess {
  return browserKeyAccess(learnerId, `sk-or-v1-${"0".repeat(16)}`, db);
}

export function providerAccessForLearner(
  learner: Pick<Learner, "id">,
  options: KeyStoreOptions = {},
): ProviderAccess {
  // Only sealed keys belonging to this learner; a key that comes with the
  // request is handled by providerAccessForRequest.
  const db = options.db ?? getDb();
  if (fundingSource(learner.id, db) === "hosted") return { provider: "meta", learnerId: learner.id };

  const stored = listStoredKeys(learner.id, { ...options, db });
  const local = storedLocalRoute(learner.id, db, getConfig());
  const connections: Partial<Record<ByokProvider, string>> = {};
  for (const item of stored) {
    if (item.provider === LOCAL_PROVIDER ? !local : item.provider !== "custom" && !getProviderDescriptor(item.provider)) continue;
    const key = readProviderKey(learner.id, item.provider, { ...options, db });
    if (!key) continue;
    try {
      connections[item.provider] = providerKey(key, item.provider);
    } catch {
      // A malformed or unreadable saved key is treated as missing.
    }
  }
  const provider = (Object.keys(connections).filter((id) => !OWN_ADDRESS_PROVIDERS.has(id)).sort()[0] ??
    ["custom", LOCAL_PROVIDER].find((id) => connections[id])) as ByokProvider | undefined;
  if (!provider) {
    if (builtinChoiceAllowed(learner.id, db)) return { provider: BUILTIN_PROVIDER, learnerId: learner.id };
    throw new ModelNotConfiguredError("missing_key");
  }
  const apiKey = connections[provider];
  if (!apiKey) throw new ModelNotConfiguredError("missing_key");
  return resolveProviderAccess(learner.id, {
    provider,
    apiKey,
    connections,
    learnerId: learner.id,
    ...(customRouteFromStored(learner.id, db) ? { custom: customRouteFromStored(learner.id, db)! } : {}),
  }, db);
}

export function liveDictationSelection(
  learnerId: string,
  db: DatabaseSync = getDb(),
  speechRoute: "primary" | "fallback" = "primary",
): LiveDictationSelection | null {
  if (fundingSource(learnerId, db) !== "byok" || !hasSavedModelPreferences(learnerId, db)) return null;
  const { primary, fallback } = readModelPreferences(learnerId, db).tasks.dictation;
  const choice = speechRoute === "primary" ? primary : distinctSpeechFallback(primary, fallback);
  if (!choice) return null;
  if (choice.provider !== "meta" && choice.provider !== "soniox" && choice.provider !== "vercel" && choice.provider !== "elevenlabs") return null;

  const provider = getProviderDescriptor(choice.provider);
  const model = getModelDescriptor(choice.provider, choice.model);
  const supportedLiveModel =
    (choice.provider === "meta" && choice.model === "muse-voice-transcribe-1.0") ||
    (choice.provider === "soniox" && choice.model === "stt-rt-v6") ||
    (choice.provider === "elevenlabs" && choice.model === "scribe_v3_live") ||
    (choice.provider === "vercel" && choice.model === "microsoft/mai-transcribe-2-streaming");
  if (!supportedLiveModel || !provider?.enabled || !provider.verified || !model?.verified ||
    !model.tasks.includes("Dictation") || !model.features.includes("live")) return null;

  const savedKey = readProviderKey(learnerId, choice.provider, { db });
  if (!savedKey) return null;
  try {
    return {
      provider: choice.provider,
      model: choice.model,
      credential: providerKey(savedKey, choice.provider),
    };
  } catch {
    return null;
  }
}

function customRouteFromStored(learnerId: string, db: DatabaseSync): CustomProviderRoute | undefined {
  const stored = listStoredKeys(learnerId, { db }).find((item) => item.provider === "custom");
  const baseUrl = stored?.address ? validateCustomAddress(stored.address) : null;
  if (!stored || !baseUrl || baseUrl !== stored.address) return undefined;
  return { baseUrl, models: stored.models };
}

// Text jobs run on one of two tiers. "fast" is a cheap open-weight model for
// everything a person waits for; "smart" is Meta Muse Spark, kept for work that
// can take its time. No job uses it now.
export type ModelTier = "fast" | "smart";

// Where one text call goes, resolved before any money is reserved so that a
// misconfiguration fails without a reservation. `price` is the cost bound used
// for the reservation and for settling when the provider reports no cost.
export type TextRoute =
  | { tier: ModelTier; provider: "meta"; model: string; price: TextPrice; priceKnown?: boolean;
      apiKey?: string; connections?: Partial<Record<ByokProvider, string>>; learnerId?: string;
      custom?: CustomProviderRoute; local?: CustomProviderRoute; baseUrl?: string; singleUpstream?: boolean; fromBrowser?: boolean }
  | { tier: ModelTier; provider: "builtin"; model: string; price: TextPrice; priceKnown?: boolean; learnerId?: string;
      apiKey?: string; baseUrl?: string; connections?: never; custom?: never; local?: never;
      singleUpstream?: never; fromBrowser?: never }
  | { tier: ModelTier; provider: ByokProvider; model: string; price: TextPrice; priceKnown?: boolean;
      apiKey: string; connections?: Partial<Record<ByokProvider, string>>; learnerId?: string;
      custom?: CustomProviderRoute; local?: CustomProviderRoute; baseUrl?: string; singleUpstream?: boolean; fromBrowser?: boolean };

// A route to the learner's own saved address, or none when its key or address
// is missing.
function ownAddressRoute(access: ProviderAccess, provider: string, tier: ModelTier, model: string): TextRoute | undefined {
  const saved = provider === LOCAL_PROVIDER ? access.local : access.custom;
  const apiKey = access.connections?.[provider] ?? (access.provider === provider ? access.apiKey : undefined);
  if (!apiKey || !saved?.baseUrl) return undefined;
  return {
    ...resolveByokTextRoute(provider, model, tier, apiKey, access.connections, access.learnerId, saved),
    ...(access.custom ? { custom: access.custom } : {}),
    ...(access.local ? { local: access.local } : {}),
  };
}

function savedPrimaryRoute(
  access: ProviderAccess,
  tier: ModelTier,
  db?: DatabaseSync,
): TextRoute | undefined {
  const learnerId = access.learnerId;
  if (!learnerId || !access.apiKey || access.fromBrowser) return undefined;
  try {
    const store = db ?? getDb();
    if (!hasSavedModelPreferences(learnerId, store)) return undefined;
    const task = tier === "fast" ? "writing" : "practice";
    const choice = readModelPreferences(learnerId, store).tasks[task]?.primary;
    if (!choice) return undefined;
    if (OWN_ADDRESS_PROVIDERS.has(choice.provider)) return ownAddressRoute(access, choice.provider, tier, choice.model);
    const descriptor = getProviderDescriptor(choice.provider);
    if (!descriptor?.enabled || !descriptor.verified || !descriptor.baseUrl) return undefined;
    const apiKey = access.connections?.[choice.provider as ByokProvider] ??
      (access.provider === choice.provider ? access.apiKey : undefined);
    if (!apiKey) return undefined;
    return {
      tier,
      provider: choice.provider as ByokProvider,
      model: choice.model,
      ...byokPrice(choice.model),
      apiKey,
      connections: access.connections,
      learnerId,
      ...(access.custom ? { custom: access.custom } : {}),
      ...(access.local ? { local: access.local } : {}),
    };
  } catch {
    return undefined;
  }
}

// Funding decides who pays; hosted tiers retain their configured routes while
// BYOK task preferences choose a model from the learner's own connections.
// The optional db keeps fixture tests off the default database: production
// callers omit it and read the learner's own row.
export function resolveTextRoute(
  access: ProviderAccess, config: AppConfig, tier: ModelTier, db?: DatabaseSync,
): TextRoute {
  if (access.provider === BUILTIN_PROVIDER) {
    const store = db ?? getDb();
    if (!access.learnerId || !builtinChoiceAllowed(access.learnerId, store, config) || tier !== "fast") {
      throw new ModelNotConfiguredError("model_not_selected");
    }
    const model = readModelPreferences(access.learnerId, store).tasks.writing.primary.model;
    return { tier, provider: BUILTIN_PROVIDER, model, price: ZERO_COST_PRICE, priceKnown: true, learnerId: access.learnerId };
  }
  if (access.apiKey) {
    const task = tier === "fast" ? "Writing" : "Practice";
    // The learner's saved primary wins over the catalog default: with only a
    // Vercel key and a saved Vercel text model, this is the only route that
    // reaches chatWithRoute's saved-choice dispatch. Only the learner's own
    // connected key is ever used.
    const saved = savedPrimaryRoute(access, tier, db);
    if (saved) return saved;
    const providers = [...new Set([
      access.provider,
      ...Object.keys(access.connections ?? {}),
      "openrouter",
      "meta",
    ])];
    for (const id of providers) {
      const provider = id as ByokProvider;
      const descriptor = getProviderDescriptor(provider);
      const apiKey = access.connections?.[provider] ?? (access.provider === provider ? access.apiKey : undefined);
      if (OWN_ADDRESS_PROVIDERS.has(provider)) {
        const model = (provider === LOCAL_PROVIDER ? access.local : access.custom)?.models[0];
        const own = model && ownAddressRoute(access, provider, tier, model);
        if (own) return own;
        continue;
      }
      if (!apiKey || !descriptor?.enabled || !descriptor.verified) continue;
      const defaultOpenRouterModel = provider === "openrouter"
        ? tier === "fast" ? OPENROUTER_FAST_MODEL : OPENROUTER_TEXT_MODEL
        : undefined;
      const model = (defaultOpenRouterModel ? getModelDescriptor(provider, defaultOpenRouterModel) : undefined) ??
        MODEL_CATALOG.find((item) => item.provider === provider && item.tasks.includes(task));
      if (!model?.verified || !model.tasks.includes(task)) continue;
      return {
        tier,
        provider,
        model: model.model,
        ...byokPrice(model.model),
        apiKey,
        connections: access.connections,
        learnerId: access.learnerId,
        ...(access.fromBrowser ? { fromBrowser: true } : {}),
      };
    }
    throw new ModelNotConfiguredError();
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

function builtinChoiceAllowed(learnerId: string, db: DatabaseSync, config: AppConfig = getConfig()): boolean {
  if (!isEmbeddedLocalLearner(learnerId, db, config) || !hasSavedModelPreferences(learnerId, db)) return false;
  const choice = readModelPreferences(learnerId, db).tasks.writing.primary;
  return choice.provider === BUILTIN_PROVIDER && BUILTIN_MODELS.some((model) => model.id === choice.model);
}

const ZERO_COST_PRICE: TextPrice = Object.freeze({ kind: "text", inputUsdPerMTok: 0, outputUsdPerMTok: 0 });

export function resolveByokTextRoute(
  provider: ByokProvider,
  model: string,
  tier: ModelTier,
  apiKey: string,
  connections: Partial<Record<ByokProvider, string>> | undefined,
  learnerId: string | undefined,
  // The saved address of a "custom" or "local" provider.
  own?: CustomProviderRoute,
): Extract<TextRoute, { apiKey: string }> {
  return {
    tier, provider, model, ...byokPrice(model), apiKey, connections, learnerId,
    ...(own ? { [provider === LOCAL_PROVIDER ? "local" : "custom"]: own, baseUrl: own.baseUrl } : {}),
  };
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

export type RecordedSpeechRoute = "primary" | "fallback";

function distinctSpeechFallback(primary: ModelChoice, fallback: ModelChoice | undefined): ModelChoice | undefined {
  return fallback?.provider === primary.provider && fallback.model === primary.model ? undefined : fallback;
}

function acceptsRecording(choice: ModelChoice | undefined): choice is ModelChoice {
  if (!choice) return false;
  const model = getModelDescriptor(choice.provider, choice.model);
  return !model?.features.includes("live") || model.features.includes("after-stop");
}

export function recordedDictationChoices(
  learnerId: string,
  db: DatabaseSync,
  speechRoute?: RecordedSpeechRoute,
): TaskModelChoice {
  const { primary, fallback } = readModelPreferences(learnerId, db).tasks.dictation;
  const alternative = distinctSpeechFallback(primary, fallback);
  if (speechRoute === "fallback" || (speechRoute === undefined && !acceptsRecording(primary))) {
    if (!acceptsRecording(alternative)) throw new ModelNotConfiguredError("model_not_selected");
    return { primary: alternative };
  }
  if (!acceptsRecording(primary)) throw new ModelNotConfiguredError("model_not_selected");
  return { primary, ...(speechRoute === undefined && acceptsRecording(alternative) ? { fallback: alternative } : {}) };
}

export function speechModel(
  access: ProviderAccess,
  config: AppConfig,
  db: DatabaseSync = getDb(),
  speechRoute?: RecordedSpeechRoute,
): string {
  if (access.learnerId && access.apiKey && !access.fromBrowser && hasSavedModelPreferences(access.learnerId, db)) {
    const { primary: choice } = recordedDictationChoices(access.learnerId, db, speechRoute);
    const provider = choice.provider;
    const descriptor = getProviderDescriptor(provider);
    const apiKey = access.connections?.[provider] ?? (access.provider === provider ? access.apiKey : undefined);
    // A non-catalog speech model of a connected provider is kept: its adapter
    // call will surface a plain error if the provider cannot serve it.
    if (!descriptor?.enabled || !descriptor.verified || !descriptor.baseUrl) {
      throw new ModelNotConfiguredError("model_not_selected");
    }
    if (!apiKey) throw new ModelNotConfiguredError("missing_key");
    return choice.model;
  }
  if (speechRoute === "fallback") throw new ModelNotConfiguredError("model_not_selected");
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
