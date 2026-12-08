import { requireLearner } from "@/server/auth/request";
import { errorResponse } from "@/server/http";
import { handleGetSettings } from "@/server/models/screen-handlers";

export async function GET() {
  try {
    return handleGetSettings(await requireLearner());
  } catch (error) {
    return errorResponse(error);
  }
}
