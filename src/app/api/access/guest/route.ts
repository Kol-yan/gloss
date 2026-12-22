import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { createGuestSession, guestClientIpHash } from "@/server/auth/guest";
import { parseGuestAccessBody } from "@/server/auth/access-body";
import { isSameOriginPost } from "@/server/auth/origin";
import {
  findLearnerBySessionToken,
  getSessionCookieName,
  renewSessionExpiry,
  sessionCookie,
} from "@/server/auth/sessions";
import { guestAccessAvailability, verifyGuestTurnstile } from "@/server/auth/turnstile";
import { notifyGuestCreation } from "@/server/budget/alerts";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";
import { RateLimitedError } from "@/server/errors";
import { getDb } from "@/server/db";
import { errorResponse, jsonError, jsonOk } from "@/server/http";
import { learnerStatus } from "@/server/auth/status";
import { GUEST_LIMIT_ADD_KEY, GUEST_UNAVAILABLE_ADD_KEY } from "@/shared/provider-key-copy";

export async function GET() {
  try {
    return jsonOk(guestAccessAvailability(getConfig()));
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    if (!isSameOriginPost(request)) return jsonError("invalid_request", 403);
    const { turnstileToken } = await parseGuestAccessBody(request);
    const config = getConfig();
    if (isEmbeddedLocalModeActive(config)) {
      return jsonError("ai_disabled", 503, GUEST_UNAVAILABLE_ADD_KEY);
    }
    const cookieName = getSessionCookieName(request);
    const store = await cookies();
    const currentToken = store.get(cookieName)?.value;
    const current = findLearnerBySessionToken(currentToken);
    if (current && currentToken) {
      const renewed = renewSessionExpiry(currentToken);
      if (renewed) return signedIn(request, learnerStatus(current), currentToken);
    }

    if (!guestAccessAvailability(config).available) {
      return jsonError("ai_disabled", 503, GUEST_UNAVAILABLE_ADD_KEY);
    }
    if (!await verifyGuestTurnstile(turnstileToken, request, config)) {
      return jsonError("invalid_request", 403, "Please complete the security check and try again.");
    }

    const now = new Date();
    const ipHash = guestClientIpHash(request, config);
    let redemption;
    try {
      redemption = createGuestSession(ipHash, { config, now });
    } catch (error) {
      if (error instanceof RateLimitedError) {
        const response = jsonError("rate_limited", 429, GUEST_LIMIT_ADD_KEY);
        response.headers.set("Retry-After", String(Math.ceil(error.retryAfterMs / 1_000)));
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
