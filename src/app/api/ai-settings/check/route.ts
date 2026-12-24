import { requireLearner } from "@/server/auth/request";
import { errorResponse } from "@/server/http";
import { handleCheckModel } from "@/server/models/screen-handlers";

export async function POST(request: Request) {
  try {
    return await handleCheckModel(request, await requireLearner());
  } catch (error) {
    return errorResponse(error);
  }
}
