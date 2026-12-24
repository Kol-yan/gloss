import { NextResponse, type NextRequest } from "next/server";
import { isAllowedSender, isEmbeddedLocalRequestAllowed } from "@/server/auth/origin";
import { getConfig, isDemoEnabled, isEmbeddedLocalModeActive } from "@/server/config";
import { isHiddenDemoPath } from "@/server/public-site";
import type { ApiError } from "@/shared/contracts";

// The configured public address, only when the operator set one (the config default is a local address).
function configuredHomeUrl(): string | null {
  const value = process.env.GLOSSY_PUBLIC_URL?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? new URL("/", url.origin).toString() : null;
  } catch {
    return null;
  }
}

// Next rejects a relative Location here, so the address is absolute: the configured public
// address when there is one, else the host the visitor used (the forwarded host behind a proxy).
function homeUrl(request: NextRequest): string {
  const configured = configuredHomeUrl();
  if (configured) return configured;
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

function refused(): NextResponse {
  const body: ApiError = { error: { code: "invalid_request", message: "That request was not valid." } };
  return NextResponse.json(body, { status: 403, headers: { "Cache-Control": "no-store" } });
}

export function proxy(request: NextRequest) {
  const config = getConfig();
  if (isEmbeddedLocalModeActive(config) && !isEmbeddedLocalRequestAllowed(request, config)) return refused();
  // On every path, not only /api: another spelling of a path must not go around it.
  if (!isAllowedSender(request)) return refused();
  if (isEmbeddedLocalModeActive(config)) return undefined;
  if (!isDemoEnabled(config) && isHiddenDemoPath(request.nextUrl.pathname)) {
    return new NextResponse(null, { status: 307, headers: { Location: homeUrl(request), "Cache-Control": "no-store" } });
  }
  return undefined;
}

export const config = { matcher: ["/:path*"] };
