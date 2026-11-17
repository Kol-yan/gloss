import {
  CreateExpressionRequest,
  CreateExpressionResponse,
  ExpressionsResponse,
} from "@/shared/contracts";
import { readBoundedJson } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { createExpression, listExpressions } from "@/server/practice/expressions";

export async function GET() {
  try {
    const learner = await requireLearner();
    return jsonOk(ExpressionsResponse.parse(listExpressions(learner)));
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();

    let input: CreateExpressionRequest;
    try {
      input = CreateExpressionRequest.parse(await readBoundedJson(request));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }

    return jsonOk(CreateExpressionResponse.parse(createExpression(learner, input)));
  } catch (error) {
    return errorResponse(error);
  }
}
