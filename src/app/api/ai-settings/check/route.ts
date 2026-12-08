import { isSameOriginPost } from "@/server/auth/origin";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError } from "@/server/http";
import { handleCheckModel } from "@/server/models/screen-handlers";

export async function POST(request: Request) {
  try {
    if (!isSameOriginPost(request)) return jsonError("invalid_request", 403);
    return await handleCheckModel(request, await requireLearner());
  } catch (error) {
    return errorResponse(error);
  }
}
