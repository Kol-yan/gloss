import { embeddedProviderKeyChannelAuthorized } from "@/server/auth/embedded-provider-key-channel";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError } from "@/server/http";
import {
  handleCompleteLegacyProviderKeyMigration, handleExportLegacyProviderKeys,
} from "@/server/models/embedded-provider-keys";

export async function GET(request: Request) {
  try {
    if (!embeddedProviderKeyChannelAuthorized(request)) return jsonError("invalid_request", 403);
    return handleExportLegacyProviderKeys(await requireLearner());
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    if (!embeddedProviderKeyChannelAuthorized(request)) return jsonError("invalid_request", 403);
    return await handleCompleteLegacyProviderKeyMigration(request, await requireLearner());
  } catch (error) {
    return errorResponse(error);
  }
}
