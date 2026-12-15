import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk } from "@/server/http";
import { getForgetStatus } from "@/server/privacy/text-storage";

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const learner = await requireLearner();
    const { id } = await context.params;
    const operationId = Number(id);
    if (!/^\d+$/.test(id) || !Number.isSafeInteger(operationId) || operationId <= 0) return jsonError("not_found");
    const result = getForgetStatus(learner.id, operationId);
    if (!result) return jsonError("not_found");
    return jsonOk({ ...result, operationId }, result.status === "pending" ? 202 : 200);
  } catch (error) {
    return errorResponse(error);
  }
}
