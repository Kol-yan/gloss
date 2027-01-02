// Request handling for the settings screen, free of Next's request context so
// that tests can call it with a learner and a temporary database.
import { z } from "zod";
import { isScreenProvider } from "./screen-providers";
import { LOCAL_NO_KEY, LOCAL_PROVIDER, type AiKeyResult, type AiTask } from "@/shared/ai-settings";
import { isConnectionKey } from "@/shared/provider-key";
import { embeddedProviderKeyChannelAuthorized } from "../auth/embedded-provider-key-channel";
import type { Learner } from "../auth/sessions";
import { closeFailedCall, reserve, settle } from "../budget";
import { claimSpeechStreamDispatch, recordSpeechStreamUsage, SPEECH_STREAM_ROLE } from "../budget/speech-stream";
import {
  clearProviderPause,
  KEY_CHECK_SPEECH_MAX_COST_MICROS, KEY_CHECK_TEXT_MAX_COST_MICROS, MODEL_CHECK_MAX_COST_MICROS, withBudgetedCall,
  type ProviderCallPolicy,
} from "../budget/provider-request";
import { readBoundedJson } from "../bounded-body";
import { getConfig, isEmbeddedLocalModeActive } from "../config";
import { newId } from "../ids";
import { jsonError, jsonOk, requestBodyErrorResponse } from "../http";
import { getDb } from "../db";
import { readDictationEditing } from "../dictation/settings";
import { logModelFailure, transcribeWithRoute } from "./dispatch";
import { fundingSource, resolveByokTextRoute, type ByokProvider, type CustomProviderRoute } from "./access";
import { getModelDescriptor, getProviderDescriptor, MODEL_CATALOG, ZERO_RETENTION } from "./catalog";
import { keyFingerprint, MODEL_ID_PATTERN } from "./provider-model-list";
import { ALL_MODEL_TASKS, choiceForTask, readModelPreferences } from "./settings";
import { allowedLocalAddress, isLocalKey, LOCAL_TEST_MESSAGES, localModelsAllowed, localRoute, testLocalServer } from "./local-model";
import { validateLocalAddress } from "./local-address";
import { openSonioxRealtimeSession } from "./soniox-realtime-asr";
import { openVercelRealtimeSession } from "./vercel-realtime-asr";
import {
  SPEECH_FAILURE_STATUS,
  type SpeechStreamProviderConnection,
  type SpeechStreamProviderEvent,
  type SpeechStreamProviderSocketFactory,
} from "./speech-stream-provider";
import {
  KEY_BYOK_REQUIRED_MESSAGE, KEY_FAILED_MESSAGE, KEY_NO_MODEL_MESSAGE,
  keyCheckFailureMessage, testProviderKeyDetailed, validateCustomAddress, type HostResolver,
} from "./key-test";
import { listStoredKeys, readProviderKey, removeProviderKey, saveProviderKey, type KeyStoreOptions } from "./key-store";
import { openAiCompatibleChat } from "./openai-compatible";
import { KEY_CHECK_SPEECH_ROLE_NAME, KEY_CHECK_TEXT_ROLE_NAME, MODEL_CHECK_ROLE, MODEL_CHECK_ROLE_NAME, MODEL_CHECK_SPEECH_ROLE_NAME } from "./roles";
import {
  buildProviderSettingsModels, buildSettingsView, buildSettingsViewWithDiscovery, buildUsageView, CUSTOM_PROVIDER,
  InvalidChoiceError, saveTaskChoice, settleChoices,
} from "./screen";
import { clearCheckResults, rememberCheckResult } from "./check-results";
import { areProviderOptions, clearProviderOptions, saveProviderOptions } from "./provider-options";
import { SCREEN_MODELS } from "./screen-providers";
import { openElevenLabsRealtimeSession } from "./elevenlabs-realtime-asr";
import {
  ModelHttpError, ModelNoPrivateServiceError, ModelOutputError, ModelQuotaError, ModelTimeoutError,
} from "./errors";
import { LOCAL_PROBLEM_MESSAGES } from "@/shared/local-model-copy";
import { LOCAL_MODEL_TIMEOUT_MS, localProblemOf } from "./local-model";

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
  editing: z.boolean().optional(),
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
  const db = options.db ?? getDb();
  const previousWriting = body.task === "writing" && embeddedProviderKeyChannelAuthorized(request)
    ? choiceForTask(readModelPreferences(learner.id, db), "writing") : undefined;
  try {
    saveTaskChoice(learner.id, body.task, body.primary, body.backup, options);
  } catch (error) {
    if (error instanceof InvalidChoiceError) return jsonError("invalid_request", 400, "Pick a model from a provider whose key is added.");
    throw error;
  }
  // A new writing model on a saved key starts unpaused; only the pair that
  // actually changed is cleared, and no other pause moves.
  if (previousWriting) {
    const samePair = (saved: { provider: string; model: string } | undefined, next: { provider: string; model: string } | null) =>
      saved?.provider === next?.provider && saved?.model === next?.model;
    const changed = [
      samePair(previousWriting.primary, body.primary) ? undefined : body.primary,
      samePair(previousWriting.fallback, body.backup) ? undefined : body.backup ?? undefined,
    ];
    for (const choice of changed) {
      if (!choice) continue;
      const key = readProviderKey(learner.id, choice.provider, { ...options, db });
      if (key) clearProviderPause(choice.provider, key, choice.model);
    }
  }
  // Keep the save response small; provider catalogs continue loading separately.
  return jsonOk(buildSettingsView(learner.id, options));
}

// One compatibility probe for a saved primary, fallback, or dictation editing
// model. The new fallback gets checked the same way as the primary. It sends a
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
  const choices = body.editing
    ? body.task === "writing" ? [readDictationEditing(learner.id, db).model ?? saved.primary] : []
    : [saved.primary, saved.fallback];
  const matches = choices.some((choice) =>
    choice?.provider === body.provider && choice.model === body.model);
  if (!matches || !isKnownProvider(body.provider)) {
    return jsonError("invalid_request", 400, "Probe the task's saved model.");
  }
  const key = readProviderKey(learner.id, body.provider, options);
  if (!key) return jsonError("not_found");
  // A model gloss knows is asked too: only an answer shows that this key, this
  // balance and this address let the person work with it.
  const answer = body.task === "dictation"
    ? isLiveOnlyModel(body.provider, body.model)
      ? await checkLiveSelectedModelWithStream(learner, body.provider as LiveKeyProvider, body.model, key, { ...options, db })
      : await checkSpeechModel({ learnerId: learner.id, provider: body.provider, model: body.model, key,
        role: MODEL_CHECK_SPEECH_ROLE_NAME, db, now: options.now })
    : await checkTextModel({ learnerId: learner.id, provider: body.provider, model: body.model, key,
      role: MODEL_CHECK_ROLE_NAME, db, now: options.now,
      own: body.provider === LOCAL_PROVIDER ? localRoute(listStoredKeys(learner.id, { db }), getConfig())
        : customRouteForProbe(learner.id, body.provider, body.model, { ...options, db }) });
  const result = answer.ok ? { ok: true, message: "Works" } : { ok: false, message: answer.message };
  rememberCheckResult(learner.id, keyFingerprint(key), body.provider, body.model, result);
  return jsonOk(result);
}

type CheckAnswer = { ok: true } | { ok: false; message: string; error: unknown };

interface ModelCheckInput {
  learnerId: string;
  provider: string;
  model: string;
  key: string;
  role: string;
  db: NonNullable<HandlerOptions["db"]>;
  now?: Date;
}

// The log says which code the provider gave; the person reads the short reason.
function failedCheck(provider: string, error: unknown): CheckAnswer {
  logModelFailure("key_check", "primary", provider, error);
  return { ok: false, message: keyCheckFailureMessage(error), error };
}

async function checkSpeechModel(input: ModelCheckInput): Promise<CheckAnswer> {
  const { provider, model, key } = input;
  const config = getConfig();
  const deps = { db: input.db, now: input.now ?? new Date(), config };
  let reservation: ReturnType<typeof reserve>;
  try {
    reservation = reserve({ learnerId: input.learnerId, kind: "asrSeconds", requestId: `model-check:${newId()}`,
      units: 1, maxCostMicros: input.role === KEY_CHECK_SPEECH_ROLE_NAME ? KEY_CHECK_SPEECH_MAX_COST_MICROS
        : MODEL_CHECK_MAX_COST_MICROS, role: input.role }, deps);
  } catch (error) { return failedCheck(provider, error); }
  try {
    const baseUrl = provider === "meta" ? getProviderDescriptor(provider)?.baseUrl : undefined;
    await transcribeWithRoute({ model, audio: silentWav(), purpose: "dictation" }, { provider, model, apiKey: key }, config,
      { ...deps, reservation }, baseUrl ? { baseUrl } : {});
    settle(reservation.id, 0, deps);
    return { ok: true };
  } catch (error) {
    closeFailedCall(reservation.id, error, deps);
    return failedCheck(provider, error);
  }
}

// One short answer through the same adapter, output limit, schema and reasoning
// setting as a check of the person's text, so a pass means real work passes.
const CHECK_SCHEMA = {
  name: "model_check",
  schema: {
    type: "object",
    properties: { answer: { type: "string", minLength: 1, maxLength: 20 } },
    required: ["answer"],
    additionalProperties: false,
  },
};

async function checkTextModel(input: ModelCheckInput & {
  // The address of a custom or local model.
  own?: CustomProviderRoute;
  // Models of an address that is not saved yet.
  keyCheckModels?: string[];
  // The privacy switch of a key that is not saved yet.
  zeroRetention?: boolean;
}): Promise<CheckAnswer> {
  const { provider, model, key } = input;
  const config = getConfig();
  const deps = { db: input.db, now: input.now ?? new Date(), config };
  let reservation: ReturnType<typeof reserve>;
  try {
    reservation = reserve({ learnerId: input.learnerId, kind: "detect", requestId: `model-check:${newId()}`,
      units: 1, maxCostMicros: input.role === KEY_CHECK_TEXT_ROLE_NAME ? KEY_CHECK_TEXT_MAX_COST_MICROS
        : MODEL_CHECK_MAX_COST_MICROS, role: input.role }, deps);
  } catch (error) { return failedCheck(provider, error); }
  const reservationDeps = { ...deps, reservation };
  try {
    const route = {
      ...resolveByokTextRoute(provider as ByokProvider, model, MODEL_CHECK_ROLE.tier, key, undefined, input.learnerId, input.own),
      // The model check pins a single upstream so one answer proves the model;
      // normal requests never override the person's presets.
      ...(provider === "openrouter" && input.role === MODEL_CHECK_ROLE_NAME ? { singleUpstream: true } : {}),
    };
    const chat = {
      model,
      messages: [
        { role: "system" as const, content: "Reply with a JSON object with a single string field \"answer\"." },
        { role: "user" as const, content: "Reply with {\"answer\": \"yes\"}." },
      ],
      jsonSchema: CHECK_SCHEMA,
      maxTokens: MODEL_CHECK_ROLE.maxTokens,
      temperature: MODEL_CHECK_ROLE.temperature,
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
      jsonSchema: chat.jsonSchema,
      // An own address is pinned: the transport checks it.
      ...(route.baseUrl ? { baseUrl: route.baseUrl } : {}),
      ...(input.keyCheckModels ? { keyCheckModels: input.keyCheckModels } : {}),
    };
    const result = await withBudgetedCall(reservation.id, {
      ...reservationDeps, providerCall,
      ...(input.zeroRetention === undefined ? {} : { zeroRetention: input.zeroRetention }),
    }, () => openAiCompatibleChat(chat, route, config));
    settle(reservation.id, 0, reservationDeps);
    // The answer must match the requested schema: anything else is a format
    // mismatch, never an access verdict.
    let parsed: unknown;
    try { parsed = JSON.parse(result.content); } catch { parsed = null; }
    if (isProbeAnswer(parsed)) return { ok: true };
    const mismatch = new ModelOutputError("check_answer", result.usage, result.latencyMs, undefined, provider);
    return provider === LOCAL_PROVIDER ? { ok: false, message: LOCAL_PROBLEM_MESSAGES.format, error: mismatch }
      : failedCheck(provider, mismatch);
  } catch (error) {
    closeFailedCall(reservation.id, error, reservationDeps);
    const local = provider === LOCAL_PROVIDER ? localProblemOf(error) : null;
    const failure = failedCheck(provider, error);
    return local ? { ok: false, message: LOCAL_PROBLEM_MESSAGES[local], error } : failure;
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

// The model a key is tested with: the one the person works with, then the ones
// gloss offers first. A key may be closed to one model and open to the next.
const MAX_KEY_CHECK_MODELS = 3;

function chosenTextModels(learnerId: string, provider: string, db: NonNullable<HandlerOptions["db"]>): string[] {
  const preferences = readModelPreferences(learnerId, db);
  return (["writing", "answers", "practice"] as const)
    .map((task) => choiceForTask(preferences, task))
    .flatMap((choice) => [choice.primary, choice.fallback])
    .flatMap((choice) => choice?.provider === provider ? [choice.model] : []);
}

function offeredModels(provider: string, task: "Writing" | "Practice" | "Dictation"): string[] {
  const models = MODEL_CATALOG.filter((model) => model.provider === provider && model.verified &&
    model.tasks.includes(task) && !model.retiredFor?.includes(task) &&
    (task !== "Dictation" || model.features.includes("after-stop")));
  const recommended = (model: string) => SCREEN_MODELS.some((screen) => screen.provider === provider &&
    screen.model === model && screen.task === task.toLowerCase() && screen.recommended);
  return models.map((model) => model.model).sort((a, b) => Number(recommended(b)) - Number(recommended(a)));
}

function isSpeechModel(provider: string, model: string): boolean {
  const entry = getModelDescriptor(provider, model);
  return Boolean(entry?.verified && entry.tasks.includes("Dictation"));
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

type LiveKeyProvider = "soniox" | "vercel" | "elevenlabs";

const LIVE_KEY_CHECK_TIMEOUT_MS = 10_000;

function silentPcmFrame(): Uint8Array {
  // Raw 16 kHz PCM silence for the streaming adapters (no WAV header: the
  // realtime sockets take audio frames, not files). Half a second is
  // long enough to transcribe and fits in the one reserved audio second.
  return new Uint8Array(Buffer.alloc(16_000));
}

// A Live-only selected model has no batch endpoint, so its key check opens
// the same realtime streaming adapter the dictation stream uses, through the
// same reservation and dispatch-claim budget path, and probes it with one
// silent audio frame. The socket factory is the only seam tests replace.
async function checkLiveSelectedModelWithStream(
  learner: Learner,
  provider: LiveKeyProvider,
  model: string,
  key: string,
  options: HandlerOptions,
): Promise<CheckAnswer> {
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
    return failedCheck(provider, error);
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
        unbilled: error instanceof ModelHttpError && error.status < 500,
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
    audioSeconds = 0.5;
    await connection.endStream();
    await waitForLiveKeyOutcome(events);
    // The provider's own word decides the reason. A failure without one is the
    // provider being unreachable, and its cost stays unknown.
    const failures = events.flatMap((event) => event.type === "failure" ? [event] : []);
    if (failures.length) {
      const reason = failures.find((event) => event.reason)?.reason;
      throw new ModelHttpError(reason ? SPEECH_FAILURE_STATUS[reason] : 503, 0, provider);
    }
    settle(reservation.id, 0, reservationDeps);
    count();
    return { ok: true };
  } catch (error) {
    count(error);
    closeFailedCall(reservation.id, error, reservationDeps);
    return failedCheck(provider, error);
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
  check: {
    custom?: { address: string; models: string[] };
    selectedModel?: string;
    // The key is new: any model it opens is enough to save it.
    adding?: boolean;
    zeroRetention?: boolean;
  } = {},
): Promise<AiKeyResult> {
  const db = options.db ?? getDb();
  if (fundingSource(learner.id, db) !== "byok") {
    return { ok: false, message: KEY_BYOK_REQUIRED_MESSAGE };
  }
  const shared = { learnerId: learner.id, provider, key, db, now: options.now };
  const verdict = (answer: CheckAnswer): AiKeyResult => answer.ok ? { ok: true } : { ok: false, message: answer.message };
  const { custom, selectedModel } = check;
  // OpenRouter tells for free whether the key is alive and has a limit left.
  // Mock mode never reaches the network; an injected fetcher still asks.
  if (provider === "openrouter" && !selectedModel && (!getConfig().modelMock || options.fetcher)) {
    const result = await testProviderKeyDetailed(provider, key, { fetcher: options.fetcher });
    if (!result.ok) return { ok: false, message: result.message ?? KEY_FAILED_MESSAGE };
  }
  if (selectedModel) {
    // A Live-only model has no batch endpoint: its realtime adapter is checked.
    return verdict(isLiveOnlyModel(provider, selectedModel)
      ? await checkLiveSelectedModelWithStream(learner, provider as LiveKeyProvider, selectedModel, key, options)
      : await checkSpeechModel({ ...shared, model: selectedModel, role: KEY_CHECK_SPEECH_ROLE_NAME }));
  }
  const chosen = chosenTextModels(learner.id, provider, db);
  const servesText = custom || getProviderDescriptor(provider)?.chat;
  const offered = custom ? custom.models : [...offeredModels(provider, "Writing"), ...offeredModels(provider, "Practice")];
  const texts = !servesText ? [] : [...new Set(!check.adding && chosen.length ? chosen.slice(0, 1) : [...chosen, ...offered])]
    .slice(0, MAX_KEY_CHECK_MODELS);
  if (!texts.length) {
    const speech = custom ? undefined : offeredModels(provider, "Dictation")[0];
    if (!speech) return { ok: false, message: KEY_NO_MODEL_MESSAGE };
    return verdict(await checkSpeechModel({ ...shared, model: speech, role: KEY_CHECK_SPEECH_ROLE_NAME }));
  }
  let first: CheckAnswer | undefined;
  for (const model of texts) {
    const answer = await checkTextModel({
      ...shared, model, role: KEY_CHECK_TEXT_ROLE_NAME,
      ...(custom ? { own: { baseUrl: custom.address, models: custom.models }, keyCheckModels: texts } : {}),
      ...(check.zeroRetention === undefined ? {} : { zeroRetention: check.zeroRetention }),
    });
    if (answer.ok) return { ok: true };
    // The key works; the model's own row says that no private service runs it.
    if (check.adding && answer.error instanceof ModelNoPrivateServiceError) return { ok: true };
    first ??= answer;
    if (!isAboutTheModel(answer.error)) return verdict(answer);
  }
  return verdict(first!);
}

// The key was accepted, but not for this model or not in this format.
function isAboutTheModel(error: unknown): boolean {
  return error instanceof ModelOutputError ||
    error instanceof ModelHttpError && !(error instanceof ModelQuotaError) && [400, 403, 404, 422].includes(error.status);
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
  const result = await checkProviderWithGloss(learner, provider, key, options, {
    adding: true,
    ...(address && models ? { custom: { address, models } } : {}),
    // Even the check of a new key keeps to the switch in its window.
    ...(body.options && ZERO_RETENTION in body.options ? { zeroRetention: body.options[ZERO_RETENTION] } : {}),
  });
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
  if (selectedModel && !isSpeechModel(provider, selectedModel)) {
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
  const address = stored?.address;
  const result = await checkProviderWithGloss(learner, provider, key, options, {
    selectedModel, ...(address ? { custom: { address, models: stored?.models ?? [] } } : {}),
  });
  if (selectedModel) {
    rememberCheckResult(learner.id, keyFingerprint(key), provider, selectedModel,
      result.ok ? { ok: true, message: "Works" } : { ok: false, message: result.message ?? KEY_FAILED_MESSAGE });
  }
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
