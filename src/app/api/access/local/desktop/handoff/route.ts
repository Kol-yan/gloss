import { NextResponse } from "next/server";
import { EMBEDDED_BROWSER_HANDOFF_TARGETS, createEmbeddedBrowserHandoff } from "@/server/auth/embedded-browser-handoff";
import { EMBEDDED_LOCAL_SECRET_HEADER, matchesEmbeddedLocalSecret } from "@/server/auth/embedded-local-secret";
import { isSameOriginPost } from "@/server/auth/origin";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";
import { InvalidRequestError } from "@/server/errors";
import { errorResponse, jsonError } from "@/server/http";
import { readBoundedJson } from "@/server/bounded-body";

// Mints a one-time browser handoff code for the desktop app. Only the app,
// proving the launch secret from its own process, may ask; a browser request
// without the secret gets nothing and no identity is created here.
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
    const body = await readBoundedJson(request) as { to?: unknown };
    if (body === null || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).length !== 1
      || !EMBEDDED_BROWSER_HANDOFF_TARGETS.includes(body.to as never)) {
      throw new InvalidRequestError();
    }
    const code = createEmbeddedBrowserHandoff(body.to as (typeof EMBEDDED_BROWSER_HANDOFF_TARGETS)[number]);
    return NextResponse.json({ code, to: body.to }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}
