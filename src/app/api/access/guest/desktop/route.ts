import { NextResponse } from "next/server";
import { requireEmptyAccessBody } from "@/server/auth/access-body";
import { createGuestSession, guestClientIpHash } from "@/server/auth/guest";
import { isSameOriginPost } from "@/server/auth/origin";
import { sessionCookie } from "@/server/auth/sessions";
import { learnerStatus } from "@/server/auth/status";
import { guestAccessAvailability } from "@/server/auth/turnstile";
import { notifyGuestCreation } from "@/server/budget/alerts";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";
import { getDb } from "@/server/db";
import { RateLimitedError } from "@/server/errors";
import { errorResponse, jsonError } from "@/server/http";
import { GUEST_LIMIT_ADD_KEY, GUEST_UNAVAILABLE_ADD_KEY } from "@/shared/provider-key-copy";

// Legacy guest enrollment endpoint for desktop clients. The embedded app uses
// /api/access/local/desktop and never enrolls as a guest.

export async function POST(request: Request) {
  try {
    if (!isSameOriginPost(request)) return jsonError("invalid_request", 403);
    await requireEmptyAccessBody(request);
    const config = getConfig();
    if (isEmbeddedLocalModeActive(config)) {
      return jsonError("ai_disabled", 503, "Use the local session route provided by the app.");
    }
    const turnstileConfigured = Boolean(config.turnstile.siteKey || config.turnstile.secretKey);
    if (turnstileConfigured || !guestAccessAvailability(config).available) {
      return jsonError("ai_disabled", 503, GUEST_UNAVAILABLE_ADD_KEY);
    }

    const now = new Date();
    const ipHash = guestClientIpHash(request, config);
    let redemption;
    try {
      redemption = createGuestSession(ipHash, { config, now, desktop: true });
    } catch (error) {
      if (error instanceof RateLimitedError) {
        const response = jsonError("rate_limited", 429, GUEST_LIMIT_ADD_KEY);
        response.headers.set("Retry-After", String(Math.ceil(error.retryAfterMs / 1000)));
        return response;
      }
      throw error;
    }

    notifyGuestCreation(getDb(), now, config);
    return signedIn(request, learnerStatus(redemption.learner), redemption.sessionToken);
  } catch (error) {
    return errorResponse(error);
  }
}

function signedIn(request: Request, body: unknown, token: string): NextResponse {
  const response = NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
  response.cookies.set(sessionCookie(request, token));
  return response;
}
