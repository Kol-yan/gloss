// Tests a key with one call to its own provider: the models list, which every
// supported address documents. The key is sent to that address and nowhere else.
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { AiKeyResult } from "@/shared/ai-settings";
import { isConnectionKey } from "@/shared/provider-key";
import { getProviderDescriptor } from "./catalog";
import { screenProviderAddress, screenProviderTestPath } from "./screen-providers";

export const KEY_FAILED_MESSAGE = "That key did not work.";
export const KEY_UNCHECKED_MESSAGE = "Could not check the key right now. Try again.";
const TEST_TIMEOUT_MS = 10_000;
const MAX_CUSTOM_MODELS = 8;

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
export type HostResolver = (host: string) => Promise<string[]>;

// True for loopback, private, link-local, shared, documentation, multicast and
// reserved addresses, in IPv4 and IPv6 (including IPv4-mapped forms).
export function isNonPublicAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isNonPublicAddress(mapped[1]!);
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) || (a === 203 && b === 0);
  }
  if (isIP(address) === 6) {
    const lower = address.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    const first = parseInt(lower.split(":")[0] || "0", 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00 ||
      lower.startsWith("2001:db8");
  }
  return true;
}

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

const defaultResolver: HostResolver = async (host) =>
  (await dnsLookup(host, { all: true })).map((entry) => entry.address);

async function resolvesPublic(host: string, resolver: HostResolver): Promise<boolean> {
  try {
    const addresses = await resolver(host);
    return addresses.length > 0 && addresses.every((address) => !isNonPublicAddress(address));
  } catch { return false; }
}

// The default transport for a custom address. The connection is made to the
// address that was checked: the lookup used for connecting is the checking one.
function pinnedFetcher(resolver: HostResolver): Fetcher {
  return (url, init) => new Promise<Response>((resolve, reject) => {
    const target = new URL(url);
    const request = httpsRequest(target, {
      method: "GET",
      headers: init.headers as Record<string, string>,
      signal: init.signal ?? undefined,
      lookup: (host, lookupOptions, callback) => {
        resolver(host).then((addresses) => {
          const safe = addresses.filter((address) => !isNonPublicAddress(address));
          if (!safe.length || safe.length !== addresses.length) {
            callback(new Error("Address is not public"), "", 4);
            return;
          }
          // Newer Node versions ask for every address (all: true).
          if ((lookupOptions as { all?: boolean }).all) {
            (callback as unknown as (e: Error | null, a: { address: string; family: number }[]) => void)(
              null, safe.map((address) => ({ address, family: isIP(address) })));
            return;
          }
          callback(null, safe[0]!, isIP(safe[0]!));
        }, (error: Error) => callback(error, "", 4));
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= 256_000) chunks.push(chunk);
      });
      response.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode ?? 502 })));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end();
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
  if (custom) {
    base = options.address ? validateCustomAddress(options.address) ?? undefined : undefined;
    if (base && !(await resolvesPublic(new URL(base).hostname, resolver))) base = undefined;
  } else {
    const descriptor = getProviderDescriptor(provider);
    base = descriptor?.enabled && descriptor.verified ? descriptor.baseUrl : screenProviderAddress(provider);
  }
  if (!base) return { ok: false, message: KEY_FAILED_MESSAGE };
  const fetcher = options.fetcher ?? (custom ? pinnedFetcher(resolver) : fetch);
  try {
    const response = await fetcher(`${base}${custom ? "/models" : screenProviderTestPath(provider)}`, {
      method: "GET",
      redirect: "error",
      headers: { Authorization: `Bearer ${key.trim()}`, Accept: "application/json" },
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    if (response.ok) {
      if (!custom) return { ok: true };
      let models: string[] = [];
      try { models = modelIds(await response.json()); } catch { models = []; }
      return { ok: true, models };
    }
    if (response.status === 401 || response.status === 403) return { ok: false, message: KEY_FAILED_MESSAGE };
    return { ok: false, message: KEY_UNCHECKED_MESSAGE };
  } catch {
    return { ok: false, message: KEY_UNCHECKED_MESSAGE };
  }
}

export async function testProviderKey(provider: string, key: string, options: TestOptions = {}): Promise<AiKeyResult> {
  const outcome = await testProviderKeyDetailed(provider, key, options);
  return outcome.ok ? { ok: true } : { ok: false, message: outcome.message ?? KEY_FAILED_MESSAGE };
}
