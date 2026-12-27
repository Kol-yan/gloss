// Request handling for the settings screen, free of Next's request context so
// that tests can call it with a learner and a temporary database.
import { z } from "zod";
import { isScreenProvider } from "./screen-providers";
import { LOCAL_NO_KEY, LOCAL_PROVIDER, type AiKeyResult, type AiTask } from "@/shared/ai-settings";
import { isConnectionKey } from "@/shared/provider-key";
import type { Learner } from "../auth/sessions";
import { closeFailedCall, reserve, settle } from "../budget";
import { claimSpeechStreamDispatch, recordSpeechStreamUsage, SPEECH_STREAM_ROLE } from "../budget/speech-stream";
import {
  KEY_CHECK_SPEECH_MAX_COST_MICROS, KEY_CHECK_TEXT_MAX_COST_MICROS, MODEL_CHECK_MAX_COST_MICROS, withBudgetedCall,
  type ProviderCallPolicy,
} from "../budget/provider-request";
import { readBoundedJson } from "../bounded-body";
import { getConfig, isEmbeddedLocalModeActive } from "../config";
import { newId } from "../ids";
import { jsonError, jsonOk, requestBodyErrorResponse } from "../http";
import { getDb } from "../db";
import { transcribeWithRoute } from "./dispatch";
import { fundingSource, resolveByokTextRoute, type ByokProvider, type CustomProviderRoute } from "./access";
import { getModelDescriptor, getProviderDescriptor, MODEL_CATALOG, type ProviderId } from "./catalog";
import { keyFingerprint, MODEL_ID_PATTERN } from "./provider-model-list";
import { ALL_MODEL_TASKS, choiceForTask, readModelPreferences } from "./settings";
import { allowedLocalAddress, isLocalKey, LOCAL_TEST_MESSAGES, localModelsAllowed, localRoute, testLocalServer } from "./local-model";
import { validateLocalAddress } from "./local-address";
import { openSonioxRealtimeSession, SONIOX_REALTIME_MODEL } from "./soniox-realtime-asr";
import { openVercelRealtimeSession, VERCEL_REALTIME_MODEL } from "./vercel-realtime-asr";
import type {
  SpeechStreamProviderConnection,
  SpeechStreamProviderEvent,
  SpeechStreamProviderSocketFactory,
} from "./speech-stream-provider";
import {
  KEY_BYOK_REQUIRED_MESSAGE, KEY_FAILED_MESSAGE, KEY_NO_MODEL_MESSAGE,
  keyCheckFailureMessage, testProviderKeyDetailed, validateCustomAddress, type HostResolver,
} from "./key-test";
import { listStoredKeys, readProviderKey, removeProviderKey, saveProviderKey, type KeyStoreOptions } from "./key-store";
import { openAiCompatibleChat } from "./openai-compatible";
import { KEY_CHECK_SPEECH_ROLE_NAME, KEY_CHECK_TEXT_ROLE, KEY_CHECK_TEXT_ROLE_NAME, MODEL_CHECK_ROLE_NAME, MODEL_CHECK_SPEECH_ROLE_NAME } from "./roles";
import {
  buildProviderSettingsModels, buildSettingsView, buildSettingsViewWithDiscovery, buildUsageView, CUSTOM_PROVIDER,
  InvalidChoiceError, saveTaskChoice, settleChoices,
} from "./screen";
import { clearCheckResults, rememberCheckResult } from "./check-results";
import { areProviderOptions, clearProviderOptions, saveProviderOptions, wantsZeroRetention } from "./provider-options";
import { SCREEN_MODELS } from "./screen-providers";
import { sonioxTranscribe } from "./soniox-asr";
import { elevenLabsTranscribe } from "./elevenlabs-asr";
import { openElevenLabsRealtimeSession } from "./elevenlabs-realtime-asr";
import { vercelTranscribe } from "./vercel-asr";
import {
  ModelHttpError, ModelNoPrivateServiceError, ModelOutputError, ModelTimeoutError,
} from "./errors";
import { LOCAL_PROBLEM_MESSAGES } from "@/shared/local-model-copy";
import { LOCAL_MODEL_TIMEOUT_MS, localProblemOf } from "./local-model";
import type { MetaTranscribeInput } from "./meta-asr";

export interface HandlerOptions extends KeyStoreOptions {
  fetcher?: (url: string, init: RequestInit) => Promise<Response>;
  resolver?: HostResolver;
  // Test-only transport for the live key check: production opens the real
  // provider WebSocket, tests inject a fake socket and no network happens.
  realtimeSocketFactory?: SpeechStreamProviderSocketFactory;
}

const Choice = z.object({ provider: z.string().max(32), model: z.string().regex(MODEL_ID_PATTERN) }).strict();
const ChoiceRequest = z.object({
  task: z.enum(ALL_MODEL_TASKS),
  primary: Choice,
  backup: Choice.nullable(),
}).strict();
const CheckRequest = z.object({
  task: z.enum(ALL_MODEL_TASKS),
  provider: z.string().max(32),
  model: z.string().max(160),
}).strict();
const KeyRequest = z.object({
  key: z.string().max(600),
  name: z.string().trim().max(40).optional(),
  address: z.string().max(200).optional(),
  // A local model typed by hand.
  model: z.string().trim().max(160).optional(),
  // The provider's own switches, saved with the key.
  options: z.record(z.string().max(40), z.boolean()).optional(),
}).strict();
const OptionsRequest = z.object({ options: z.record(z.string().max(40), z.boolean()) }).strict();

function isKnownProvider(provider: string): boolean {
  return provider === CUSTOM_PROVIDER || isScreenProvider(provider) ||
    (provider === LOCAL_PROVIDER && localModelsAllowed(getConfig()));
}

export function handleGetSettings(learner: Learner, options: HandlerOptions = {}): Response {
  return jsonOk(buildSettingsView(learner.id, options));
}

const SETTINGS_TASKS = new Set<AiTask>(ALL_MODEL_TASKS);

// The settings page load: the same sync view plus the async full model list
// per task, refreshed from each connected provider's own list.
export async function handleGetSettingsWithDiscovery(
  learner: Learner, options: HandlerOptions = {},
): Promise<Response> {
  return jsonOk(await buildSettingsViewWithDiscovery(learner.id, options));
}

export async function handleGetProviderSettingsModels(
  learner: Learner, provider: string, task: string, options: HandlerOptions = {}, offset = 0,
): Promise<Response> {
  if (!isKnownProvider(provider) || !SETTINGS_TASKS.has(task as AiTask) ||
    !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) return jsonError("invalid_request", 400);
  const result = await buildProviderSettingsModels(learner.id, provider, task as AiTask, options, offset);
  if (!result) return jsonError("not_found", 404);
  return jsonOk(result);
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
  // Keep the save response small; provider catalogs continue loading separately.
  return jsonOk(buildSettingsView(learner.id, options));
}

// One compatibility probe for the request's model, which must be the task's
// saved primary or fallback: arbitrary provider/model pairs are refused, and
// the new fallback gets checked the same way as the primary. It sends a
// single short structured-output request with the person's own key through
// the existing budgeted adapter — full 2048-token output budget so reasoning
// models can answer, no retry and no fallback. The choice is saved either
// way by the choice handler; the probe only reports.
export async function handleCheckModel(
  request: Request, learner: Learner, options: HandlerOptions = {},
): Promise<Response> {
  let body: z.infer<typeof CheckRequest>;
  try { body = CheckRequest.parse(await readBoundedJson(request)); } catch (error) { return requestBodyErrorResponse(error); }
  const db = options.db ?? getDb();
  if (fundingSource(learner.id, db) !== "byok") {
    return jsonOk<AiKeyResult>({ ok: false, message: KEY_BYOK_REQUIRED_MESSAGE });
  }
  const saved = choiceForTask(readModelPreferences(learner.id, db), body.task);
  const matches = [saved.primary, saved.fallback].some((choice) =>
    choice?.provider === body.provider && choice.model === body.model);
  if (!matches || !isKnownProvider(body.provider)) {
    return jsonError("invalid_request", 400, "Probe the task's saved model.");
  }
  const entry = getModelDescriptor(body.provider, body.model);
  const catalogued = entry?.verified === true && entry.tasks.includes(body.task === "writing" ? "Writing" : body.task === "dictation" ? "Dictation" : "Practice");
  const key = readProviderKey(learner.id, body.provider, options);
  if (!key) return jsonError("not_found");
  // Checked models of a connected provider are never probed again: no
  // request leaves the server. Zero data retention is the exception, because
  // it decides whether the model answers at all.
  if (catalogued && !wantsZeroRetention(learner.id, body.provider, db)) return jsonOk({ ok: true, message: "Checked by gloss" });
  const result = body.task === "dictation"
    ? await probeUncheckedSpeech(learner.id, body.provider, body.model, key, { ...options, db })
    : await probeUncheckedModel(learner.id, body.provider, body.model, key, { ...options, db });
  rememberCheckResult(learner.id, keyFingerprint(key), body.provider, body.model, result);
  return jsonOk(result);
}

async function probeUncheckedSpeech(
  learnerId: string, provider: string, model: string, key: string,
  options: HandlerOptions & { db: NonNullable<HandlerOptions["db"]> },
): Promise<{ ok: boolean; message: string }> {
  const config = getConfig();
  const now = options.now ?? new Date();
  const deps = { db: options.db, now, config };
  let reservation: ReturnType<typeof reserve>;
  try {
    reservation = reserve({ learnerId, kind: "asrSeconds", requestId: `model-check:${newId()}`,
      units: 1, maxCostMicros: MODEL_CHECK_MAX_COST_MICROS, role: MODEL_CHECK_SPEECH_ROLE_NAME }, deps);
  } catch (error) { return { ok: false, message: keyCheckFailureMessage(error) }; }
  try {
    await transcribeWithRoute({ model, audio: silentWav() }, { provider, model, apiKey: key }, config,
      { ...deps, reservation });
    settle(reservation.id, 0, deps);
    return { ok: true, message: "Works" };
  } catch (error) {
    closeFailedCall(reservation.id, error, deps);
    if (error instanceof ModelNoPrivateServiceError) return { ok: false, message: error.reason };
    return { ok: false, message: error instanceof ModelOutputError
      ? "Did not answer in the format gloss needs"
      : error instanceof ModelHttpError && [401, 403].includes(error.status)
        ? "This key cannot access the model" : "The provider did not answer the check right now" };
  }
}

async function probeUncheckedModel(
  learnerId: string,
  provider: string,
  model: string,
  key: string,
  options: HandlerOptions & { db: NonNullable<HandlerOptions["db"]> },
): Promise<{ ok: boolean; message: string }> {
  const { db } = options;
  const now = options.now ?? new Date();
  const config = getConfig();
  let reservation: ReturnType<typeof reserve>;
  try {
    reservation = reserve({
      learnerId,
      kind: "detect",
      requestId: `model-check:${newId()}`,
      units: 1,
      maxCostMicros: MODEL_CHECK_MAX_COST_MICROS,
      role: MODEL_CHECK_ROLE_NAME,
    }, { db, now, config });
  } catch (error) {
    return { ok: false, message: keyCheckFailureMessage(error) };
  }
  const reservationDeps = { db, now, config, reservation };
  try {
    const route = {
      ...resolveByokTextRoute(provider as ByokProvider, model, "fast", key, undefined, learnerId,
        provider === LOCAL_PROVIDER ? localRoute(listStoredKeys(learnerId, { db }), config)
          : customRouteForProbe(learnerId, provider, model, options)),
      // The probe pins a single upstream so one answer proves the model;
      // normal requests never override the person's presets.
      ...(provider === "openrouter" ? { singleUpstream: true } : {}),
    };
    const input = {
      model,
      messages: [
        { role: "system" as const, content: "Reply with a JSON object with a single string field \"answer\"." },
        { role: "user" as const, content: "Reply with {\"answer\": \"yes\"}." },
      ],
      jsonSchema: {
        name: "model_check",
        schema: {
          type: "object",
          properties: { answer: { type: "string" } },
          required: ["answer"],
          additionalProperties: false,
        },
      },
      maxTokens: 2048,
      temperature: 0,
      ...(provider === LOCAL_PROVIDER ? { timeoutMs: LOCAL_MODEL_TIMEOUT_MS } : {}),
    };
    const providerCall: ProviderCallPolicy = {
      provider: route.provider,
      operation: "chat",
      model: route.model,
      apiKey: key,
      price: route.price,
      priceKnown: route.priceKnown,
      task: "writing",
      jsonSchema: input.jsonSchema,
      // Custom pins to the stored address: the transport checks it.
      ...(route.baseUrl ? { baseUrl: route.baseUrl } : {}),
    };
    const result = await withBudgetedCall(reservation.id, { ...reservationDeps, providerCall },
      () => openAiCompatibleChat(input, route, config));
    settle(reservation.id, 0, reservationDeps);
    // The answer must match the requested schema exactly: a single non-empty
    // string field. Anything else is a format mismatch, never an access
    // verdict, so adapter bugs cannot masquerade as key failures.
    try {
      const parsed: unknown = JSON.parse(result.content);
      if (isProbeAnswer(parsed)) return { ok: true, message: "Works" };
    } catch { /* Falls through to the format verdict below. */ }
    if (provider === LOCAL_PROVIDER) return { ok: false, message: LOCAL_PROBLEM_MESSAGES.format };
    return { ok: false, message: "Did not answer in the format gloss needs" };
  } catch (error) {
    closeFailedCall(reservation.id, error, reservationDeps);
    const local = provider === LOCAL_PROVIDER ? localProblemOf(error) : null;
    if (local) return { ok: false, message: LOCAL_PROBLEM_MESSAGES[local] };
    if (error instanceof ModelNoPrivateServiceError) return { ok: false, message: error.reason };
    // 400 from the provider means the shape was refused: a format mismatch,
    // not an access verdict. Only explicit 401/403 blame the key.
    if (error instanceof ModelOutputError ||
      (error instanceof ModelHttpError && error.status === 400)) {
      return { ok: false, message: "Did not answer in the format gloss needs" };
    }
    if (error instanceof ModelHttpError && (error.status === 401 || error.status === 403)) {
      return { ok: false, message: "This key cannot access the model" };
    }
    return { ok: false, message: "The provider did not answer the check right now" };
  }
}

function isProbeAnswer(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === "answer" &&
    typeof (value as Record<string, unknown>).answer === "string" &&
    ((value as Record<string, unknown>).answer as string).length > 0;
}

// A custom probe pins to the saved address exactly like the choice save:
// the stored address is re-validated and travels as the route's base URL.
function customRouteForProbe(
  learnerId: string,
  provider: string,
  model: string,
  options: HandlerOptions & { db: NonNullable<HandlerOptions["db"]> },
): CustomProviderRoute | undefined {
  if (provider !== CUSTOM_PROVIDER) return undefined;
  const address = listStoredKeys(learnerId, { db: options.db }).find((item) => item.provider === CUSTOM_PROVIDER)?.address;
  const baseUrl = address ? validateCustomAddress(address) : null;
  if (!baseUrl || baseUrl !== address) return undefined;
  return { baseUrl, models: [model] };
}

type KeyCheckTarget =
  | { operation: "chat"; model: string; task: "writing" | "practice"; customModels?: string[] }
  | { operation: "asr"; provider: ProviderId; model: string; task: "dictation" };

function recommendedModel(provider: string, task: "Writing" | "Practice" | "Dictation") {
  const models = MODEL_CATALOG.filter((model) => model.provider === provider && model.verified &&
    model.tasks.includes(task) && (task !== "Dictation" || !model.features.includes("live")));
  const recommended = models.find((model) => model.recommended || SCREEN_MODELS.some((screen) =>
    screen.provider === provider && screen.model === model.model && screen.task === task.toLowerCase() && screen.recommended));
  return recommended ?? models[0];
}

function keyCheckTarget(provider: string, models: string[] = [], selectedModel?: string): KeyCheckTarget | null {
  if (selectedModel) {
    const model = MODEL_CATALOG.find((item) => item.provider === provider && item.model === selectedModel &&
      item.verified && item.tasks.includes("Dictation"));
    return model ? { operation: "asr", provider: model.provider, model: model.model, task: "dictation" } : null;
  }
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
  return speech ? { operation: "asr", provider: provider as ProviderId, model: speech.model, task: "dictation" } : null;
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

function isLiveOnlyModel(provider: string, model: string): boolean {
  const entry = MODEL_CATALOG.find((item) => item.provider === provider && item.model === model &&
    item.verified && item.tasks.includes("Dictation"));
  return !!entry && entry.features.includes("live") && !entry.features.includes("after-stop");
}

const LIVE_KEY_CHECK_TIMEOUT_MS = 10_000;

function silentPcmFrame(): Uint8Array {
  // Raw 16 kHz PCM silence for the streaming adapters (no WAV header: the
  // realtime sockets take audio frames, not files). 3 200 bytes fit in one
  // reserved audio second for either adapter.
  return new Uint8Array(Buffer.alloc(3200));
}

// A Live-only selected model has no batch endpoint, so its key check opens
// the same realtime streaming adapter the dictation stream uses, through the
// same reservation and dispatch-claim budget path, and probes it with one
// silent audio frame. The socket factory is the only seam tests replace.
async function checkLiveSelectedModelWithStream(
  learner: Learner,
  provider: "soniox" | "vercel" | "elevenlabs",
  model: string,
  key: string,
  options: HandlerOptions,
): Promise<AiKeyResult> {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();
  const config = getConfig();
  const streamId = `key-check-${newId()}`;
  let reservation: ReturnType<typeof reserve>;
  try {
    reservation = reserve({
      learnerId: learner.id,
      kind: "asrSeconds",
      requestId: `speech-stream:${streamId}:block:0`,
      units: 1,
      maxCostMicros: 0,
      role: SPEECH_STREAM_ROLE,
    }, { db, now, config });
  } catch (error) {
    return { ok: false, message: keyCheckFailureMessage(error) };
  }
  const reservationDeps = { db, now, config, reservation };
  let connection: SpeechStreamProviderConnection | null = null;
  const openedAt = performance.now();
  let audioSeconds = 0;
  const count = (error?: unknown) => {
    try {
      recordSpeechStreamUsage({
        learnerId: learner.id, provider, model, role: KEY_CHECK_SPEECH_ROLE_NAME, audioSeconds,
        connectedSeconds: (performance.now() - openedAt) / 1000,
        answered: error === undefined,
        unbilled: error instanceof ModelHttpError && [401, 403].includes(error.status),
      }, { db, now });
    } catch { /* Counting never changes the verdict about the key. */ }
  };
  try {
    const claim = claimSpeechStreamDispatch(reservation, streamId, {
      db, config, now, provider, model,
    });
    const events: SpeechStreamProviderEvent[] = [];
    const socketOptions = options.realtimeSocketFactory
      ? { createSocket: options.realtimeSocketFactory }
      : {};
    const openInput = {
      provider,
      model,
      fundingSource: "byok" as const,
      sessionId: streamId,
      learnerId: learner.id,
      credential: key,
      audioEncoding: "PCM_16KHZ" as const,
      initialClaim: claim,
      onEvent: (event: SpeechStreamProviderEvent) => { events.push(event); },
    };
    connection = provider === "soniox"
      ? await openSonioxRealtimeSession(openInput, socketOptions)
      : provider === "elevenlabs"
        ? await openElevenLabsRealtimeSession(openInput, socketOptions)
        : await openVercelRealtimeSession(openInput, socketOptions);
    await connection.sendAudio(silentPcmFrame());
    audioSeconds = 0.1;
    await connection.endStream();
    await waitForLiveKeyOutcome(events);
    // Only an explicit key rejection blames the key. Any other stream failure
    // (transport error, provider hiccup) is reported as the provider being
    // unreachable, and its cost stays unknown.
    const keyRejected = events.some((event) => event.type === "failure" &&
      event.reason === "provider_key_rejected");
    if (keyRejected) throw new ModelHttpError(401, 0);
    if (events.some((event) => event.type === "failure")) throw new ModelHttpError(503, 0);
    settle(reservation.id, 0, reservationDeps);
    count();
    return { ok: true };
  } catch (error) {
    count(error);
    closeFailedCall(reservation.id, error, reservationDeps);
    return { ok: false, message: keyCheckFailureMessage(error) };
  } finally {
    connection?.close();
  }
}

async function waitForLiveKeyOutcome(
  events: SpeechStreamProviderEvent[],
): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    const failure = events.some((event) => event.type === "failure");
    // A partial proves only that the stream started. Require its final result
    // or a clean close so a later stream failure cannot be reported as success.
    const done = failure || events.some((event) => event.type === "transcript" && event.final) ||
      events.some((event) => event.type === "closed" && event.code === 1000);
    if (done) return;
    if (Date.now() - startedAt >= LIVE_KEY_CHECK_TIMEOUT_MS) {
      throw new ModelTimeoutError("timeout", Date.now() - startedAt);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function checkProviderWithGloss(
  learner: Learner,
  provider: string,
  key: string,
  options: HandlerOptions,
  custom?: { address: string; models: string[] },
  selectedModel?: string,
): Promise<AiKeyResult> {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();
  const config = getConfig();
  if (fundingSource(learner.id, db) !== "byok") {
    return { ok: false, message: KEY_BYOK_REQUIRED_MESSAGE };
  }
  if (provider === "openrouter") {
    // Mock mode never reaches the network; an injected fetcher still runs the real check.
    if (getConfig().modelMock && !options.fetcher) return { ok: true };
    const result = await testProviderKeyDetailed(provider, key, { fetcher: options.fetcher });
    return result.ok ? { ok: true } : { ok: false, message: result.message ?? KEY_FAILED_MESSAGE };
  }
  const target = keyCheckTarget(provider, custom?.models, selectedModel);
  if (!target) return { ok: false, message: KEY_NO_MODEL_MESSAGE };

  // A Live-only selected model is checked through its realtime streaming
  // adapter, not a recorded-audio batch endpoint.
  if (selectedModel && target.operation === "asr" && isLiveOnlyModel(target.provider, target.model) &&
    (target.provider === "soniox" || target.provider === "vercel" || target.provider === "elevenlabs")) {
    return checkLiveSelectedModelWithStream(learner, target.provider, target.model, key, options);
  }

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
      await withBudgetedCall(reservation.id, { ...reservationDeps, providerCall },
        () => openAiCompatibleChat(input, route, config));
    } else {
      const audio: MetaTranscribeInput = { model: target.model, audio: silentWav() };
      const providerCall: ProviderCallPolicy = {
        provider: target.provider,
        operation: "asr",
        model: target.model,
        apiKey: key,
        price: { kind: "asr", usdPerMinute: 0 },
        priceKnown: false,
        task: target.task,
      };
      if (selectedModel) {
        const baseUrl = provider === "meta" ? getProviderDescriptor(provider)?.baseUrl : undefined;
        await transcribeWithRoute(audio, { provider: target.provider, model: target.model, apiKey: key },
          config, { ...reservationDeps, reservation }, { dispatchKind: "primary", ...(baseUrl ? { baseUrl } : {}) });
      } else {
        await withBudgetedCall(reservation.id, { ...reservationDeps, providerCall }, () => {
          if (provider === "soniox") return sonioxTranscribe(audio, { apiKey: key, config });
          if (provider === "elevenlabs") return elevenLabsTranscribe(audio, { apiKey: key, config });
          if (provider === "vercel") return vercelTranscribe(audio, { apiKey: key, config });
          throw new Error("No speech adapter is available for this provider");
        });
      }
    }
    settle(reservation.id, 0, reservationDeps);
    return { ok: true };
  } catch (error) {
    closeFailedCall(reservation.id, error, reservationDeps);
    // A provider that turns down the one-token request itself says nothing about
    // the key, so its free model list decides.
    if (text && !custom && error instanceof ModelHttpError && error.status === 400 &&
      (!config.modelMock || options.fetcher)) {
      const listed = await testProviderKeyDetailed(provider, key, { fetcher: options.fetcher });
      return listed.ok ? { ok: true } : { ok: false, message: listed.message ?? KEY_FAILED_MESSAGE };
    }
    return { ok: false, message: keyCheckFailureMessage(error) };
  }
}

// Adding a key runs the same budgeted model adapter used by gloss before storing it.
export async function handleAddKey(
  request: Request, learner: Learner, provider: string, options: HandlerOptions = {},
): Promise<Response> {
  if (!isKnownProvider(provider)) return jsonError("not_found");
  let body: z.infer<typeof KeyRequest>;
  try { body = KeyRequest.parse(await readBoundedJson(request)); } catch (error) { return requestBodyErrorResponse(error); }
  if (provider === LOCAL_PROVIDER) return addLocalModel(body, learner, options);
  if (body.options && !areProviderOptions(provider, body.options)) return jsonError("invalid_request");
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
  // Before the key: no request may leave with the new key and the old switches.
  if (body.options) saveProviderOptions(learner.id, provider, body.options, options.db);
  // A new key may reach different models: drop stale probe verdicts. This
  // runs before the embedded return on purpose: embedded rotation drops them
  // too even though nothing is persisted.
  clearCheckResults(learner.id, provider);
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

// The switches in a provider's window, changed while its key stays as it is.
export async function handleSaveProviderOptions(
  request: Request, learner: Learner, provider: string, options: HandlerOptions = {},
): Promise<Response> {
  if (!isScreenProvider(provider)) return jsonError("not_found");
  let body: z.infer<typeof OptionsRequest>;
  try { body = OptionsRequest.parse(await readBoundedJson(request)); } catch (error) { return requestBodyErrorResponse(error); }
  if (!areProviderOptions(provider, body.options)) return jsonError("invalid_request");
  if (!listStoredKeys(learner.id, options).some((key) => key.provider === provider)) return jsonError("not_found");
  saveProviderOptions(learner.id, provider, body.options, options.db);
  clearCheckResults(learner.id, provider);
  return jsonOk(buildSettingsView(learner.id, options));
}

// A local server is asked for its model list only: loading a model can take a
// minute, and the chosen one is tried right after it is picked.
async function addLocalModel(
  body: z.infer<typeof KeyRequest>, learner: Learner, options: HandlerOptions,
): Promise<Response> {
  const refuse = (message: string) => jsonOk<AiKeyResult>({ ok: false, message });
  if (!validateLocalAddress(body.address ?? "")) return refuse(LOCAL_TEST_MESSAGES.invalid);
  const address = allowedLocalAddress(body.address, getConfig());
  if (!address) return refuse(LOCAL_TEST_MESSAGES.notAllowed);
  const key = body.key.trim() || LOCAL_NO_KEY;
  if (!isLocalKey(key)) return refuse(LOCAL_TEST_MESSAGES.key);
  const model = body.model || undefined;
  if (model && !MODEL_ID_PATTERN.test(model)) return refuse(LOCAL_TEST_MESSAGES.model);
  const result = await testLocalServer(address, key, model, options);
  if (!result.ok) return refuse(result.message ?? LOCAL_TEST_MESSAGES.offline);
  clearCheckResults(learner.id, LOCAL_PROVIDER);
  if (options.embeddedLocalMode ?? isEmbeddedLocalModeActive(getConfig())) {
    const storedKey = {
      provider: LOCAL_PROVIDER, label: null, address, models: result.models ?? [],
      addedAt: (options.now ?? new Date()).toISOString(),
    };
    settleChoices(learner.id, options, storedKey);
    return jsonOk<AiKeyResult>({ ok: true, storedKey });
  }
  const db = options.db ?? getDb();
  saveProviderKey(learner.id, LOCAL_PROVIDER, key, { address, models: result.models }, options);
  // From here on the learner uses their own models, never the operator's keys.
  db.prepare("UPDATE learners SET funding_source = 'byok' WHERE id = ? AND funding_source = 'hosted'").run(learner.id);
  settleChoices(learner.id, options);
  return jsonOk<AiKeyResult>({ ok: true });
}

export async function handleTestKey(
  learner: Learner, provider: string, options: HandlerOptions = {}, selectedModel?: string,
): Promise<Response> {
  if (!isKnownProvider(provider)) return jsonError("not_found");
  if (selectedModel && !keyCheckTarget(provider, [], selectedModel)) {
    return jsonOk<AiKeyResult>({ ok: false, message: "Choose a Dictation model from this provider." });
  }
  const key = readProviderKey(learner.id, provider, options);
  if (!key) return jsonError("not_found");
  const stored = listStoredKeys(learner.id, options).find((item) => item.provider === provider);
  if (provider === LOCAL_PROVIDER) {
    const local = localRoute(stored ? [stored] : [], getConfig());
    if (!local) return jsonOk<AiKeyResult>({ ok: false, message: LOCAL_TEST_MESSAGES.notAllowed });
    const result = await testLocalServer(local.baseUrl, key, undefined, options);
    return jsonOk<AiKeyResult>(result.ok ? { ok: true } : { ok: false, message: result.message ?? LOCAL_TEST_MESSAGES.offline });
  }
  // The key alone says nothing about a private service for this voice model.
  if (selectedModel && wantsZeroRetention(learner.id, provider, options.db)) {
    const verdict = await probeUncheckedSpeech(learner.id, provider, selectedModel, key, { ...options, db: options.db ?? getDb() });
    rememberCheckResult(learner.id, keyFingerprint(key), provider, selectedModel, verdict);
    return jsonOk(verdict);
  }
  const address = stored?.address;
  const result = await checkProviderWithGloss(learner, provider, key, options,
    address ? { address, models: stored?.models ?? [] } : undefined, selectedModel);
  return jsonOk(result);
}

export function handleRemoveKey(learner: Learner, provider: string, options: HandlerOptions = {}): Response {
  if (!isKnownProvider(provider)) return jsonError("not_found");
  removeProviderKey(learner.id, provider, options);
  clearProviderOptions(learner.id, provider, options.db);
  clearCheckResults(learner.id, provider);
  settleChoices(learner.id, options);
  return jsonOk(buildSettingsView(learner.id, options));
}
