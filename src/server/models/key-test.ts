// Tests a key with one call to its own provider: the models list, which every
// supported address documents. The key is sent to that address and nowhere else.
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { AiKeyResult } from "@/shared/ai-settings";
import type { KeyCheck } from "@/shared/contracts";
import { isConnectionKey } from "@/shared/provider-key";
import { getConfig } from "../config";
import { AiDisabledError, BudgetExhaustedError, QuotaExceededError } from "../errors";
import {
  ModelHttpError, ModelNoPrivateServiceError, ModelNotConfiguredError, ModelOutputError, ModelProviderPausedError,
  ModelQuotaError, ModelTimeoutError, ModelUnavailableError,
} from "./errors";
import { guardedAgents, type AgentPool } from "./connection";
import { isRequestLimit } from "./provider-answers";
import { getProviderDescriptor } from "./catalog";
import { isNonPublicAddress } from "./local-address";
import { screenProviderTestPath } from "./screen-providers";

export const KEY_FAILED_MESSAGE = "That key did not work.";
export const KEY_UNCHECKED_MESSAGE = "The provider could not complete the check right now.";
export const KEY_MODEL_ACCESS_MESSAGE = "This key cannot access the model.";
export const KEY_CREDIT_MESSAGE = "This provider has no credit available.";
export const KEY_PROVIDER_UNREACHABLE_MESSAGE = "This provider is unreachable right now.";
export const KEY_RATE_LIMIT_MESSAGE = "This provider is getting too many requests from this key.";
export const KEY_FORMAT_MESSAGE = "This model does not answer in the format gloss needs.";
export const KEY_NO_MODEL_MESSAGE = "This provider has no model gloss can test.";
export const KEY_BYOK_REQUIRED_MESSAGE = "Switch to your provider keys to test this key.";
export const KEY_BUDGET_MESSAGE = "The gloss model check is currently out of budget.";
export const KEY_AI_DISABLED_MESSAGE = "AI checks are turned off right now.";
const TEST_TIMEOUT_MS = 10_000;
const MAX_CUSTOM_MODELS = 8;

export { isNonPublicAddress };

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
export type HostResolver = (host: string) => Promise<string[]>;

// A custom address must be a public https address: no credentials, no local
// or private host names, no address literals of any kind. The host is
// normalised first, so a trailing dot cannot hide a local name.
export function validateCustomAddress(raw: string): string | null {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  if (url.port && url.port !== "443") return null;
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host || host.startsWith("[") || isIP(host) !== 0 || /^[\d.x]+$/i.test(host) || !host.includes(".")) return null;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") ||
    host.endsWith(".localdomain") || host.endsWith(".lan") || host.endsWith(".home.arpa")) return null;
  return `https://${host}${url.pathname.replace(/\/+$/, "")}`;
}

export const defaultResolver: HostResolver = async (host) =>
  (await dnsLookup(host, { all: true })).map((entry) => entry.address);

async function resolvesPublic(host: string, resolver: HostResolver): Promise<boolean> {
  try {
    const addresses = await resolver(host);
    return addresses.length > 0 && addresses.every((address) => !isNonPublicAddress(address));
  } catch { return false; }
}

const customAgents = guardedAgents();

// The connection uses the address checked by this resolver, and rejects the
// request if any current DNS answer is private or reserved.
export function createPinnedCustomFetcher(resolver: HostResolver = defaultResolver): Fetcher {
  return createPinnedFetcher(resolver, ["https:"], (address) => !isNonPublicAddress(address),
    resolver === defaultResolver ? customAgents : guardedAgents());
}

export function createPinnedFetcher(
  resolver: HostResolver,
  protocols: readonly string[],
  allowed: (address: string, protocol: string) => boolean,
  agents: AgentPool,
): Fetcher {
  return async (url, init) => {
    const target = new URL(url);
    if (!protocols.includes(target.protocol) || !["GET", "POST"].includes(init.method ?? "GET") ||
      (init.body !== undefined && init.body !== null && typeof init.body !== "string")) {
      throw new TypeError("Unsupported custom provider request");
    }
    const refuse = () => new Error("Address is not allowed");
    // An open connection is used again without a lookup, so the address is
    // checked here for every request, and a new connection goes to it.
    const literal = target.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(literal) !== 0 ? [literal] : await withSignal(resolver(target.hostname), init.signal);
    if (!addresses.length || !addresses.every((address) => allowed(address, target.protocol))) throw refuse();
    return new Promise<Response>((resolve, reject) => {
      const request = (target.protocol === "https:" ? httpsRequest : httpRequest)(target, {
        method: init.method ?? "GET",
        headers: Object.fromEntries(new Headers(init.headers).entries()),
        signal: init.signal ?? undefined,
        agent: agents(target.protocol),
        lookup: (_host, lookupOptions, callback) => {
          // Newer Node versions ask for every address (all: true).
          if ((lookupOptions as { all?: boolean }).all) {
            (callback as unknown as (e: Error | null, a: { address: string; family: number }[]) => void)(
              null, addresses.map((address) => ({ address, family: isIP(address) })));
            return;
          }
          callback(null, addresses[0]!, isIP(addresses[0]!));
        },
      }, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size <= 256_000) chunks.push(chunk);
        });
        response.on("end", () => {
          const headers = new Headers();
          for (const [name, value] of Object.entries(response.headers ?? {})) {
            if (Array.isArray(value)) for (const item of value) headers.append(name, item);
            else if (value !== undefined) headers.set(name, String(value));
          }
          resolve(new Response(Buffer.concat(chunks), { status: response.statusCode ?? 502, headers }));
        });
        response.on("error", reject);
      });
      // The address an open connection was made to is checked again as well.
      request.on("socket", (socket) => {
        const address = socket.remoteAddress?.replace(/^::ffff:(?=\d+\.)/i, "");
        if (address && !allowed(address, target.protocol)) request.destroy(refuse());
      });
      request.on("error", reject);
      if (typeof init.body === "string") request.write(init.body);
      request.end();
    });
  };
}

/** A lookup that hangs must not outlive the time limit of its request. */
function withSignal<T>(work: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason as Error);
    if (signal.aborted) { work.catch(() => undefined); stop(); return; }
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

export interface TestOptions {
  address?: string;
  fetcher?: Fetcher;
  resolver?: HostResolver;
}

export interface TestOutcome {
  ok: boolean;
  message?: string;
  // Model ids a custom address listed; empty for fixed providers.
  models?: string[];
}

// Provider response bodies are intentionally absent from the UI. The status and
// the documented code give the person one short true reason.
export function keyCheckFailureMessage(error: unknown): string {
  if (error instanceof ModelNoPrivateServiceError) return error.reason;
  if (error instanceof ModelProviderPausedError) return KEY_RATE_LIMIT_MESSAGE;
  if (error instanceof ModelQuotaError) {
    return isRequestLimit(error.status, error.answerCode) ? KEY_RATE_LIMIT_MESSAGE : KEY_CREDIT_MESSAGE;
  }
  if (error instanceof ModelUnavailableError && error.answerCode === "model_not_available") return KEY_MODEL_ACCESS_MESSAGE;
  if (error instanceof ModelHttpError) {
    if (error.status === 401) return KEY_FAILED_MESSAGE;
    if (error.status === 402) return KEY_CREDIT_MESSAGE;
    if (error.status === 403 || error.status === 404) return KEY_MODEL_ACCESS_MESSAGE;
    if (error.status === 429) return KEY_RATE_LIMIT_MESSAGE;
    if (error.status === 400 || error.status === 422) return KEY_FORMAT_MESSAGE;
    if (error.status === 498 || error.status >= 500) return KEY_PROVIDER_UNREACHABLE_MESSAGE;
  }
  if (error instanceof ModelOutputError) return KEY_FORMAT_MESSAGE;
  if (error instanceof ModelNotConfiguredError) return KEY_MODEL_ACCESS_MESSAGE;
  if (error instanceof ModelTimeoutError) return KEY_PROVIDER_UNREACHABLE_MESSAGE;
  if (error instanceof AiDisabledError) return KEY_AI_DISABLED_MESSAGE;
  if (error instanceof BudgetExhaustedError || error instanceof QuotaExceededError) return KEY_BUDGET_MESSAGE;
  return KEY_UNCHECKED_MESSAGE;
}

function modelIds(body: unknown): string[] {
  const list = (body as { data?: unknown })?.data;
  if (!Array.isArray(list)) return [];
  const ids = list.map((item) => (item as { id?: unknown })?.id)
    .filter((id): id is string => typeof id === "string" && /^[A-Za-z0-9@._:/-]{1,160}$/.test(id));
  return [...new Set(ids)].slice(0, MAX_CUSTOM_MODELS);
}

export async function testProviderKeyDetailed(provider: string, key: string, options: TestOptions = {}): Promise<TestOutcome> {
  if (!isConnectionKey(key)) return { ok: false, message: KEY_FAILED_MESSAGE };
  const custom = provider === "custom";
  const resolver = options.resolver ?? defaultResolver;
  let base: string | undefined;
  let testUrl: string | undefined;
  if (custom) {
    base = options.address ? validateCustomAddress(options.address) ?? undefined : undefined;
    if (base && !(await resolvesPublic(new URL(base).hostname, resolver))) base = undefined;
    if (base) testUrl = `${base}/models`;
  } else {
    const descriptor = getProviderDescriptor(provider);
    if (descriptor?.enabled && descriptor.verified && descriptor.baseUrl) {
      base = descriptor.baseUrl;
      testUrl = descriptor.keyTestUrl ?? `${base}${screenProviderTestPath(provider)}`;
    }
  }
  if (!base || !testUrl) return { ok: false, message: KEY_FAILED_MESSAGE };
  const fetcher = options.fetcher ?? (custom ? createPinnedCustomFetcher(resolver) : fetch);
  try {
    const response = await fetcher(testUrl, {
      method: "GET",
      redirect: "error",
      headers: { Authorization: `Bearer ${key.trim()}`, Accept: "application/json" },
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    if (response.ok && (provider !== "openrouter" || response.status === 200)) {
      if (!custom && provider === "openrouter") {
        try {
          const body = await response.json() as { data?: { limit_remaining?: unknown } };
          const remaining = body?.data?.limit_remaining;
          if (typeof remaining === "number" && remaining <= 0) {
            return { ok: false, message: KEY_CREDIT_MESSAGE };
          }
        } catch {
          // The endpoint's 200 status verifies the key. Only an explicit
          // exhausted credit value rejects it.
        }
      }
      if (!custom) return { ok: true };
      let models: string[] = [];
      try { models = modelIds(await response.json()); } catch { models = []; }
      return { ok: true, models };
    }
    // Google answers 400, not 401, to a key it does not know.
    if (response.status === 401 || (provider === "gemini-compatible" && response.status === 400)) {
      return { ok: false, message: KEY_FAILED_MESSAGE };
    }
    if (provider !== "openrouter" && (response.status === 403 || response.status === 404)) {
      return { ok: false, message: KEY_MODEL_ACCESS_MESSAGE };
    }
    if (response.status === 402) return { ok: false, message: KEY_CREDIT_MESSAGE };
    if (response.status === 429) return { ok: false, message: KEY_RATE_LIMIT_MESSAGE };
    if (response.status >= 500) return { ok: false, message: KEY_PROVIDER_UNREACHABLE_MESSAGE };
    return { ok: false, message: KEY_UNCHECKED_MESSAGE };
  } catch {
    return { ok: false, message: KEY_PROVIDER_UNREACHABLE_MESSAGE };
  }
}

/** Asks OpenRouter about a key from the website: its free key-information
 * request. Only a clear refusal is "rejected"; no answer is "unverified". */
export async function checkOpenRouterKey(key: string, options: TestOptions = {}): Promise<KeyCheck | "rejected"> {
  // The simulated provider knows every key, and a test never leaves the computer.
  if (getConfig().modelMock && !options.fetcher) return "valid";
  const outcome = await testProviderKeyDetailed("openrouter", key, options);
  if (outcome.ok) return "valid";
  if (outcome.message === KEY_FAILED_MESSAGE) return "rejected";
  return outcome.message === KEY_CREDIT_MESSAGE ? "no_credit" : "unverified";
}

export async function testProviderKey(provider: string, key: string, options: TestOptions = {}): Promise<AiKeyResult> {
  const outcome = await testProviderKeyDetailed(provider, key, options);
  return outcome.ok ? { ok: true } : { ok: false, message: outcome.message ?? KEY_FAILED_MESSAGE };
}
