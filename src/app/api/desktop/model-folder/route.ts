import { embeddedProviderKeyChannelAuthorized } from "@/server/auth/embedded-provider-key-channel";
import { isEmbeddedLocalRequestAllowed } from "@/server/auth/origin";
import { requireEmbeddedLearner } from "@/server/auth/request";
import { readBoundedJson } from "@/server/bounded-body";
import { getConfig } from "@/server/config";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { hasBuiltinRuntime } from "@/server/models/builtin/availability";
import { recommendBuiltinModels } from "@/server/models/builtin/catalog";
import { ModelFolderError } from "@/server/models/builtin/folder";
import { builtinModelFolders, builtinModelMachine, builtinModelStorage } from "@/server/models/builtin/store";
import { ModelFolderRequest } from "@/shared/contracts";

// A path on this Mac, taken only from the folder panel of the Mac app. The
// app's native code proves itself with the launch secret, which no page and no
// extension can read; a browser would also name itself in these headers.
export async function PUT(request: Request) {
  try {
    if (!embeddedProviderKeyChannelAuthorized(request) || request.headers.has("origin") ||
      request.headers.has("sec-fetch-site")) return jsonError("invalid_request", 403);
    const config = getConfig();
    if (!isEmbeddedLocalRequestAllowed(request, config) || config.databasePath === ":memory:") return jsonError("not_found");
    await requireEmbeddedLearner();
    const body = await readBoundedJson(request, 32_768).catch((error: unknown) => requestBodyErrorResponse(error));
    if (body instanceof Response) return body;
    const parsed = ModelFolderRequest.safeParse(body);
    if (!parsed.success) return jsonError("invalid_request");
    if (!recommendBuiltinModels(await builtinModelMachine(config.databasePath)).supported || !hasBuiltinRuntime()) {
      return jsonError("not_found");
    }
    const folders = builtinModelFolders(config.databasePath);
    folders.resume();
    await folders.propose(parsed.data.path);
    return jsonOk({ storage: await builtinModelStorage(config.databasePath) });
  } catch (error) {
    if (error instanceof ModelFolderError) return jsonError("conflict", 409, error.message);
    return errorResponse(error);
  }
}
