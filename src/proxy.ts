import { NextResponse, type NextRequest } from "next/server";
import { isEmbeddedLocalRequestAllowed } from "@/server/auth/origin";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";

export function proxy(request: NextRequest) {
  const config = getConfig();
  if (!isEmbeddedLocalModeActive(config) || isEmbeddedLocalRequestAllowed(request, config)) return undefined;
  return NextResponse.json({ error: "invalid_request" }, {
    status: 403,
    headers: { "Cache-Control": "no-store" },
  });
}

export const config = { matcher: ["/:path*"] };
