import { isSameOriginPost } from "@/server/auth/origin";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError } from "@/server/http";
import { handleSaveChoice } from "@/server/models/screen-handlers";

export async function PUT(request: Request) {
  try {
    if (!isSameOriginPost(request)) return jsonError("invalid_request", 403);
    return await handleSaveChoice(request, await requireLearner());
  } catch (error) {
    return errorResponse(error);
  }
}
