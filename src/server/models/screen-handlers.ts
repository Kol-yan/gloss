// Request handling for the settings screen, free of Next's request context so
// that tests can call it with a learner and a temporary database.
import { z } from "zod";
import { isScreenProvider } from "./screen-providers";
import type { AiKeyResult } from "@/shared/ai-settings";
import { isConnectionKey } from "@/shared/provider-key";
import type { Learner } from "../auth/sessions";
import { readBoundedJson } from "../bounded-body";
import { getConfig } from "../config";
import { jsonError, jsonOk, requestBodyErrorResponse } from "../http";
import { KEY_FAILED_MESSAGE, testProviderKey, testProviderKeyDetailed, validateCustomAddress, type HostResolver } from "./key-test";
import { listStoredKeys, readProviderKey, removeProviderKey, saveProviderKey, type KeyStoreOptions } from "./key-store";
import {
  buildSettingsView, buildUsageView, CUSTOM_PROVIDER, InvalidChoiceError, saveTaskChoice, settleChoices,
} from "./screen";

export interface HandlerOptions extends KeyStoreOptions {
  fetcher?: (url: string, init: RequestInit) => Promise<Response>;
  resolver?: HostResolver;
}

const Choice = z.object({ provider: z.string().max(32), model: z.string().max(160) }).strict();
const ChoiceRequest = z.object({
  task: z.enum(["dictation", "writing", "practice"]),
  primary: Choice,
  backup: Choice.nullable(),
}).strict();
const KeyRequest = z.object({
  key: z.string().max(600),
  name: z.string().trim().max(40).optional(),
  address: z.string().max(200).optional(),
}).strict();

function isKnownProvider(provider: string): boolean {
  return provider === CUSTOM_PROVIDER || isScreenProvider(provider);
}

export function handleGetSettings(learner: Learner, options: HandlerOptions = {}): Response {
  return jsonOk(buildSettingsView(learner.id, options));
}

export function handleGetUsage(learner: Learner, options: HandlerOptions = {}): Response {
  return jsonOk(buildUsageView(learner.id, options.now ?? new Date(), options.db));
}

export async function handleSaveChoice(request: Request, learner: Learner, options: HandlerOptions = {}): Promise<Response> {
  let body: z.infer<typeof ChoiceRequest>;
  try { body = ChoiceRequest.parse(await readBoundedJson(request)); } catch (error) { return requestBodyErrorResponse(error); }
  try {
    saveTaskChoice(learner.id, body.task, body.primary, body.backup, options);
  } catch (error) {
    if (error instanceof InvalidChoiceError) return jsonError("invalid_request", 400, "Pick a model from a provider whose key is added.");
    throw error;
  }
  return jsonOk(buildSettingsView(learner.id, options));
}

// Adding a key tests it first outside mock mode; a refused key is never stored.
export async function handleAddKey(
  request: Request, learner: Learner, provider: string, options: HandlerOptions = {},
): Promise<Response> {
  if (!isKnownProvider(provider)) return jsonError("not_found");
  let body: z.infer<typeof KeyRequest>;
  try { body = KeyRequest.parse(await readBoundedJson(request)); } catch (error) { return requestBodyErrorResponse(error); }
  const key = body.key.trim();
  let address: string | undefined;
  if (provider === CUSTOM_PROVIDER) {
    address = validateCustomAddress(body.address ?? "") ?? undefined;
    if (!address || !body.name) return jsonOk<AiKeyResult>({ ok: false, message: "Enter a name and a public https address." });
  }
  if (!isConnectionKey(key)) return jsonOk<AiKeyResult>({ ok: false, message: KEY_FAILED_MESSAGE });
  // Mock environments store format-only keys without contacting public providers.
  const result = getConfig().modelMock
    ? { ok: true }
    : await testProviderKeyDetailed(provider, key, { address, fetcher: options.fetcher, resolver: options.resolver });
  if (!result.ok) return jsonOk<AiKeyResult>({ ok: false, message: result.message ?? KEY_FAILED_MESSAGE });
  saveProviderKey(learner.id, provider, key, { label: body.name, address, models: result.models }, options);
  settleChoices(learner.id, options);
  return jsonOk<AiKeyResult>({ ok: true });
}

export async function handleTestKey(learner: Learner, provider: string, options: HandlerOptions = {}): Promise<Response> {
  if (!isKnownProvider(provider)) return jsonError("not_found");
  const key = readProviderKey(learner.id, provider, options);
  if (!key) return jsonError("not_found");
  const address = listStoredKeys(learner.id, options).find((item) => item.provider === provider)?.address ?? undefined;
  return jsonOk(await testProviderKey(provider, key, { address, fetcher: options.fetcher, resolver: options.resolver }));
}

export function handleRemoveKey(learner: Learner, provider: string, options: HandlerOptions = {}): Response {
  if (!isKnownProvider(provider)) return jsonError("not_found");
  removeProviderKey(learner.id, provider, options);
  settleChoices(learner.id, options);
  return jsonOk(buildSettingsView(learner.id, options));
}
