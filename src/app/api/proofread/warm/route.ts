import { isEmbeddedLocalLearner } from "@/server/auth/embedded-local-state";
import { isAllowedSender, isEmbeddedLocalRequestAllowed } from "@/server/auth/origin";
import { requireLearner } from "@/server/auth/request";
import { isAiEnabled } from "@/server/budget";
import { getConfig } from "@/server/config";
import { getDb } from "@/server/db";
import { errorResponse, jsonError, jsonOk } from "@/server/http";
import { hasBuiltinRuntime } from "@/server/models/builtin/availability";
import { BUILTIN_PROVIDER } from "@/server/models/builtin/catalog";
import { BuiltinModelError, warmBuiltinModel } from "@/server/models/builtin/server";
import { readModelPreferences } from "@/server/models/settings";

// This request carries no sentences. The client takes its batch only after
// readiness, so edits during a cold launch replace the waiting text.
export async function POST(request: Request) {
  try {
    if (!isAllowedSender(request)) return jsonError("invalid_request", 403);
    const config = getConfig();
    if (!isEmbeddedLocalRequestAllowed(request, config)) return jsonError("not_found");
    const learner = await requireLearner();
    const db = getDb();
    if (!isEmbeddedLocalLearner(learner.id, db, config)) return jsonError("not_found");
    const choice = readModelPreferences(learner.id, db).tasks.writing.primary;
    if (choice?.provider !== BUILTIN_PROVIDER || !hasBuiltinRuntime() || !isAiEnabled({ db, config })) {
      return jsonOk({ loading: false });
    }
    return jsonOk({ loading: !await warmBuiltinModel(choice.model, request.signal) });
  } catch (error) {
    // The normal proofread route owns the learner-facing check error.
    if (error instanceof BuiltinModelError || request.signal.aborted) return jsonOk({ loading: false });
    return errorResponse(error);
  }
}
