import type { DatabaseSync } from "node:sqlite";
import { MAX_TEXT_LENGTH, type CheckMemoryAppliedRequest, type CheckMemoryState } from "../../shared/contracts";
import { applyCheckMemoryEdits, rebaseCheckMemoryFix } from "../../shared/writing/check-pipeline";
import { withCheckLanguages } from "../../shared/writing/check-languages";
import { normalizeText, plainSpaces, splitSentences } from "../../shared/writing/text";
import type { Learner } from "../auth/sessions";
import { getConfig, isEmbeddedLocalModeActive, type AppConfig } from "../config";
import { withSecretFilter } from "../../shared/writing/secrets";
import { getDb } from "../db";
import { ConflictError, InvalidRequestError } from "../errors";
import { browserKeyRouteAccess, providerAccessForLearner, resolveProviderAccess, resolveTextRoute, usesBrowserKey, type ProviderAccess } from "../models/access";
import { selectTextModelRoute } from "../models/dispatch";
import { ModelNotConfiguredError, UnknownModelError } from "../models/errors";
import { PROOFREAD_ROLE } from "../models/roles";
import { requireTextEpoch, textEpoch } from "../privacy/text-epoch";
import { keepsSecrets, mustHoldBack } from "../privacy/secret-filter";
import { readCheckLanguages } from "../proofread/check-languages";
import type { ProofreadOutput } from "../proofread/schema";
import { proofreadContexts, resolveSentenceAnswers } from "../proofread/sentence-results";
import { deriveSentenceResult } from "./index";
import { decisionsRevision, filterDismissedFixes } from "./decisions";
import { readMyWords } from "../learning/my-words";

type ContextDeps = { db?: DatabaseSync; config?: AppConfig; providerAccess?: ProviderAccess };

export function proofreadMemoryContext(learner: Learner, deps: ContextDeps = {}) {
  const db = deps.db ?? getDb();
  const config = deps.config ?? getConfig();
  try {
    // The context names the model, not the key, so it is the same whether or
    // not this request brought the browser's key.
    const supplied = deps.providerAccess ?? (usesBrowserKey(learner.id, { db, embeddedLocalMode: isEmbeddedLocalModeActive(config) })
      ? browserKeyRouteAccess(learner.id, db) : providerAccessForLearner(learner, { db }));
    const access = resolveProviderAccess(learner.id, supplied, db);
    const route = resolveTextRoute(access, config, PROOFREAD_ROLE.tier, db);
    const byok = access.apiKey !== undefined;
    const { primary } = selectTextModelRoute(route, "proofread", byok ? "byok" : "hosted", db);
    return proofreadContexts(db, learner.id, byok, primary, "check");
  } catch (error) {
    if (!(error instanceof ModelNotConfiguredError || error instanceof UnknownModelError)) throw error;
    return undefined;
  }
}

// Adding a language or changing the filter changes the revision, so every client drops its answers and
// reads them again from memory. The memory itself does not depend on it.
function settingsRevision(db: DatabaseSync, learnerId: string, ctx?: string): string {
  return withSecretFilter(
    withCheckLanguages(ctx?.slice(0, 24) ?? "unconfigured", readCheckLanguages(learnerId, db)), keepsSecrets(learnerId, db),
  );
}

export function memoryRevisions(db: DatabaseSync, learnerId: string, epoch: number, ctx?: string): CheckMemoryState {
  return { textEpoch: epoch, decisionsRevision: decisionsRevision(learnerId, db), settingsRevision: settingsRevision(db, learnerId, ctx) };
}

export function checkMemoryState(learner: Learner, deps: ContextDeps = {}): CheckMemoryState {
  const db = deps.db ?? getDb();
  return memoryRevisions(db, learner.id, textEpoch(learner.id, db), proofreadMemoryContext(learner, { ...deps, db })?.context);
}

export function recordAppliedFix(learner: Learner, input: CheckMemoryAppliedRequest, deps: ContextDeps = {}): boolean {
  const db = deps.db ?? getDb();
  const epoch = requireTextEpoch(learner.id, input.knownEpoch, db);
  const before = plainSpaces(input.before);
  const after = applyCheckMemoryEdits(before, input.edits);
  if (normalizeText(before) !== before || before.trim() !== before || splitSentences(before).length !== 1
    || after === null || after.length > MAX_TEXT_LENGTH || normalizeText(after) !== after) throw new InvalidRequestError();
  const target = splitSentences(after);
  if (target.length !== 1) return false;
  if (mustHoldBack(learner.id, [before, after], db)) return false;
  const contexts = proofreadMemoryContext(learner, { ...deps, db });
  if (!contexts) return false;
  if (input.settingsRevision !== undefined && input.settingsRevision !== settingsRevision(db, learner.id, contexts.context)) {
    throw new ConflictError();
  }
  const source = [{ index: 0, start: 0, end: before.length, text: before }];
  const words = readMyWords(db, learner.id, new Date());
  const derive = (places: { context: string; legacyContext?: string }) => deriveSentenceResult<ProofreadOutput>(
    { db, learnerId: learner.id, epoch, stillCurrent: contexts.stillCurrent, ...places },
    before, target[0].text, (answer) => {
      const visible = filterDismissedFixes(db, learner.id, source, resolveSentenceAnswers(source, [answer], "check", words));
      const rebased = visible.flatMap((fix) => {
        const moved = rebaseCheckMemoryFix(fix, before, after, input.edits);
        if (!moved || moved.start < target[0].start || moved.end > target[0].end) return [];
        return [{ ...moved, start: moved.start - target[0].start, end: moved.end - target[0].start }];
      });
      return { corrections: [], rewrites: [], improvements: [], rebased };
    });
  const { context, legacyContext, previous } = contexts;
  // A sentence known only from the previous prompt stays an answer of that prompt.
  return derive({ context, legacyContext }) || (previous !== undefined && derive(previous));
}
