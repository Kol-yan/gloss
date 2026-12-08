import { requireLearner } from "@/server/auth/request";
import { errorResponse } from "@/server/http";
import { handleGetSettingsWithDiscovery } from "@/server/models/screen-handlers";

export async function GET() {
  try {
    return await handleGetSettingsWithDiscovery(await requireLearner());
  } catch (error) {
    return errorResponse(error);
  }
}
