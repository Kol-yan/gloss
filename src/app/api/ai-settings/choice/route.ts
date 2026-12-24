import { requireLearner } from "@/server/auth/request";
import { errorResponse } from "@/server/http";
import { handleSaveChoice } from "@/server/models/screen-handlers";

export async function PUT(request: Request) {
  try {
    return await handleSaveChoice(request, await requireLearner());
  } catch (error) {
    return errorResponse(error);
  }
}
