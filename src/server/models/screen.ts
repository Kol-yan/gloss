// The settings view combines catalog choices with this learner's saved keys.
// No call to a provider happens here.
import type { DatabaseSync } from "node:sqlite";
import {
  sameModelId,
  type AiChoice, type AiGroup, type AiModelView, type AiProviderView, type AiSettingsView, type AiTask, type AiUsageView,
} from "@/shared/ai-settings";
import { getDb } from "../db";
import { readDailyModelUsage } from "../usage/counter";
import { getModelScreenInfo, MODEL_CATALOG, PROVIDER_CATALOG } from "./catalog";
import { listStoredKeys, type KeyStoreOptions, type StoredKeyInfo } from "./key-store";
import { SCREEN_PROVIDERS } from "./screen-providers";
import {
  defaultModelPreferences, hasSavedModelPreferences, MODEL_TASKS, readModelPreferences, saveModelPreferences,
  type LearnerModelPreferences,
} from "./settings";

export const CUSTOM_PROVIDER = "custom";
const CATALOG_TASK = {
  dictation: "Dictation", writing: "Writing", practice: "Practice",
} as const satisfies Record<AiTask, (typeof MODEL_CATALOG)[number]["tasks"][number]>;

export function providerName(provider: string): string {
  return PROVIDER_CATALOG.find((item) => item.id === provider)?.name ??
    (provider === CUSTOM_PROVIDER ? "OpenAI-compatible" : provider);
}

// What the person can choose for a task: verified catalog models whose
// provider key is saved for this learner.
function modelsFor(task: AiTask, stored: readonly StoredKeyInfo[]): AiModelView[] {
  const added = new Set(stored.map((key) => key.provider));
  const catalogTask = CATALOG_TASK[task];
  const catalogModels = MODEL_CATALOG
    .filter((item) => {
      const provider = PROVIDER_CATALOG.find((candidate) => candidate.id === item.provider);
      return item.verified && item.tasks.includes(catalogTask) && added.has(item.provider) &&
        provider?.verified && provider.enabled;
    })
    .map((item): AiModelView => {
      const info = getModelScreenInfo(item.provider, item.model);
      const phrase = info.recommendations?.[catalogTask] ?? "";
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
      };
    });
  const customModels = task === "dictation" ? [] : stored
    .filter((key) => key.provider === CUSTOM_PROVIDER)
    .flatMap((key) => key.models.map((model): AiModelView => ({
      provider: CUSTOM_PROVIDER,
      providerName: key.label || "OpenAI-compatible",
      model,
      name: model,
      recommended: false,
      phrase: "",
      tooltip: "",
      mode: null,
      preview: false,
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

function providerViews(added: ReadonlySet<string>, custom: StoredKeyInfo | undefined): AiProviderView[] {
  const views = SCREEN_PROVIDERS.map((provider): AiProviderView => ({
    id: provider.id,
    name: provider.name,
    group: provider.group,
    recommended: provider.recommended,
    phrase: provider.phrase,
    tooltip: provider.tooltip,
    keyAdded: added.has(provider.id),
    more: !provider.visible,
    keyPage: provider.keyPage,
  }));
  views.push({
    id: CUSTOM_PROVIDER,
    name: custom?.label || "OpenAI-compatible",
    group: "Text",
    recommended: false,
    phrase: "Your own address",
    tooltip: "Your own address. Model selection is not available yet.",
    keyAdded: Boolean(custom),
    more: true,
    keyPage: "",
  });
  return views;
}

export function buildSettingsView(learnerId: string, options: KeyStoreOptions = {}): AiSettingsView {
  const db = options.db ?? getDb();
  const stored = listStoredKeys(learnerId, { db });
  const added = new Set(stored.map((key) => key.provider));
  const prefs = readModelPreferences(learnerId, db);
  const tasks = {} as AiSettingsView["tasks"];
  for (const task of MODEL_TASKS) {
    const models = modelsFor(task, stored);
    const offers = (choice: AiChoice | undefined) => choice !== undefined &&
      models.some((model) => model.provider === choice.provider && model.model === choice.model);
    const choice = prefs.tasks[task];
    tasks[task] = {
      models,
      selected: offers(choice.primary) ? choice.primary : null,
      backup: offers(choice.primary) && offers(choice.fallback) && choice.fallback!.provider !== choice.primary.provider
        ? choice.fallback! : null,
      fallbackModels: offers(choice.primary)
        ? models.filter((model) => model.provider !== choice.primary.provider)
          .map((model) => ({ ...model, sameModel: sameModelId(model, choice.primary) }))
          .sort((left, right) => Number(right.sameModel) - Number(left.sameModel))
        : [],
    };
  }
  return { providers: providerViews(added, stored.find((key) => key.provider === CUSTOM_PROVIDER)), tasks };
}

export class InvalidChoiceError extends Error {}

// Saves the main model and the backup of one task in a single write.
export function saveTaskChoice(
  learnerId: string,
  task: AiTask,
  primary: AiChoice,
  backup: AiChoice | null,
  options: KeyStoreOptions = {},
): void {
  const db = options.db ?? getDb();
  const models = modelsFor(task, listStoredKeys(learnerId, { db }));
  const offered = (choice: AiChoice) => models.some((model) => model.provider === choice.provider &&
    model.model === choice.model);
  if (!offered(primary)) throw new InvalidChoiceError();
  if (backup && (!offered(backup) || backup.provider === primary.provider)) {
    throw new InvalidChoiceError();
  }
  const prefs = readModelPreferences(learnerId, db);
  prefs.tasks[task] = { primary: { ...primary }, ...(backup ? { fallback: { ...backup } } : {}) };
  saveModelPreferences(learnerId, prefs, { db, now: options.now });
}

// After a key is added or removed, every task keeps a main model that its
// providers can serve: the first offered model replaces a missing one.
export function settleChoices(learnerId: string, options: KeyStoreOptions = {}): void {
  const db = options.db ?? getDb();
  const stored = listStoredKeys(learnerId, { db });
  const prefs: LearnerModelPreferences = hasSavedModelPreferences(learnerId, db)
    ? readModelPreferences(learnerId, db) : defaultModelPreferences();
  let changed = false;
  for (const task of MODEL_TASKS) {
    const models = modelsFor(task, stored);
    const offers = (choice: AiChoice | undefined) => choice !== undefined &&
      models.some((model) => model.provider === choice.provider && model.model === choice.model);
    const current = prefs.tasks[task];
    if (!offers(current.primary) && models[0]) {
      prefs.tasks[task] = { primary: { provider: models[0].provider, model: models[0].model } };
      changed = true;
    } else if (current.fallback && !offers(current.fallback)) {
      delete current.fallback;
      changed = true;
    }
  }
  if (changed) saveModelPreferences(learnerId, prefs, { db, now: options.now });
}

export function buildUsageView(learnerId: string, now: Date = new Date(), db: DatabaseSync = getDb()): AiUsageView {
  const month = now.toISOString().slice(0, 7);
  const totals = new Map<string, {
    cost: number;
    costUnknown: boolean;
    requests: number;
    priceUnknown: boolean;
    unpricedRequests: number;
    unpricedCountUnknown: boolean;
  }>();
  for (const row of readDailyModelUsage(learnerId, { db })) {
    if (!row.day.startsWith(month)) continue;
    const entry = totals.get(row.provider) ?? {
      cost: 0, costUnknown: false, requests: 0, priceUnknown: false,
      unpricedRequests: 0, unpricedCountUnknown: false,
    };
    entry.requests += row.requests;
    if (row.costMicros === null) entry.costUnknown = true;
    else entry.cost += row.costMicros;
    if (row.priceStatus === "price unknown") entry.priceUnknown = true;
    if (row.unpricedRequests === null) entry.unpricedCountUnknown = true;
    else entry.unpricedRequests += row.unpricedRequests;
    totals.set(row.provider, entry);
  }
  return {
    month,
    rows: [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([provider, entry]) => ({
      provider,
      providerName: providerName(provider),
      costMicros: entry.costUnknown ? null : entry.cost,
      requests: entry.requests,
      priceUnknown: entry.priceUnknown || entry.unpricedCountUnknown || entry.unpricedRequests > 0,
      unpricedRequests: entry.unpricedCountUnknown ? null : entry.unpricedRequests,
    })),
  };
}
