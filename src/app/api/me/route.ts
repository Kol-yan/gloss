import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { getSessionCookieName, requireLearnerFromToken, renewSessionExpiry, sessionCookie } from "@/server/auth/sessions";
import { EMBEDDED_SESSION_HEADER } from "@/server/auth/embedded-local-secret";
import { getConfig, isEmbeddedLocalModeActive, servesApp } from "@/server/config";
import { UnauthorizedError } from "@/server/errors";
import { learnerStatus } from "@/server/auth/status";
import { errorResponse } from "@/server/http";

export async function GET(request: Request) {
  try {
    const cookieName = getSessionCookieName(request);
    const config = getConfig();
    if (!servesApp(config)) throw new UnauthorizedError();
    const embeddedLocal = isEmbeddedLocalModeActive(config);
    const extensionToken = embeddedLocal ? request.headers.get(EMBEDDED_SESSION_HEADER) : null;
    const store = extensionToken ? null : await cookies();
    const token = extensionToken ?? store?.get(cookieName)?.value;
    const expiresAt = renewSessionExpiry(token);
    const learner = requireLearnerFromToken(token);
    const response = NextResponse.json(learnerStatus(learner, {}, request), {
      headers: { "Cache-Control": "no-store" },
    });
    if (expiresAt && token && !extensionToken) {
      response.cookies.set(sessionCookie(request, token));
    }
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
