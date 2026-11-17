import { CreateTaskRequest, PracticeTask } from "@/shared/contracts";
import { readBoundedJson } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { createTask } from "@/server/practice/tasks";
import { providerAccessFromRequest } from "@/server/models/access";

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();

    let input: CreateTaskRequest;
    try {
      input = CreateTaskRequest.parse(await readBoundedJson(request));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }

    return jsonOk(PracticeTask.parse(await createTask(learner, input, {
      providerAccess: providerAccessFromRequest(request, learner),
    })));
  } catch (error) {
    return errorResponse(error);
  }
}
