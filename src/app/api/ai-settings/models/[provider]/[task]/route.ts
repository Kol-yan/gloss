import { requireLearner } from "@/server/auth/request";
import { errorResponse } from "@/server/http";
import { handleGetProviderSettingsModels } from "@/server/models/screen-handlers";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ provider: string; task: string }> },
) {
  try {
    const { provider, task } = await params;
    const rawOffset = new URL(request.url).searchParams.get("offset");
    const offset = rawOffset === null ? 0 : Number(rawOffset);
    return await handleGetProviderSettingsModels(await requireLearner(), provider, task, {}, offset);
  } catch (error) {
    return errorResponse(error);
  }
}
