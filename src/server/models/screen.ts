// The synchronous view uses the catalog and saved choices; its async loader
// adds models from the connected providers without exposing credentials.
import type { DatabaseSync } from "node:sqlite";
import {
  isPresetModel, ownServerRetention, sameModelId,
  type AiChoice, type AiModelView, type AiProviderView, type AiSettingsView, type AiTask, type AiUsageView,
} from "@/shared/ai-settings";
import { getDb } from "../db";
import { type DailyModelUsage, readDailyModelUsage, readMonthlyAnsweredFromMemory, readMonthlyRoleModelUsage } from "../usage/counter";
import {
  getModelScreenInfo, isRetiredFor, MODEL_CATALOG, PROVIDER_CATALOG, providerKinds, recommendedPlace, type ProviderOption,
} from "./catalog";
import {
  KEY_CHECK_SPEECH_ROLE_NAME, KEY_CHECK_TEXT_ROLE_NAME, MODEL_CHECK_ROLE_NAME, MODEL_CHECK_SPEECH_ROLE_NAME,
} from "./roles";
import { listStoredKeys, readProviderKey, type KeyStoreOptions, type StoredKeyInfo } from "./key-store";
import { readProviderOptions } from "./provider-options";
import { SCREEN_PROVIDERS } from "./screen-providers";
import {
  ALL_MODEL_TASKS, choiceForTask, defaultModelPreferences, hasSavedModelPreferences, readModelPreferences, saveModelPreferences,
  type LearnerModelPreferences, type TaskModelChoice,
} from "./settings";
import {
  discoverProviderModels, discoverProviderModelsWithStatus, filterDiscoveredForTask,
  hasCachedProviderModelForTask, hasCachedProviderModelList, keyFingerprint, MODEL_ID_PATTERN, prettyName, type ProviderModelFetcher,
} from "./provider-model-list";
import { readCheckResult } from "./check-results";
import { speechLanguageNote } from "./speech-languages";
import { readCheckLanguages } from "../proofread/check-languages";
import type { CheckLanguage } from "@/shared/writing/check-languages";
import { validateCustomAddress } from "./key-test";
import { LOCAL_PROVIDER, localAddressChoices, localModelsAllowed, localRoute } from "./local-model";
import { getConfig, type AppConfig } from "../config";
import { isEmbeddedLocalLearner } from "../auth/embedded-local-state";
import { hasBuiltinRuntime } from "./builtin/availability";
import { BUILTIN_MODELS, BUILTIN_PROVIDER } from "./builtin/catalog";

function hasStoredCustom(stored: readonly StoredKeyInfo[]): boolean {
  const custom = stored.find((key) => key.provider === CUSTOM_PROVIDER);
  return !!custom?.address && validateCustomAddress(custom.address) === custom.address;
}

export const CUSTOM_PROVIDER = "custom";
const LOCAL_NAME = "Local model";
// Past live dictations whose provider was not written down (migration 0049).
const UNKNOWN_PROVIDER = "unknown";

// The saved address of a provider that has its own, for reading its list.
function ownAddress(key: StoredKeyInfo): string | undefined {
  return key.provider === CUSTOM_PROVIDER || key.provider === LOCAL_PROVIDER ? key.address ?? undefined : undefined;
}

// Rows this server may use now: a local connection counts only while its
// address is still allowed.
function usableKeys(learnerId: string, db: DatabaseSync, config: AppConfig = getConfig()): StoredKeyInfo[] {
  const stored = listStoredKeys(learnerId, { db });
  return localRoute(stored, config) ? stored : stored.filter((key) => key.provider !== LOCAL_PROVIDER);
}

// Whether a saved choice is a model on this Mac that this learner may use here.
// It needs no key, so no provider stands for it.
function isBuiltinChoice(choice: AiChoice | undefined, task: AiTask, learnerId: string, db: DatabaseSync): boolean {
  return task === "writing" && choice?.provider === BUILTIN_PROVIDER &&
    BUILTIN_MODELS.some((model) => model.id === choice.model) &&
    hasBuiltinRuntime() && isEmbeddedLocalLearner(learnerId, db, getConfig());
}

const CATALOG_TASK = {
  dictation: "Dictation", writing: "Writing", practice: "Practice", answers: "Practice",
} as const satisfies Record<AiTask, (typeof MODEL_CATALOG)[number]["tasks"][number]>;

export function providerName(provider: string): string {
  return PROVIDER_CATALOG.find((item) => item.id === provider)?.name ??
    (provider === CUSTOM_PROVIDER ? "OpenAI Compatible" : provider === LOCAL_PROVIDER ? LOCAL_NAME : provider === UNKNOWN_PROVIDER ? "Unknown provider" : provider);
}

export interface ProviderSettingsModels {
  status: "loaded" | "failed";
  models: AiModelView[];
  nextOffset: number | null;
}

const SETTINGS_MODELS_PAGE_SIZE = 100;

function catalogTaskFor(task: AiTask): (typeof MODEL_CATALOG)[number]["tasks"][number] {
  return CATALOG_TASK[task];
}

// What the person can choose for a task: verified catalog models whose
// provider key is saved for this learner. A model retired for the task is
// listed only for the person whose saved choice it is.
function modelsFor(
  task: AiTask, stored: readonly StoredKeyInfo[], saved?: TaskModelChoice, checked: readonly CheckLanguage[] = [],
): AiModelView[] {
  const added = new Set(stored.map((key) => key.provider));
  const catalogTask = CATALOG_TASK[task];
  const isSaved = (item: AiChoice) => [saved?.primary, saved?.fallback].some((choice) =>
    choice?.provider === item.provider && choice.model === item.model);
  const catalogModels = MODEL_CATALOG
    .filter((item) => {
      if (isRetiredFor(item.provider, item.model, catalogTask) && !isSaved(item)) return false;
      const provider = PROVIDER_CATALOG.find((candidate) => candidate.id === item.provider);
      return item.verified && item.tasks.includes(catalogTask) && added.has(item.provider) &&
        provider?.verified && provider.enabled;
    })
    .map((item): AiModelView => {
      const info = getModelScreenInfo(item.provider, item.model);
      const phrase = info.recommendations?.[catalogTask] ?? "";
      const languageNote = speechLanguageNote(item.languages, checked);
      const place = recommendedPlace(item.provider, item.model, task === "answers" ? "Answers" : catalogTask);
      return {
        provider: item.provider,
        providerName: providerName(item.provider),
        model: item.model,
        name: info.name,
        recommended: item.recommended || phrase !== "",
        phrase,
        tooltip: item.tooltip,
        mode: task === "dictation" ? (item.features.includes("live") ? "Live" : "After you stop") : null,
        preview: info.preview ?? false,
        ...(languageNote ? { languageNote } : {}),
        ...(place === undefined ? {} : { recommendedPlace: place }),
        checked: true,
      };
    });
  const customModels = task === "dictation" ? [] : stored
    .filter((key) => key.provider === CUSTOM_PROVIDER || key.provider === LOCAL_PROVIDER)
    .flatMap((key) => key.models.map((model): AiModelView => ({
      provider: key.provider,
      providerName: key.label || providerName(key.provider),
      model,
      name: model,
      recommended: false,
      phrase: "",
      tooltip: "",
      mode: null,
      preview: false,
      checked: false,
    })));
  const rows = cataloguedOrder([...catalogModels, ...customModels]);
  const rank = (row: AiModelView) => row.recommended ? 0 : 1;
  const place = (row: AiModelView) => {
    const at = SCREEN_PROVIDERS.findIndex((item) => item.id === row.provider);
    return at < 0 ? SCREEN_PROVIDERS.length : at;
  };
  return rows.map((row, index) => ({ row, index }))
    .sort((x, y) => rank(x.row) - rank(y.row) || place(x.row) - place(y.row) || x.index - y.index)
    .map((entry) => entry.row);
}

function cataloguedOrder(rows: AiModelView[]): AiModelView[] {
  return rows.sort((left, right) => {
    const rank = (provider: string) => {
      const index = PROVIDER_CATALOG.findIndex((item) => item.id === provider);
      return index < 0 ? PROVIDER_CATALOG.length : index;
    };
    const leftRank = rank(left.provider);
    const rightRank = rank(right.provider);
    return leftRank - rightRank;
  });
}

function kindsView(id: string): Pick<AiProviderView, "kinds" | "serves" | "group"> {
  const kinds = providerKinds(id);
  return { kinds, serves: kinds.join(" \u00b7 "), group: kinds[0] ?? "Text" };
}

function providerViews(
  added: ReadonlySet<string>, stored: readonly StoredKeyInfo[], learnerId: string, db: DatabaseSync,
): AiProviderView[] {
  const custom = stored.find((key) => key.provider === CUSTOM_PROVIDER);
  const local = stored.find((key) => key.provider === LOCAL_PROVIDER);
  const views = SCREEN_PROVIDERS.map((provider): AiProviderView => ({
    id: provider.id,
    name: provider.name,
    recommended: provider.recommended,
    ...kindsView(provider.id),
    phrase: provider.phrase,
    tooltip: provider.tooltip,
    keyAdded: added.has(provider.id),
    more: !provider.visible,
    keyPage: provider.keyPage,
    data: { text: provider.data.text, page: provider.data.page },
    ...(provider.options.length ? { options: withState(provider.options, readProviderOptions(learnerId, provider.id, db)) } : {}),
  }));
  views.push({
    id: CUSTOM_PROVIDER,
    name: custom?.label || "OpenAI Compatible",
    recommended: false,
    ...kindsView(CUSTOM_PROVIDER),
    phrase: "Any address",
    tooltip: "Your own address and its models.",
    keyAdded: Boolean(custom),
    more: true,
    keyPage: "",
    data: { text: ownServerRetention(undefined), page: "" },
    ...(custom?.address ? { address: custom.address } : {}),
  });
  if (localModelsAllowed(getConfig())) {
    views.push({
      id: LOCAL_PROVIDER,
      name: LOCAL_NAME,
      recommended: false,
      ...kindsView(LOCAL_PROVIDER),
      phrase: "Ollama, LM Studio",
      tooltip: "A model server you run yourself. gloss needs no key for it.",
      keyAdded: Boolean(local),
      more: true,
      keyPage: "",
      addresses: localAddressChoices(getConfig()),
      data: { text: ownServerRetention(local?.address ?? undefined), page: "" },
      ...(local?.address ? { address: local.address } : {}),
    });
  }
  return views;
}

const withState = (options: readonly ProviderOption[], on: ReadonlySet<string>) =>
  options.map((option) => ({ ...option, on: on.has(option.id) }));

export function buildSettingsView(learnerId: string, options: KeyStoreOptions = {}): AiSettingsView {
  const db = options.db ?? getDb();
  const stored = usableKeys(learnerId, db);
  const added = new Set(stored.map((key) => key.provider));
  const prefs = readModelPreferences(learnerId, db);
  const checked = readCheckLanguages(learnerId, db);
  const tasks = {} as AiSettingsView["tasks"];
  for (const task of ALL_MODEL_TASKS) {
    const choice = choiceForTask(prefs, task);
    const models = modelsFor(task, stored, choice, checked);
    // A saved choice stays offered while its provider key is connected, even
    // when gloss has no catalog entry for that model: bring-your-own-key
    // means the person may use any model of their own provider. A custom
    // choice needs the saved address: any safe name on that address is
    // offered, and the adapter pins the request to the stored address.
    const customStored = hasStoredCustom(stored);
    const offers = (choice: AiChoice | undefined) => choice !== undefined &&
      (models.some((model) => model.provider === choice.provider && model.model === choice.model) ||
        (choice.provider === CUSTOM_PROVIDER ? customStored : added.has(choice.provider)));
    const primaryOffered = offers(choice.primary) || isBuiltinChoice(choice.primary, task, learnerId, db);
    tasks[task] = {
      models,
      selected: primaryOffered ? choice.primary : null,
      // A fallback may come from the same provider (limits are per model on
      // some providers), just never the same model twice.
      backup: primaryOffered && offers(choice.fallback) &&
        !(choice.fallback!.provider === choice.primary.provider &&
          sameModelId(choice.fallback!, choice.primary))
        ? choice.fallback! : null,
      fallbackModels: primaryOffered
        ? models.filter((model) => !(model.provider === choice.primary.provider &&
          sameModelId(model, choice.primary)))
          .map((model) => ({ ...model, sameModel: sameModelId(model, choice.primary) }))
          .sort((left, right) => Number(right.sameModel) - Number(left.sameModel))
        : [],
    };
  }
  return { providers: providerViews(added, stored, learnerId, db), tasks };
}

export class InvalidChoiceError extends Error {}

// Saves the main model and the backup of one task in a single write. A safe
// non-catalog model remains eligible when its provider can serve the task;
// once a provider list is cached, the model must match that task's capabilities.
// OpenRouter presets are text-only and custom models stay pinned to their address.
export function saveTaskChoice(
  learnerId: string,
  task: AiTask,
  primary: AiChoice,
  backup: AiChoice | null,
  options: KeyStoreOptions = {},
): void {
  const db = options.db ?? getDb();
  const stored = usableKeys(learnerId, db);
  const models = modelsFor(task, stored);
  const connected = new Set(stored.map((key) => key.provider));
  const prefs = readModelPreferences(learnerId, db);
  const previous = choiceForTask(prefs, task);
  const retained = (choice: AiChoice) => [previous.primary, previous.fallback].some((saved) =>
    saved?.provider === choice.provider && saved.model === choice.model && connected.has(choice.provider));
  const offered = (choice: AiChoice) => {
    if (!MODEL_ID_PATTERN.test(choice.model)) return false;
    const knownModel = MODEL_CATALOG.find((model) =>
      model.provider === choice.provider && model.model === choice.model);
    if (knownModel && !knownModel.tasks.includes(CATALOG_TASK[task])) return false;
    if (models.some((model) => model.provider === choice.provider && model.model === choice.model)) return true;
    if (retained(choice)) return true;
    // Any name works on the person's own server: its list may leave out models
    // that are not in memory.
    if (choice.provider === LOCAL_PROVIDER) return task !== "dictation" && connected.has(LOCAL_PROVIDER);
    const key = stored.find((item) => item.provider === choice.provider);
    const apiKey = key && readProviderKey(learnerId, choice.provider, { ...options, db });
    if (choice.provider === "openrouter" && isPresetModel(choice.model)) {
      return Boolean(apiKey && task !== "dictation");
    }
    const cacheOptions = { customBaseUrl: key?.provider === CUSTOM_PROVIDER ? key.address ?? undefined : undefined };
    if (apiKey && hasCachedProviderModelForTask(
      choice.provider, apiKey, learnerId, choice.model, catalogTaskFor(task),
      cacheOptions,
    )) return true;
    if (apiKey && hasCachedProviderModelList(choice.provider, apiKey, learnerId, cacheOptions)) return false;
    const providerSupportsTask = choice.provider === CUSTOM_PROVIDER
      ? task !== "dictation" && hasStoredCustom(stored)
      : choice.provider === "openrouter"
        ? connected.has(choice.provider)
        : providerKinds(choice.provider).includes(task === "dictation" ? "Dictation" : "Text");
    return Boolean(apiKey && providerSupportsTask);
  };
  // A model on this Mac is chosen by its own action, which checks its file. Here
  // it only stays while its fallback changes.
  const keepsBuiltin = previous.primary.provider === primary.provider && previous.primary.model === primary.model &&
    isBuiltinChoice(primary, task, learnerId, db);
  if (!keepsBuiltin && !offered(primary)) throw new InvalidChoiceError();
  if (backup && (!offered(backup) || (backup.provider === primary.provider && sameModelId(backup, primary)))) {
    throw new InvalidChoiceError();
  }
  const next = { primary: { ...primary }, ...(backup ? { fallback: { ...backup } } : {}) };
  // Checking answers with exactly the Practice choice means following it.
  if (task === "answers" && sameChoice(next, prefs.tasks.practice)) delete prefs.tasks.answers;
  else prefs.tasks[task] = next;
  saveModelPreferences(learnerId, prefs, { db, now: options.now });
}

function sameChoice(left: TaskModelChoice, right: TaskModelChoice): boolean {
  const id = (choice: AiChoice | undefined) => choice ? `${choice.provider}|${choice.model}` : "";
  return id(left.primary) === id(right.primary) && id(left.fallback) === id(right.fallback);
}

// After a key is added or removed, every task keeps a main model that its
// providers can serve: the first offered model replaces a missing one.
// `adding` is a connection the Mac app stores right after this answer.
export function settleChoices(learnerId: string, options: KeyStoreOptions = {}, adding?: StoredKeyInfo): void {
  const db = options.db ?? getDb();
  const saved = usableKeys(learnerId, db);
  const stored = adding ? [...saved.filter((key) => key.provider !== adding.provider), adding] : saved;
  const unsaved = !hasSavedModelPreferences(learnerId, db);
  const prefs: LearnerModelPreferences = unsaved ? defaultModelPreferences() : readModelPreferences(learnerId, db);
  // Saved with the first connection, so the models shown are the models used.
  let changed = unsaved && stored.length > 0;
  for (const task of ALL_MODEL_TASKS) {
    const models = modelsFor(task, stored);
    const connected = new Set(stored.map((key) => key.provider));
    const customStored = hasStoredCustom(stored);
    const offers = (choice: AiChoice | undefined) => choice !== undefined &&
      (models.some((model) => model.provider === choice.provider && model.model === choice.model) ||
        (choice.provider === CUSTOM_PROVIDER ? customStored : connected.has(choice.provider)));
    const current = prefs.tasks[task];
    // "answers" without a choice of its own follows Practice.
    if (!current) continue;
    if (task === "answers" && !offers(current.primary)) {
      delete prefs.tasks.answers;
      changed = true;
    } else if (!offers(current.primary) && !isBuiltinChoice(current.primary, task, learnerId, db) && models[0]) {
      prefs.tasks[task] = { primary: { provider: models[0].provider, model: models[0].model } };
      changed = true;
    } else if (current.fallback && (!offers(current.fallback) ||
      (current.fallback.provider === current.primary.provider && sameModelId(current.fallback, current.primary)))) {
      delete current.fallback;
      changed = true;
    }
  }
  if (changed) saveModelPreferences(learnerId, prefs, { db, now: options.now });
}

export interface DiscoveryOptions extends KeyStoreOptions {
  fetcher?: ProviderModelFetcher;
  learnerId?: string;
}

// The async full list for the picker. The sync buildSettingsView stays usable
// on its own; HTTP GET and the choice save refresh through this loader.
export async function buildSettingsViewWithDiscovery(
  learnerId: string, options: DiscoveryOptions = {},
): Promise<AiSettingsView> {
  const view = buildSettingsView(learnerId, options);
  const db = options.db ?? getDb();
  const stored = listStoredKeys(learnerId, { db });
  const connections = await Promise.all(stored.map(async (key) => {
    const apiKey = readProviderKey(learnerId, key.provider, { ...options, db });
    if (!apiKey) return { key, fingerprint: "", models: [] };
    const models = await discoverProviderModels(key.provider, apiKey, {
      ...options, learnerId, customBaseUrl: ownAddress(key),
    });
    return { key, fingerprint: keyFingerprint(apiKey), models };
  }));
  for (const task of ALL_MODEL_TASKS) {
    const data = view.tasks[task];
    if (!data) continue;
    const known = new Set(data.models.map((row) => `${row.provider}\n${row.model}`));
    const extra: AiModelView[] = [];
    // Discovery speaks the catalog's task names; settings tasks are lowercase.
    const catalogTask = catalogTaskFor(task);
    const fingerprints = new Map(connections.map(({ key, fingerprint }) => [key.provider, fingerprint]));
    for (const row of data.models) {
      const fingerprint = fingerprints.get(row.provider);
      const verdict = fingerprint
        ? readCheckResult(learnerId, fingerprint, row.provider, row.model) : undefined;
      if (verdict) row.checkResult = verdict;
    }
    for (const { key, models: providerModels, fingerprint } of connections) {
      const discovered = filterDiscoveredForTask(providerModels, catalogTask);
      for (const item of discovered) {
        if (known.has(`${key.provider}\n${item.id}`) || isRetiredFor(key.provider, item.id, catalogTask)) continue;
        known.add(`${key.provider}\n${item.id}`);
        extra.push({
          provider: key.provider,
          providerName: key.provider === CUSTOM_PROVIDER && key.label
            ? key.label : providerName(key.provider),
          model: item.id,
          name: item.name,
          recommended: false,
          phrase: "",
          tooltip: "",
          mode: null,
          preview: false,
          checked: false,
          ...(readCheckResult(learnerId, fingerprint, key.provider, item.id)
            ? { checkResult: readCheckResult(learnerId, fingerprint, key.provider, item.id)! } : {}),
        });
      }
    }
    // A saved choice whose discovery disappeared (offline list, restart before
    // reload) is synthesized as its own row while its provider stays
    // connected, custom included: the person's saved selection never vanishes.
    // A persisted probe verdict rides along when its key still matches.
    const connected = new Set(stored.map((key) => key.provider));
    const ensureRow = (choice: AiChoice | null | undefined): AiModelView | null => {
      if (!choice || known.has(`${choice.provider}\n${choice.model}`) || !connected.has(choice.provider)) return null;
      known.add(`${choice.provider}\n${choice.model}`);
      const key = stored.find((item) => item.provider === choice.provider);
      const fingerprint = key?.provider ? fingerprints.get(choice.provider) : undefined;
      const verdict = fingerprint ? readCheckResult(learnerId, fingerprint, choice.provider, choice.model) : undefined;
      return {
        provider: choice.provider,
        providerName: choice.provider === CUSTOM_PROVIDER && key?.label ? key.label : providerName(choice.provider),
        model: choice.model,
        name: prettyName(choice.model),
        recommended: false,
        phrase: "",
        tooltip: "",
        mode: null,
        preview: false,
        checked: false,
        ...(verdict ? { checkResult: verdict } : {}),
      };
    };
    for (const choice of [data.selected, data.backup]) {
      const row = ensureRow(choice);
      // The short list carries the row; the full list derives from it below.
      if (row) {
        if (choice === data.selected) data.models.push(row);
        else extra.push(row);
      }
    }
    data.allModels = [...data.models, ...extra];
    // The fallback picker offers the same full list minus the selected
    // primary itself, so unchecked and same-provider models are pickable.
    const selected = data.selected;
    if (selected) {
      data.fallbackModels = data.allModels
        .filter((row) => !(row.provider === selected.provider && sameModelId(row, selected)))
        .map((row) => ({ ...row, sameModel: sameModelId(row, selected) }))
        .sort((left, right) => Number(right.sameModel) - Number(left.sameModel));
    }
  }
  return view;
}

// Loads one connected provider so Settings can show its catalog while the
// remaining provider lists are still in flight.
export async function buildProviderSettingsModels(
  learnerId: string,
  provider: string,
  task: AiTask,
  options: DiscoveryOptions = {},
  offset = 0,
): Promise<ProviderSettingsModels | null> {
  const db = options.db ?? getDb();
  const key = usableKeys(learnerId, db).find((item) => item.provider === provider);
  if (!key) return null;
  const apiKey = readProviderKey(learnerId, provider, { ...options, db });
  if (!apiKey) {
    return { status: "failed", models: [], nextOffset: null };
  }
  const discovery = await discoverProviderModelsWithStatus(provider, apiKey, {
    ...options,
    learnerId,
    customBaseUrl: ownAddress(key),
  });
  const fingerprint = keyFingerprint(apiKey);
  const catalogTask = catalogTaskFor(task);
  const eligible = filterDiscoveredForTask(discovery.models, catalogTask)
    .filter((item) => !isRetiredFor(provider, item.id, catalogTask));
  const models = eligible.slice(offset, offset + SETTINGS_MODELS_PAGE_SIZE).map((item) => ({
      provider,
      providerName: provider === CUSTOM_PROVIDER && key.label ? key.label : providerName(provider),
      model: item.id,
      name: item.name,
      recommended: false,
      phrase: "",
      tooltip: "",
      mode: null,
      preview: false,
      checked: false,
      ...(readCheckResult(learnerId, fingerprint, provider, item.id)
        ? { checkResult: readCheckResult(learnerId, fingerprint, provider, item.id)! } : {}),
    }));
  const nextOffset = offset + models.length < eligible.length ? offset + models.length : null;
  return { status: discovery.status, models, nextOffset };
}

export function buildUsageView(learnerId: string, now: Date = new Date(), db: DatabaseSync = getDb()): AiUsageView {
  const month = now.toISOString().slice(0, 7);
  interface Total {
    cost: number;
    costUnknown: boolean;
    requests: number;
    priceUnknown: boolean;
    unpricedRequests: number;
    unpricedCountUnknown: boolean;
  }
  const totals = new Map<string, Total>();
  const taskTotals = new Map<DailyModelUsage["task"], Total>();
  const providerTasks = new Map<string, Set<DailyModelUsage["task"]>>();
  const add = <Key>(map: Map<Key, Total>, key: Key, row: DailyModelUsage) => {
    const entry = map.get(key) ?? {
      cost: 0, costUnknown: false, requests: 0, priceUnknown: false,
      unpricedRequests: 0, unpricedCountUnknown: false,
    };
    entry.requests += row.requests;
    if (row.costMicros === null) entry.costUnknown = true;
    else entry.cost += row.costMicros;
    if (row.priceStatus === "price unknown") entry.priceUnknown = true;
    if (row.unpricedRequests === null) entry.unpricedCountUnknown = true;
    else entry.unpricedRequests += row.unpricedRequests;
    map.set(key, entry);
  };
  const prices = (entry: Total) => ({
    requests: entry.requests,
    priceUnknown: entry.priceUnknown || entry.unpricedCountUnknown || entry.unpricedRequests > 0,
    unpricedRequests: entry.unpricedCountUnknown ? null : entry.unpricedRequests,
  });
  for (const row of readDailyModelUsage(learnerId, { db })) {
    if (!row.day.startsWith(month)) continue;
    add(totals, row.provider, row);
    add(taskTotals, row.task, row);
    providerTasks.set(row.provider, (providerTasks.get(row.provider) ?? new Set()).add(row.task));
  }
  // The person's own server goes by the name they gave it, as in Models.
  const ownName = totals.has(CUSTOM_PROVIDER)
    ? listStoredKeys(learnerId, { db }).find((key) => key.provider === CUSTOM_PROVIDER)?.label : null;
  return {
    answeredFromMemory: readMonthlyAnsweredFromMemory(learnerId, month, { db }),
    month,
    rows: [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([provider, entry]) => ({
      provider,
      providerName: (provider === CUSTOM_PROVIDER && ownName) || providerName(provider),
      costMicros: entry.costUnknown ? null : entry.cost,
      ...prices(entry),
      tasks: [...providerTasks.get(provider)!].sort(),
    })),
    tasks: (["dictation", "writing", "practice"] as const).flatMap((task) => {
      const entry = taskTotals.get(task);
      if (!entry) return [];
      const row = { task, costMicros: entry.cost, ...prices(entry) };
      // A lost total is a missing price, whatever else the old row says.
      return [entry.costUnknown ? { ...row, priceUnknown: true, unpricedRequests: null } : row];
    }),
    operations: readMonthlyRoleModelUsage(learnerId, month, { db }).map((row) => ({
      role: row.role,
      roleName: roleName(row.role),
      provider: row.provider,
      providerName: providerName(row.provider),
      requests: row.requests,
      answers: row.answers,
      measuredResponses: row.measuredResponses,
      fallbackSwitches: row.fallbackSwitches,
      inputTokens: row.inputTokens,
      cacheReadTokens: row.cacheReadTokens,
      outputTokens: row.outputTokens,
      reasoningTokens: row.reasoningTokens,
      averageTokens: row.averageTokens,
      audioSeconds: row.audioSeconds,
      audioUnknownRequests: row.audioUnknownRequests,
    })),
  };
}

// Plain names for the operations on the Usage page. Unknown roles read "Other"
// rather than an internal identifier.
const ROLE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  proofread: "Check text",
  detect: "Spot issues",
  learning: "Learning suggestions",
  build_practice: "Practice tasks",
  practice_pool: "Practice exercises",
  practice_quality: "Exercise quality check",
  practice_translation: "Translations",
  word_meaning: "Word meanings",
  evaluate_attempt: "Check answers",
  practice_output: "Check writing",
  practice_speech: "Speaking practice",
  dictation_cleanup: "Dictation cleanup",
  dictation_asr: "Dictation speech",
  dictation_stream_asr: "Live dictation",
  [KEY_CHECK_TEXT_ROLE_NAME]: "Key test",
  [KEY_CHECK_SPEECH_ROLE_NAME]: "Speech key test",
  [MODEL_CHECK_ROLE_NAME]: "Model test",
  [MODEL_CHECK_SPEECH_ROLE_NAME]: "Speech model test",
});

export function roleName(role: string): string {
  return ROLE_NAMES[role] ?? "Other";
}
