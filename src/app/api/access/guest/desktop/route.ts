import { NextResponse } from "next/server";
import { requireEmptyAccessBody } from "@/server/auth/access-body";
import { createGuestSession, guestClientIpHash } from "@/server/auth/guest";
import { isSameOriginPost } from "@/server/auth/origin";
import { getSessionCookieName, SESSION_TTL_SECONDS } from "@/server/auth/sessions";
import { learnerStatus } from "@/server/auth/status";
import { guestAccessAvailability } from "@/server/auth/turnstile";
import { notifyGuestCreation } from "@/server/budget/alerts";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";
import { getDb } from "@/server/db";
import { RateLimitedError } from "@/server/errors";
import { errorResponse, jsonError } from "@/server/http";

// Legacy guest enrollment endpoint for desktop clients. The embedded app uses
// /api/access/local/desktop and never enrolls as a guest.

const UNAVAILABLE_MESSAGE = "Free guest access is unavailable right now. Add your own OpenRouter key in Settings to keep going.";

export async function POST(request: Request) {
  try {
    if (!isSameOriginPost(request)) return jsonError("invalid_request", 403);
    await requireEmptyAccessBody(request);
    const config = getConfig();
    if (isEmbeddedLocalModeActive(config)) {
      return jsonError("ai_disabled", 503, "Use the local session route provided by the app.");
    }
    const cookieName = getSessionCookieName(request);
    const turnstileConfigured = Boolean(config.turnstile.siteKey || config.turnstile.secretKey);
    if (turnstileConfigured || !guestAccessAvailability(config).available) {
      return jsonError("ai_disabled", 503, UNAVAILABLE_MESSAGE);
    }

    const now = new Date();
    const ipHash = guestClientIpHash(request, config);
    let redemption;
    try {
      redemption = createGuestSession(ipHash, { config, now, desktop: true });
    } catch (error) {
      if (error instanceof RateLimitedError) {
        const response = jsonError("rate_limited", 429, "Free guest access is busy or limited today. Please try later, or add your own OpenRouter key in Settings.");
        response.headers.set("Retry-After", String(Math.ceil(error.retryAfterMs / 1000)));
        return response;
      }
      throw error;
    }

    notifyGuestCreation(getDb(), now, config);
    return setSessionCookie(learnerStatus(redemption.learner), redemption.sessionToken, cookieName);
  } catch (error) {
    return errorResponse(error);
  }
}

function setSessionCookie(body: unknown, token: string, name: string): NextResponse {
  const response = NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
  response.cookies.set({ name, value: token, httpOnly: true, sameSite: "lax",
    secure: process.env.NODE_ENV === "production", path: "/", maxAge: SESSION_TTL_SECONDS });
  return response;
}
