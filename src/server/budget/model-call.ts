import type { DatabaseSync } from "node:sqlite";
import type { Reservation } from "./index";
import { withBudgetedCall, type ProviderCallPolicy } from "./provider-request";
import type { AppConfig } from "../config";
import { resolveByokTextRoute, type ByokProvider, type ProviderAccess, type TextRoute } from "../models/access";
import type { MetaChatInput } from "../models/meta";
import { metaTranscribe, type MetaTranscribeInput } from "../models/meta-asr";
import { openRouterTranscribe } from "../models/openrouter";
import { openAiCompatibleChat } from "../models/openai-compatible";
import { asrPrice } from "../models/prices";
import { ModelNotConfiguredError, ModelQuotaError } from "../models/errors";
import { getModelDescriptor, getProviderDescriptor, type ProviderId } from "../models/catalog";
import { defaultTaskForRole } from "../models/roles";
import { hasSavedModelPreferences, readModelPreferences, type ModelTask } from "../models/settings";

export interface ModelCallReservationContext {
  reservation: Reservation;
  db: DatabaseSync;
  now: Date;
}

interface RouteSelection {
  task: ModelTask;
  primary: TextRoute;
  fallback?: TextRoute;
}

interface SpeechRoute {
  provider: "meta" | "openrouter";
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
  const selection = selectTaskRoute(route, budget);
  const invoke = (candidate: TextRoute, dispatchKind: "primary" | "fallback") => {
    const providerCall: ProviderCallPolicy = {
      provider: candidate.provider,
      operation: "chat",
      model: candidate.model,
      apiKey: candidate.apiKey ?? config.meta.apiKey ?? "",
      price: candidate.price,
      priceKnown: candidate.priceKnown,
      task: selection.task,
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
    if (!(error instanceof ModelQuotaError) || !selection.fallback || budget.reservation.fundingSource !== "byok") {
      throw error;
    }
    return invoke(selection.fallback, "fallback");
  }
}

function selectTaskRoute(route: TextRoute, budget: ModelCallReservationContext): RouteSelection {
  const defaultTask = defaultTaskForRole(budget.reservation.role ?? "");
  if (budget.reservation.fundingSource !== "byok") {
    const model = getModelDescriptor(route.provider, route.model);
    if (defaultTask === "writing" && model && !model.tasks.includes("Writing")) {
      throw new ModelNotConfiguredError();
    }
    return { task: defaultTask, primary: route };
  }
  if (route.provider === "meta" && !route.apiKey) {
    return { task: defaultTask, primary: route };
  }
  if (!route.learnerId || !hasSavedModelPreferences(route.learnerId, budget.db)) {
    const model = getModelDescriptor(route.provider, route.model);
    if (!model?.verified || !model.tasks.includes(catalogTaskFor(defaultTask))) throw new ModelNotConfiguredError();
    return { task: defaultTask, primary: route };
  }

  const preferences = readModelPreferences(route.learnerId, budget.db);
  const savedRoleOverride = preferences.roleOverride;
  const task = savedRoleOverride && savedRoleOverride.role === budget.reservation.role
    ? savedRoleOverride.task : defaultTask;
  const primary = routeForChoice(preferences.tasks[task].primary, route, task, defaultTask, false);
  if (!primary) throw new ModelNotConfiguredError();
  const fallbackChoice = preferences.tasks[task].fallback;
  const fallback = fallbackChoice ? routeForChoice(fallbackChoice, route, task, defaultTask, true) : undefined;
  return { task, primary, ...(fallback ? { fallback } : {}) };
}

function routeForChoice(
  choice: { provider: string; model: string },
  current: TextRoute,
  task: ModelTask,
  defaultTask: ModelTask,
  optional: boolean,
): TextRoute | undefined {
  const provider = choice.provider as ProviderId;
  const currentByok = current as TextRoute & {
    provider: ByokProvider; apiKey: string; connections?: Partial<Record<ByokProvider, string>>;
  };
  const descriptor = getProviderDescriptor(provider);
  const model = getModelDescriptor(provider, choice.model);
  const catalogTask = catalogTaskFor(task);
  const defaultCatalogTask = catalogTaskFor(defaultTask);
  if (!descriptor?.enabled || !descriptor.verified || !descriptor.baseUrl || !model?.verified ||
    !model.tasks.includes(catalogTask) || (defaultTask === "writing" && !model.tasks.includes(defaultCatalogTask))) {
    if (optional) return undefined;
    throw new ModelNotConfiguredError();
  }
  const key = currentByok.connections?.[provider] ?? (currentByok.provider === provider ? currentByok.apiKey : undefined);
  if (!key) {
    if (optional) return undefined;
    throw new ModelNotConfiguredError();
  }
  return resolveByokTextRoute(provider as ByokProvider, choice.model, current.tier, key,
    currentByok.connections, current.learnerId);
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
    const priceKnown = access.apiKey === undefined;
    const providerCall: ProviderCallPolicy = {
      provider: candidate.provider,
      operation: "asr",
      model: candidate.model,
      apiKey: candidate.apiKey,
      price: priceKnown ? asrPrice(candidate.model) : UNKNOWN_ASR_PRICE_BOUND,
      priceKnown,
      task,
    };
    const result = await withBudgetedCall(budget.reservation.id, {
      ...budget,
      config,
      providerCall,
      dispatchKind,
    }, () => candidate.provider === "meta"
      ? metaTranscribe({ ...input, model: candidate.model }, {
        config,
        apiKey: candidate.apiKey,
        baseUrl: access.apiKey ? getProviderDescriptor("meta")?.baseUrl : undefined,
      })
      : openRouterTranscribe({ ...input, model: candidate.model }, candidate.apiKey, config));
    return { ...result, answeredBy: { provider: candidate.provider, model: candidate.model } };
  };
  return invoke(primary, "primary").catch((error: unknown) => {
    if (!(error instanceof ModelQuotaError) || !fallback || budget.reservation.fundingSource !== "byok") throw error;
    return invoke(fallback, "fallback");
  });
}

const UNKNOWN_ASR_PRICE_BOUND = Object.freeze({ kind: "asr" as const, usdPerMinute: 0 });

function selectSpeechRoute(
  legacyModel: string,
  access: ProviderAccess,
  task: ModelTask,
  budget: ModelCallReservationContext,
  config: AppConfig,
): SpeechRoute {
  if (access.provider !== "meta" && access.provider !== "openrouter") throw new ModelNotConfiguredError();
  if (!access.learnerId || !access.apiKey || !hasSavedModelPreferences(access.learnerId, budget.db)) {
    const apiKey = access.apiKey ?? config.meta.apiKey;
    if (!apiKey) throw new ModelNotConfiguredError();
    return { provider: access.provider, model: legacyModel, apiKey };
  }
  const preferences = readModelPreferences(access.learnerId, budget.db);
  const choice = selectSpeechChoice(preferences.tasks[task].primary, access, false);
  if (!choice) throw new ModelNotConfiguredError();
  return choice;
}

function selectSpeechChoice(
  choice: { provider: string; model: string } | undefined,
  access: ProviderAccess,
  optional: boolean,
): SpeechRoute | undefined {
  if (!choice || (choice.provider !== "meta" && choice.provider !== "openrouter")) {
    if (optional) return undefined;
    throw new ModelNotConfiguredError();
  }
  const provider = choice.provider as "meta" | "openrouter";
  const descriptor = getProviderDescriptor(provider);
  const model = getModelDescriptor(provider, choice.model);
  const apiKey = access.apiKey && access.provider === provider
    ? access.apiKey
    : access.connections?.[provider];
  if (!descriptor?.enabled || !descriptor.verified || !descriptor.baseUrl || !model?.verified ||
    !model.tasks.includes("Dictation") || !apiKey) {
    if (optional) return undefined;
    throw new ModelNotConfiguredError();
  }
  return { provider, model: choice.model, apiKey };
}
