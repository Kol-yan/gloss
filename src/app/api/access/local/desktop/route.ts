import { NextResponse } from "next/server";
import { requireEmptyAccessBody } from "@/server/auth/access-body";
import { createEmbeddedLocalSession } from "@/server/auth/embedded-local-session";
import { EMBEDDED_LOCAL_SECRET_HEADER, matchesEmbeddedLocalSecret } from "@/server/auth/embedded-local-secret";
import { isSameOriginPost } from "@/server/auth/origin";
import { getSessionCookieName, SESSION_TTL_SECONDS } from "@/server/auth/sessions";
import { learnerStatus } from "@/server/auth/status";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";
import { errorResponse, jsonError } from "@/server/http";

export async function POST(request: Request) {
  try {
    if (!isSameOriginPost(request)) return jsonError("invalid_request", 403);
    const config = getConfig();
    if (!isEmbeddedLocalModeActive(config)) {
      return jsonError("ai_disabled", 503, "The local Gloss engine is not available. Restart the app and try again.");
    }
    if (!matchesEmbeddedLocalSecret(request.headers.get(EMBEDDED_LOCAL_SECRET_HEADER))) {
      return jsonError("invalid_request", 403);
    }
    await requireEmptyAccessBody(request);

    const redemption = createEmbeddedLocalSession({ config });
    const response = NextResponse.json(learnerStatus(redemption.learner, { config }), {
      headers: { "Cache-Control": "no-store" },
    });
    response.cookies.set({
      name: getSessionCookieName(request),
      value: redemption.sessionToken,
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: SESSION_TTL_SECONDS,
    });
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
