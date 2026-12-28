// Connections to model providers stay open between two checks. A new one costs
// two or three trips to the provider before the first word of a request leaves,
// and the pause between two sentences is longer than the few seconds Node keeps
// an idle connection by itself.
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";

export const CONNECTION_IDLE_MS = 60_000;

interface Closable { close(): unknown }
type DispatcherClass = new (options: { keepAliveTimeout: number }) => Closable;

// Node's own fetch takes its connection pool from here. The class is used and
// not the "undici" package, so the pool always fits the fetch it serves.
const POOL_SYMBOLS = ["undici.globalDispatcher.2", "undici.globalDispatcher.1"].map((name) => Symbol.for(name));

function poolClass(): DispatcherClass | undefined {
  for (const symbol of POOL_SYMBOLS) {
    const pool = (globalThis as Record<symbol, unknown>)[symbol];
    const made = pool?.constructor as DispatcherClass | undefined;
    if (made?.name === "Agent") return made;
  }
  return undefined;
}

/** Keeps one pool while it is in use. After a longer rest, a sleeping computer
 * included, the next request starts a new one: the old connections may be dead
 * without a sign, and a request on one of them would wait for its time limit. */
export function restingPool<Pool>(create: () => Pool, close: (pool: Pool) => void, now: () => number = Date.now): () => Pool {
  let pool: Pool | undefined;
  let usedAt = 0;
  return () => {
    const time = now();
    if (pool === undefined || time - usedAt > CONNECTION_IDLE_MS || time < usedAt) {
      if (pool !== undefined) close(pool);
      pool = create();
    }
    usedAt = time;
    return pool;
  };
}

const providerPool = restingPool<Closable | null>(() => {
  const Pool = poolClass();
  return Pool ? new Pool({ keepAliveTimeout: CONNECTION_IDLE_MS }) : null;
}, (pool) => {
  // Requests that are still out finish first.
  void Promise.resolve(pool?.close()).catch(() => undefined);
});

/** Lets a request to a listed provider use a connection that stayed open. The
 * budget transport is still the only place that sends it. */
export function overOpenConnection(init: RequestInit): RequestInit {
  const dispatcher = providerPool();
  return dispatcher ? { ...init, dispatcher } as RequestInit : init;
}

export type AgentPool = (protocol: string) => HttpAgent;

/** Connections for one address guard. Each guard has its own, so a connection
 * that one of them allowed is never used under the rules of another. */
export function guardedAgents(): AgentPool {
  const options = { keepAlive: true, timeout: CONNECTION_IDLE_MS, scheduling: "lifo" } as const;
  // Free connections close by themselves; those in use must finish.
  const http = restingPool(() => new HttpAgent(options), () => undefined);
  const https = restingPool(() => new HttpsAgent(options), () => undefined);
  return (protocol) => protocol === "https:" ? https() : http();
}
