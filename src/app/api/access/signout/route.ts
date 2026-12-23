import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { requireEmptyAccessBody } from "@/server/auth/access-body";
import { endSession } from "@/server/auth/byok";
import { getSessionCookieName, sessionCookie } from "@/server/auth/sessions";
import { errorResponse } from "@/server/http";

export async function POST(request: Request) {
  try {
    await requireEmptyAccessBody(request);
    const cookieName = getSessionCookieName(request);
    const store = await cookies();
    endSession(store.get(cookieName)?.value);
    const response = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
    response.cookies.set(sessionCookie(request, "", 0));
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
