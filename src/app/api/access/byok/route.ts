import { isProviderKey, PROVIDER_KEY_MESSAGE } from "@/shared/provider-key";
import type { ByokAccessResponse } from "@/shared/contracts";
import { KEY_FORM } from "@/shared/provider-key-copy";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { requireEmptyAccessBody } from "@/server/auth/access-body";
import { createByokSession, switchSessionToByok } from "@/server/auth/byok";
import { mayStartLocalSession } from "@/server/auth/local-session";
import { getSessionCookieName, sessionCookie, type Learner } from "@/server/auth/sessions";
import { learnerStatus } from "@/server/auth/status";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";
import { errorResponse, jsonError } from "@/server/http";
import { isOperatorKey, PROVIDER_KEY_HEADER } from "@/server/models/access";
import { checkOpenRouterKey } from "@/server/models/key-test";

export async function POST(request: Request) {
  try {
    const config = getConfig();
    // The embedded local engine has one app-owned learner and synced provider
    // keys. A browser POST here must never enroll a second learner or attach a
    // browser key; browser sign-in goes through the app's one-time handoff.
    if (isEmbeddedLocalModeActive(config)) {
      return jsonError("invalid_request", 403, "This browser only signs in to your local workspace. Provider keys are managed in the gloss Mac app.");
    }
    // Each entered key is checked with OpenRouter, so nobody else may use this
    // server for that.
    if (!mayStartLocalSession(request, config)) return jsonError("invalid_request", 403);
    await requireEmptyAccessBody(request);
    if (!isProviderKey(request.headers.get(PROVIDER_KEY_HEADER) ?? "")) {
      return jsonError("invalid_request", 400, PROVIDER_KEY_MESSAGE);
    }
    if (isOperatorKey(request.headers.get(PROVIDER_KEY_HEADER), config)) {
      return jsonError("invalid_request", 400, KEY_FORM.sameAsServer);
    }
    const keyCheck = await checkOpenRouterKey(request.headers.get(PROVIDER_KEY_HEADER)!);
    if (keyCheck === "rejected") return jsonError("invalid_request", 400, KEY_FORM.rejected);
    const answer = (learner: Learner) => NextResponse.json(
      { ...learnerStatus(learner, {}, request), keyCheck } satisfies ByokAccessResponse,
      { headers: { "Cache-Control": "no-store" } },
    );
    const store = await cookies();
    const cookieName = getSessionCookieName(request);
    const currentToken = store.get(cookieName)?.value;
    const current = switchSessionToByok(currentToken);
    if (current && currentToken) {
      const response = answer(current.learner);
      response.cookies.set(sessionCookie(request, currentToken));
      return response;
    }

    const { learner, sessionToken } = createByokSession();
    const response = answer(learner);
    response.cookies.set(sessionCookie(request, sessionToken));
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
