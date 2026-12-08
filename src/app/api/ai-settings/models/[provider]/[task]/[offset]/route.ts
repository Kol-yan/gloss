import { requireLearner } from "@/server/auth/request";
import { errorResponse } from "@/server/http";
import { handleGetProviderSettingsModels } from "@/server/models/screen-handlers";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ provider: string; task: string; offset: string }> },
) {
  try {
    const { provider, task, offset } = await params;
    return await handleGetProviderSettingsModels(await requireLearner(), provider, task, {}, Number(offset));
  } catch (error) {
    return errorResponse(error);
  }
}
