import { requireLearner } from "@/server/auth/request";
import { errorResponse } from "@/server/http";
import { handleGetUsage } from "@/server/models/screen-handlers";

export async function GET() {
  try {
    return handleGetUsage(await requireLearner());
  } catch (error) {
    return errorResponse(error);
  }
}
