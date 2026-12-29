import type { ServerDeps } from "../deps";
import { getDb, immediate } from "../db";
import { newId } from "../ids";
import { isLocalSignInActive, isLoopbackHost, type AppConfig } from "../config";
import { SESSION_TTL_MS, type Learner } from "./sessions";
import { generateToken, hashToken } from "./tokens";

export interface NewSession {
  learner: Learner;
  sessionToken: string;
  sessionExpiresAt: Date;
}

// Whether this request may sign in without a key: the person who runs gloss
// from source asked for it, the configured address is on this computer, and
// the browser reached the server through such an address. A proxy or a tunnel
// that keeps the public name in Host is refused.
export function mayStartLocalSession(request: Request, config: AppConfig): boolean {
  if (!isLocalSignInActive(config)) return false;
  const forwarded = request.headers.get("x-forwarded-host");
  return isLoopbackHost(request.headers.get("host") ?? new URL(request.url).host)
    && (forwarded === null || forwarded.split(",").every((host) => isLoopbackHost(host.trim())));
}

// The sign-in of a copy run from source. A new browser profile starts a
// workspace of its own.
export function createLocalSession(deps: ServerDeps = {}): NewSession {
  const now = deps.now ?? new Date();
  const nowIso = now.toISOString();
  return immediate((tx) => {
    const learner: Learner = { id: newId(), displayName: "You", quotaProfile: "local", fundingSource: "hosted" };
    tx.prepare(
      `INSERT INTO learners (id, display_name, quota_profile, funding_source, created_at)
       VALUES (?, ?, 'local', 'hosted', ?)`,
    ).run(learner.id, learner.displayName, nowIso);
    const sessionToken = generateToken();
    const sessionExpiresAt = new Date(now.getTime() + SESSION_TTL_MS);
    tx.prepare(
      "INSERT INTO sessions (token_hash, learner_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
    ).run(hashToken(sessionToken), learner.id, nowIso, sessionExpiresAt.toISOString());
    tx.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(nowIso);
    return { learner, sessionToken, sessionExpiresAt };
  }, deps.db ?? getDb());
}
