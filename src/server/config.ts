// Server configuration. Parsed lazily from the environment so that importing
// this module (for example while Next collects route modules at build time)
// never reads secrets and never throws.
import { z } from "zod";
import type { QuotaKind } from "@/shared/contracts";
import { FAST_MODEL_DEFAULT } from "./models/prices";
import { validateLocalAddress } from "./models/local-address";

export const QUOTA_PROFILE_NAMES = ["guest", "local", "pilot", "judge", "owner"] as const;
export type QuotaProfileName = (typeof QUOTA_PROFILE_NAMES)[number];
export const QuotaProfileNameSchema = z.enum(QUOTA_PROFILE_NAMES);

export type QuotaLimits = Record<QuotaKind, number>;

// One round prepares at most eight words. A word usually takes three requests
// (generation, its check, a translation) and up to seven when a candidate is
// rejected, so this is the most one full round is expected to spend.
export const PRACTICE_UNITS_PER_ROUND = 56;
const TASKS_PER_ROUND = 8;
const practiceRounds = (rounds: number) => rounds * PRACTICE_UNITS_PER_ROUND;

// Daily per-learner limits. proofread/detect/evaluate/practice count
// operations; asrSeconds counts seconds of audio. Checking the learner's
// writing (detect) and preparing practice never use each other's allowance.
export const QUOTA_PROFILES: Record<QuotaProfileName, QuotaLimits> = {
  guest: { proofread: 30, detect: 30, evaluate: 3, practice: practiceRounds(2), asrSeconds: 300 },
  // The local-only guest profile is available only on the operator's loopback
  // server. Its open answers cover the same five rounds as its practice units:
  // a round holds eight tasks, and any of them can ask for the learner's own words.
  local: { proofread: 30, detect: 150, evaluate: 5 * TASKS_PER_ROUND, practice: practiceRounds(5), asrSeconds: 300 },
  pilot: { proofread: 20, detect: 100, evaluate: 12, practice: practiceRounds(5), asrSeconds: 180 },
  judge: { proofread: 30, detect: 30, evaluate: 30, practice: practiceRounds(5), asrSeconds: 300 },
  owner: { proofread: 200, detect: 200, evaluate: 100, practice: practiceRounds(10), asrSeconds: 1800 },
};

export function quotaLimits(profile: QuotaProfileName): QuotaLimits {
  return QUOTA_PROFILES[profile];
}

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
  BYOK_TRUST_PROXY_HEADERS: z.preprocess(blankAsUndefined, z.stringbool().default(false)),
  TURNSTILE_SITE_KEY: optionalText,
  TURNSTILE_SECRET_KEY: optionalText,
  TURNSTILE_ACTION: optionalText,
  TURNSTILE_HOSTNAME: optionalText,
  TELEGRAM_BOT_TOKEN: optionalText,
  TELEGRAM_CHAT_ID: optionalText,
  GUEST_DAILY_IP_LIMIT: z.preprocess(blankAsUndefined, z.coerce.number().int().min(1).max(50).optional()),
  DESKTOP_GUEST_HOURLY_LIMIT: z.preprocess(blankAsUndefined, z.coerce.number().int().min(1).max(1000).default(20)),
  DESKTOP_GUEST_HOURLY_IP_LIMIT: z.preprocess(blankAsUndefined, z.coerce.number().int().min(1).max(1000).default(3)),
  GUEST_DAILY_PRACTICE_SESSIONS: z.preprocess(blankAsUndefined, z.coerce.number().int().min(0).max(3).default(3)),
  MODEL_MAX_INPUT_CHARS: z.preprocess(blankAsUndefined, z.coerce.number().int().min(1).max(100_000).default(100_000)),
  OWNER_FUNDED_UNTIL: z.preprocess(blankAsUndefined, z.iso.datetime({ offset: true }).optional()),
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
  DAILY_BUDGET_USD: z.preprocess(
    blankAsUndefined,
    z.coerce.number().finite().min(0).max(100_000).default(5),
  ),
  PERIOD_BUDGET_USD: z.preprocess(blankAsUndefined, z.coerce.number().finite().min(0).max(100_000).default(25)),
  GLOSSY_DATABASE_PATH: z.preprocess(
    blankAsUndefined,
    z.string().trim().default("./data/glossy.db"),
  ),
  GLOSSY_PUBLIC_URL: z.preprocess(
    blankAsUndefined,
    z.url({ protocol: /^https?$/ }).default("http://localhost:3000"),
  ),
  GLOSSY_MODEL_MOCK: z.preprocess(blankAsUndefined, z.stringbool().default(false)),
  GLOSS_LOCAL_GUEST_ACCESS: z.preprocess(blankAsUndefined, z.stringbool().default(false)),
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
  // The one switch that brings the hosted demo back (onboarding, editor, practice and guest sign-in).
  GLOSS_DEMO_ROUTES: z.preprocess(blankAsUndefined, z.stringbool().default(false)),
});

const GUEST_DAILY_IP_LIMIT_DEFAULT = 3;
const LOCAL_GUEST_DAILY_LIMIT = 50;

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
  // Only enable behind a proxy that overwrites the client-IP header.
  byokTrustProxyHeaders: boolean;
  turnstile: { siteKey?: string; secretKey?: string; action?: string; hostname?: string };
  guestDailyIpLimit: number;
  desktopGuestHourlyLimit: number;
  desktopGuestHourlyIpLimit: number;
  guestDailyPracticeSessions: number;
  modelMaxInputChars: number;
  ownerFundedUntil?: string;
  // Owner's existing Telegram bot; both values are needed to send an alert.
  spendAlertTelegram?: { botToken: string; chatId: string };
  // Env-level kill switch. The runtime switch lives in the settings table.
  aiEnabled: boolean;
  practiceGenerationTier: "fast" | "smart";
  practiceGenerationMaxCostMicros: number;
  practiceOutputMaxCostMicros: number;
  dailyBudgetUsd: number;
  // Integer micro-dollars; the unit all budget arithmetic uses.
  dailyBudgetMicros: number;
  periodBudgetMicros: number;
  databasePath: string;
  // Base URL without a trailing slash.
  publicUrl: string;
  // Explicit opt-in for single-user guest access on a loopback public URL.
  localGuestAccess: boolean;
  // The desktop app's private, single-computer server mode. Unlike local
  // guest access, this has one stable learner and no guest enrollment quotas.
  embeddedLocalMode: boolean;
  // Model servers in the operator's own network that learners may choose.
  localModelAddresses: string[];
  // Explicit opt-in that shows the demo pages and allows guest enrollment on a public site.
  demoRoutes: boolean;
  // Test-only: simulated model providers answer instead of the real ones (see
  // models/mock-provider.ts). Off unless GLOSSY_MODEL_MOCK=true.
  modelMock: boolean;
}

export function isLocalGuestAccessActive(config: AppConfig): boolean {
  if (!config.localGuestAccess || config.turnstile.siteKey || config.turnstile.secretKey) return false;
  try {
    const hostname = new URL(config.publicUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return ["127.0.0.1", "localhost", "::1"].includes(hostname);
  } catch {
    return false;
  }
}

// The public site is a landing page: the demo pages and guest enrollment stay off
// unless GLOSS_DEMO_ROUTES is set. A private loopback server (the desktop engine or
// the owner's own server with local guest access) keeps working without the switch.
export function isDemoEnabled(config: AppConfig): boolean {
  return config.demoRoutes || isEmbeddedLocalModeActive(config) || isLocalGuestAccessActive(config);
}

export function isEmbeddedLocalModeActive(config: AppConfig): boolean {
  if (!config.embeddedLocalMode) return false;
  try {
    const hostname = new URL(config.publicUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return ["127.0.0.1", "localhost", "::1"].includes(hostname);
  } catch {
    return false;
  }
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
    byokTrustProxyHeaders: v.BYOK_TRUST_PROXY_HEADERS,
    turnstile: { siteKey: v.TURNSTILE_SITE_KEY, secretKey: v.TURNSTILE_SECRET_KEY,
      action: v.TURNSTILE_ACTION, hostname: v.TURNSTILE_HOSTNAME },
    guestDailyIpLimit: v.GUEST_DAILY_IP_LIMIT ?? GUEST_DAILY_IP_LIMIT_DEFAULT,
    desktopGuestHourlyLimit: v.DESKTOP_GUEST_HOURLY_LIMIT,
    desktopGuestHourlyIpLimit: v.DESKTOP_GUEST_HOURLY_IP_LIMIT,
    guestDailyPracticeSessions: v.GUEST_DAILY_PRACTICE_SESSIONS,
    modelMaxInputChars: v.MODEL_MAX_INPUT_CHARS,
    ownerFundedUntil: v.OWNER_FUNDED_UNTIL ? new Date(v.OWNER_FUNDED_UNTIL).toISOString() : undefined,
    spendAlertTelegram: v.TELEGRAM_BOT_TOKEN && v.TELEGRAM_CHAT_ID
      ? { botToken: v.TELEGRAM_BOT_TOKEN, chatId: v.TELEGRAM_CHAT_ID }
      : undefined,
    aiEnabled: v.AI_ENABLED,
    practiceGenerationTier: v.PRACTICE_GENERATION_TIER,
    practiceGenerationMaxCostMicros: v.PRACTICE_GENERATION_MAX_COST_MICROS,
    practiceOutputMaxCostMicros: v.PRACTICE_OUTPUT_MAX_COST_MICROS,
    dailyBudgetUsd: v.DAILY_BUDGET_USD,
    dailyBudgetMicros: Math.round(v.DAILY_BUDGET_USD * 1_000_000),
    periodBudgetMicros: Math.round(v.PERIOD_BUDGET_USD * 1_000_000),
    databasePath: v.GLOSSY_DATABASE_PATH,
    publicUrl: v.GLOSSY_PUBLIC_URL.replace(/\/+$/, ""),
    localGuestAccess: v.GLOSS_LOCAL_GUEST_ACCESS,
    embeddedLocalMode: v.GLOSSY_EMBEDDED_LOCAL_MODE,
    localModelAddresses: v.GLOSS_LOCAL_MODEL_ADDRESSES,
    demoRoutes: v.GLOSS_DEMO_ROUTES,
    modelMock: v.GLOSSY_MODEL_MOCK,
  };
  // On your own computer every new browser or private window is a new guest, and
  // the public cap would lock you out after the third one.
  if (v.GUEST_DAILY_IP_LIMIT === undefined && isLocalGuestAccessActive(config)) {
    config.guestDailyIpLimit = LOCAL_GUEST_DAILY_LIMIT;
  }
  return config;
}

// Reads process.env on every call (cheap) so tests and scripts can change it.
export function getConfig(): AppConfig {
  return loadConfig(process.env);
}
