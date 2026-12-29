// Server configuration. Parsed lazily from the environment so that importing
// this module (for example while Next collects route modules at build time)
// never reads secrets and never throws.
import { z } from "zod";
import { FAST_MODEL_DEFAULT } from "./models/prices";
import { validateLocalAddress } from "./models/local-address";

// `KEY=` in an env file means "unset", not "empty string".
const blankAsUndefined = (value: unknown) =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

const optionalText = z.preprocess(blankAsUndefined, z.string().trim().optional());

// OpenRouter model ids and presets such as "@preset/name" or "vendor/model:floor".
const modelId = z.string().trim().regex(/^[A-Za-z0-9@._:~/+-]{1,200}$/, "invalid model id");
const optionalModelId = z.preprocess(blankAsUndefined, modelId.optional());

// USD per million tokens. Zero or negative would remove the cost bound.
const optionalPrice = z.preprocess(
  blankAsUndefined,
  z.coerce.number().finite().positive().max(1000).optional(),
);

const EnvSchema = z.object({
  META_API_KEY: optionalText,
  META_API_BASE_URL: z.preprocess(
    blankAsUndefined,
    z.url({ protocol: /^https?$/ }).default("https://api.meta.ai/v1"),
  ),
  META_TEXT_MODEL: z.preprocess(blankAsUndefined, z.string().trim().default("muse-spark-1.3")),
  META_ASR_MODEL: z.preprocess(
    blankAsUndefined,
    z.string().trim().default("muse-voice-transcribe-1.0"),
  ),
  OPENROUTER_API_KEY: optionalText,
  OPENROUTER_FAST_MODEL: optionalModelId,
  // Legacy name of OPENROUTER_FAST_MODEL, read only when the new one is unset.
  OPENROUTER_PROOFREAD_MODEL: optionalModelId,
  OPENROUTER_FAST_PRICE_IN_PER_M: optionalPrice,
  OPENROUTER_FAST_PRICE_OUT_PER_M: optionalPrice,
  MODEL_MAX_INPUT_CHARS: z.preprocess(blankAsUndefined, z.coerce.number().int().min(1).max(100_000).default(100_000)),
  AI_ENABLED: z.preprocess(blankAsUndefined, z.stringbool().default(true)),
  PRACTICE_GENERATION_TIER: z.preprocess(blankAsUndefined, z.enum(["fast", "smart"]).default("fast")),
  PRACTICE_GENERATION_MAX_COST_MICROS: z.preprocess(
    blankAsUndefined,
    z.coerce.number().int().min(1).max(1_000_000).default(50_000),
  ),
  PRACTICE_OUTPUT_MAX_COST_MICROS: z.preprocess(
    blankAsUndefined,
    z.coerce.number().int().min(1).max(1_000_000).default(50_000),
  ),
  GLOSSY_DATABASE_PATH: z.preprocess(
    blankAsUndefined,
    z.string().trim().default("./data/glossy.db"),
  ),
  GLOSSY_PUBLIC_URL: z.preprocess(
    blankAsUndefined,
    z.url({ protocol: /^https?$/ }).default("http://localhost:3000"),
  ),
  GLOSSY_MODEL_MOCK: z.preprocess(blankAsUndefined, z.stringbool().default(false)),
  GLOSS_LOCAL_GUEST_ACCESS: z.preprocess(blankAsUndefined, z.stringbool().optional()),
  // Addresses of model servers this server may call for its learners, separated
  // by commas. Empty means none: no visitor can reach the inner network.
  GLOSS_LOCAL_MODEL_ADDRESSES: z.preprocess(blankAsUndefined, z.string().optional().transform((value, context) => {
    const addresses = (value ?? "").split(",").map((item) => item.trim()).filter(Boolean).map(validateLocalAddress);
    if (addresses.includes(null)) {
      context.addIssue({ code: "custom", message: "use addresses such as http://127.0.0.1:11434/v1, separated by commas" });
      return z.NEVER;
    }
    return [...new Set(addresses as string[])];
  })),
  GLOSSY_EMBEDDED_LOCAL_MODE: z.preprocess(blankAsUndefined, z.stringbool().default(false)),
});

export interface AppConfig {
  meta: { apiKey?: string; baseUrl: string; textModel: string; asrModel: string };
  // The operator's OpenRouter account serves the fast tier. The prices are
  // USD per million tokens and bound the cost of the configured model or
  // preset; unset means the conservative default for gpt-oss-120b.
  openRouter: {
    apiKey?: string;
    fastModel: string;
    fastPriceInUsdPerM?: number;
    fastPriceOutUsdPerM?: number;
  };
  modelMaxInputChars: number;
  // Env-level kill switch. The runtime switch lives in the settings table.
  aiEnabled: boolean;
  practiceGenerationTier: "fast" | "smart";
  practiceGenerationMaxCostMicros: number;
  practiceOutputMaxCostMicros: number;
  databasePath: string;
  // Base URL without a trailing slash.
  publicUrl: string;
  // Sign in without a key on a loopback public URL, for a copy run from source.
  // On in `npm run dev`; a production build has to ask for it.
  localSignIn: boolean;
  // The desktop app's private, single-computer server mode. It has one stable
  // learner, and only the app signs a browser in.
  embeddedLocalMode: boolean;
  // Model servers in the operator's own network that learners may choose.
  localModelAddresses: string[];
  // Test-only: simulated model providers answer instead of the real ones (see
  // models/mock-provider.ts). Off unless GLOSSY_MODEL_MOCK=true.
  modelMock: boolean;
}

export function isLoopbackHost(host: string): boolean {
  try {
    const { hostname } = new URL(`http://${host}`);
    return ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
  } catch {
    return false;
  }
}

function hasLoopbackUrl(config: AppConfig): boolean {
  try {
    return isLoopbackHost(new URL(config.publicUrl).host);
  } catch {
    return false;
  }
}

export function isLocalSignInActive(config: AppConfig): boolean {
  return config.localSignIn && hasLoopbackUrl(config);
}

export function isEmbeddedLocalModeActive(config: AppConfig): boolean {
  return config.embeddedLocalMode && hasLoopbackUrl(config);
}

// Whether this server is somebody's own gloss: the engine of the Mac app or a
// copy run from source. Everywhere else, as on gloss.li, only the public pages
// answer: no app pages, no sessions and no model calls.
export function servesApp(config: AppConfig): boolean {
  return isEmbeddedLocalModeActive(config) || isLocalSignInActive(config);
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    // Name the variables only: values may be secrets.
    const problems = parsed.error.issues.map(
      (issue) => `${issue.path.join(".") || "env"}: ${issue.message}`,
    );
    throw new ConfigError(`Invalid configuration. ${problems.join("; ")}`);
  }
  const v = parsed.data;
  const config: AppConfig = {
    meta: {
      apiKey: v.META_API_KEY,
      baseUrl: v.META_API_BASE_URL.replace(/\/+$/, ""),
      textModel: v.META_TEXT_MODEL,
      asrModel: v.META_ASR_MODEL,
    },
    openRouter: {
      apiKey: v.OPENROUTER_API_KEY,
      fastModel: v.OPENROUTER_FAST_MODEL ?? v.OPENROUTER_PROOFREAD_MODEL ?? FAST_MODEL_DEFAULT,
      fastPriceInUsdPerM: v.OPENROUTER_FAST_PRICE_IN_PER_M,
      fastPriceOutUsdPerM: v.OPENROUTER_FAST_PRICE_OUT_PER_M,
    },
    modelMaxInputChars: v.MODEL_MAX_INPUT_CHARS,
    aiEnabled: v.AI_ENABLED,
    practiceGenerationTier: v.PRACTICE_GENERATION_TIER,
    practiceGenerationMaxCostMicros: v.PRACTICE_GENERATION_MAX_COST_MICROS,
    practiceOutputMaxCostMicros: v.PRACTICE_OUTPUT_MAX_COST_MICROS,
    databasePath: v.GLOSSY_DATABASE_PATH,
    publicUrl: v.GLOSSY_PUBLIC_URL.replace(/\/+$/, ""),
    localSignIn: v.GLOSS_LOCAL_GUEST_ACCESS ?? env.NODE_ENV === "development",
    embeddedLocalMode: v.GLOSSY_EMBEDDED_LOCAL_MODE,
    localModelAddresses: v.GLOSS_LOCAL_MODEL_ADDRESSES,
    modelMock: v.GLOSSY_MODEL_MOCK,
  };
  return config;
}

// Reads process.env on every call (cheap) so tests and scripts can change it.
export function getConfig(): AppConfig {
  return loadConfig(process.env);
}
