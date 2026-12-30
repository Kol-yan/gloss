import type { DatabaseSync } from "node:sqlite";
import type { ModelRequestTelemetry } from "../usage/request-telemetry";
import type { Reservation } from "./index";
import { withBudgetedCall, type ProviderCallPolicy } from "./provider-request";
import { getConfig, type AppConfig } from "../config";
import { isEmbeddedLocalLearner } from "../auth/embedded-local-state";
import { resolveByokTextRoute, resolveSpeechAccess, resolveTextRoute, type ByokProvider, type ProviderAccess, type TextRoute } from "../models/access";
import type { MetaChatInput } from "../models/meta";
import { metaTranscribe, type MetaTranscribeInput } from "../models/meta-asr";
import { openRouterTranscribe } from "../models/openrouter";
import { openAiCompatibleChat } from "../models/openai-compatible";
import { openAiCompatibleTranscribe } from "../models/openai-compatible-asr";
import { sonioxTranscribe } from "../models/soniox-asr";
import { elevenLabsTranscribe } from "../models/elevenlabs-asr";
import { geminiTranscribe } from "../models/gemini-asr";
import { vercelTranscribe } from "../models/vercel-asr";
import { asrPrice } from "../models/prices";
import {
  ModelHttpError, ModelNoPrivateServiceError, ModelNotConfiguredError, ModelOutputError, ModelProviderPausedError, ModelQuotaError, ModelTimeoutError,
  ModelUnavailableError, LocalModelError, TaskModelUnavailableError,
} from "../models/errors";
import { getModelDescriptor, getProviderDescriptor, type ProviderId } from "../models/catalog";
import { listStoredKeys } from "../models/key-store";
import { forgetPrivacyFailure, rememberCheckResult } from "../models/check-results";
import { validateCustomAddress } from "../models/key-test";
import { keyFingerprint } from "../models/provider-model-list";
import { LOCAL_MODEL_TIMEOUT_MS, LOCAL_PROVIDER, localProblemOf, storedLocalRoute } from "../models/local-model";
import { BUILTIN_MODELS, BUILTIN_PROVIDER } from "../models/builtin/catalog";
import { BuiltinModelError, isBuiltinFolderAway, withBuiltinModel } from "../models/builtin/server";
import { defaultTaskForRole, DICTATION_CLEANUP_ROLE, reportedTask } from "../models/roles";
import { choiceForTask, hasSavedModelPreferences, readModelPreferences, type ModelChoice, type ModelTask } from "../models/settings";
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
  const total = input.totalTimeoutMs === undefined || selection.primary.provider === LOCAL_PROVIDER ||
    selection.primary.provider === BUILTIN_PROVIDER
    ? undefined : AbortSignal.timeout(input.totalTimeoutMs);
  const signal = total && input.signal ? AbortSignal.any([input.signal, total]) : total ?? input.signal;
  let dispatched = false;
  const invoke = (candidate: TextRoute, dispatchKind: "primary" | "fallback") => {
    const send = (connectionRoute: TextRoute, callSignal?: AbortSignal) => {
      dispatched = true;
      const providerCall: ProviderCallPolicy = {
        provider: connectionRoute.provider,
        operation: "chat",
        model: connectionRoute.model,
        apiKey: connectionRoute.apiKey ?? config.meta.apiKey ?? "",
        price: connectionRoute.price,
        priceKnown: connectionRoute.priceKnown,
        ...(connectionRoute.baseUrl ? { baseUrl: connectionRoute.baseUrl } : {}),
        task: reportedTask(selection.task),
        jsonSchema: input.jsonSchema,
        ...(input.localProofread ? { localProofread: true } : {}),
      };
      return withBudgetedCall(budget.reservation.id, {
        ...budget,
        config,
        providerCall,
        dispatchKind,
      }, () => openAiCompatibleChat({
        ...input, model: connectionRoute.model,
        timeoutMs: timeoutFor(connectionRoute, input, budget.reservation.role),
        ...(callSignal ? { signal: callSignal } : {}),
      }, connectionRoute, config));
    };
    const builtin = candidate.provider === BUILTIN_PROVIDER;
    if (builtin && budget.reservation.role !== "proofread") throw new ModelNotConfiguredError("model_not_selected");
    const pending = builtin
      ? withBuiltinModel(candidate.model, ({ baseUrl, apiKey, signal: ownedSignal }) =>
        send({ ...candidate, baseUrl, apiKey }, ownedSignal), signal)
      : send(candidate, signal);
    return pending
      .then((result) => { notePrivacy(budget, candidate); return result; }, (error: unknown) => {
        const safeError = builtin && (error instanceof ModelTimeoutError || (signal?.aborted && error === signal.reason))
          ? new BuiltinModelError("failed") : error;
        notePrivacy(budget, candidate, error);
        logModelFailure(selection.task, dispatchKind, candidate.provider, safeError);
        throw safeError;
      });
  };

  try {
    return await invoke(selection.primary, "primary");
  } catch (error) {
    // The proofreading job owns this same-address protocol downgrade. Its
    // explicitly configured provider fallback still receives the JSON path.
    if (input.localProofread) throw error;
    if (selection.primary.provider === BUILTIN_PROVIDER) {
      // Only a missing folder hands the check to the fallback the person chose.
      // Nothing was sent yet, so this is the first request of the reservation.
      if (!selection.fallback || dispatched || !isBuiltinFolderAway(error)) throw error;
      try {
        const result = await invoke(selection.fallback, "primary");
        logFallback(selection.task, selection.fallback.provider, "unavailable");
        return result;
      } catch (fallbackError) {
        if (fallbackError instanceof TextsForgottenError) throw fallbackError;
        throw error;
      }
    }
    if (budget.reservation.role === "dictation_cleanup" && input.signal?.aborted) throw error;
    const local = selection.primary.provider === LOCAL_PROVIDER && !(error instanceof ModelOutputError)
      ? localProblemOf(error) : null;
    if (!local && !isFallbackFailure(error)) throw error;
    if (budget.reservation.fundingSource !== "byok") throw error;
    const localError = local && new LocalModelError(local, latencyOf(error));
    if (!selection.fallback) {
      if (localError) throw localError;
      throw pausedTaskError(selection.task, false, error);
    }
    try {
      const result = await invoke(selection.fallback, "fallback");
      logFallback(selection.task, selection.fallback.provider, fallbackReason(error));
      return result;
    } catch (fallbackError) {
      if (budget.reservation.role === "dictation_cleanup" && input.signal?.aborted) throw fallbackError;
      if (fallbackError instanceof TextsForgottenError) throw fallbackError;
      if (localError) throw localError;
      throw pausedTaskError(selection.task, true, fallbackError, error);
    }
  }
}

export function selectDictationCleanupRoute(
  access: ProviderAccess, config: AppConfig, db: DatabaseSync, model: ModelChoice | null,
): RouteSelection {
  const { tier } = DICTATION_CLEANUP_ROLE;
  if (!access.apiKey || !model) {
    const selection = selectTextModelRoute(resolveTextRoute(access, config, tier, db),
      "dictation_cleanup", access.apiKey ? "byok" : "hosted", db);
    // A model on this Mac checks writing only.
    if (selection.primary.provider === BUILTIN_PROVIDER) throw new ModelNotConfiguredError("model_not_selected");
    return selection;
  }
  // A dedicated editing model can be the learner's only text connection.
  // Resolve it directly and keep the saved Writing fallback.
  const seed = resolveByokTextRoute(access.provider, model.model, tier, access.apiKey,
    access.connections, access.learnerId);
  const current = { ...seed, custom: access.custom, local: access.local };
  const primary = routeForChoice(model, current, "writing", "writing", false, db);
  if (!primary) throw new ModelNotConfiguredError("model_not_selected");
  const backup = access.learnerId && !access.fromBrowser && hasSavedModelPreferences(access.learnerId, db)
    ? readModelPreferences(access.learnerId, db).tasks.writing.fallback : undefined;
  const fallback = backup && (backup.provider !== model.provider || backup.model !== model.model)
    ? routeForChoice(backup, current, "writing", "writing", true, db) : undefined;
  return { task: "writing", primary, ...(fallback ? { fallback } : {}) };
}

// A model that no private service runs is marked in the settings, in its own
// row, until it answers again.
function notePrivacy(
  budget: ModelCallReservationContext, route: { provider: string; model: string; apiKey?: string }, error?: unknown,
): void {
  if (route.provider !== "openrouter" || !route.apiKey || budget.reservation.fundingSource !== "byok") return;
  const { learnerId } = budget.reservation;
  const fingerprint = keyFingerprint(route.apiKey);
  if (error instanceof ModelNoPrivateServiceError) {
    rememberCheckResult(learnerId, fingerprint, route.provider, route.model, { ok: false, message: error.reason });
  } else if (error === undefined) forgetPrivacyFailure(learnerId, fingerprint, route.provider, route.model);
}

// A local model needs longer: its first answer loads it into memory. Dictated
// text is the exception. The person waits to see it, and it is inserted as
// spoken when the clean-up is late.
function timeoutFor(route: TextRoute, input: MetaChatInput, role: Reservation["role"]): number | undefined {
  return (route.provider === LOCAL_PROVIDER || route.provider === BUILTIN_PROVIDER) && role !== "dictation_cleanup"
    ? Math.max(input.timeoutMs ?? 0, LOCAL_MODEL_TIMEOUT_MS) : input.timeoutMs;
}

function latencyOf(error: unknown): number {
  return error instanceof ModelTimeoutError || error instanceof ModelHttpError ? error.latencyMs : 0;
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
  if (!route.learnerId || route.fromBrowser || !hasSavedModelPreferences(route.learnerId, db)) {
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
  const primaryChoice = choiceForTask(preferences, task).primary;
  if (!primaryChoice) throw new ModelNotConfiguredError("model_not_selected");
  const primary = routeForChoice(primaryChoice, route, task, defaultTask, false, db);
  if (!primary) throw new ModelNotConfiguredError("model_not_selected");
  const fallbackChoice = choiceForTask(preferences, task).fallback;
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
  if (provider === BUILTIN_PROVIDER) {
    const validModel = BUILTIN_MODELS.some((model) => model.id === choice.model);
    if (task !== "writing" || !current.learnerId || !isEmbeddedLocalLearner(current.learnerId, db, getConfig()) ||
      !validModel || optional) {
      if (optional) return undefined;
      throw new ModelNotConfiguredError("model_not_selected");
    }
    return { tier: current.tier, provider: BUILTIN_PROVIDER, model: choice.model,
      price: { kind: "text", inputUsdPerMTok: 0, outputUsdPerMTok: 0 }, priceKnown: true,
      learnerId: current.learnerId };
  }
  const currentByok = current as TextRoute & {
    provider: ByokProvider; apiKey: string; connections?: Partial<Record<ByokProvider, string>>;
  };
  if (provider === "custom" || provider === LOCAL_PROVIDER) {
    const own = provider === "custom"
      ? currentByok.custom ?? storedCustomRoute(current.learnerId, db)
      : currentByok.local ?? (current.learnerId ? storedLocalRoute(current.learnerId, db, getConfig()) : undefined);
    const key = currentByok.connections?.[provider] ??
      (currentByok.provider === provider ? currentByok.apiKey : undefined);
    // Any safe name on the saved address routes: the address binding is
    // re-checked, and the key check that stored the models is untouched.
    if (task === "dictation" || !own?.baseUrl ||
      !/^[A-Za-z0-9@._:/-]{1,160}$/.test(choice.model)) {
      if (optional) return undefined;
      throw new ModelNotConfiguredError("model_not_selected");
    }
    if (!key) {
      if (optional) return undefined;
      throw new ModelNotConfiguredError("missing_key");
    }
    return resolveByokTextRoute(provider, choice.model, current.tier, key,
      currentByok.connections, currentByok.learnerId, own);
  }
  const descriptor = getProviderDescriptor(provider);
  const model = getModelDescriptor(provider, choice.model);
  // BYOK text choices are not a quality allowlist: the person may use a
  // model catalogued for either text task. Speech-only entries stay speech.
  const textTask = task !== "dictation";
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
  const preferences = access.learnerId && access.apiKey && !access.fromBrowser && hasSavedModelPreferences(access.learnerId, budget.db)
    ? readModelPreferences(access.learnerId, budget.db)
    : undefined;
  const fallback = preferences?.tasks.dictation.fallback
    ? selectSpeechChoice(preferences.tasks.dictation.fallback, access, true)
    : undefined;
  const invoke = async (candidate: SpeechRoute, dispatchKind: "primary" | "fallback") => {
    return transcribeWithRoute(input, candidate, config, budget, {
      priceKnown: access.apiKey === undefined,
      dispatchKind,
      ...(candidate.provider === "meta" && access.apiKey ? { baseUrl: getProviderDescriptor("meta")?.baseUrl } : {}),
    }).then((result) => { notePrivacy(budget, candidate); return result; }, (error: unknown) => {
      notePrivacy(budget, candidate, error);
      logModelFailure(task, dispatchKind, candidate.provider, error);
      throw error;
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
      throw pausedTaskError(task, true, fallbackError, error);
    }
  });
}

function isFallbackFailure(error: unknown): boolean {
  if (error instanceof ModelQuotaError || error instanceof ModelUnavailableError ||
    error instanceof ModelTimeoutError || error instanceof ModelProviderPausedError) return true;
  return error instanceof ModelHttpError && (error.status === 429 || error.status >= 500 && error.status < 600);
}

// How long a route that just failed will keep refusing, when it said so.
function routeRetryAtMs(error: unknown): number | undefined {
  return error instanceof ModelProviderPausedError || error instanceof ModelQuotaError ? error.retryAtMs : undefined;
}

// Both routes refused. Clients wait only until the first route that could
// answer again: a route with no stated delay may answer within a minute, so
// one long pause on the other route must not hold the task back for hours.
function pausedTaskError(
  task: ModelTask,
  fallbackConfigured: boolean,
  error: unknown,
  primaryError?: unknown,
): TaskModelUnavailableError {
  const now = Date.now();
  const unknownDelay = now + UNKNOWN_RETRY_DELAY_MS;
  const candidates = [error, ...(primaryError === undefined ? [] : [primaryError])]
    .map((candidate) => routeRetryAtMs(candidate) ?? unknownDelay);
  const retryAtMs = Math.max(Math.min(...candidates), now + MIN_RETRY_DELAY_MS);
  return new TaskModelUnavailableError(reportedTask(task), fallbackConfigured, retryAtMs);
}

const UNKNOWN_RETRY_DELAY_MS = 60_000;
const MIN_RETRY_DELAY_MS = 1_000;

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

// One line per failed model call, for diagnosis without content: the task,
// which route and provider failed, the HTTP status, a fixed error code and the
// retry delay. A busy day cannot flood the log: the same failure is written at
// most once a minute and the next line counts what was held back.
export const MODEL_FAILURE_LOG_WINDOW_MS = 60_000;
const MODEL_FAILURE_LOG_KEYS = 64;
const failureLog = new Map<string, { at: number; suppressed: number }>();

export function resetModelFailureLog(): void {
  failureLog.clear();
}

const SAFE_LABEL = /^[a-z][a-z0-9_-]{0,31}$/;
const safeLabel = (value: string, fallback: string) => SAFE_LABEL.test(value) ? value : fallback;

function failureCode(error: unknown): string | null {
  if (error instanceof BuiltinModelError) return `builtin_${error.reason}`;
  if (error instanceof ModelQuotaError || error instanceof ModelUnavailableError) return safeLabel(error.answerCode, "provider_answer");
  if (error instanceof ModelProviderPausedError) return error.status === undefined ? "paused" : `http_${error.status}`;
  if (error instanceof ModelTimeoutError) return error.reason;
  if (error instanceof ModelHttpError) return `http_${error.status}`;
  if (error instanceof ModelOutputError) return safeLabel(`output_${error.reason}`, "output_rejected");
  return null;
}

export function logModelFailure(
  task: ModelTask | "key_check",
  route: "primary" | "fallback",
  provider: string,
  error: unknown,
  now = Date.now(),
): void {
  // A check says "could not complete" for a failure without a name; the log
  // then holds the kind of error.
  const code = failureCode(error) ?? (task === "key_check"
    ? safeLabel((error instanceof Error ? error.name : "").toLowerCase(), "unknown") : null);
  if (code === null) return;
  // A remembered pause on the primary only repeats a failure logged when it began.
  if (error instanceof ModelProviderPausedError && error.status === undefined && route === "primary") return;
  const status = error instanceof ModelHttpError || error instanceof ModelProviderPausedError
    ? (error.status === undefined ? "-" : String(error.status)) : "-";
  const retryAtMs = routeRetryAtMs(error);
  const retry = retryAtMs === undefined ? "-" : String(Math.max(0, Math.ceil((retryAtMs - now) / 1000)));
  const label = provider === LOCAL_PROVIDER || provider === BUILTIN_PROVIDER
    ? provider : getProviderDescriptor(provider)?.id ?? "-";
  const key = `${task}|${route}|${label}|${status}|${code}`;
  const seen = failureLog.get(key);
  if (seen && now - seen.at < MODEL_FAILURE_LOG_WINDOW_MS) {
    seen.suppressed += 1;
    return;
  }
  if (!seen && failureLog.size >= MODEL_FAILURE_LOG_KEYS) {
    const oldest = failureLog.keys().next().value;
    if (oldest !== undefined) failureLog.delete(oldest);
  }
  failureLog.set(key, { at: now, suppressed: 0 });
  console.warn(
    `[gloss] model failed task=${task} route=${route} provider=${label} status=${status} code=${code} ` +
      `retry_after_s=${retry} suppressed=${seen?.suppressed ?? 0}`,
  );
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
    speechPurpose: input.purpose,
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
      : route.provider === "groq" || route.provider === "openai" || route.provider === "mistral"
        ? openAiCompatibleTranscribe({ ...input, model: route.model },
          { apiKey: route.apiKey, provider: route.provider, config })
        : route.provider === "gemini-compatible"
          ? geminiTranscribe({ ...input, model: route.model }, { apiKey: route.apiKey, config })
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
  if (!access.learnerId || !access.apiKey || access.fromBrowser || !hasSavedModelPreferences(access.learnerId, budget.db)) {
    const route = resolveSpeechAccess(access, config);
    return { ...route, model: legacyModel };
  }
  const preferences = readModelPreferences(access.learnerId, budget.db);
  const choice = selectSpeechChoice(choiceForTask(preferences, task).primary, access, false);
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
