import { isSameOriginPost } from "@/server/auth/origin";
import { embeddedProviderKeyChannelAuthorized } from "@/server/auth/embedded-provider-key-channel";
import { isEmbeddedLocalModeActive, getConfig } from "@/server/config";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError } from "@/server/http";
import { handleAddKey, handleRemoveKey } from "@/server/models/screen-handlers";

type Context = { params: Promise<{ provider: string }> };

export async function PUT(request: Request, context: Context) {
  try {
    if (!isSameOriginPost(request)) return jsonError("invalid_request", 403);
    if (isEmbeddedLocalModeActive(getConfig()) && !embeddedProviderKeyChannelAuthorized(request)) return jsonError("invalid_request", 403);
    const { provider } = await context.params;
    return await handleAddKey(request, await requireLearner(), provider);
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request, context: Context) {
  try {
    if (!isSameOriginPost(request)) return jsonError("invalid_request", 403);
    if (isEmbeddedLocalModeActive(getConfig()) && !embeddedProviderKeyChannelAuthorized(request)) return jsonError("invalid_request", 403);
    const { provider } = await context.params;
    return handleRemoveKey(await requireLearner(), provider);
  } catch (error) {
    return errorResponse(error);
  }
}
