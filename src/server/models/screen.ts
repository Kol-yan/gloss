// What the settings screen shows and accepts. Facts come from the catalog; this
// file adds the screen's own words and decides which providers and models
// are offered. No call to a provider happens here.
import type { DatabaseSync } from "node:sqlite";
import type {
  AiChoice, AiGroup, AiModelView, AiProviderView, AiSettingsView, AiTask, AiUsageView,
} from "@/shared/ai-settings";
import { getDb } from "../db";
import { readDailyModelUsage } from "../usage/counter";
import { MODEL_CATALOG, PROVIDER_CATALOG, type ModelDescriptor } from "./catalog";
import { listStoredKeys, type KeyStoreOptions, type StoredKeyInfo } from "./key-store";
import { SCREEN_MODELS, SCREEN_PROVIDERS } from "./screen-providers";
import {
  defaultModelPreferences, hasSavedModelPreferences, MODEL_TASKS, readModelPreferences, saveModelPreferences,
  type LearnerModelPreferences,
} from "./settings";

export const CUSTOM_PROVIDER = "custom";
const CATALOG_TASK: Record<AiTask, ModelDescriptor["tasks"][number]> = {
  dictation: "Dictation", writing: "Writing", practice: "Practice",
};

// The owner's recommendations from the approved picture. One place to change.
export const RECOMMENDED_MODELS: Readonly<Record<string, string>> = {
  "writing:groq:openai/gpt-oss-120b": "Fast and cheap",
  "practice:groq:openai/gpt-oss-120b": "Good quality",
};

const MODEL_NAMES: Record<string, string> = {
  "openai/gpt-oss-20b": "GPT-OSS 20B",
  "openai/gpt-oss-120b": "GPT-OSS 120B",
  "meta/muse-spark-1.3": "Muse Spark 1.3",
  "muse-spark-1.3": "Muse Spark 1.3",
  "muse-ember-1.0": "Muse Ember 1.0",
  "meta/muse-voice-transcribe-1.0": "Muse Voice Transcribe",
  "muse-voice-transcribe-1.0": "Muse Voice Transcribe",
  "gemini-3.8-flash": "Gemini 3.8 Flash",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen",
};

export function providerName(provider: string): string {
  return SCREEN_PROVIDERS.find((item) => item.id === provider)?.name ??
    PROVIDER_CATALOG.find((item) => item.id === provider)?.name ??
    (provider === CUSTOM_PROVIDER ? "OpenAI-compatible" : provider);
}

// What the person can choose for a task: the models of every provider whose
// key is added, in the order the picture shows them.
function modelsFor(task: AiTask, stored: readonly StoredKeyInfo[]): AiModelView[] {
  const added = new Set(stored.map((key) => key.provider));
  const catalogTask = CATALOG_TASK[task];
  const offered = new Set(SCREEN_PROVIDERS.map((provider) => provider.id));
  const view = (provider: string, model: string, name: string, extra: Partial<AiModelView> = {}): AiModelView => {
    const phrase = RECOMMENDED_MODELS[`${task}:${provider}:${model}`];
    return {
      provider, providerName: providerName(provider), model, name,
      recommended: phrase !== undefined, phrase: phrase ?? "", tooltip: "", mode: null, preview: false, ...extra,
    };
  };
  const screen = (dictation: boolean) => SCREEN_MODELS
    .filter((item) => item.task === task && (item.task === "dictation") === dictation && added.has(item.provider))
    .map((item) => view(item.provider, item.model, item.name, {
      recommended: item.recommended || RECOMMENDED_MODELS[`${task}:${item.provider}:${item.model}`] !== undefined,
      phrase: item.phrase || RECOMMENDED_MODELS[`${task}:${item.provider}:${item.model}`] || "",
      preview: item.preview, mode: item.mode,
    }));
  const catalog = MODEL_CATALOG
    .filter((item) => item.verified && item.tasks.includes(catalogTask) && offered.has(item.provider) &&
      added.has(item.provider))
    .map((item) => view(item.provider, item.model, MODEL_NAMES[item.model] ?? item.model, {
      tooltip: item.tooltip,
      mode: task === "dictation" ? (item.features.includes("live") ? "Live" : "After you stop") : null,
    }));
  const custom = task === "dictation" ? [] : stored
    .filter((key) => key.provider === CUSTOM_PROVIDER)
    .flatMap((key) => key.models.map((id) => view(CUSTOM_PROVIDER, id, id, { providerName: key.label || "OpenAI-compatible" })));
  const rows = [...screen(true), ...catalog, ...screen(false), ...custom];
  const rank = (row: AiModelView) => row.recommended ? 0 : 1;
  const place = (row: AiModelView) => {
    const at = SCREEN_PROVIDERS.findIndex((item) => item.id === row.provider);
    return at < 0 ? SCREEN_PROVIDERS.length : at;
  };
  return rows.map((row, index) => ({ row, index }))
    .sort((x, y) => rank(x.row) - rank(y.row) || place(x.row) - place(y.row) || x.index - y.index)
    .map((entry) => entry.row);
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
    tooltip: "Any service that speaks the OpenAI API. You choose its address and name.",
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
      backup: offers(choice.primary) && offers(choice.fallback) ? choice.fallback! : null,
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
  if (backup && (!offered(backup) || (backup.provider === primary.provider && backup.model === primary.model))) {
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
