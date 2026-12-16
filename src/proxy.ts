import { NextResponse, type NextRequest } from "next/server";
import { isEmbeddedLocalRequestAllowed } from "@/server/auth/origin";
import { getConfig, isDemoEnabled, isEmbeddedLocalModeActive } from "@/server/config";
import { isHiddenDemoPath } from "@/server/public-site";

// Next rejects a relative Location here, so the address is built from the host the visitor used
// (behind a proxy or tunnel that is the forwarded host, not the internal one).
function homeUrl(request: NextRequest): string {
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || request.headers.get("host") || request.nextUrl.host;
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const proto = forwardedProto === "http" || forwardedProto === "https" ? forwardedProto : request.nextUrl.protocol.replace(":", "");
  try {
    return new URL("/", `${proto}://${host}`).toString();
  } catch {
    return new URL("/", request.nextUrl.origin).toString();
  }
}

export function proxy(request: NextRequest) {
  const config = getConfig();
  if (isEmbeddedLocalModeActive(config)) {
    if (isEmbeddedLocalRequestAllowed(request, config)) return undefined;
    return NextResponse.json({ error: "invalid_request" }, {
      status: 403,
      headers: { "Cache-Control": "no-store" },
    });
  }
  if (!isDemoEnabled(config) && isHiddenDemoPath(request.nextUrl.pathname)) {
    return new NextResponse(null, { status: 307, headers: { Location: homeUrl(request), "Cache-Control": "no-store" } });
  }
  return undefined;
}

export const config = { matcher: ["/:path*"] };
