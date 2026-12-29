// Discovery of every model a connected provider lists, so the settings
// picker can offer more than gloss's own catalog. Each provider's list is
// parsed with that provider's own documented fields (checked 2026-12-07):
// generic substring matching cannot tell transcription from text-to-speech
// or image models. Results are cached in memory per learner, provider and
// key fingerprint (never the raw key), refreshed at most once a day.
// Discovery never decides money: it only lists names. No provider error
// text ever leaves this module: every transport failure answers with the
// stale cache or an empty list.
//
// Official list shapes (2026-12-07):
// - OpenRouter https://openrouter.ai/api/v1/models: { data: [{ id, name,
//   architecture: { modality, input_modalities, output_modalities },
//   pricing, endpoints: string[] }] }. output_modalities ["transcription"]
//   marks speech-to-text; Never infers STT from audio input + text output.
// - Groq / Meta / OpenAI / Cerebras: OpenAI-style { data: [{ id }] }, no
//   capabilities. Non-chat families are excluded by id, never guessed in, and
//   speech models are known by the names on the provider's own page
//   (SPEECH_NAMES below).
// - DeepSeek https://api-docs.deepseek.com/api/list-models: data entries
//   carry input_modalities/output_modalities when present.
// - Gemini native https://ai.google.dev/gemini-api/docs/models: { models:
//   [{ name, displayName, supportedGenerationMethods }], nextPageToken };
//   speech and picture models share generateContent, so names tell them apart;
//   the OpenAI-compat address returns { data: [{ id }] } instead and is
//   handled as a fallback shape.
// - Mistral https://docs.mistral.ai/api/endpoint/models: { data | [...] :
//   [{ id, capabilities: { completion_chat, audio_transcription,
//   audio_transcription_realtime }, audio_transcription_capabilities:
//   { modes: offline|realtime } }] } at the key-test address
//   https://api.mistral.ai/v1/models (read 2026-12-28).
// - Soniox https://docs.soniox.com/api-reference/stt/get_models:
//   { models: [{ id, name, transcription_mode: offline|realtime,
//   languages }] }. Only offline (async) entries are offered: gloss's
//   adapter transcribes recorded audio by id.
// - Vercel AI Gateway: entries carry type language|transcription|realtime
//   plus a modalities object. Audio alone is never speech-to-text: only the
//   explicit type counts. Models that only stream carry the same type as the
//   ones that take a recording, and refuse a recording with 400, so they are
//   left out by name (https://vercel.com/docs/ai-gateway/modalities/speech-to-text,
//   read 2026-12-28); a catalog-known live id stays.
// - ElevenLabs /v1/models: a bare array with can_do_text_to_speech style
//   flags and NO documented speech-to-text flag, so speech stays on the
//   catalog list (documented limitation).
// - Local (Ollama, LM Studio): the same list from the saved address, without
//   the embedding models both programs mix in.
// - Custom: the saved public address's own { data: [{ id }] } list.
import { createHash } from "node:crypto";
import { getModelDescriptor, getProviderDescriptor, type ModelTask } from "./catalog";
import { getConfig } from "../config";
import { createPinnedCustomFetcher, validateCustomAddress } from "./key-test";
import { allowedLocalAddress, createLocalFetcher, isLocalTextModel, LOCAL_PROVIDER, localAuthorization } from "./local-model";

export type ProviderModelFetcher = (url: string, init: RequestInit) => Promise<Response>;
export type HostResolver = (host: string) => Promise<string[]>;

export interface DiscoveredModel {
  id: string;
  name: string;
  // True only when the provider's own metadata explicitly marks speech input.
  speechExplicit: boolean;
  // True only when the provider's own metadata explicitly marks text output.
  textExplicit: boolean;
}

export interface ProviderModelDiscovery {
  models: DiscoveredModel[];
  status: "loaded" | "failed";
}

export interface DiscoveryOptions {
  fetcher?: ProviderModelFetcher;
  learnerId?: string;
  resolver?: HostResolver;
  // The saved custom address, already validated at save time and re-checked.
  customBaseUrl?: string;
  // Epoch milliseconds, for tests. Production passes nothing (clock time).
  nowMs?: number;
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
// A person downloads a local model and looks for it at once.
const LOCAL_CACHE_TTL_MS = 15_000;
const MAX_ENTRIES = 64;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 10000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_PAGES = 3;
const MAX_NAME_CHARS = 120;

// Ids travel through the same save contract as typed choices.
export const MODEL_ID_PATTERN = /^[A-Za-z0-9@._:/-]{1,160}$/;

// Non-chat families in providers' OpenAI-style lists without capabilities:
// excluded by id, never offered as text.
const NONCHAT_FAMILY = /^(?:whisper(?:-|$)|orpheus(?:-|$)|(?:text-)?embedding(?:s)?(?:-|$)|text-embedding-|tts(?:-|$)|dall-e(?:-|$)|(?:omni-)?moderation(?:-|$)|sora(?:-|$)|gpt-image(?:-|$)|muse-voice-|stt-|scribe(?:_|-)|gpt-realtime(?:-|$))/i;
// The same by a word inside the name: gpt-4o-transcribe, gpt-audio-1.5,
// gemini-3.8-flash-tts, gemini-4-live.
const NONCHAT_WORD = /(?:^|-)(?:transcribe|transcription|whisper|tts|audio|live|realtime|translate|embedding|image|video)(?:-|$)/i;
// Classifiers that answer with a label, not with text: prompt-guard-2-86m,
// gpt-oss-safeguard-20b. Every provider lists them as ordinary text models.
const CLASSIFIER_WORD = /(?:^|[/-])(?:guard|safeguard|moderation|decisions?|rerank|reranker|embed)(?:-|$)/i;
// Google's families with other jobs, all listed with generateContent.
const GEMINI_NONCHAT = /nano-banana|robotics|computer-use|omni|lyria|veo|imagen|genie|deep-research|antigravity|gemini-decision/i;

// Models that take a finished recording, where the list itself does not say so.
// https://console.groq.com/docs/speech-to-text
// https://dev.meta.ai/docs/speech-to-text
// https://developers.openai.com/api/docs/guides/speech-to-text: whisper-1 and
//   the gpt-4o ones shut down on February 26, 2027, so they are not offered.
// https://aistudio.google.com/docs/transcribe
const SPEECH_NAMES: Readonly<Record<string, RegExp>> = {
  groq: /^whisper-/i,
  meta: /^muse-voice-transcribe-/i,
  openai: /^gpt-transcribe(?:-|$)/i,
  "gemini-compatible": /^gemini-(?:[\d.]+-)?transcribe(?:-|$)/i,
};
const STREAM_ONLY = /(?:^|[/-])(?:realtime|live|streaming|flux)(?:-|$)/i;

function takesRecording(provider: string, id: string): boolean {
  return Boolean(SPEECH_NAMES[provider]?.test(id)) && !STREAM_ONLY.test(id);
}

interface CacheEntry {
  at: number;
  models: DiscoveredModel[];
  status: ProviderModelDiscovery["status"];
  ttlMs?: number;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<ProviderModelDiscovery>>();
const FAILURE_CACHE_MS = 30_000;

export function clearProviderModelCache(): void {
  cache.clear();
}

export function keyFingerprint(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function cacheKey(learnerId: string, provider: string, key: string, address = ""): string {
  return `${learnerId}\u0000${provider}\u0000${keyFingerprint(key)}\u0000${address}`;
}

export function prettyName(id: string): string {
  const clean = id.replace(/^models\//, "");
  const last = clean.split("/").pop() ?? clean;
  const spaced = last.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  const titled = spaced.split(" ").map((word) =>
    /[a-z]/.test(word) && word === word.toLowerCase() && !/^\d/.test(word)
      ? word[0].toUpperCase() + word.slice(1) : word).join(" ");
  return titled.slice(0, MAX_NAME_CHARS) || id;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function stringList(value: unknown): string[] {
  return asArray(value).filter((item): item is string => typeof item === "string").map((item) => item.toLowerCase());
}

function validId(raw: unknown): string | null {
  const id = nonEmptyString(raw);
  return id && MODEL_ID_PATTERN.test(id) ? id : null;
}

function boundedName(id: string, name: unknown): string {
  const label = nonEmptyString(name);
  if (!label) return prettyName(id);
  return label.slice(0, MAX_NAME_CHARS) || prettyName(id);
}

function hasNonchatFamily(id: string): boolean {
  const name = id.split("/").pop() ?? id;
  return NONCHAT_FAMILY.test(name) || NONCHAT_WORD.test(name) || CLASSIFIER_WORD.test(name);
}

function nonTextFamily(modality: string, out: readonly string[]): boolean {
  return modality === "text->image" || modality === "text->audio" ||
    modality === "text->embeddings" || modality === "text->embedding" ||
    out.includes("image") || out.includes("audio") || out.includes("video");
}

// OpenRouter: endpoints is an array of path strings. Speech-to-text is ONLY
// output_modalities ["transcription"]; audio input with text output is not
// enough (that shape also covers voice chat).
function readOpenRouterEntry(raw: unknown): DiscoveredModel | null {
  if (!isRecord(raw)) return null;
  const id = validId(raw.id);
  if (!id) return null;
  const entry = { id, name: boundedName(id, raw.name) };
  const arch = isRecord(raw.architecture) ? raw.architecture : {};
  const modality = typeof arch.modality === "string" ? arch.modality.toLowerCase() : "";
  const out = stringList(arch.output_modalities);
  const endpoints = stringList(raw.endpoints);
  // The half-price twins ("...:batch") answer hours later at another address.
  if (endpoints.length > 0 && endpoints.every((endpoint) => endpoint === "/api/v1/batches")) return null;
  const speechExplicit = out.includes("transcription") || endpoints.includes("/api/v1/audio/transcriptions");
  return {
    ...entry,
    speechExplicit,
    textExplicit: !speechExplicit && !nonTextFamily(modality, out) && !CLASSIFIER_WORD.test(id) &&
      (out.includes("text") || modality === "text->text" || modality === ""),
  };
}

// Providers with OpenAI-style { data: [{ id }] } lists and no capabilities
// (Groq, Meta, OpenAI, Cerebras): sorted by the names their pages give.
function readNamedEntry(provider: string, raw: unknown): DiscoveredModel | null {
  if (!isRecord(raw)) return null;
  const id = validId(raw.id)?.replace(/^models\//, "");
  if (!id) return null;
  const speech = takesRecording(provider, id);
  if (!speech && (hasNonchatFamily(id) || provider === "gemini-compatible" && GEMINI_NONCHAT.test(id))) return null;
  return { id, name: boundedName(id, raw.name), speechExplicit: speech, textExplicit: !speech };
}

// DeepSeek: structured modalities when present, family exclusion otherwise.
function readDeepSeekEntry(raw: unknown): DiscoveredModel | null {
  if (!isRecord(raw)) return null;
  const id = validId(raw.id);
  if (!id) return null;
  const out = stringList(raw.output_modalities);
  const modality = typeof raw.modality === "string" ? raw.modality.toLowerCase() :
    isRecord(raw.architecture) && typeof raw.architecture.modality === "string"
      ? raw.architecture.modality.toLowerCase() : "";
  const entry = { id, name: boundedName(id, raw.name) };
  if (out.length > 0 || modality !== "") {
    return { ...entry, speechExplicit: false,
      textExplicit: !nonTextFamily(modality, out) && (out.includes("text") || modality === "text->text") };
  }
  if (hasNonchatFamily(id)) return null;
  return { ...entry, speechExplicit: false, textExplicit: true };
}

// Vercel AI Gateway: only the explicit type counts, without the models that
// only stream, unless gloss knows how to stream to them.
function readVercelEntry(raw: unknown): DiscoveredModel | null {
  if (!isRecord(raw)) return null;
  const id = validId(raw.id ?? raw.name);
  if (!id) return null;
  const type = typeof raw.type === "string" ? raw.type.toLowerCase() : "";
  const entry = { id, name: boundedName(id, raw.name) };
  const known = getModelDescriptor("vercel", id)?.tasks.includes("Dictation") ?? false;
  if (type === "realtime" || type === "live") return { ...entry, speechExplicit: known, textExplicit: false };
  if (type === "transcription" || type === "speech-to-text") {
    return { ...entry, speechExplicit: known || !STREAM_ONLY.test(id), textExplicit: false };
  }
  if (type === "language" || type === "text" || type === "chat") {
    if (CLASSIFIER_WORD.test(id)) return null;
    return { ...entry, speechExplicit: false, textExplicit: true };
  }
  return null;
}

// ElevenLabs /v1/models: a bare array with can_do_text_to_speech style
// flags and no documented speech-to-text flag, so speech stays on the
// catalog list and nothing is inferred.
function readElevenLabsEntry(raw: unknown): DiscoveredModel | null {
  if (!isRecord(raw)) return null;
  const id = validId(raw.model_id ?? raw.id);
  if (!id) return null;
  return {
    id,
    name: boundedName(id, raw.name),
    speechExplicit: false,
    textExplicit: false,
  };
}

// Mistral key-test address: { data | [...] } with capabilities.
// completion_chat marks chat; audio_transcription(_realtime) marks speech.
function readMistralEntry(raw: unknown): DiscoveredModel | null {
  if (!isRecord(raw)) return null;
  const id = validId(raw.id);
  if (!id) return null;
  const caps = isRecord(raw.capabilities) ? raw.capabilities : null;
  // completion_chat marks chat. Only explicit audio_transcription marks
  // speech: realtime-only entries have no supported adapter path.
  const completion = caps ? caps.completion_chat === true : true;
  const transcription = isRecord(raw.audio_transcription_capabilities) ? raw.audio_transcription_capabilities : {};
  const modes = stringList(transcription.modes);
  const speech = caps?.audio_transcription === true && (modes.length === 0 || modes.includes("offline"));
  if (!completion && !speech) return null;
  return { id, name: boundedName(id, raw.name), speechExplicit: speech, textExplicit: completion };
}

// Gemini native endpoint: { models: [{ name, displayName,
// supportedGenerationMethods }], nextPageToken }. The OpenAI-compat
// address returns { data: [{ id }] } instead and is handled as fallback.
function readGeminiNativeEntry(raw: unknown): DiscoveredModel | null {
  if (!isRecord(raw)) return null;
  const name = validId(raw.name);
  if (!name) return null;
  const id = name.replace(/^models\//, "");
  if (!MODEL_ID_PATTERN.test(id)) return null;
  if (!stringList(raw.supportedGenerationMethods).includes("generatecontent")) return null;
  return readNamedEntry("gemini-compatible", { id, name: raw.displayName });
}

// Soniox: { models: [{ id, name, transcription_mode, languages }] }.
// Only offline (async) entries are offered: the adapter transcribes
// recorded audio by id. Realtime stays on the catalog's known live ids.
function readSonioxEntry(raw: unknown): DiscoveredModel | null {
  if (!isRecord(raw)) return null;
  const id = validId(raw.id ?? raw.model);
  if (!id) return null;
  const mode = typeof raw.transcription_mode === "string" ? raw.transcription_mode.toLowerCase() : "";
  return {
    id,
    name: boundedName(id, raw.name),
    speechExplicit: mode === "offline" || mode === "async",
    textExplicit: false,
  };
}

// Custom: the person's own address lists chat models; every valid id is a
// text candidate. No speech adapter exists for custom addresses.
function readCustomEntry(raw: unknown): DiscoveredModel | null {
  if (!isRecord(raw)) return null;
  const id = validId(raw.id);
  if (!id) return null;
  return { id, name: boundedName(id, raw.name), speechExplicit: false, textExplicit: true };
}

function readLocalEntry(raw: unknown): DiscoveredModel | null {
  if (!isRecord(raw) || !isLocalTextModel(raw.id)) return null;
  // The id is the name people know from "ollama pull" and LM Studio.
  return { id: raw.id, name: raw.id.slice(0, MAX_NAME_CHARS), speechExplicit: false, textExplicit: true };
}

const READERS: Readonly<Record<string, (raw: unknown) => DiscoveredModel | null>> = {
  openrouter: readOpenRouterEntry,
  deepseek: readDeepSeekEntry,
  vercel: readVercelEntry,
  elevenlabs: readElevenLabsEntry,
  mistral: readMistralEntry,
  soniox: readSonioxEntry,
  "gemini-compatible": readGeminiNativeEntry,
  custom: readCustomEntry,
  [LOCAL_PROVIDER]: readLocalEntry,
};

function readEntry(provider: string, raw: unknown): DiscoveredModel | null {
  const reader = READERS[provider];
  return reader ? reader(raw) : readNamedEntry(provider, raw);
}

function readFallbackEntry(provider: string, raw: unknown): DiscoveredModel | null {
  if (provider === "gemini-compatible") return readNamedEntry(provider, raw);
  return readEntry(provider, raw);
}

function discoveryHeaders(provider: string, apiKey: string): Record<string, string> {
  if (provider === "elevenlabs") return { "xi-api-key": apiKey, Accept: "application/json" };
  if (provider === LOCAL_PROVIDER) return { Accept: "application/json", ...localAuthorization(apiKey) };
  if (provider === "gemini-compatible") {
    return { Authorization: `Bearer ${apiKey}`, "x-goog-api-key": apiKey, Accept: "application/json" };
  }
  return { Authorization: `Bearer ${apiKey}`, Accept: "application/json" };
}

// Mistral documents its key-test address separately from the chat base URL;
// Gemini capabilities need the native endpoint, not the OpenAI-compat one.
function discoveryUrl(provider: string, baseUrl: string, pageToken?: string): string | null {
  if (provider === "mistral") return "https://api.mistral.ai/v1/models";
  if (provider === "gemini-compatible") {
    const nativeBase = baseUrl.replace(/\/openai\/?$/, "");
    if (!nativeBase || nativeBase === baseUrl) return null;
    return pageToken ? `${nativeBase}/models?pageToken=${encodeURIComponent(pageToken)}` : `${nativeBase}/models`;
  }
  if (provider === LOCAL_PROVIDER) {
    const address = allowedLocalAddress(baseUrl, getConfig());
    return address && address === baseUrl ? `${address}/models` : null;
  }
  if (provider === "custom") {
    const address = validateCustomAddress(baseUrl);
    if (!address || address !== baseUrl) return null;
    return `${address}/models`;
  }
  return `${baseUrl}/models`;
}

// OpenRouter's plain models list holds text-output models only; speech-to-text
// models come with output_modalities=transcription (OpenRouter docs, Models API
// and Speech-to-Text guide, read 2026-12-10). Both lists are merged.
function discoveryPasses(provider: string): readonly string[] {
  return provider === "openrouter" ? ["", "?output_modalities=transcription"] : [""];
}

// The body is bounded before allocation: overlong answers never reach the
// JSON parser. Failures answer with null, never provider text.
async function readBoundedJson(response: Response): Promise<unknown | null> {
  try {
    const length = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(length) && length > MAX_BODY_BYTES) return null;
    const reader = response.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

function hasOwnAddress(provider: string): boolean {
  return provider === "custom" || provider === LOCAL_PROVIDER;
}

// Lists the provider's own models through its models endpoint. Every
// transport failure answers with the stale cache or an empty list; provider
// error text is never surfaced.
async function loadProviderModels(
  provider: string,
  apiKey: string,
  options: DiscoveryOptions = {},
): Promise<ProviderModelDiscovery> {
  const ownAddress = hasOwnAddress(provider);
  const dbBase = ownAddress
    ? options.customBaseUrl
    : getProviderDescriptor(provider)?.baseUrl;
  const descriptor = ownAddress ? undefined : getProviderDescriptor(provider);
  if (!ownAddress && (!descriptor?.enabled || !descriptor.verified)) {
    return { models: [], status: "failed" };
  }
  if (!dbBase || !apiKey) return { models: [], status: "failed" };
  const learnerId = options.learnerId ?? "";
  const key = cacheKey(learnerId, provider, apiKey, ownAddress ? dbBase : "");
  const now = options.nowMs ?? Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < (hit.ttlMs ?? CACHE_TTL_MS)) {
    return { models: hit.models, status: hit.status };
  }
  const fetcher = options.fetcher;
  // In mock mode without an injected fixture fetcher there is no network:
  // discovery answers empty instead of touching the real provider.
  if (!fetcher && getConfig().modelMock) return { models: hit?.models ?? [], status: "loaded" };
  const send = fetcher ?? (provider === "custom"
    ? createPinnedCustomFetcher(options.resolver)
    : provider === LOCAL_PROVIDER ? createLocalFetcher(options.resolver) : fetch);
  const seen = new Set<string>();
  const models: DiscoveredModel[] = [];
  const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const failed = (): ProviderModelDiscovery => {
    if (cache.size >= MAX_ENTRIES && !cache.has(key)) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    const stale = hit?.models ?? [];
    cache.set(key, { at: now, models: stale, status: "failed", ttlMs: FAILURE_CACHE_MS });
    return { models: stale, status: "failed" };
  };
  try {
    for (const suffix of discoveryPasses(provider)) {
      let pageToken: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const base = discoveryUrl(provider, dbBase, pageToken);
        if (!base) return failed();
        const response = await send(`${base}${suffix}`, {
          method: "GET",
          redirect: "error",
          headers: discoveryHeaders(provider, apiKey),
          signal: deadline,
        });
        if (!response.ok) return failed();
        const json = await readBoundedJson(response);
        if (!isRecord(json) && !Array.isArray(json)) return failed();
        const rows = Array.isArray(json) ? json : Array.isArray(json.models) ? json.models : asArray(json.data);
        const fallbackShape = isRecord(json) && !Array.isArray((json as Record<string, unknown>).models) &&
          Array.isArray((json as Record<string, unknown>).data);
        for (const raw of rows.slice(0, MAX_ROWS)) {
          const entry = fallbackShape ? readFallbackEntry(provider, raw) : readEntry(provider, raw);
          if (!entry || seen.has(entry.id)) continue;
          seen.add(entry.id);
          models.push(entry);
        }
        pageToken = provider === "gemini-compatible" && isRecord(json)
          ? nonEmptyString((json as Record<string, unknown>).nextPageToken) ?? undefined : undefined;
        if (!pageToken) break;
      }
    }
  } catch {
    return failed();
  }
  models.sort((a, b) => a.name.localeCompare(b.name));
  if (cache.size >= MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { at: now, models, status: "loaded", ...(provider === LOCAL_PROVIDER ? { ttlMs: LOCAL_CACHE_TTL_MS } : {}) });
  return { models, status: "loaded" };
}

// Overlapping settings loads share a bounded request per connection.
export async function discoverProviderModelsWithStatus(
  provider: string, apiKey: string, options: DiscoveryOptions = {},
): Promise<ProviderModelDiscovery> {
  const key = cacheKey(options.learnerId ?? "", provider, apiKey,
    hasOwnAddress(provider) ? options.customBaseUrl ?? "" : "");
  const pending = inFlight.get(key);
  if (pending) return pending;
  if (inFlight.size >= MAX_ENTRIES) {
    const hit = cache.get(key);
    return { models: hit?.models ?? [], status: hit?.status ?? "failed" };
  }
  const request = loadProviderModels(provider, apiKey, options);
  inFlight.set(key, request);
  try { return await request; }
  finally { if (inFlight.get(key) === request) inFlight.delete(key); }
}

export async function discoverProviderModels(
  provider: string, apiKey: string, options: DiscoveryOptions = {},
): Promise<DiscoveredModel[]> {
  return (await discoverProviderModelsWithStatus(provider, apiKey, options)).models;
}

// Keeps the discovered models that can do the task. Dictation stays on the
// catalog list unless the provider explicitly marks speech models, because a
// wrong speech pick wastes the person's time; the caller reports that.
export function filterDiscoveredForTask(models: readonly DiscoveredModel[], task: ModelTask): DiscoveredModel[] {
  if (task === "Dictation") return models.filter((model) => model.speechExplicit);
  if (task === "Writing" || task === "Practice") return models.filter((model) => model.textExplicit);
  return [];
}

export function hasCachedProviderModelForTask(
  provider: string,
  apiKey: string,
  learnerId: string,
  model: string,
  task: ModelTask,
  options: Pick<DiscoveryOptions, "customBaseUrl" | "nowMs"> = {},
): boolean {
  const key = cacheKey(learnerId, provider, apiKey,
    hasOwnAddress(provider) ? options.customBaseUrl ?? "" : "");
  const entry = cache.get(key);
  const now = options.nowMs ?? Date.now();
  if (!entry || now - entry.at >= (entry.ttlMs ?? CACHE_TTL_MS)) return false;
  return filterDiscoveredForTask(entry.models, task).some((item) => item.id === model);
}

export function hasCachedProviderModelList(
  provider: string,
  apiKey: string,
  learnerId: string,
  options: Pick<DiscoveryOptions, "customBaseUrl" | "nowMs"> = {},
): boolean {
  const key = cacheKey(learnerId, provider, apiKey,
    hasOwnAddress(provider) ? options.customBaseUrl ?? "" : "");
  const entry = cache.get(key);
  const now = options.nowMs ?? Date.now();
  return Boolean(entry && now - entry.at < (entry.ttlMs ?? CACHE_TTL_MS) &&
    (entry.status === "loaded" || entry.models.length > 0));
}
