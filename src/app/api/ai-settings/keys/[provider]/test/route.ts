import { isSameOriginPost } from "@/server/auth/origin";
import { embeddedProviderKeyChannelAuthorized } from "@/server/auth/embedded-provider-key-channel";
import { isEmbeddedLocalModeActive, getConfig } from "@/server/config";
import { requireLearner } from "@/server/auth/request";
import { readBoundedJson } from "@/server/bounded-body";
import { errorResponse, jsonError, requestBodyErrorResponse } from "@/server/http";
import { handleTestKey } from "@/server/models/screen-handlers";
import { z } from "zod";

const TestKeyRequest = z.object({ model: z.string().trim().min(1).max(160).optional() }).strict();

export async function POST(request: Request, context: { params: Promise<{ provider: string }> }) {
  try {
    if (!isSameOriginPost(request)) return jsonError("invalid_request", 403);
    if (isEmbeddedLocalModeActive(getConfig()) && !embeddedProviderKeyChannelAuthorized(request)) return jsonError("invalid_request", 403);
    const { provider } = await context.params;
    let model: string | undefined;
    if (request.body) {
      try { model = TestKeyRequest.parse(await readBoundedJson(request)).model; }
      catch (error) { return requestBodyErrorResponse(error); }
    }
    return await handleTestKey(await requireLearner(), provider, undefined, model);
  } catch (error) {
    return errorResponse(error);
  }
}
