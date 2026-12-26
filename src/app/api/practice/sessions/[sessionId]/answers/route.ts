import { PracticeSessionAnswerRequest, PracticeSessionAnswerResponse } from "@/shared/contracts";
import { readBoundedJson } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonError, jsonOk, modelSetupErrorCode, requestBodyErrorResponse } from "@/server/http";
import {
  answerNeedsModel,
  claimPracticeOutputEvaluation,
  savePracticeOutputEvaluation,
  submitPracticeAnswer,
} from "@/server/practice/sessions";
import { evaluatePracticeOutput, unavailablePracticeOutput } from "@/server/practice/output-evaluation";
import { fundingSource, providerAccessForRequest, usesBrowserKey, type ProviderAccess } from "@/server/models/access";
import { setupMessage } from "@/shared/provider-key-copy";
import { HeldBackError, QuotaExceededError } from "@/server/errors";
import { mustHoldBack } from "@/server/privacy/secret-filter";
import { localModelProblem, ModelNotConfiguredError } from "@/server/models/errors";
import { LOCAL_PROBLEM_MESSAGES } from "@/shared/local-model-copy";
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
    // Refused before it is stored or used up, so the task stays open.
    if (mustHoldBack(learner.id, [input.answer])) throw new HeldBackError();
    let providerAccess: ProviderAccess | undefined;
    try {
      providerAccess = providerAccessForRequest(learner, request);
    } catch (error) {
      // Only an answer in the learner's own words needs a model. It is refused
      // before it is used up, so the learner can add the key and send it again.
      if (!(error instanceof ModelNotConfiguredError) || answerNeedsModel(learner.id, sessionId, input)) throw error;
    }
    const deps = { providerAccess };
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
        const localProblem = localModelProblem(error);
        result = error instanceof QuotaExceededError
          ? unavailablePracticeOutput(`${TODAY_FREE_CHECKS_USED_UP} Your answer wasn't checked.`)
          : setupCode
            ? unavailablePracticeOutput(setupMessage(setupCode, fundingSource(learner.id) !== "byok" ? "hosted" : usesBrowserKey(learner.id) ? "browser" : "server") ?? "We could not check this response just now.")
            : unavailablePracticeOutput(localProblem ? LOCAL_PROBLEM_MESSAGES[localProblem] : undefined);
      }
      evaluation = savePracticeOutputEvaluation(learner.id, input.exerciseId, claim.requestHash, result);
    }
    return jsonOk(PracticeSessionAnswerResponse.parse(submitPracticeAnswer(learner.id, sessionId, input, deps, evaluation)));
  } catch (error) {
    return errorResponse(error);
  }
}
