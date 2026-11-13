import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { redeemInvite, redeemInviteForSession } from "@/server/auth/invites";
import { isSameOriginPost } from "@/server/auth/origin";
import {
  getSessionCookieName,
  SESSION_TTL_SECONDS,
  findLearnerBySessionToken,
} from "@/server/auth/sessions";
import { InvalidInviteError } from "@/server/errors";
import { jsonError } from "@/server/http";
import { hasCompletedOnboarding } from "@/server/learning/onboarding/completion";

function see(location: string): NextResponse {
  return new NextResponse(null, {
    status: 303,
    headers: {
      // Relative on purpose: behind a proxy the request URL is not the public one.
      Location: location,
      "Cache-Control": "no-store",
      // The invite token is in this URL; keep it out of Referer headers.
      "Referrer-Policy": "no-referrer",
    },
  });
}

// A successful invite takes the learner to onboarding first and to practice
// only when that learning step is already done; the editor is never the landing
// page for a new account.
function landing(learnerId: string): string {
  return hasCompletedOnboarding(learnerId) ? "/practice" : "/onboarding";
}

// The form on /join/{token} posts here. Redeeming changes state, so it only
// happens on a same-origin POST (see isSameOriginPost) and never replaces a
// session the browser already has.
export async function POST(request: Request, context: { params: Promise<{ token: string }> }) {
  if (!isSameOriginPost(request)) return jsonError("invalid_request", 403);

  const { token } = await context.params;
  const cookieName = getSessionCookieName(request);
  const store = await cookies();
  const sessionToken = store.get(cookieName)?.value;
  try {
    const upgrade = redeemInviteForSession(token, sessionToken);
    if (upgrade && sessionToken) {
      const response = see(landing(upgrade.learner.id));
      response.cookies.set({
        name: cookieName,
        value: sessionToken,
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        path: "/",
        maxAge: SESSION_TTL_SECONDS,
      });
      return response;
    }
  } catch (error) {
    if (error instanceof InvalidInviteError) return see("/editor?invite=invalid");
    throw error;
  }
  const existing = findLearnerBySessionToken(sessionToken);
  if (existing) return see(landing(existing.id));

  let redemption;
  try {
    redemption = redeemInvite(token);
  } catch (error) {
    if (error instanceof InvalidInviteError) return see("/editor?invite=invalid");
    throw error;
  }

  const response = see(landing(redemption.learner.id));
  response.cookies.set({
    name: cookieName,
    value: redemption.sessionToken,
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  });
  return response;
}
