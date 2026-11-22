import { isSameOriginPost } from "@/server/auth/origin";
import { embeddedProviderKeyChannelAuthorized } from "@/server/auth/embedded-provider-key-channel";
import { isEmbeddedLocalModeActive, getConfig } from "@/server/config";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError } from "@/server/http";
import { handleTestKey } from "@/server/models/screen-handlers";

export async function POST(request: Request, context: { params: Promise<{ provider: string }> }) {
  try {
    if (!isSameOriginPost(request)) return jsonError("invalid_request", 403);
    if (isEmbeddedLocalModeActive(getConfig()) && !embeddedProviderKeyChannelAuthorized(request)) return jsonError("invalid_request", 403);
    const { provider } = await context.params;
    return await handleTestKey(await requireLearner(), provider);
  } catch (error) {
    return errorResponse(error);
  }
}
