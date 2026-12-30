// Shapes the settings screen reads from /api/ai-settings. They carry no key.

// "answers" is the check of a learner's own words in practice. Until it gets a
// choice of its own it follows "practice".
export type AiTask = "dictation" | "writing" | "practice" | "answers";

export const LOCAL_PROVIDER = "local";
// A model the Mac app downloads and runs itself. It checks writing and does no
// other task, so it is never offered for one.
export const BUILTIN_PROVIDER = "builtin";
// Stands in for the key of a local server that needs none; it is never sent.
export const LOCAL_NO_KEY = "no-key-needed";

export interface AiLocalAddress {
  name: string;
  address: string;
}
export type AiProviderKind = "Text" | "Dictation";

export interface AiChoice {
  provider: string;
  model: string;
}

// A few verified catalog entries use a provider-specific alias for the same
// upstream model. Keep this list explicit so similar names never imply identity.
const MODEL_ID_ALIASES: Readonly<Record<string, string>> = {
  "cerebras:gpt-oss-120b": "openai/gpt-oss-120b",
  "meta:muse-voice-transcribe-1.0": "meta/muse-voice-transcribe-1.0",
};

export function normalizedModelId(provider: string, model: string): string {
  return MODEL_ID_ALIASES[`${provider}:${model}`] ?? model;
}

export function sameModelId(left: AiChoice, right: AiChoice): boolean {
  return normalizedModelId(left.provider, left.model) === normalizedModelId(right.provider, right.model);
}

// What a provider keeps, with the page that says so as host and path.
export interface AiDataPolicy {
  text: string;
  page: string;
}

// A switch of one provider, shown in its own window.
export interface AiProviderOption {
  id: string;
  label: string;
  about: string;
  presetNote?: string;
  on: boolean;
}

const LOCAL_SERVER_KEEPS = "Goes to this server on your Mac. If its model runs elsewhere, your text goes there too.";
const OWN_SERVER_KEEPS = "gloss can\u2019t tell what this server keeps.";

/** The line for a server the person named. It never promises that the text
 * stays here: a program on this very computer can pass it on (Ollama runs cloud
 * models behind its local address under any name, LM Studio reaches models on
 * other devices), and gloss cannot see that from the address or the name. */
export function ownServerRetention(address: string | undefined): string {
  let host = "";
  try { host = new URL((address ?? "").trim()).hostname; } catch { /* Not an address yet. */ }
  return host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host) ? LOCAL_SERVER_KEEPS : OWN_SERVER_KEEPS;
}

/** An OpenRouter preset, alone or after a model: "@preset/name" or
 * "vendor/model@preset/name". It brings its own routing, and OpenRouter puts a
 * request's provider block in place of the preset's whole block. So gloss
 * sends none, and its own switches do not reach a preset. */
export function isPresetModel(model: string): boolean {
  return model.includes("@preset/");
}

export interface AiProviderView {
  id: string;
  name: string;
  recommended: boolean;
  // What gloss can do with this provider, text first. Read it through
  // providerKinds: a server released before December 2026 sends only `serves`.
  kinds?: AiProviderKind[];
  // The same in words, "Text · Dictation", and the one section that Mac apps
  // released before `kinds` list the provider under. Nothing else reads them.
  serves: string;
  group: AiProviderKind;
  // A few words shown next to the name; empty when there is nothing to say.
  phrase: string;
  tooltip: string;
  keyAdded: boolean;
  // Listed behind the "More" link instead of on the page.
  more: boolean;
  // The provider's page for creating a key, as host and path without a scheme.
  keyPage: string;
  // Only for the local model: the addresses offered in its form.
  addresses?: AiLocalAddress[];
  // The address in use now, for a server of the person's own.
  address?: string;
  // Both absent on older servers.
  data?: AiDataPolicy;
  options?: AiProviderOption[];
}

export function providerKinds(provider: Pick<AiProviderView, "kinds" | "serves">): AiProviderKind[] {
  const words = provider.serves.split(" \u00b7 ");
  return provider.kinds ?? (["Text", "Dictation"] as const).filter((kind) => words.includes(kind));
}

export interface AiModelView {
  provider: string;
  providerName: string;
  model: string;
  name: string;
  recommended: boolean;
  phrase: string;
  tooltip: string;
  // The place among the one or two models gloss suggests for this provider and
  // task, from 1. Absent on every other model and on older servers.
  recommendedPlace?: number;
  // Shown as a small "Preview" chip.
  preview: boolean;
  // Only dictation models carry a mode.
  mode: "Live" | "After you stop" | null;
  // Only a dictation model whose maker does not list a language the person
  // added: a few words for the row and the sentence behind them.
  languageNote?: { label: string; about: string };
  // Absent on legacy rows, which the UI reads as checked. Models fetched from
  // a connected provider's own list carry checked: false until gloss verifies
  // them; the probe result then arrives in checkResult.
  checked?: boolean;
  // Present only for models gloss has not checked. "ok" is a short Works
  // label; otherwise message is a short human reason.
  checkResult?: { ok: boolean; message: string };
}

export interface AiTaskView {
  models: AiModelView[];
  // The full eligible list for the picker: the short recommended and checked
  // rows first, then one group per connected provider with all its models
  // that can do the task. Absent until the async discovery load runs.
  allModels?: AiModelView[];
  // Connected models that can serve this task, excluding the exact primary. An exact
  // model match on another provider is listed first and marked for the UI.
  fallbackModels: Array<AiModelView & { sameModel: boolean }>;
  selected: AiChoice | null;
  backup: AiChoice | null;
}

export interface AiSettingsView {
  providers: AiProviderView[];
  // An older server sends no "answers".
  tasks: Record<Exclude<AiTask, "answers">, AiTaskView> & { answers?: AiTaskView };
}

export interface AiUsageRow {
  provider: string;
  providerName: string;
  // Sum of known request costs in micro-dollars; null when older totals lost them.
  costMicros: number | null;
  requests: number;
  priceUnknown: boolean;
  // Null when older rows recorded only whether a price was missing.
  unpricedRequests: number | null;
  // What this provider was used for this month. Absent on older servers.
  tasks?: AiUsageTaskRow["task"][];
}

// One operation (the role of the call) on one provider, for the month.
export interface AiUsageOperationRow {
  role: string;
  roleName: string;
  provider: string;
  providerName: string;
  // Provider attempts, including refusals and fallback attempts.
  requests: number;
  // Attempts that returned an answer.
  answers: number;
  // Answers that reported token counts; the denominator of averageTokens.
  measuredResponses: number;
  // Attempts made by the fallback route.
  fallbackSwitches: number;
  inputTokens: number;
  cacheReadTokens: number;
  // Full output, reasoning included.
  outputTokens: number;
  reasoningTokens: number;
  // (input + output) per measured answer; null when no answer reported counts.
  averageTokens: number | null;
  // Seconds of speech sent, as far as known. Absent on older servers.
  audioSeconds?: number;
  // Speech requests of unknown length, so audioSeconds is only a lower bound.
  audioUnknownRequests?: number;
}

// The month's estimated cost of one kind of work, over all its providers.
export interface AiUsageTaskRow {
  // Answers checks count as practice.
  task: Exclude<AiTask, "answers">;
  // The part of the cost that is known, in micro-dollars.
  costMicros: number;
  requests: number;
  // Some requests had no price, so costMicros is only a lower bound.
  priceUnknown: boolean;
  // Null when older rows recorded only whether a price was missing.
  unpricedRequests: number | null;
}

export interface AiUsageView {
  month: string;
  rows: AiUsageRow[];
  // Only the tasks used this month. Absent on older servers.
  tasks?: AiUsageTaskRow[];
  operations?: AiUsageOperationRow[];
  // Sentences answered from writing-check memory this month (engine reuse,
  // not provider requests). Absent on older servers; treat as unknown.
  answeredFromMemory?: number;
}

export interface AiStoredKeyInfo {
  provider: string;
  label: string | null;
  address: string | null;
  models: string[];
  addedAt: string;
}

export type AiKeyResult = { ok: true; storedKey?: AiStoredKeyInfo } | { ok: false; message: string };

export interface AiTestKeyRequest {
  model?: string;
}
