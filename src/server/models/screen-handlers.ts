// Request handling for the settings screen, free of Next's request context so
// that tests can call it with a learner and a temporary database.
import { z } from "zod";
import { isScreenProvider } from "./screen-providers";
import type { AiKeyResult } from "@/shared/ai-settings";
import { isConnectionKey } from "@/shared/provider-key";
import type { Learner } from "../auth/sessions";
import { markUnknown, reserve, settle } from "../budget";
import {
  KEY_CHECK_SPEECH_MAX_COST_MICROS, KEY_CHECK_TEXT_MAX_COST_MICROS, withBudgetedCall,
  type ProviderCallPolicy,
} from "../budget/provider-request";
import { readBoundedJson } from "../bounded-body";
import { getConfig, isEmbeddedLocalModeActive } from "../config";
import { newId } from "../ids";
import { jsonError, jsonOk, requestBodyErrorResponse } from "../http";
import { getDb } from "../db";
import { fundingSource, resolveByokTextRoute, type ByokProvider, type CustomProviderRoute } from "./access";
import { getProviderDescriptor, MODEL_CATALOG } from "./catalog";
import {
  KEY_BYOK_REQUIRED_MESSAGE, KEY_FAILED_MESSAGE, KEY_NO_MODEL_MESSAGE,
  keyCheckFailureMessage, testProviderKeyDetailed, validateCustomAddress, type HostResolver,
} from "./key-test";
import { listStoredKeys, readProviderKey, removeProviderKey, saveProviderKey, type KeyStoreOptions } from "./key-store";
import { openAiCompatibleChat } from "./openai-compatible";
import { KEY_CHECK_SPEECH_ROLE_NAME, KEY_CHECK_TEXT_ROLE, KEY_CHECK_TEXT_ROLE_NAME } from "./roles";
import {
  buildSettingsView, buildUsageView, CUSTOM_PROVIDER, InvalidChoiceError, saveTaskChoice, settleChoices,
} from "./screen";
import { SCREEN_MODELS } from "./screen-providers";
import { sonioxTranscribe } from "./soniox-asr";
import { vercelTranscribe } from "./vercel-asr";
import { ModelTimeoutError } from "./errors";
import type { MetaTranscribeInput } from "./meta-asr";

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

type KeyCheckTarget =
  | { operation: "chat"; model: string; task: "writing" | "practice"; customModels?: string[] }
  | { operation: "asr"; model: string; task: "dictation" };

function recommendedModel(provider: string, task: "Writing" | "Practice" | "Dictation") {
  const models = MODEL_CATALOG.filter((model) => model.provider === provider && model.verified &&
    model.tasks.includes(task) && (task !== "Dictation" || !model.features.includes("live")));
  const recommended = models.find((model) => model.recommended || SCREEN_MODELS.some((screen) =>
    screen.provider === provider && screen.model === model.model && screen.task === task.toLowerCase() && screen.recommended));
  return recommended ?? models[0];
}

function keyCheckTarget(provider: string, models: string[] = []): KeyCheckTarget | null {
  if (provider === CUSTOM_PROVIDER) return models[0]
    ? { operation: "chat", model: models[0], task: "writing", customModels: models }
    : null;
  const descriptor = getProviderDescriptor(provider);
  if (!descriptor?.enabled || !descriptor.verified) return null;
  if (descriptor.protocol === "openai-compatible" || descriptor.protocol === "openrouter-compatible") {
    const text = recommendedModel(provider, "Writing");
    if (text) return { operation: "chat", model: text.model, task: "writing" };
    const practice = recommendedModel(provider, "Practice");
    if (practice) return { operation: "chat", model: practice.model, task: "practice" };
  }
  const speech = recommendedModel(provider, "Dictation");
  return speech ? { operation: "asr", model: speech.model, task: "dictation" } : null;
}

function silentWav(): Buffer {
  const sampleRate = 16_000;
  const sampleCount = sampleRate / 2;
  const dataBytes = sampleCount * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(dataBytes, 40);
  return wav;
}

async function checkProviderWithGloss(
  learner: Learner,
  provider: string,
  key: string,
  options: HandlerOptions,
  custom?: { address: string; models: string[] },
): Promise<AiKeyResult> {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();
  const config = getConfig();
  if (fundingSource(learner.id, db) !== "byok") {
    return { ok: false, message: KEY_BYOK_REQUIRED_MESSAGE };
  }
  const target = keyCheckTarget(provider, custom?.models);
  if (!target) return { ok: false, message: KEY_NO_MODEL_MESSAGE };

  const text = target.operation === "chat";
  let reservation: ReturnType<typeof reserve>;
  try {
    reservation = reserve({
      learnerId: learner.id,
      kind: text ? "detect" : "asrSeconds",
      requestId: `key-check:${newId()}`,
      units: 1,
      maxCostMicros: text ? KEY_CHECK_TEXT_MAX_COST_MICROS : KEY_CHECK_SPEECH_MAX_COST_MICROS,
      role: text ? KEY_CHECK_TEXT_ROLE_NAME : KEY_CHECK_SPEECH_ROLE_NAME,
    }, { db, now, config });
  } catch (error) {
    return { ok: false, message: keyCheckFailureMessage(error) };
  }

  const reservationDeps = { db, now, config, reservation };
  try {
    if (target.operation === "chat") {
      const byokProvider = provider as ByokProvider;
      const customRoute: CustomProviderRoute | undefined = custom && provider === CUSTOM_PROVIDER
        ? { baseUrl: custom.address, models: custom.models }
        : undefined;
      const route = resolveByokTextRoute(
        byokProvider,
        target.model,
        KEY_CHECK_TEXT_ROLE.tier,
        key,
        undefined,
        learner.id,
        customRoute,
      );
      const input = {
        model: target.model,
        messages: [
          { role: "system" as const, content: "gloss provider key check: reply with the single digit 1." },
          { role: "user" as const, content: "Reply with 1." },
        ],
        jsonSchema: { name: "key_check", schema: { type: "string" } },
        maxTokens: 1,
        temperature: KEY_CHECK_TEXT_ROLE.temperature,
      };
      const providerCall: ProviderCallPolicy = {
        provider: route.provider,
        operation: "chat",
        model: route.model,
        apiKey: route.apiKey ?? key,
        price: route.price,
        priceKnown: route.priceKnown,
        ...(route.provider === CUSTOM_PROVIDER ? { baseUrl: route.baseUrl, keyCheckModels: target.customModels } : {}),
        task: target.task,
        jsonSchema: input.jsonSchema,
      };
      const result = await withBudgetedCall(reservation.id, { ...reservationDeps, providerCall },
        () => openAiCompatibleChat(input, route, config));
      if (result.content.trim() !== "1") throw new Error("Model did not return the check token");
    } else {
      const audio: MetaTranscribeInput = { model: target.model, audio: silentWav() };
      const providerCall: ProviderCallPolicy = {
        provider,
        operation: "asr",
        model: target.model,
        apiKey: key,
        price: { kind: "asr", usdPerMinute: 0 },
        priceKnown: false,
        task: target.task,
      };
      await withBudgetedCall(reservation.id, { ...reservationDeps, providerCall }, () => {
        if (provider === "soniox") return sonioxTranscribe(audio, { apiKey: key, config });
        if (provider === "vercel") return vercelTranscribe(audio, { apiKey: key, config });
        throw new Error("No speech adapter is available for this provider");
      });
    }
    settle(reservation.id, 0, reservationDeps);
    return { ok: true };
  } catch (error) {
    if (error instanceof ModelTimeoutError) markUnknown(reservation.id, reservationDeps);
    else settle(reservation.id, 0, reservationDeps);
    return { ok: false, message: keyCheckFailureMessage(error) };
  }
}

// Adding a key runs the same budgeted model adapter used by Gloss before storing it.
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
  let models: string[] | undefined;
  if (provider === CUSTOM_PROVIDER) {
    if (getConfig().modelMock) {
      if (options.fetcher) {
        const discovered = await testProviderKeyDetailed(provider, key, {
          address, fetcher: options.fetcher, resolver: options.resolver,
        });
        if (!discovered.ok) return jsonOk<AiKeyResult>({ ok: false, message: discovered.message ?? KEY_FAILED_MESSAGE });
        models = discovered.models ?? [];
      } else {
        models = ["mock-key-check-model"];
      }
    } else {
      const discovered = await testProviderKeyDetailed(provider, key, {
        address, fetcher: options.fetcher, resolver: options.resolver,
      });
      if (!discovered.ok) return jsonOk<AiKeyResult>({ ok: false, message: discovered.message ?? KEY_FAILED_MESSAGE });
      models = discovered.models ?? [];
    }
    if (!models.length) return jsonOk<AiKeyResult>({ ok: false, message: KEY_NO_MODEL_MESSAGE });
  }
  const result = await checkProviderWithGloss(learner, provider, key, options,
    address && models ? { address, models } : undefined);
  if (!result.ok) return jsonOk<AiKeyResult>({ ok: false, message: result.message ?? KEY_FAILED_MESSAGE });
  if (options.embeddedLocalMode ?? isEmbeddedLocalModeActive(getConfig())) {
    return jsonOk<AiKeyResult>({
      ok: true,
      storedKey: {
        provider,
        label: body.name ?? null,
        address: address ?? null,
        models: models ?? [],
        addedAt: (options.now ?? new Date()).toISOString(),
      },
    });
  }
  saveProviderKey(learner.id, provider, key, { label: body.name, address, models }, options);
  settleChoices(learner.id, options);
  return jsonOk<AiKeyResult>({ ok: true });
}

export async function handleTestKey(learner: Learner, provider: string, options: HandlerOptions = {}): Promise<Response> {
  if (!isKnownProvider(provider)) return jsonError("not_found");
  const key = readProviderKey(learner.id, provider, options);
  if (!key) return jsonError("not_found");
  const stored = listStoredKeys(learner.id, options).find((item) => item.provider === provider);
  const address = stored?.address;
  const result = await checkProviderWithGloss(learner, provider, key, options,
    address ? { address, models: stored?.models ?? [] } : undefined);
  return jsonOk(result);
}

export function handleRemoveKey(learner: Learner, provider: string, options: HandlerOptions = {}): Response {
  if (!isKnownProvider(provider)) return jsonError("not_found");
  removeProviderKey(learner.id, provider, options);
  settleChoices(learner.id, options);
  return jsonOk(buildSettingsView(learner.id, options));
}
