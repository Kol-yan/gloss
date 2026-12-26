import { requireLearner } from "@/server/auth/request";
import { errorResponse } from "@/server/http";
import { handleSaveProviderOptions } from "@/server/models/screen-handlers";

type Context = { params: Promise<{ provider: string }> };

// Changes a provider's own switches without its key, which the page never has.
export async function PUT(request: Request, context: Context) {
  try {
    const { provider } = await context.params;
    return await handleSaveProviderOptions(request, await requireLearner(), provider);
  } catch (error) {
    return errorResponse(error);
  }
}
