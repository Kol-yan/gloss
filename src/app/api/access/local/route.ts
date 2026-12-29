import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { requireEmptyAccessBody } from "@/server/auth/access-body";
import { createLocalSession, mayStartLocalSession } from "@/server/auth/local-session";
import {
  findLearnerBySessionToken,
  getSessionCookieName,
  renewSessionExpiry,
  sessionCookie,
} from "@/server/auth/sessions";
import { learnerStatus } from "@/server/auth/status";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";
import { errorResponse, jsonError, jsonOk } from "@/server/http";

// How a browser without a session gets one. `localDesktop` says that only the
// Mac app can sign this browser in; the page then explains how.
export async function GET(request: Request) {
  try {
    const config = getConfig();
    if (isEmbeddedLocalModeActive(config)) return jsonOk({ available: true, localDesktop: true });
    return jsonOk({ available: mayStartLocalSession(request, config) });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    await requireEmptyAccessBody(request);
    // The embedded engine is never signed in here: its sessions need the app.
    const config = getConfig();
    if (isEmbeddedLocalModeActive(config) || !mayStartLocalSession(request, config)) {
      return jsonError("invalid_request", 403);
    }
    const token = (await cookies()).get(getSessionCookieName(request))?.value;
    const current = findLearnerBySessionToken(token);
    if (current && token && renewSessionExpiry(token)) return signedIn(request, learnerStatus(current), token);

    const { learner, sessionToken } = createLocalSession();
    return signedIn(request, learnerStatus(learner), sessionToken);
  } catch (error) {
    return errorResponse(error);
  }
}

function signedIn(request: Request, body: unknown, token: string): NextResponse {
  const response = NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
  response.cookies.set(sessionCookie(request, token));
  return response;
}
