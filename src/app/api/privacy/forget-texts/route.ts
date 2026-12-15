import { requireLearner } from "@/server/auth/request";
import { isSameOriginPost } from "@/server/auth/origin";
import { errorResponse, jsonError, jsonOk } from "@/server/http";
import { forgetTexts } from "@/server/privacy/text-storage";

export async function POST(request: Request) {
  if (!isSameOriginPost(request)) return jsonError("invalid_request", 403);
  try {
    const learner = await requireLearner();
    const result = forgetTexts(learner.id);
    return jsonOk(result, result.status === "pending" ? 202 : 200);
  } catch (error) {
    return errorResponse(error);
  }
}
