import { requireTextEpoch } from "@/server/privacy/text-epoch";
import { ProofreadRequest, ProofreadResponse } from "@/shared/contracts";
import { readBoundedText } from "@/server/bounded-body";
import { requireLearner } from "@/server/auth/request";
import { errorResponse, jsonOk, requestBodyErrorResponse } from "@/server/http";
import { readDictionary } from "@/server/proofread/dictionary";
import { proofread } from "@/server/proofread/service";
import { providerAccessForRequest } from "@/server/models/access";
import { ModelNotConfiguredError } from "@/server/models/errors";
import { modelRequestClient } from "@/server/usage/request-telemetry";
import { respectDictionary } from "@/shared/writing/dictionary";
import { embeddedProviderKeyChannelAuthorized } from "@/server/auth/embedded-provider-key-channel";
import { withWritingRetryPermit } from "@/server/budget/provider-request";

// The text is capped at 6000 UTF-16 units; this also caps its JSON envelope.
const MAX_BODY_BYTES = 100_000;

export async function POST(request: Request) {
  try {
    const learner = await requireLearner();

    let input: ProofreadRequest;
    try {
      const raw = await readBoundedText(request, MAX_BODY_BYTES);
      input = ProofreadRequest.parse(JSON.parse(raw));
    } catch (error) {
      return requestBodyErrorResponse(error);
    }

    const client = modelRequestClient(request.headers.get("x-gloss-client"));
    // The web editor's "Check with AI" used to send fresh on the whole text.
    // It now means "check what memory does not know", so the legacy bit is a
    // no-op for web; other callers keep their explicit fresh semantics.
    if (client === "web" && input.fresh) input = { ...input, fresh: undefined };

    requireTextEpoch(learner.id, input.knownEpoch);
    let providerAccess: ReturnType<typeof providerAccessForRequest> | undefined;
    if (input.memoryOnly) {
      // A memory-only lookup does not need a model route; missing provider
      // credentials make it an empty lookup, not a failed request.
      try {
        providerAccess = providerAccessForRequest(learner, request);
      } catch (error) {
        if (!(error instanceof ModelNotConfiguredError)) throw error;
      }
    } else {
      providerAccess = providerAccessForRequest(learner, request);
    }

    // The Mac app's explicit "Try again" for one writing check: only this
    // desktop request, bound by the embedded local secret and never a
    // memory-only lookup, may spend one provider attempt past the pause.
    const retryWriting = client === "desktop" && !input.memoryOnly &&
      request.headers.get("x-gloss-retry-writing") === "1" &&
      embeddedProviderKeyChannelAuthorized(request);
    const answer = retryWriting
      ? await withWritingRetryPermit(() => proofread(learner, input, { providerAccess, client }))
      : await proofread(learner, input, { providerAccess, client });
    // The Mac app's check of selected text shows this answer as it is. Checks
    // while typing name their sentences, keep the answer and apply the
    // dictionary themselves, so a removed word is marked again at once.
    if (client === "desktop" && !input.sentences) {
      answer.suggestions = respectDictionary(answer.suggestions, readDictionary(learner.id));
    }
    return jsonOk(ProofreadResponse.parse(answer));
  } catch (error) {
    return errorResponse(error);
  }
}
