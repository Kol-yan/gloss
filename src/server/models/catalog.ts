// Catalog of model providers and their models for the keys-and-models settings.
// It is data only: no network call and no adapter code lives here.
//
// Visible model facts come from the verified provider facts sheet, read on
// November 17, 2026. Unverified visible facts stay empty and their entries
// carry verified: false.
// Recommendations are not written here. The sheet records that no model's
// quality has been measured on gloss tasks, so the owner decides `recommended`
// after a measurement.

export const CATALOG_VERIFIED_AT = "2026-11-17";

export type ProviderId = string;

// The section a provider is listed under. A provider that serves both speech
// and text is listed under its text models; its speech entries say so.
export type ProviderGroup = "Dictation" | "Text";

// Dictation is speech. Writing covers the fast text roles (checks, cleanup of
// dictation). Practice covers the smart text roles (judging answers).
export type ModelTask = "Dictation" | "Writing" | "Practice";

// Only dictation models carry features. "live" streams while the person
// speaks; "after-stop" transcribes once they stop.
export type DictationFeature = "live" | "after-stop";

export interface ProviderDescriptor {
  readonly id: ProviderId;
  readonly name: string;
  readonly group: ProviderGroup;
  readonly protocol: "openai-compatible" | "openrouter-compatible" | "unknown";
  readonly usageFormat: "openai" | "openrouter" | "unknown";
  readonly recommended: boolean;
  // A short label of at most four words; empty when unverified.
  readonly badge: string;
  // The fixed address the provider's API is called at. Absent until verified.
  readonly baseUrl?: string;
  // False keeps the provider out of the selection until it is verified.
  readonly enabled: boolean;
  readonly sourceUrl: string;
  readonly verifiedAt: string;
  readonly verified: boolean;
}

export interface ModelDescriptor {
  readonly provider: ProviderId;
  // The provider's own model identifier.
  readonly model: string;
  readonly tasks: readonly ModelTask[];
  readonly recommended: boolean;
  // A short label of at most four words; empty when unverified.
  readonly badge: string;
  // One sentence; empty when unverified.
  readonly tooltip: string;
  readonly features: readonly DictationFeature[];
  readonly sourceUrl: string;
  readonly verifiedAt: string;
  readonly verified: boolean;
}

export const PROVIDER_CATALOG: readonly ProviderDescriptor[] = [
  {
    id: "groq",
    name: "Groq",
    group: "Text",
    protocol: "openai-compatible",
    usageFormat: "openai",
    recommended: false,
    badge: "Fast text inference",
    baseUrl: "https://api.groq.com/openai/v1",
    enabled: true,
    sourceUrl: "https://console.groq.com/docs/models",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    group: "Text",
    protocol: "openrouter-compatible",
    usageFormat: "openrouter",
    recommended: false,
    badge: "Routes to many providers",
    baseUrl: "https://openrouter.ai/api/v1",
    enabled: true,
    sourceUrl: "https://openrouter.ai/docs/guides/routing/provider-selection",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    id: "meta",
    name: "Meta",
    group: "Dictation",
    protocol: "openai-compatible",
    usageFormat: "openai",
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
    group: "Text",
    protocol: "openai-compatible",
    usageFormat: "unknown",
    recommended: false,
    badge: "",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    enabled: true,
    sourceUrl: "https://ai.google.dev/gemini-api/docs/openai",
    verifiedAt: "2026-11-18",
    verified: true,
  },
];

export const MODEL_CATALOG: readonly ModelDescriptor[] = [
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
    model: "meta/muse-spark-1.3",
    tasks: ["Practice"],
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
    sourceUrl: "https://openrouter.ai/meta/muse-voice-transcribe-1.0",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    provider: "meta",
    model: "muse-spark-1.3",
    tasks: ["Practice"],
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
    model: "muse-ember-1.0",
    tasks: ["Writing"],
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
    badge: "Russian not listed",
    tooltip:
      "It streams for up to 60 minutes per session, but Meta's 25 listed languages do not include Russian.",
    features: ["live", "after-stop"],
    sourceUrl: "https://dev.meta.ai/docs/speech-to-text",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    provider: "gemini-compatible",
    model: "gemini-3.8-flash",
    tasks: ["Practice"],
    recommended: false,
    badge: "",
    tooltip: "The verified provider facts sheet lists this model for smart text tasks.",
    features: [],
    sourceUrl: "https://ai.google.dev/gemini-api/docs/models",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
  {
    provider: "gemini-compatible",
    model: "gemini-4-hydrogen",
    tasks: ["Practice"],
    recommended: false,
    badge: "",
    tooltip: "The verified provider facts sheet lists this model for smart text tasks.",
    features: [],
    sourceUrl: "https://ai.google.dev/gemini-api/docs/models",
    verifiedAt: CATALOG_VERIFIED_AT,
    verified: true,
  },
];

export function getProviderDescriptor(provider: ProviderId): ProviderDescriptor | undefined {
  return PROVIDER_CATALOG.find((descriptor) => descriptor.id === provider);
}

export function getModelDescriptor(provider: ProviderId, model: string): ModelDescriptor | undefined {
  return MODEL_CATALOG.find((descriptor) => descriptor.provider === provider && descriptor.model === model);
}
