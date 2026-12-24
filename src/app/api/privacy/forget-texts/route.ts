import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk } from "@/server/http";
import { forgetTexts } from "@/server/privacy/text-storage";

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();
    const result = forgetTexts(learner.id);
    return jsonOk(result, result.status === "pending" ? 202 : 200);
  } catch (error) {
    return errorResponse(error);
  }
}
