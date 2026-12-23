import { NextResponse } from "next/server";
import { redeemEmbeddedBrowserHandoff } from "@/server/auth/embedded-browser-handoff";
import { createEmbeddedLocalSession } from "@/server/auth/embedded-local-session";
import { isEmbeddedLocalRequestAllowed } from "@/server/auth/origin";
import { sessionCookie } from "@/server/auth/sessions";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";
import { errorResponse, jsonError } from "@/server/http";

// The browser side of the desktop handoff: the system browser lands here
// with the one-time code the app minted, receives the ordinary embedded
// local session cookie, and is redirected to the page it asked for. An
// unused, expired or replayed code signs nobody in.
export async function GET(request: Request) {
  try {
    const config = getConfig();
    if (!isEmbeddedLocalModeActive(config)) {
      return jsonError("ai_disabled", 503, "The local Gloss engine is not available. Restart the app and try again.");
    }
    if (!isEmbeddedLocalRequestAllowed(request, config)) return jsonError("invalid_request", 403);
    const url = new URL(request.url);
    const target = redeemEmbeddedBrowserHandoff(url.searchParams.get("code"), url.searchParams.get("to"));
    if (!target) return jsonError("invalid_request", 403);
    const redemption = createEmbeddedLocalSession({ config });
    const origin = `http://${request.headers.get("host")}`;
    const response = NextResponse.redirect(new URL(target, origin), 303);
    response.headers.set("Cache-Control", "no-store");
    response.cookies.set(sessionCookie(request, redemption.sessionToken));
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
