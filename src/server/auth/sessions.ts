import { getConfig, isLocalGuestAccessActive, QuotaProfileNameSchema, type QuotaProfileName } from "../config";
import type { ServerDeps } from "../deps";
import { getDb, immediate } from "../db";
import { UnauthorizedError } from "../errors";
import { hashToken, looksLikeToken } from "./tokens";
import type { FundingSource } from "../models/access";
import { isEmbeddedLocalLearner } from "./embedded-local-state";

export const SESSION_COOKIE = "glossy_session";
export const SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000;
export const SESSION_TTL_SECONDS = SESSION_TTL_MS / 1000;

// Browsers scope cookies to a host, not a port. Keep localhost workspaces on
// separate session names while production keeps the stable cookie contract.
export function getSessionCookieName(request?: Request, hostHeader?: string): string {
  if (process.env.NODE_ENV === "production") return SESSION_COOKIE;
  const host = hostHeader ?? request?.headers.get("host");
  const hostPort = host?.match(/(?:^|\]):(\d+)$/)?.[1] ?? host?.match(/:(\d+)$/)?.[1];
  const requestPort = request ? new URL(request.url).port : "";
  const port = hostPort || requestPort || process.env.PORT || "3000";
  return `${SESSION_COOKIE}_${port}`;
}

// The one shape of the session cookie. `Secure` follows the address people open,
// not the build: the Mac app serves a production build over plain http on
// 127.0.0.1, and Safari drops a Secure cookie there, which would leave the
// one-time sign-in link without a session.
export function sessionCookie(request: Request, value: string, maxAge = SESSION_TTL_SECONDS) {
  return {
    name: getSessionCookieName(request),
    value,
    httpOnly: true,
    sameSite: "lax" as const,
    secure: isServedOverHttps(request),
    path: "/",
    maxAge,
  };
}

function isServedOverHttps(request: Request): boolean {
  if (getConfig().publicUrl.toLowerCase().startsWith("https:")) return true;
  const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  return (forwarded ?? new URL(request.url).protocol.replace(":", "")) === "https";
}

export interface Learner {
  id: string;
  displayName: string;
  quotaProfile: QuotaProfileName;
  fundingSource?: FundingSource;
  translationLanguage?: string | null;
}

// Resolves a raw session token to its learner, or null when the token is
// missing, malformed, unknown or expired, or the learner was deleted.
export function findLearnerBySessionToken(
  token: string | null | undefined,
  deps: ServerDeps = {},
): Learner | null {
  if (!looksLikeToken(token)) return null;
  const db = deps.db ?? getDb();
  const row = db
    .prepare(
      `SELECT l.id, l.display_name, l.quota_profile, l.funding_source, l.translation_language
       FROM sessions s JOIN learners l ON l.id = s.learner_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND l.deleted_at IS NULL`,
    )
    .get(hashToken(token), (deps.now ?? new Date()).toISOString());
  if (!row) return null;
  let quotaProfile = QuotaProfileNameSchema.parse(row.quota_profile);
  if (quotaProfile === "guest" || quotaProfile === "local") {
    const config = getConfig();
    const embeddedLocal = isEmbeddedLocalLearner(String(row.id), db, config);
    const localProfile = embeddedLocal || isLocalGuestAccessActive(config) ? "local" : "guest";
    if (quotaProfile !== localProfile) {
      db.prepare("UPDATE learners SET quota_profile = ? WHERE id = ? AND quota_profile = ?")
        .run(localProfile, String(row.id), quotaProfile);
      quotaProfile = localProfile;
    }
  }
  return {
    id: String(row.id),
    displayName: String(row.display_name),
    quotaProfile,
    fundingSource: row.funding_source === "byok" ? "byok" : "hosted",
    translationLanguage: typeof row.translation_language === "string" ? row.translation_language : null,
  };
}

// Pure variant of requireLearner for tests and non-request callers.
export function requireLearnerFromToken(
  token: string | null | undefined,
  deps: ServerDeps = {},
): Learner {
  const learner = findLearnerBySessionToken(token, deps);
  if (!learner) throw new UnauthorizedError();
  return learner;
}

// Extends only a live session. The write lock makes renewal safe alongside
// signout, invite redemption and another request using the same session.
export function renewSessionExpiry(
  token: string | null | undefined,
  deps: ServerDeps = {},
): Date | null {
  if (!looksLikeToken(token)) return null;
  const now = deps.now ?? new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  const db = deps.db ?? getDb();
  const renewed = immediate((tx) => {
    const row = tx.prepare(
      `SELECT 1 FROM sessions s JOIN learners l ON l.id = s.learner_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND l.deleted_at IS NULL`,
    ).get(hashToken(token), nowIso);
    if (!row) return false;
    return tx.prepare(
      "UPDATE sessions SET expires_at = ? WHERE token_hash = ? AND expires_at > ?",
    ).run(expiresAt.toISOString(), hashToken(token), nowIso).changes === 1;
  }, db);
  return renewed ? expiresAt : null;
}
