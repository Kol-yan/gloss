// Catalog of model providers and their models for the keys-and-models settings.
// It is data only: no network call and no adapter code lives here.
//
// Existing model facts come from the verified provider facts sheet, read on
// November 17, 2026. New entries use their own verifiedAt date. Unverified
// visible facts stay empty and their entries carry verified: false.
// Recommendations are not written here. The sheet records that no model's
// quality has been measured on gloss tasks, so the owner decides `recommended`
// after a measurement.

import { isPresetModel } from "@/shared/ai-settings";
import type { CheckLanguage } from "@/shared/writing/check-languages";

export const CATALOG_VERIFIED_AT = "2026-11-17";

export type ProviderId = string;

// Dictation is speech. Writing covers the fast text roles (checks, cleanup of
// dictation). Practice covers the smart text roles (judging answers).
export type ModelTask = "Dictation" | "Writing" | "Practice";

// Only dictation models carry features. "live" streams while the person
// speaks; "after-stop" transcribes once they stop.
export type DictationFeature = "live" | "after-stop";

// Weakest first. How hard a model may think before it answers.
export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export interface ProviderDescriptor {
  readonly id: ProviderId;
  readonly name: string;
  readonly protocol: "openai-compatible" | "openrouter-compatible" | "unknown";
  readonly usageFormat: "openai" | "openrouter" | "unknown";
  // How the provider takes a chat request; absent when it serves no text.
  readonly chat?: ProviderChatFacts;
  // How the provider takes a finished recording; absent when gloss cannot
  // dictate with it. These two facts are the only source of what a provider
  // serves: icons, lists, checks and the transport all read them.
  readonly speech?: ProviderSpeechFacts;
  readonly recommended: boolean;
  // A short label of at most four words; empty when unverified.
  readonly badge: string;
  // The fixed address the provider's API is called at. Absent until verified.
  readonly baseUrl?: string;
  // Some providers expose their key-test endpoint outside the chat API base URL.
  readonly keyTestUrl?: string;
  // False keeps the provider out of the selection until it is verified.
  readonly enabled: boolean;
  readonly sourceUrl: string;
  readonly verifiedAt: string;
  readonly verified: boolean;
  readonly screen: ProviderScreenInfo;
}

// What a provider's own API page says about a chat request. The adapter and the
// budget transport both read it, so no other file names a provider's rules.
export interface ProviderChatFacts {
  // The field that carries the output limit. Hidden reasoning counts in it.
  readonly limitField: ChatLimitField;
  // "schema": strict json_schema. "json": the provider only promises valid JSON,
  // so the schema travels in the instructions.
  readonly structured: "schema" | "json";
  // The only models that take a strict schema, when others get "json".
  readonly schemaModels?: readonly string[];
  // JSON Schema keywords the provider refuses. gloss checks every answer itself,
  // so leaving a limit out of the request changes nothing for the person.
  readonly refusedSchemaKeywords?: readonly string[];
  // "listed": some models refuse a temperature, so only catalogued ones get it.
  readonly temperature: "all" | "listed";
  readonly sourceUrl: string;
  readonly checkedAt: string;
}

// What a provider's own page says about transcribing a finished recording. gloss
// sends one WAV file of at most a minute, far below every documented limit. It
// sends no language, so a person may speak any language the model knows.
export interface ProviderSpeechFacts {
  // The one address a recording may go to. "{model}" stands for the model name.
  readonly url: string;
  readonly sourceUrl: string;
  readonly checkedAt: string;
}

export type ChatLimitField = "max_tokens" | "max_completion_tokens";

export interface ProviderScreenInfo {
  readonly visible: boolean;
  readonly phrase: string;
  readonly tooltip: string;
  readonly keyPage: string;
  readonly testPath: string;
  readonly data: ProviderDataPolicy;
  // Switches that concern this provider alone. They appear in its own window,
  // so nobody else sees them; a new one needs only an entry here and the code
  // that obeys it.
  readonly options?: readonly ProviderOption[];
}

// What the provider's own page says about keeping text or speech.
export interface ProviderDataPolicy {
  // One or two short sentences.
  readonly text: string;
  // Host and path without a scheme. Its host must be in KEY_PAGE_HOSTS of
  // desktop/src-tauri/src/commands.rs.
  readonly page: string;
  readonly checkedAt: string;
}

export interface ProviderOption {
  readonly id: string;
  readonly label: string;
  // Shown behind the "?".
  readonly about: string;
  // Shown under the switch while a task uses a preset of the provider,
  // because a preset sets its own rules.
  readonly presetNote?: string;
}

export const ZERO_RETENTION = "zero_retention";

// What the maker of a speech model says about its languages. It is a promise,
// not a limit: a model may understand more, so nothing is refused because of it.
export interface SpeechLanguages {
  // Who says it. OpenRouter and Vercel serve models of other companies.
  readonly says: string;
  // The languages gloss checks that the maker's page names; null when it names
  // none. A language added to gloss later has to be looked up here first.
  readonly listed: readonly CheckLanguage[] | null;
  readonly page: string;
  readonly checkedAt: string;
}

export interface ModelDescriptor {
  readonly provider: ProviderId;
  // The provider's own model identifier.
  readonly model: string;
  readonly tasks: readonly ModelTask[];
  // Tasks this model still serves but is no longer offered for. A saved choice
  // keeps working and stays visible; nobody else sees the model in that task.
  readonly retiredFor?: readonly ModelTask[];
  // How hard the model thinks. Hidden reasoning shares the output limit with the
  // answer, so a long think can leave a cut-off answer. A pair: the model thinks
  // at length unless told otherwise, and gloss sends "light" for light work and
  // "full" for the rest (see reasoningEffortFor). "never": the provider lists no
  // such setting for this model. Absent: the role decides.
  readonly effort?: { readonly light: ReasoningEffort; readonly full: ReasoningEffort } | "never";
  // The model's page lists no temperature, and sending one can be refused.
  readonly noTemperature?: true;
  readonly recommended: boolean;
  // A short label of at most four words; empty when unverified.
  readonly badge: string;
  // One sentence; empty when unverified.
  readonly tooltip: string;
  readonly features: readonly DictationFeature[];
  // Every dictation model has it, and no other.
  readonly languages?: SpeechLanguages;
  readonly sourceUrl: string;
  readonly verifiedAt: string;
  readonly verified: boolean;
}

export interface ModelScreenInfo {
  readonly name: string;
  readonly preview?: boolean;
  readonly recommendations?: Partial<Record<ModelTask, string>>;
}

const PROVIDER_FACTS: readonly Omit<ProviderDescriptor, "screen">[] = [
  {
    id: "groq",
    name: "Groq",
    protocol: "openai-compatible",
    usageFormat: "openai",
    // Schemas and their models: https://console.groq.com/docs/structured-outputs
    chat: {
      limitField: "max_completion_tokens", structured: "json", temperature: "all",
      schemaModels: ["openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b", "meta-models/muse-spark-open"],
      sourceUrl: "https://console.groq.com/docs/api-reference", checkedAt: "2026-12-26",
    },
    speech: {
      url: "https://api.groq.com/openai/v1/audio/transcriptions",
      sourceUrl: "https://console.groq.com/docs/speech-to-text", checkedAt: "2026-11-20",
    },
    recommended: true,
    badge: "Fast text inference",
    baseUrl: "https://api.groq.com/openai/v1",
    enabled: true,
    sourceUrl: "https://console.groq.com/docs/models",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    id: "soniox",
    name: "Soniox",
    protocol: "unknown",
    usageFormat: "unknown",
    speech: {
      url: "https://api.soniox.com/v1/files",
      sourceUrl: "https://docs.soniox.com/stt/models", checkedAt: "2026-11-20",
    },
    recommended: true,
    badge: "Async transcription",
    baseUrl: "https://api.soniox.com/v1",
    enabled: true,
    sourceUrl: "https://docs.soniox.com/stt/models",
    verifiedAt: "2026-11-20",
    verified: true,
  },
  {
    id: "elevenlabs",
    name: "ElevenLabs",
    protocol: "unknown",
    usageFormat: "unknown",
    speech: {
      url: "https://api.elevenlabs.io/v1/speech-to-text",
      sourceUrl: "https://elevenlabs.io/docs/api-reference/speech-to-text/convert", checkedAt: "2026-11-24",
    },
    recommended: false,
    badge: "Live + after-stop",
    baseUrl: "https://api.elevenlabs.io/v1",
    enabled: true,
    sourceUrl: "https://elevenlabs.io/docs/api-reference/speech-to-text/convert",
    verifiedAt: "2026-11-24",
    verified: true,
  },
  {
    id: "vercel",
    name: "Vercel AI Gateway",
    protocol: "openai-compatible",
    usageFormat: "openai",
    // reasoning_effort: https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions/reasoning
    chat: {
      limitField: "max_tokens", structured: "schema", temperature: "listed",
      sourceUrl: "https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions/chat-completions",
      checkedAt: "2026-12-28",
    },
    speech: {
      url: "https://ai-gateway.vercel.sh/v4/ai/transcription-model",
      sourceUrl: "https://vercel.com/docs/ai-gateway/modalities/speech-to-text", checkedAt: "2026-12-28",
    },
    recommended: false,
    badge: "Routes to many providers",
    baseUrl: "https://ai-gateway.vercel.sh/v1",
    enabled: true,
    sourceUrl: "https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions/chat-completions",
    verifiedAt: "2026-12-28",
    verified: true,
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    protocol: "openrouter-compatible",
    usageFormat: "openrouter",
    // require_parameters leaves out every service that lacks one of the sent
    // fields, so a field the model does not list means no answer at all.
    chat: {
      limitField: "max_tokens", structured: "schema", temperature: "listed",
      sourceUrl: "https://openrouter.ai/docs/api_reference/parameters", checkedAt: "2026-12-26",
    },
    speech: {
      url: "https://openrouter.ai/api/v1/audio/transcriptions",
      sourceUrl: "https://openrouter.ai/docs/guides/overview/multimodal/stt", checkedAt: "2026-12-10",
    },
    recommended: true,
    badge: "Routes to many providers",
    baseUrl: "https://openrouter.ai/api/v1",
    keyTestUrl: "https://openrouter.ai/api/v1/key",
    enabled: true,
    sourceUrl: "https://openrouter.ai/docs/guides/routing/provider-selection",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    id: "meta",
    name: "Meta",
    protocol: "openai-compatible",
    usageFormat: "openai",
    chat: {
      limitField: "max_tokens", structured: "schema", temperature: "all",
      sourceUrl: "https://dev.meta.ai/docs/api-reference/chat-completions/schemas", checkedAt: "2026-12-26",
    },
    speech: {
      url: "https://api.meta.ai/v1/asr/transcribe",
      sourceUrl: "https://dev.meta.ai/docs/speech-to-text", checkedAt: "2026-11-17",
    },
    recommended: false,
    badge: "Russia and Belarus prohibited",
    baseUrl: "https://api.meta.ai/v1",
    enabled: true,
    sourceUrl: "https://dev.meta.ai/legal/geographic-use-policy",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    id: "gemini-compatible",
    name: "Google Gemini",
    protocol: "openai-compatible",
    usageFormat: "unknown",
    chat: {
      limitField: "max_tokens", structured: "schema", temperature: "all",
      sourceUrl: "https://ai.google.dev/gemini-api/docs/openai", checkedAt: "2026-12-26",
    },
    // Transcription has no OpenAI-compatible address, so this is Google's own
    // method: base64 audio inside the request (WAV and ten more formats, 20 MB a
    // request), 93 languages found by the model. Optional and not sent:
    // languageCodes, customVocabulary (up to 1,000 terms).
    speech: {
      url: "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
      sourceUrl: "https://aistudio.google.com/docs/transcribe", checkedAt: "2026-12-28",
    },
    recommended: false,
    badge: "",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    enabled: true,
    sourceUrl: "https://ai.google.dev/gemini-api/docs/openai",
    verifiedAt: "2026-11-18",
    verified: true,
  },
  {
    id: "openai",
    name: "OpenAI",
    protocol: "openai-compatible",
    usageFormat: "openai",
    // Reasoning models refuse max_tokens and, for some, any temperature:
    // https://developers.openai.com/api/docs/guides/reasoning
    chat: {
      limitField: "max_completion_tokens", structured: "schema", temperature: "listed",
      sourceUrl: "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/",
      checkedAt: "2026-12-26",
    },
    // A form with file and model: WAV and eight more formats, 25 MB a file.
    // Optional and not sent: prompt, keywords, languages.
    speech: {
      url: "https://api.openai.com/v1/audio/transcriptions",
      sourceUrl: "https://developers.openai.com/api/docs/guides/speech-to-text", checkedAt: "2026-12-28",
    },
    recommended: false,
    badge: "",
    baseUrl: "https://api.openai.com/v1",
    enabled: true,
    sourceUrl: "https://platform.openai.com/docs/api-reference/chat/create",
    verifiedAt: "2026-11-21",
    verified: true,
  },
  {
    id: "cerebras",
    name: "Cerebras",
    protocol: "openai-compatible",
    usageFormat: "openai",
    // Keywords: https://inference-docs.cerebras.ai/capabilities/structured-outputs
    chat: {
      limitField: "max_completion_tokens", structured: "schema", temperature: "all",
      refusedSchemaKeywords: ["minItems", "maxItems", "minLength", "maxLength", "pattern", "format"],
      sourceUrl: "https://inference-docs.cerebras.ai/api-reference/chat-completions", checkedAt: "2026-12-26",
    },
    recommended: false,
    badge: "",
    baseUrl: "https://api.cerebras.ai/v1",
    enabled: true,
    sourceUrl: "https://inference-docs.cerebras.ai/resources/openai",
    verifiedAt: "2026-11-21",
    verified: true,
  },
  {
    id: "mistral",
    name: "Mistral AI",
    protocol: "openai-compatible",
    usageFormat: "openai",
    chat: {
      limitField: "max_tokens", structured: "schema", temperature: "all",
      sourceUrl: "https://docs.mistral.ai/inference/conversations/chat-completion", checkedAt: "2026-12-26",
    },
    // A form with file and model: WAV, MP3, FLAC, OGG or WEBM, 2 GB a file.
    // Optional and not sent: language, context_bias.
    speech: {
      url: "https://api.mistral.ai/v1/audio/transcriptions",
      sourceUrl: "https://docs.mistral.ai/studio/audio/speech-to-text/transcribe-files", checkedAt: "2026-12-28",
    },
    recommended: false,
    badge: "",
    baseUrl: "https://api.mistral.ai/openai/v1",
    keyTestUrl: "https://api.mistral.ai/v1/models",
    enabled: true,
    sourceUrl: "https://docs.mistral.ai/inference/conversations/chat-completion",
    verifiedAt: "2026-11-21",
    verified: true,
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    protocol: "openai-compatible",
    usageFormat: "openai",
    chat: {
      limitField: "max_tokens", structured: "json", temperature: "all",
      sourceUrl: "https://api-docs.deepseek.com/api/create-chat-completion/", checkedAt: "2026-12-26",
    },
    recommended: false,
    badge: "",
    baseUrl: "https://api.deepseek.com",
    enabled: true,
    sourceUrl: "https://api-docs.deepseek.com/api/create-chat-completion/",
    verifiedAt: "2026-11-21",
    verified: true,
  },
];

const PROVIDER_SCREEN: Readonly<Record<ProviderId, ProviderScreenInfo>> = {
  groq: {
    visible: true, phrase: "Fast and cheap", tooltip: "Free plan without a card. Daily limits apply.", keyPage: "console.groq.com/keys", testPath: "/models",
    data: { text: "Groq doesn\u2019t train on your text and normally doesn\u2019t store it. It may keep some for up to 30 days to look into errors or abuse.", page: "console.groq.com/docs/your-data", checkedAt: "2026-12-29" },
  },
  soniox: {
    visible: true, phrase: "Live + after-stop", tooltip: "Choose live dictation or transcribe after you stop speaking.", keyPage: "console.soniox.com", testPath: "/models",
    data: { text: "Soniox doesn\u2019t train on your speech or store live speech. It keeps recordings for up to 30 days unless they are deleted; gloss deletes yours right after use.", page: "soniox.com/docs/security-and-privacy", checkedAt: "2026-12-29" },
  },
  elevenlabs: {
    visible: true, phrase: "Live + after-stop", tooltip: "ElevenLabs Scribe: live text while you speak, or transcribe after you stop. Usage is billed per second by ElevenLabs.", keyPage: "elevenlabs.io/app/settings/api-keys", testPath: "/models",
    data: { text: "ElevenLabs stores your speech, and trains on it unless you turn that off in your account. Only some enterprise accounts can turn off storage.", page: "elevenlabs.io/docs/eleven-api/resources/zero-retention-mode", checkedAt: "2026-12-29" },
  },
  vercel: {
    visible: true, phrase: "One key for text and dictation", tooltip: "One key reaches many models. Vercel asks for a card, even for its monthly free credit.", keyPage: "vercel.com", testPath: "/models",
    data: { text: "Vercel doesn\u2019t store your text or speech or train on it. The service behind each model has its own rules.", page: "vercel.com/docs/ai-gateway/capabilities/zdr", checkedAt: "2026-12-29" },
  },
  openrouter: {
    visible: true, phrase: "One key for text and dictation", tooltip: "One key reaches many models. The price depends on which provider serves each request.", keyPage: "openrouter.ai/settings/keys", testPath: "/models",
    data: { text: "OpenRouter passes your text to other services. Some of them may store it.", page: "openrouter.ai/docs/guides/features/zdr", checkedAt: "2026-12-29" },
    options: [{
      id: ZERO_RETENTION,
      label: "Zero data retention",
      about: "gloss uses only services that OpenRouter lists as not storing your text. Some models then stop working. Text flagged as unsafe may still be kept.",
      presetNote: "Doesn\u2019t apply to your preset. Set it in the preset on OpenRouter.",
    }],
  },
  meta: {
    visible: true, phrase: "Muse models", tooltip: "Meta's usage policy prohibits use in Russia and Belarus.", keyPage: "dev.meta.ai", testPath: "/models",
    data: { text: "Meta says it doesn\u2019t train on your text. We could not confirm how long it keeps text.", page: "dev.meta.ai/legal/terms-of-service", checkedAt: "2026-12-29" },
  },
  "gemini-compatible": {
    visible: false, phrase: "Gemini models", tooltip: "Google's own models. Your key is sent only to Google.", keyPage: "aistudio.google.com/apikey", testPath: "/models",
    data: { text: "Google keeps text and speech for a limited time to look for abuse. Without billing it also uses them to improve its products, and people may read them.", page: "ai.google.dev/gemini-api/terms", checkedAt: "2026-12-29" },
  },
  openai: {
    visible: false, phrase: "GPT models", tooltip: "OpenAI's own models. Your key is sent only to OpenAI.", keyPage: "platform.openai.com/api-keys", testPath: "/models",
    data: { text: "OpenAI keeps text for up to 30 days to look for abuse, and keeps no dictation. It doesn\u2019t train on either unless you agree.", page: "platform.openai.com/docs/guides/your-data", checkedAt: "2026-12-29" },
  },
  cerebras: {
    visible: false, phrase: "Very fast open models", tooltip: "Very fast inference of open models. Your key is sent only to Cerebras.", keyPage: "cloud.cerebras.ai", testPath: "/models",
    data: { text: "Cerebras says it doesn\u2019t store your text or train on it.", page: "www.cerebras.ai/privacy-policy", checkedAt: "2026-12-29" },
  },
  mistral: {
    visible: false, phrase: "Mistral models", tooltip: "Mistral's own models. Your key is sent only to Mistral.", keyPage: "console.mistral.ai/api-keys", testPath: "/models",
    data: { text: "Mistral keeps text and speech for 30 days to look for abuse. Your Mistral settings decide if it trains on them.", page: "legal.mistral.ai/terms/privacy-policy", checkedAt: "2026-12-29" },
  },
  deepseek: {
    visible: false, phrase: "DeepSeek models", tooltip: "DeepSeek's own models. Your key is sent only to DeepSeek.", keyPage: "platform.deepseek.com/api_keys", testPath: "/models",
    data: { text: "DeepSeek may use your text to improve its services unless you opt out. We could not confirm how long it keeps text.", page: "cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html", checkedAt: "2026-12-29" },
  },
};

const PROVIDER_ORDER = [
  "soniox", "elevenlabs", "groq", "openrouter", "vercel", "openai", "gemini-compatible", "cerebras", "mistral", "deepseek", "meta",
];

export const PROVIDER_CATALOG: readonly ProviderDescriptor[] = PROVIDER_FACTS
  .map((provider) => ({ ...provider, screen: PROVIDER_SCREEN[provider.id] }))
  .sort((left, right) => PROVIDER_ORDER.indexOf(left.id) - PROVIDER_ORDER.indexOf(right.id));

const LISTS_ALL_SEVEN: readonly CheckLanguage[] = ["en", "fr", "de", "it", "pt", "ru", "es"];

const speechLanguages = (says: string, page: string, listed: SpeechLanguages["listed"] = LISTS_ALL_SEVEN): SpeechLanguages =>
  ({ says, listed, page, checkedAt: "2026-12-29" });

// A list counts for the models it is printed for and for the variant of the same
// model that claims the same number of languages without a list of its own:
// Scribe v3 Live (90+), MAI-Transcribe 2 Streaming (60) and Voxtral 3.1 (54).
const SONIOX_LANGUAGES = speechLanguages("Soniox", "https://soniox.com/docs/stt/concepts/supported-languages");
const SCRIBE_LANGUAGES = speechLanguages("ElevenLabs", "https://elevenlabs.io/docs/capabilities/speech-to-text");
const MAI_LANGUAGES = speechLanguages("Microsoft", "https://learn.microsoft.com/en-us/azure/ai-services/speech-service/mai-transcribe");
const VOXTRAL_LANGUAGES = speechLanguages("Mistral", "https://docs.mistral.ai/studio/audio/specs-and-limits/languages");
const GEMINI_LANGUAGES = speechLanguages("Google", "https://aistudio.google.com/docs/models/gemini-transcribe-1");
const MUSE_LANGUAGES = speechLanguages("Meta", "https://dev.meta.ai/docs/speech-to-text", ["en", "fr", "de", "it", "pt", "es"]);
const WHISPER_LANGUAGES = speechLanguages("Groq", "https://console.groq.com/docs/speech-to-text", null);
const GPT_TRANSCRIBE_LANGUAGES = speechLanguages("OpenAI", "https://developers.openai.com/api/docs/guides/speech-to-text", null);

export const MODEL_CATALOG: readonly ModelDescriptor[] = [
  {
    provider: "groq",
    model: "whisper-large-v3-turbo",
    tasks: ["Dictation"],
    recommended: false,
    badge: "Multilingual transcription",
    tooltip: "Groq lists Whisper Large v3 Turbo as a multilingual speech-to-text model.",
    features: ["after-stop"],
    languages: WHISPER_LANGUAGES,
    sourceUrl: "https://console.groq.com/docs/model/whisper-large-v3-turbo",
    verifiedAt: "2026-11-20",
    verified: true,
  },
  {
    provider: "groq",
    model: "whisper-large-v3",
    tasks: ["Dictation"],
    recommended: false,
    badge: "Multilingual transcription",
    tooltip: "Groq lists Whisper Large v3 as a multilingual speech-to-text model.",
    features: ["after-stop"],
    languages: WHISPER_LANGUAGES,
    sourceUrl: "https://console.groq.com/docs/model/whisper-large-v3",
    verifiedAt: "2026-11-20",
    verified: true,
  },
  {
    provider: "soniox",
    model: "stt-async-v6",
    tasks: ["Dictation"],
    recommended: true,
    badge: "Async transcription",
    tooltip: "Soniox lists stt-async-v6 as its active model for recorded audio.",
    features: ["after-stop"],
    languages: SONIOX_LANGUAGES,
    sourceUrl: "https://docs.soniox.com/stt/models",
    verifiedAt: "2026-11-20",
    verified: true,
  },
  {
    provider: "soniox",
    model: "stt-rt-v6",
    tasks: ["Dictation"],
    recommended: true,
    badge: "Live speech to text",
    tooltip: "Soniox streams provisional and confirmed transcript tokens while audio arrives.",
    features: ["live"],
    languages: SONIOX_LANGUAGES,
    sourceUrl: "https://docs.soniox.com/stt/models",
    verifiedAt: "2026-11-21",
    verified: true,
  },
  {
    provider: "elevenlabs",
    model: "scribe_v3",
    tasks: ["Dictation"],
    recommended: false,
    badge: "Batch transcription",
    tooltip: "ElevenLabs lists Scribe v3 as its model for recorded audio.",
    features: ["after-stop"],
    languages: SCRIBE_LANGUAGES,
    sourceUrl: "https://elevenlabs.io/docs/api-reference/speech-to-text/convert",
    verifiedAt: "2026-11-24",
    verified: true,
  },
  {
    provider: "elevenlabs",
    model: "scribe_v3_live",
    tasks: ["Dictation"],
    recommended: false,
    badge: "Real-time",
    tooltip: "ElevenLabs streams partial and committed transcript text while audio arrives.",
    features: ["live"],
    languages: SCRIBE_LANGUAGES,
    sourceUrl: "https://elevenlabs.io/docs/api-reference/speech-to-text/v-1-speech-to-text-realtime",
    verifiedAt: "2026-11-24",
    verified: true,
  },
  {
    provider: "vercel",
    model: "microsoft/mai-transcribe-2.5",
    tasks: ["Dictation"],
    recommended: false,
    badge: "Multilingual transcription",
    tooltip: "Vercel AI Gateway lists MAI-Transcribe 2.5 as a speech-to-text model.",
    features: ["after-stop"],
    languages: MAI_LANGUAGES,
    sourceUrl: "https://vercel.com/ai-gateway/models/microsoft/mai-transcribe-2.5",
    verifiedAt: "2026-12-28",
    verified: true,
  },
  {
    provider: "vercel",
    model: "microsoft/mai-transcribe-2-streaming",
    tasks: ["Dictation"],
    recommended: false,
    badge: "Live speech to text",
    tooltip: "Vercel Gateway streams provisional and finalized transcript text while audio arrives.",
    features: ["live"],
    languages: MAI_LANGUAGES,
    sourceUrl: "https://vercel.com/ai-gateway/models/microsoft/mai-transcribe-2-streaming",
    verifiedAt: "2026-11-21",
    verified: true,
  },
  {
    provider: "openai",
    model: "gpt-transcribe",
    tasks: ["Dictation"],
    recommended: false,
    badge: "Transcription",
    tooltip: "OpenAI recommends gpt-transcribe for recorded speech.",
    features: ["after-stop"],
    languages: GPT_TRANSCRIBE_LANGUAGES,
    sourceUrl: "https://developers.openai.com/api/docs/models/gpt-transcribe",
    verifiedAt: "2026-12-28",
    verified: true,
  },
  {
    provider: "mistral",
    model: "voxtral-mini-transcribe-3-1",
    tasks: ["Dictation"],
    recommended: false,
    badge: "Multilingual transcription",
    tooltip: "Mistral lists Voxtral Mini Transcribe 3.1 for recorded speech in 54 languages.",
    features: ["after-stop"],
    languages: VOXTRAL_LANGUAGES,
    sourceUrl: "https://docs.mistral.ai/models/voxtral-mini-transcribe-3-1",
    verifiedAt: "2026-12-28",
    verified: true,
  },
  {
    provider: "gemini-compatible",
    model: "gemini-transcribe-1",
    tasks: ["Dictation"],
    recommended: false,
    badge: "Multilingual transcription",
    tooltip: "Google lists Gemini Transcribe 1 for recorded speech in up to 93 languages.",
    features: ["after-stop"],
    languages: GEMINI_LANGUAGES,
    sourceUrl: "https://aistudio.google.com/docs/models/gemini-transcribe-1",
    verifiedAt: "2026-12-28",
    verified: true,
  },
  {
    provider: "vercel",
    model: "meta/muse-ember-1.1",
    tasks: ["Writing", "Practice"],
    effort: { light: "minimal", full: "low" },
    recommended: false,
    badge: "Low-cost Muse model",
    tooltip: "Vercel lists it at $0.07 per million input tokens and $0.35 per million output tokens.",
    features: [],
    sourceUrl: "https://ai-gateway.vercel.sh/v1/models",
    verifiedAt: "2026-12-28",
    verified: true,
  },
  {
    provider: "vercel",
    model: "openai/gpt-oss-120b",
    tasks: ["Writing", "Practice"],
    recommended: false,
    badge: "Price depends on routing",
    tooltip: "Vercel serves this model through several providers, so its price depends on which one takes each request.",
    features: [],
    sourceUrl: "https://ai-gateway.vercel.sh/v1/models",
    verifiedAt: "2026-12-28",
    verified: true,
  },
  {
    provider: "groq",
    model: "openai/gpt-oss-20b",
    tasks: ["Writing", "Practice"],
    recommended: false,
    badge: "1000 tokens per second",
    tooltip: "Groq's model page publishes about 1000 tokens per second for this model.",
    features: [],
    sourceUrl: "https://console.groq.com/docs/models",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    provider: "groq",
    model: "openai/gpt-oss-120b",
    tasks: ["Writing", "Practice"],
    recommended: false,
    badge: "500 tokens per second",
    tooltip: "Groq's model page publishes about 500 tokens per second for this larger model.",
    features: [],
    sourceUrl: "https://console.groq.com/docs/models",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    provider: "openrouter",
    model: "openai/gpt-oss-120b",
    tasks: ["Writing", "Practice"],
    recommended: false,
    badge: "Price depends on routing",
    tooltip:
      "OpenRouter serves this model through several upstream providers, so its price depends on which one takes each request.",
    features: [],
    sourceUrl: "https://openrouter.ai/openai/gpt-oss-120b",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    provider: "openrouter",
    model: "openai/gpt-oss-20b",
    tasks: ["Writing", "Practice"],
    recommended: false,
    badge: "Price depends on routing",
    tooltip:
      "OpenRouter serves this model through several upstream providers, so its price depends on which one takes each request.",
    features: [],
    sourceUrl: "https://openrouter.ai/openai/gpt-oss-20b",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    provider: "openrouter",
    model: "meta/muse-ember-1.1",
    tasks: ["Writing", "Practice"],
    effort: { light: "minimal", full: "low" },
    recommended: true,
    badge: "Low-cost Muse model",
    tooltip: "OpenRouter lists it at $0.07 per million input tokens and $0.35 per million output tokens.",
    features: [],
    sourceUrl: "https://openrouter.ai/api/v1/models/meta/muse-ember-1.1/endpoints",
    verifiedAt: "2026-12-24",
    verified: true,
  },
  {
    provider: "openrouter",
    model: "meta/muse-spark-1.3",
    tasks: ["Writing", "Practice"],
    retiredFor: ["Writing"],
    effort: { light: "minimal", full: "low" },
    recommended: false,
    badge: "Meta Spark routing",
    tooltip: "OpenRouter exposes Meta Muse Spark through its model catalog and reports which upstream provider serves each request.",
    features: [],
    sourceUrl: "https://openrouter.ai/api/v1/models",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    provider: "openrouter",
    model: "meta/muse-voice-transcribe-1.0",
    tasks: ["Dictation"],
    recommended: false,
    badge: "File upload only",
    tooltip: "OpenRouter's speech endpoint takes WAV files up to 10 minutes, processed synchronously.",
    features: ["after-stop"],
    languages: MUSE_LANGUAGES,
    sourceUrl: "https://openrouter.ai/meta/muse-voice-transcribe-1.0",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    provider: "meta",
    model: "muse-spark-1.3",
    tasks: ["Writing", "Practice"],
    effort: { light: "minimal", full: "low" },
    recommended: false,
    badge: "High reasoning by default",
    tooltip: "Meta's model page labels it recommended for new work, and it reasons at high effort by default.",
    features: [],
    sourceUrl: "https://dev.meta.ai/docs/models",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    provider: "meta",
    model: "muse-ember-1.1",
    tasks: ["Writing", "Practice"],
    effort: { light: "minimal", full: "low" },
    recommended: true,
    badge: "Newer, cheaper Ember",
    tooltip:
      "Meta recommends Ember 1.1 for new work, it has no long-context price premium, and its limits are 150 requests and 3,000,000 tokens per minute.",
    features: [],
    sourceUrl: "https://dev.meta.ai/docs/pricing-rate-limits",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    provider: "meta",
    model: "muse-ember-1.0",
    tasks: ["Writing", "Practice"],
    // Meta recommends Ember 1.1 for new work.
    retiredFor: ["Writing", "Practice"],
    effort: { light: "minimal", full: "low" },
    recommended: false,
    badge: "For latency-sensitive turns",
    tooltip:
      "Meta's model guide suggests it for latency-sensitive turns, and Meta publishes no speed figures for it.",
    features: [],
    sourceUrl: "https://dev.meta.ai/docs/choose-a-model",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    provider: "meta",
    model: "muse-voice-transcribe-1.0",
    tasks: ["Dictation"],
    recommended: false,
    badge: "Live speech to text",
    tooltip: "It streams for up to 60 minutes per session.",
    features: ["live", "after-stop"],
    languages: MUSE_LANGUAGES,
    sourceUrl: "https://dev.meta.ai/docs/speech-to-text",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    provider: "gemini-compatible",
    model: "gemini-3.8-flash",
    tasks: ["Writing", "Practice"],
    // "minimal" is refused: https://ai.google.dev/gemini-api/docs/thinking
    effort: { light: "low", full: "low" },
    recommended: false,
    badge: "",
    tooltip: "The verified provider facts sheet lists this model for text tasks.",
    features: [],
    sourceUrl: "https://ai.google.dev/gemini-api/docs/models",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    provider: "gemini-compatible",
    model: "gemini-4-hydrogen",
    tasks: ["Writing", "Practice"],
    effort: { light: "low", full: "low" },
    recommended: false,
    badge: "",
    tooltip: "The verified provider facts sheet lists this model for text tasks.",
    features: [],
    sourceUrl: "https://ai.google.dev/gemini-api/docs/models",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    provider: "groq",
    model: "qwen/qwen3.8-27b",
    tasks: ["Writing", "Practice"],
    recommended: false,
    badge: "",
    tooltip: "Groq lists Qwen 3.8 27B as an available chat model.",
    features: [],
    sourceUrl: "https://console.groq.com/docs/models",
    verifiedAt: "2026-11-21",
    verified: true,
  },
  {
    provider: "openai",
    model: "gpt-6-luna",
    tasks: ["Writing", "Practice"],
    // Its page lists efforts from "none" to "max" and no temperature.
    effort: { light: "low", full: "low" },
    noTemperature: true,
    recommended: false,
    badge: "",
    tooltip: "OpenAI names gpt-6-luna its lowest-cost and fastest text model.",
    features: [],
    sourceUrl: "https://developers.openai.com/api/docs/models/gpt-6-luna",
    verifiedAt: "2026-12-26",
    verified: true,
  },
  {
    provider: "openai",
    model: "gpt-4.1-mini",
    tasks: ["Writing", "Practice"],
    // OpenAI shuts it down on January 14, 2027 and names gpt-6-luna instead:
    // https://developers.openai.com/api/docs/deprecations
    retiredFor: ["Writing", "Practice"],
    effort: "never",
    recommended: false,
    badge: "",
    tooltip: "OpenAI lists GPT-4.1 mini as an available text model.",
    features: [],
    sourceUrl: "https://platform.openai.com/docs/models/gpt-4.1-mini",
    verifiedAt: "2026-11-21",
    verified: true,
  },
  {
    provider: "cerebras",
    model: "gpt-oss-120b",
    tasks: ["Writing", "Practice"],
    recommended: false,
    badge: "",
    tooltip: "Cerebras lists GPT-OSS 120B and supports strict structured outputs for it.",
    features: [],
    sourceUrl: "https://inference-docs.cerebras.ai/models/overview",
    verifiedAt: "2026-11-21",
    verified: true,
  },
  {
    provider: "mistral",
    model: "mistral-small-latest",
    tasks: ["Writing", "Practice"],
    // Knows only "none" and "high": https://docs.mistral.ai/inference/conversations/reasoning
    effort: "never",
    recommended: false,
    badge: "",
    tooltip: "Mistral lists Mistral Small as an available chat model.",
    features: [],
    sourceUrl: "https://docs.mistral.ai/inference/conversations/chat-completion",
    verifiedAt: "2026-11-21",
    verified: true,
  },
  {
    provider: "deepseek",
    model: "deepseek-flash",
    tasks: ["Writing", "Practice"],
    // Thinks at "high" by default: https://api-docs.deepseek.com/guides/thinking_mode
    effort: { light: "low", full: "low" },
    recommended: false,
    badge: "",
    tooltip: "DeepSeek lists deepseek-flash as an available chat model.",
    features: [],
    sourceUrl: "https://api-docs.deepseek.com/api/create-chat-completion/",
    verifiedAt: "2026-11-21",
    verified: true,
  },
];

export const MODEL_SCREEN: Readonly<Record<string, ModelScreenInfo>> = {
  "groq:whisper-large-v3-turbo": { name: "Whisper Large v3 Turbo" },
  "groq:whisper-large-v3": { name: "Whisper Large v3" },
  "soniox:stt-async-v6": { name: "Soniox Async" },
  "soniox:stt-rt-v6": { name: "Soniox Real-time" },
  "elevenlabs:scribe_v3": { name: "Scribe v3" },
  "elevenlabs:scribe_v3_live": { name: "Scribe v3 Live" },
  "vercel:microsoft/mai-transcribe-2.5": { name: "MAI-Transcribe 2.5" },
  "vercel:microsoft/mai-transcribe-2-streaming": { name: "MAI-Transcribe 2 Streaming" },
  "vercel:meta/muse-ember-1.1": { name: "Muse Ember 1.1", recommendations: { Writing: "Low cost", Practice: "Low cost" } },
  "vercel:openai/gpt-oss-120b": { name: "GPT-OSS 120B" },
  "openai:gpt-transcribe": { name: "GPT-Transcribe" },
  "mistral:voxtral-mini-transcribe-3-1": { name: "Voxtral Mini Transcribe 3.1", preview: true },
  "gemini-compatible:gemini-transcribe-1": { name: "Gemini Transcribe 1" },
  "groq:openai/gpt-oss-20b": { name: "GPT-OSS 20B" },
  "groq:openai/gpt-oss-120b": { name: "GPT-OSS 120B", recommendations: { Writing: "Fast and cheap", Practice: "Good quality" } },
  "groq:qwen/qwen3.8-27b": { name: "Qwen 3.8 27B", preview: true },
  "openrouter:openai/gpt-oss-120b": { name: "GPT-OSS 120B" },
  "openrouter:openai/gpt-oss-20b": { name: "GPT-OSS 20B" },
  "openrouter:meta/muse-ember-1.1": { name: "Muse Ember 1.1", recommendations: { Writing: "Low cost", Practice: "Low cost" } },
  "openrouter:meta/muse-spark-1.3": { name: "Muse Spark 1.3" },
  "openrouter:meta/muse-voice-transcribe-1.0": { name: "Muse Voice Transcribe" },
  "meta:muse-spark-1.3": { name: "Muse Spark 1.3" },
  "meta:muse-ember-1.1": { name: "Muse Ember 1.1", recommendations: { Writing: "Low cost", Practice: "Low cost" } },
  "meta:muse-ember-1.0": { name: "Muse Ember 1.0" },
  "meta:muse-voice-transcribe-1.0": { name: "Muse Voice Transcribe" },
  "gemini-compatible:gemini-3.8-flash": { name: "Gemini 3.8 Flash" },
  "gemini-compatible:gemini-4-hydrogen": { name: "Gemini 4 Hydrogen" },
  "openai:gpt-6-luna": { name: "gpt-6-luna" },
  "openai:gpt-4.1-mini": { name: "GPT-4.1 mini" },
  "cerebras:gpt-oss-120b": { name: "GPT-OSS 120B" },
  "mistral:mistral-small-latest": { name: "Mistral Small" },
  "deepseek:deepseek-flash": { name: "DeepSeek Flash" },
};

// Up to two models gloss suggests for each provider and task, best first. Writing
// follows gloss's own tests (docs/models.md): Muse Ember 1.1, then GPT-OSS 120B,
// where the provider has them. Practice and Answers follow the defaults of those
// tasks. A provider without a tested model gets the small, fast one its own page
// names; the place in this list says nothing about quality.
export type RecommendedTask = ModelTask | "Answers";
export const MAX_RECOMMENDED = 2;

const forText = (...models: string[]) => ({ Writing: models, Practice: models, Answers: models });

export const RECOMMENDED_MODELS: Readonly<Record<ProviderId, Partial<Record<RecommendedTask, readonly string[]>>>> = {
  soniox: { Dictation: ["stt-rt-v6", "stt-async-v6"] },
  elevenlabs: { Dictation: ["scribe_v3_live", "scribe_v3"] },
  vercel: {
    Dictation: ["microsoft/mai-transcribe-2-streaming", "microsoft/mai-transcribe-2.5"],
    ...forText("meta/muse-ember-1.1", "openai/gpt-oss-120b"),
  },
  groq: { Dictation: ["whisper-large-v3-turbo", "whisper-large-v3"], ...forText("openai/gpt-oss-120b") },
  openrouter: {
    Dictation: ["meta/muse-voice-transcribe-1.0"],
    ...forText("meta/muse-ember-1.1", "openai/gpt-oss-120b"),
  },
  meta: { Dictation: ["muse-voice-transcribe-1.0"], ...forText("muse-ember-1.1") },
  openai: { Dictation: ["gpt-transcribe"], ...forText("gpt-6-luna") },
  "gemini-compatible": { Dictation: ["gemini-transcribe-1"], ...forText("gemini-4-hydrogen") },
  // Mistral 5 Nano is smaller, but in preview, and its page does not say how to
  // keep its reasoning short.
  mistral: { Dictation: ["voxtral-mini-transcribe-3-1"], ...forText("mistral-small-latest") },
  cerebras: forText("gpt-oss-120b"),
  deepseek: forText("deepseek-flash"),
};

/** The place of a model among the suggestions of its provider, from 1. */
export function recommendedPlace(provider: ProviderId, model: string, task: RecommendedTask): number | undefined {
  const place = RECOMMENDED_MODELS[provider]?.[task]?.indexOf(model) ?? -1;
  return place < 0 ? undefined : place + 1;
}

export type ProviderKind = "Text" | "Dictation";

/** What gloss can do with a provider, text first. The person's own servers are
 * not in the catalog: gloss sends them text only. */
export function providerKinds(provider: ProviderId): ProviderKind[] {
  const known = getProviderDescriptor(provider);
  if (!known) return ["Text"];
  return [...(known.chat ? ["Text" as const] : []), ...(known.speech ? ["Dictation" as const] : [])];
}

/** The address a recording goes to, or null when the provider takes none. */
export function speechAddress(provider: ProviderId, model: string): string | null {
  const url = getProviderDescriptor(provider)?.speech?.url;
  if (!url) return null;
  if (!url.includes("{model}")) return url;
  // The name becomes a part of the address, so it must not be able to change it.
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(model) ? url.replace("{model}", model) : null;
}

export function getModelScreenInfo(provider: ProviderId, model: string): ModelScreenInfo {
  return MODEL_SCREEN[`${provider}:${model}`] ?? { name: model };
}

export function getProviderDescriptor(provider: ProviderId): ProviderDescriptor | undefined {
  return PROVIDER_CATALOG.find((descriptor) => descriptor.id === provider);
}

export function isRetiredFor(provider: ProviderId, model: string, task: ModelTask): boolean {
  return getModelDescriptor(provider, model)?.retiredFor?.includes(task) ?? false;
}

export function getModelDescriptor(provider: ProviderId, model: string): ModelDescriptor | undefined {
  return MODEL_CATALOG.find((descriptor) => descriptor.provider === provider && descriptor.model === model);
}

// Up to this output limit, even low effort can leave no room for the answer.
const SMALL_OUTPUT_LIMIT = 2048;

// The effort to send; undefined sends none and keeps the provider's default.
// A catalogued model gets its own pair, nothing, or what the role asks. A model
// gloss does not know is asked for "low", which every provider with this setting
// documents: its own default may think until the output limit is gone. If the
// model refuses, the request is repeated without it (see chat-request.ts).
export function reasoningEffortFor(
  provider: ProviderId, model: string, maxTokens: number, requested?: ReasoningEffort,
): ReasoningEffort | undefined {
  // A server at the person's own address picks its own effort when none is
  // named, and a long think makes a dictation miss its time.
  if (provider === "custom") return "low";
  // A program on the person's computer: nothing is known about its settings.
  if (!getProviderDescriptor(provider)?.chat) return undefined;
  const known = getModelDescriptor(provider, model);
  // A preset of the person decides for itself.
  if (!known) return isPresetModel(model) ? requested : "low";
  if (known.effort === "never") return undefined;
  if (!known.effort) return requested;
  const light = requested === "minimal" || requested === "low";
  return light || maxTokens <= SMALL_OUTPUT_LIMIT ? known.effort.light : known.effort.full;
}
