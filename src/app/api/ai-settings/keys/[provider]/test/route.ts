import { isSameOriginPost } from "@/server/auth/origin";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError } from "@/server/http";
import { handleTestKey } from "@/server/models/screen-handlers";

export async function POST(request: Request, context: { params: Promise<{ provider: string }> }) {
  try {
    if (!isSameOriginPost(request)) return jsonError("invalid_request", 403);
    const { provider } = await context.params;
    return await handleTestKey(await requireLearner(), provider);
  } catch (error) {
    return errorResponse(error);
  }
}
