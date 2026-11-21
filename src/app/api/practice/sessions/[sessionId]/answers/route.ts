import { modelSetupErrorMessage, PracticeSessionAnswerRequest, PracticeSessionAnswerResponse } from "@/shared/contracts";
import { readBoundedJson } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk, modelSetupErrorCode, requestBodyErrorResponse } from "@/server/http";
import {
  claimPracticeOutputEvaluation,
  savePracticeOutputEvaluation,
  submitPracticeAnswer,
} from "@/server/practice/sessions";
import { evaluatePracticeOutput, unavailablePracticeOutput } from "@/server/practice/output-evaluation";
import { providerAccessForLearner } from "@/server/models/access";
import { QuotaExceededError } from "@/server/errors";
import { TODAY_FREE_CHECKS_USED_UP } from "@/shared/quota-messages";

export async function POST(request: Request, context: { params: Promise<{ sessionId: string }> }) {
  try {
    const learner = await requireLearner();
    const { sessionId } = await context.params;
    let input: PracticeSessionAnswerRequest;
    try {
      input = PracticeSessionAnswerRequest.parse(await readBoundedJson(request));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }
    const deps = { providerAccess: providerAccessForLearner(learner) };
    let evaluation;
    const claim = claimPracticeOutputEvaluation(learner.id, sessionId, input);
    if (claim.kind === "busy") return jsonError("model_unavailable", 503);
    if (claim.kind === "saved") {
      evaluation = claim.evaluation;
    } else if (claim.kind === "run") {
      let result;
      try {
        result = await evaluatePracticeOutput({
          ...claim.context,
          response: input.answer,
          requestId: `practice-output:${sessionId}:${input.exerciseId}`,
        }, deps);
      } catch (error) {
        const setupCode = modelSetupErrorCode(error);
        result = error instanceof QuotaExceededError
          ? unavailablePracticeOutput(`${TODAY_FREE_CHECKS_USED_UP} Your answer wasn't checked.`)
          : setupCode
            ? unavailablePracticeOutput(modelSetupErrorMessage(setupCode) ?? "We could not check this response just now.")
            : unavailablePracticeOutput();
      }
      evaluation = savePracticeOutputEvaluation(learner.id, input.exerciseId, claim.requestHash, result);
    }
    return jsonOk(PracticeSessionAnswerResponse.parse(submitPracticeAnswer(learner.id, sessionId, input, deps, evaluation)));
  } catch (error) {
    return errorResponse(error);
  }
}
