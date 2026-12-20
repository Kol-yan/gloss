import type { AppConfig } from "../config";
import type { ServerDeps } from "../deps";
import { getDb, immediate } from "../db";
import { newId } from "../ids";
import { NextResponse } from "next/server";
import { getSessionCookieName, SESSION_TTL_MS, SESSION_TTL_SECONDS, type Learner } from "./sessions";
import { EMBEDDED_LOCAL_LEARNER_SETTING } from "./embedded-local-state";
import { generateToken, hashToken } from "./tokens";

export interface EmbeddedLocalRedemption {
  learner: Learner;
  sessionToken: string;
  sessionExpiresAt: Date;
}

// The private engine has exactly one learner in its app-data database. The
// setting and learner row are created in one write transaction so concurrent
// first requests cannot create separate learners. That learner always pays
// with the provider keys saved in the app: the engine has no operator key, so
// a learner left on operator funding would find every cloud call switched off.
export function createEmbeddedLocalSession(
  deps: ServerDeps & { config: AppConfig },
): EmbeddedLocalRedemption {
  if (!deps.config.embeddedLocalMode || !isLoopbackUrl(deps.config.publicUrl)) {
    throw new Error("Embedded local mode requires a loopback public URL.");
  }
  const now = deps.now ?? new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  const db = deps.db ?? getDb();

  return immediate((tx) => {
    const stored = tx.prepare("SELECT value FROM settings WHERE key = ?")
      .get(EMBEDDED_LOCAL_LEARNER_SETTING) as { value: string } | undefined;
    let row = stored
      ? tx.prepare("SELECT id FROM learners WHERE id = ? AND deleted_at IS NULL").get(stored.value) as { id: string } | undefined
      : undefined;

    if (!row) {
      const id = newId();
      tx.prepare(
        `INSERT INTO learners (id, display_name, quota_profile, funding_source, created_at)
         VALUES (?, 'You', 'local', 'byok', ?)`,
      ).run(id, nowIso);
      tx.prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(EMBEDDED_LOCAL_LEARNER_SETTING, id);
      row = { id };
    }

    tx.prepare("UPDATE learners SET display_name = 'You', quota_profile = 'local', funding_source = 'byok' WHERE id = ?")
      .run(row.id);
    const learner: Learner = { id: row.id, displayName: "You", quotaProfile: "local", fundingSource: "byok" };
    const sessionToken = generateToken();
    tx.prepare("INSERT INTO sessions (token_hash, learner_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(hashToken(sessionToken), row.id, nowIso, expiresAt.toISOString());
    tx.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(nowIso);
    return { learner, sessionToken, sessionExpiresAt: expiresAt };
  }, db);
}

// The one cookie shape for an embedded local session, shared by the desktop
// session route and the browser handoff so both sign the browser in the
// same way. The token itself never leaves this response.
export function setEmbeddedLocalSessionCookie(response: NextResponse, request: Request, sessionToken: string): void {
  response.cookies.set({
    name: getSessionCookieName(request),
    value: sessionToken,
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  });
}

function isLoopbackUrl(value: string): boolean {
  try {
    const hostname = new URL(value).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
  } catch {
    return false;
  }
}
