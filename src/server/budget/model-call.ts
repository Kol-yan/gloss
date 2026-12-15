import type { DatabaseSync } from "node:sqlite";
import type { ModelRequestTelemetry } from "../usage/request-telemetry";
import type { Reservation } from "./index";
import { withBudgetedCall, type ProviderCallPolicy } from "./provider-request";
import type { AppConfig } from "../config";
import { resolveByokTextRoute, resolveSpeechAccess, type ByokProvider, type ProviderAccess, type TextRoute } from "../models/access";
import type { MetaChatInput } from "../models/meta";
import { metaTranscribe, type MetaTranscribeInput } from "../models/meta-asr";
import { openRouterTranscribe } from "../models/openrouter";
import { openAiCompatibleChat } from "../models/openai-compatible";
import { openAiCompatibleTranscribe } from "../models/openai-compatible-asr";
import { sonioxTranscribe } from "../models/soniox-asr";
import { elevenLabsTranscribe } from "../models/elevenlabs-asr";
import { vercelTranscribe } from "../models/vercel-asr";
import { asrPrice } from "../models/prices";
import {
  ModelHttpError, ModelNotConfiguredError, ModelProviderPausedError, ModelQuotaError, ModelTimeoutError, ModelUnavailableError,
  TaskModelUnavailableError,
} from "../models/errors";
import { getModelDescriptor, getProviderDescriptor, type ProviderId } from "../models/catalog";
import { listStoredKeys } from "../models/key-store";
import { validateCustomAddress } from "../models/key-test";
import { defaultTaskForRole } from "../models/roles";
import { hasSavedModelPreferences, readModelPreferences, type ModelTask } from "../models/settings";
import { TextsForgottenError } from "../errors";

export interface ModelCallReservationContext {
  reservation: Reservation;
  db: DatabaseSync;
  now: Date;
  telemetry?: ModelRequestTelemetry;
  textEpoch?: number;
  textSelection?: RouteSelection;
}

interface RouteSelection {
  task: ModelTask;
  primary: TextRoute;
  fallback?: TextRoute;
}

export interface SpeechRoute {
  provider: ProviderId;
  model: string;
  apiKey: string;
}

// Only this budget-owned dispatcher can invoke model adapters. BYOK choices
// come from learner-owned preferences, while each transient key remains in the
// request's provider connection and is never persisted.
export async function chatWithRoute(
  input: MetaChatInput,
  route: TextRoute,
  config: AppConfig,
  budget: ModelCallReservationContext,
) {
  const selection = budget.textSelection ?? selectTextModelRoute(route, budget.reservation.role, budget.reservation.fundingSource, budget.db);
  const invoke = (candidate: TextRoute, dispatchKind: "primary" | "fallback") => {
    const providerCall: ProviderCallPolicy = {
      provider: candidate.provider,
      operation: "chat",
      model: candidate.model,
      apiKey: candidate.apiKey ?? config.meta.apiKey ?? "",
      price: candidate.price,
      priceKnown: candidate.priceKnown,
      ...(candidate.provider === "custom" ? { baseUrl: candidate.baseUrl } : {}),
      task: selection.task,
      jsonSchema: input.jsonSchema,
    };
    return withBudgetedCall(budget.reservation.id, {
      ...budget,
      config,
      providerCall,
      dispatchKind,
    }, () => openAiCompatibleChat({ ...input, model: candidate.model }, candidate, config));
  };

  try {
    return await invoke(selection.primary, "primary");
  } catch (error) {
    if (!isFallbackFailure(error)) throw error;
    if (budget.reservation.fundingSource !== "byok") throw error;
    if (!selection.fallback) {
      throw pausedTaskError(selection.task, false, error);
    }
    try {
      const result = await invoke(selection.fallback, "fallback");
      logFallback(selection.task, selection.fallback.provider, fallbackReason(error));
      return result;
    } catch (fallbackError) {
      if (fallbackError instanceof TextsForgottenError) throw fallbackError;
      throw pausedTaskError(selection.task, true, fallbackError);
    }
  }
}

export function selectTextModelRoute(
  route: TextRoute,
  role: Reservation["role"],
  fundingSource: Reservation["fundingSource"],
  db: DatabaseSync,
): RouteSelection {
  const defaultTask = defaultTaskForRole(role ?? "");
  if (fundingSource !== "byok") {
    const model = getModelDescriptor(route.provider, route.model);
    if (defaultTask === "writing" && model && !model.tasks.includes("Writing")) {
      throw new ModelNotConfiguredError("model_not_selected");
    }
    return { task: defaultTask, primary: route };
  }
  if (route.provider === "meta" && !route.apiKey) {
    return { task: defaultTask, primary: route };
  }
  if (!route.learnerId || !hasSavedModelPreferences(route.learnerId, db)) {
    const model = getModelDescriptor(route.provider, route.model);
    if (!model?.verified || !model.tasks.includes(catalogTaskFor(defaultTask))) {
      throw new ModelNotConfiguredError("model_not_selected");
    }
    return { task: defaultTask, primary: route };
  }

  const preferences = readModelPreferences(route.learnerId, db);
  const savedRoleOverride = preferences.roleOverride;
  const task = savedRoleOverride && savedRoleOverride.role === role
    ? savedRoleOverride.task : defaultTask;
  const primaryChoice = preferences.tasks[task]?.primary;
  if (!primaryChoice) throw new ModelNotConfiguredError("model_not_selected");
  const primary = routeForChoice(primaryChoice, route, task, defaultTask, false, db);
  if (!primary) throw new ModelNotConfiguredError("model_not_selected");
  const fallbackChoice = preferences.tasks[task].fallback;
  // The fallback may live on the same provider (per-model limits make that a
  // real fallback); only the exact same model is excluded.
  const fallback = fallbackChoice &&
    !(fallbackChoice.provider === primaryChoice.provider && fallbackChoice.model === primaryChoice.model)
    ? routeForChoice(fallbackChoice, route, task, defaultTask, true, db) : undefined;
  return { task, primary, ...(fallback ? { fallback } : {}) };
}

function routeForChoice(
  choice: { provider: string; model: string },
  current: TextRoute,
  task: ModelTask,
  _defaultTask: ModelTask,
  optional: boolean,
  db: DatabaseSync,
): TextRoute | undefined {
  const provider = choice.provider as ProviderId;
  const currentByok = current as TextRoute & {
    provider: ByokProvider; apiKey: string; connections?: Partial<Record<ByokProvider, string>>;
  };
  if (provider === "custom") {
    const custom = currentByok.custom ?? storedCustomRoute(current.learnerId, db);
    const key = currentByok.connections?.custom ??
      (currentByok.provider === "custom" ? currentByok.apiKey : undefined);
    // Any safe name on the saved address routes: the address binding is
    // re-checked, and the key check that stored the models is untouched.
    if ((task !== "writing" && task !== "practice") || !custom?.baseUrl ||
      !/^[A-Za-z0-9@._:/-]{1,160}$/.test(choice.model)) {
      if (optional) return undefined;
      throw new ModelNotConfiguredError("model_not_selected");
    }
    if (!key) {
      if (optional) return undefined;
      throw new ModelNotConfiguredError("missing_key");
    }
    return resolveByokTextRoute(provider, choice.model, current.tier, key,
      currentByok.connections, currentByok.learnerId, custom);
  }
  const descriptor = getProviderDescriptor(provider);
  const model = getModelDescriptor(provider, choice.model);
  // BYOK text choices are not a quality allowlist: the person may use a
  // model catalogued for either text task. Speech-only entries stay speech.
  const textTask = task === "writing" || task === "practice";
  const cataloguedWrongTask = model && (!model.verified || (textTask
    ? !model.tasks.some((entry) => entry === "Writing" || entry === "Practice")
    : !model.tasks.includes(catalogTaskFor(task))));
  if (!descriptor?.enabled || !descriptor.verified || !descriptor.baseUrl || cataloguedWrongTask) {
    if (optional) return undefined;
    throw new ModelNotConfiguredError("model_not_selected");
  }
  const key = currentByok.connections?.[provider] ?? (currentByok.provider === provider ? currentByok.apiKey : undefined);
  if (!key) {
    if (optional) return undefined;
    throw new ModelNotConfiguredError("missing_key");
  }
  return resolveByokTextRoute(provider as ByokProvider, choice.model, current.tier, key,
    currentByok.connections, current.learnerId);
}

function storedCustomRoute(learnerId: string | undefined, db: DatabaseSync) {
  if (!learnerId) return undefined;
  const stored = listStoredKeys(learnerId, { db }).find((item) => item.provider === "custom");
  const baseUrl = stored?.address ? validateCustomAddress(stored.address) : null;
  if (!stored || !baseUrl || baseUrl !== stored.address) return undefined;
  return { baseUrl, models: stored.models };
}

function catalogTaskFor(task: ModelTask): "Dictation" | "Writing" | "Practice" {
  return task === "dictation" ? "Dictation" : task === "writing" ? "Writing" : "Practice";
}

export function transcribeWithAccess(
  input: MetaTranscribeInput,
  access: ProviderAccess,
  config: AppConfig,
  budget: ModelCallReservationContext,
) {
  const task: ModelTask = "dictation";
  const primary = selectSpeechRoute(input.model, access, task, budget, config);
  const preferences = access.learnerId && access.apiKey && hasSavedModelPreferences(access.learnerId, budget.db)
    ? readModelPreferences(access.learnerId, budget.db)
    : undefined;
  const fallback = preferences?.tasks[task].fallback
    ? selectSpeechChoice(preferences.tasks[task].fallback, access, true)
    : undefined;
  const invoke = async (candidate: SpeechRoute, dispatchKind: "primary" | "fallback") => {
    return transcribeWithRoute(input, candidate, config, budget, {
      priceKnown: access.apiKey === undefined,
      dispatchKind,
      ...(candidate.provider === "meta" && access.apiKey ? { baseUrl: getProviderDescriptor("meta")?.baseUrl } : {}),
    });
  };
  return invoke(primary, "primary").catch(async (error: unknown) => {
    if (!isFallbackFailure(error)) throw error;
    if (budget.reservation.fundingSource !== "byok") throw error;
    if (!fallback) {
      throw pausedTaskError(task, false, error);
    }
    try {
      const result = await invoke(fallback, "fallback");
      logFallback(task, fallback.provider, fallbackReason(error));
      return result;
    } catch (fallbackError) {
      throw pausedTaskError(task, true, fallbackError);
    }
  });
}

function isFallbackFailure(error: unknown): boolean {
  if (error instanceof ModelQuotaError || error instanceof ModelUnavailableError ||
    error instanceof ModelTimeoutError || error instanceof ModelProviderPausedError) return true;
  return error instanceof ModelHttpError && (error.status === 429 || error.status >= 500 && error.status < 600);
}

function pausedTaskError(task: ModelTask, fallbackConfigured: boolean, error: unknown): TaskModelUnavailableError {
  const retryAtMs = error instanceof ModelProviderPausedError ? error.retryAtMs
    : error instanceof ModelQuotaError ? error.retryAtMs : undefined;
  return new TaskModelUnavailableError(task, fallbackConfigured, retryAtMs ?? Date.now() + 60_000);
}

function fallbackReason(error: unknown): string {
  if (error instanceof ModelProviderPausedError) return "rate_limited";
  if (error instanceof ModelQuotaError) return error.answerCode;
  if (error instanceof ModelUnavailableError) return error.answerCode;
  if (error instanceof ModelTimeoutError) return "timeout";
  if (error instanceof ModelHttpError) return `http_${error.status}`;
  return "unavailable";
}

function logFallback(task: ModelTask, provider: string, reason: string): void {
  console.info(`[gloss] model fallback task=${task} provider=${provider} reason=${reason}`);
}

export function transcribeWithRoute(
  input: MetaTranscribeInput,
  route: SpeechRoute,
  config: AppConfig,
  budget: ModelCallReservationContext,
  options: { priceKnown?: boolean; dispatchKind?: "primary" | "fallback"; baseUrl?: string } = {},
) {
  const priceKnown = options.priceKnown ?? false;
  const providerCall: ProviderCallPolicy = {
    provider: route.provider,
    operation: "asr",
    model: route.model,
    apiKey: route.apiKey,
    price: priceKnown ? asrPrice(route.model) : UNKNOWN_ASR_PRICE_BOUND,
    priceKnown,
    task: "dictation",
  };
  return withBudgetedCall(budget.reservation.id, {
    ...budget,
    config,
    providerCall,
    dispatchKind: options.dispatchKind ?? "primary",
  }, () => route.provider === "meta"
    ? metaTranscribe({ ...input, model: route.model }, {
      config,
      apiKey: route.apiKey,
      ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    })
    : route.provider === "openrouter"
      ? openRouterTranscribe({ ...input, model: route.model }, route.apiKey, config)
      : route.provider === "groq"
        ? openAiCompatibleTranscribe({ ...input, model: route.model }, {
          apiKey: route.apiKey,
          baseUrl: getProviderDescriptor("groq")!.baseUrl!,
          config,
        })
        // Mistral uses its native STT address and the documented two-field form.
        : route.provider === "mistral"
          ? openAiCompatibleTranscribe({ ...input, model: route.model }, {
            apiKey: route.apiKey,
            baseUrl: "https://api.mistral.ai/v1",
            config,
            provider: "mistral",
            responseFormat: null,
          })
        : route.provider === "soniox"
          ? sonioxTranscribe({ ...input, model: route.model }, { apiKey: route.apiKey, config })
          : route.provider === "elevenlabs"
            ? elevenLabsTranscribe({ ...input, model: route.model }, { apiKey: route.apiKey, config })
            : route.provider === "vercel"
              ? vercelTranscribe({ ...input, model: route.model }, { apiKey: route.apiKey, config })
              : Promise.reject(new ModelNotConfiguredError("model_not_selected")))
    .then((result) => ({ ...result, answeredBy: { provider: route.provider, model: route.model } }));
}

const UNKNOWN_ASR_PRICE_BOUND = Object.freeze({ kind: "asr" as const, usdPerMinute: 0 });

function selectSpeechRoute(
  legacyModel: string,
  access: ProviderAccess,
  task: ModelTask,
  budget: ModelCallReservationContext,
  config: AppConfig,
): SpeechRoute {
  if (!access.learnerId || !access.apiKey || !hasSavedModelPreferences(access.learnerId, budget.db)) {
    const route = resolveSpeechAccess(access, config);
    return { ...route, model: legacyModel };
  }
  const preferences = readModelPreferences(access.learnerId, budget.db);
  const choice = selectSpeechChoice(preferences.tasks[task].primary, access, false);
  if (!choice) throw new ModelNotConfiguredError("model_not_selected");
  return choice;
}

function selectSpeechChoice(
  choice: { provider: string; model: string } | undefined,
  access: ProviderAccess,
  optional: boolean,
): SpeechRoute | undefined {
  if (!choice) {
    if (optional) return undefined;
    throw new ModelNotConfiguredError("model_not_selected");
  }
  const provider = choice.provider;
  const descriptor = getProviderDescriptor(provider);
  const model = getModelDescriptor(provider, choice.model);
  const apiKey = access.apiKey && access.provider === provider
    ? access.apiKey
    : access.connections?.[provider];
  // Non-catalog speech models of a connected provider route the same way;
  // the provider adapter reports when it cannot serve the name.
  if (!descriptor?.enabled || !descriptor.verified || !descriptor.baseUrl ||
    (model && (!model.verified || !model.tasks.includes("Dictation")))) {
    if (optional) return undefined;
    throw new ModelNotConfiguredError("model_not_selected");
  }
  if (!apiKey) {
    if (optional) return undefined;
    throw new ModelNotConfiguredError("missing_key");
  }
  return { provider, model: choice.model, apiKey };
}
