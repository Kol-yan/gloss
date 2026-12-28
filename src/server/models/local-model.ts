// A model on the person's own computer: Ollama, LM Studio or any other program
// that speaks the OpenAI chat format. The Mac app may use any address of the
// person's own machine or network. A server may use only the addresses its
// operator listed in GLOSS_LOCAL_MODEL_ADDRESSES, so a visitor can never point
// it at something inside its network.
import type { DatabaseSync } from "node:sqlite";
import { LOCAL_NO_KEY, LOCAL_PROVIDER, type AiLocalAddress } from "@/shared/ai-settings";
import { isEmbeddedLocalModeActive, type AppConfig } from "../config";
import { guardedAgents } from "./connection";
import { ModelHttpError, ModelOutputError, ModelTimeoutError } from "./errors";
import type { LocalProblem } from "@/shared/local-model-copy";
import { createPinnedFetcher, defaultResolver, type Fetcher, type HostResolver, type TestOutcome } from "./key-test";
import { listStoredKeys, type StoredKeyInfo } from "./key-store";
import { isAllowedLocalIp, KNOWN_LOCAL_SERVERS, validateLocalAddress } from "./local-address";

export { LOCAL_PROVIDER };

// The first answer includes loading the model into memory. Kept below the Mac
// app's own 90-second limit, so the person sees this reason and not a dropped
// connection.
export const LOCAL_MODEL_TIMEOUT_MS = 75_000;
const LIST_TIMEOUT_MS = 10_000;
const MAX_LOCAL_MODELS = 40;
const MODEL_ID = /^[A-Za-z0-9@._:/-]{1,160}$/;
// Both programs list embedding models next to the ones that write text.
const NOT_A_TEXT_MODEL = /embed|rerank|whisper|(?:^|\/)(?:bge|all-minilm|tts)(?:-|$)/i;

export function localModelsAllowed(config: AppConfig): boolean {
  return isEmbeddedLocalModeActive(config) || config.localModelAddresses.length > 0;
}

// The one permission check. It runs when an address is added and again for
// every request, so taking an address off the list stops it at once.
export function allowedLocalAddress(raw: string | null | undefined, config: AppConfig): string | null {
  const address = raw ? validateLocalAddress(raw) : null;
  if (!address) return null;
  return isEmbeddedLocalModeActive(config) || config.localModelAddresses.includes(address) ? address : null;
}

export function localAddressChoices(config: AppConfig): AiLocalAddress[] {
  if (isEmbeddedLocalModeActive(config)) return KNOWN_LOCAL_SERVERS.map((server) => ({ ...server }));
  return config.localModelAddresses.map((address) => {
    const port = new URL(address).port;
    const known = KNOWN_LOCAL_SERVERS.find((server) => new URL(server.address).port === port);
    return { name: known?.name ?? new URL(address).host, address };
  });
}

export function localRoute(stored: readonly StoredKeyInfo[], config: AppConfig): { baseUrl: string; models: string[] } | undefined {
  const row = stored.find((item) => item.provider === LOCAL_PROVIDER);
  const baseUrl = allowedLocalAddress(row?.address, config);
  return row && baseUrl && baseUrl === row.address ? { baseUrl, models: row.models } : undefined;
}

export function storedLocalRoute(learnerId: string, db: DatabaseSync, config: AppConfig) {
  return localRoute(listStoredKeys(learnerId, { db }), config);
}

// Local servers need no key. The marker keeps the stored row in one shape and
// is never sent.
export function localAuthorization(key: string): Record<string, string> {
  return key === LOCAL_NO_KEY ? {} : { Authorization: `Bearer ${key}` };
}

export function isLocalKey(value: string): boolean {
  return /^[\x21-\x7e]{1,512}$/.test(value);
}

const localAgents = guardedAgents();

export function createLocalFetcher(resolver: HostResolver = defaultResolver): Fetcher {
  return createPinnedFetcher(resolver, ["http:", "https:"], isAllowedLocalIp,
    resolver === defaultResolver ? localAgents : guardedAgents());
}

export function isLocalTextModel(id: unknown): id is string {
  return typeof id === "string" && MODEL_ID.test(id) && !NOT_A_TEXT_MODEL.test(id);
}

export function localProblemOf(error: unknown): LocalProblem | null {
  if (error instanceof ModelTimeoutError) return error.reason === "network" ? "offline" : "slow";
  if (error instanceof ModelOutputError) return "format";
  if (error instanceof ModelHttpError) {
    if (error.status === 401 || error.status === 403) return null;
    return error.status === 404 ? "missing" : "not_ready";
  }
  return null;
}

// Asks the server for its models. A name typed by hand is kept even when the
// server does not list it: LM Studio may list only the models in memory.
export async function testLocalServer(
  address: string, key: string, typedModel: string | undefined,
  options: { fetcher?: Fetcher; resolver?: HostResolver } = {},
): Promise<TestOutcome> {
  const send = options.fetcher ?? createLocalFetcher(options.resolver);
  let response: Response;
  try {
    response = await send(`${address}/models`, {
      method: "GET",
      redirect: "error",
      headers: { Accept: "application/json", ...localAuthorization(key) },
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, message: LOCAL_TEST_MESSAGES.offline };
  }
  if (response.status === 401 || response.status === 403) return { ok: false, message: LOCAL_TEST_MESSAGES.key };
  let list: unknown;
  try { list = response.ok ? (await response.json() as { data?: unknown } | null)?.data : undefined; } catch { list = undefined; }
  // An empty Ollama may answer with null instead of a list.
  if (list === null) list = [];
  if (!Array.isArray(list)) return { ok: false, message: LOCAL_TEST_MESSAGES.address };
  const listed = list.map((item) => (item as { id?: unknown } | null)?.id).filter(isLocalTextModel);
  const models = [...new Set([...(typedModel ? [typedModel] : []), ...listed])].slice(0, MAX_LOCAL_MODELS);
  return models.length ? { ok: true, models } : { ok: false, message: LOCAL_TEST_MESSAGES.empty };
}

export const LOCAL_TEST_MESSAGES = {
  offline: "The local server isn't running at this address. Start Ollama or LM Studio, then try again.",
  address: "This address did not answer like a model server. It usually ends in /v1.",
  empty: "The server has no models yet. Download one in Ollama or LM Studio, then try again.",
  key: "The local server asks for a key, or did not accept this one.",
  notAllowed: "This server cannot use that address. Its operator lists the allowed ones.",
  invalid: "Enter an address such as http://127.0.0.1:11434/v1.",
  model: "Check the model name. Copy it from Ollama or LM Studio.",
} as const;
