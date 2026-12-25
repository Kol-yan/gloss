import { PROVIDER_KEY_MESSAGE } from "@/shared/provider-key";
import type { LocalProblem } from "@/shared/local-model-copy";
import { setupMessage } from "@/shared/provider-key-copy";
// Typed browser requests. Credentials are attached only to explicit cloud calls;
// shared response schemas keep malformed results out of the interface.
import { z } from "zod";
import { forgetProviderKey, getAccessSnapshot, getRequestProviderKey, isProviderKey, noteProviderKeyAnswer, saveProviderKey, setCurrentSession } from "./access-store";
import { publishTextPrivacy } from "./text-privacy-events";
import { clearDraft } from "@/features/editor/draft";
import {
  ApiError,
  ByokAccessResponse,
  CreateExpressionResponse,
  DetectResponse,
  DictationResponse,
  EdgeWordsResponse,
  ExpressionsResponse,
  ForgetTextsResponse,
  GrammarHideResponse,
  GrammarPointsResponse,
  GrammarRewriteAnswerResponse,
  GrammarRewriteNextResponse,
  RecordMistakeResponse,
  LearningResponse,
  WritingEvidenceResponse,
  MeResponse,
  ProofreadResponse,
  SuggestionDecisionResponse,
  TranscribeResponse,
  CheckLanguagesResponse,
  AppearanceBody,
  DictionaryResponse,
  CheckMemoryState,
  CheckMemoryDismissed,
  WordsResponse,
  WordStatusResponse,
  type ApiErrorCode,
  type CreateExpressionRequest,
  type DetectSentenceRequest,
  type DictionaryRequest,
  type RecordMistakeRequest,
  type SuggestionDecision,
  type WritingEvidenceRequest,
} from "@/shared/contracts";

// "network": the request never got an answer. "bad_response": the answer did
// not match the contract. Everything else is the server's own code.
export type FailureCode = ApiErrorCode | "network" | "bad_response";

export type ApiFailure = {
  ok: false;
  code: FailureCode;
  message: string;
  retryAt?: number;
  task?: "dictation" | "writing" | "practice";
  fallbackConfigured?: boolean;
  // Present on 409 texts_forgotten: the server's current text epoch. Cloud
  // answers from older epochs must be dropped synchronously.
  textEpoch?: number;
  // Why a model on the person's own computer did not answer; `message` says it.
  localProblem?: LocalProblem;
};
export type ApiResult<T> = { ok: true; data: T } | ApiFailure;

const GENERIC_MESSAGE = "Something went wrong. Please try again.";
const PROVIDER_HEADER = "X-Gloss-Provider-Key";
// Labels model-backed requests for the server's usage log.
const CLIENT_HEADER = "X-Gloss-Client";
const GuestAccessResponse = z.object({
  siteKey: z.string().nullable(),
  available: z.boolean(),
  action: z.string().max(32).regex(/^[A-Za-z0-9_-]+$/).optional(),
  localDesktop: z.boolean().optional(),
}).strict();
export type GuestBootstrapResult =
  | { kind: "ready" }
  | { kind: "turnstile"; siteKey: string; action?: string }
  | { kind: "local_desktop" }
  | { kind: "unavailable"; message?: string };
let sessionEpoch = 0;
let meRequest: Promise<ApiResult<MeResponse>> | null = null;
let guestBootstrapRequest: Promise<GuestBootstrapResult> | null = null;
let guestSessionRequest: Promise<ApiResult<MeResponse>> | null = null;
let accessMutationQueue: Promise<void> = Promise.resolve();
let accessMutationEpoch = 0;

function queueAccessMutation<T>(operation: () => Promise<T>): Promise<T> {
  const next = accessMutationQueue.then(operation, operation);
  accessMutationQueue = next.then(() => undefined, () => undefined);
  return next;
}

// RFC 4122 v4 id. crypto.randomUUID only exists on secure origins, and the dev
// server is often opened by IP address.
export function newRequestId(): string {
  const c = globalThis.crypto;
  if (typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = c.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function call<S extends z.ZodType>(path: string, init: RequestInit, schema: S, privateKey = ""): Promise<ApiResult<z.infer<S>>> {
  let response: Response;
  const headers = new Headers(init.headers);
  headers.set(CLIENT_HEADER, "web");
  try {
    response = await fetch(path, { ...init, headers, cache: "no-store", credentials: "same-origin" });
  } catch {
    return { ok: false, code: "network", message: "We couldn't reach gloss. Check your connection." };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }

  if (privateKey && JSON.stringify(body)?.includes(privateKey)) {
    return { ok: false, code: "bad_response", message: GENERIC_MESSAGE };
  }

  if (!response.ok) {
    const parsed = ApiError.safeParse(body);
    if (parsed.success) {
      const { code, message, retryAt, task, fallbackConfigured, textEpoch, localProblem } = parsed.data.error;
      return {
        ok: false,
        code,
        message: setupMessage(code, getAccessSnapshot().session?.keySource) ?? message,
        ...(retryAt === undefined ? {} : { retryAt }),
        ...(task === undefined ? {} : { task }),
        ...(fallbackConfigured === undefined ? {} : { fallbackConfigured }),
        ...(textEpoch === undefined ? {} : { textEpoch }),
        ...(localProblem === undefined ? {} : { localProblem }),
      };
    }
    return { ok: false, code: "internal", message: GENERIC_MESSAGE };
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) return { ok: false, code: "bad_response", message: GENERIC_MESSAGE };
  return { ok: true, data: parsed.data };
}

function postJson(body: unknown): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

function learnerPostJson(learnerId: string, body: unknown): RequestInit {
  const init = postJson(body);
  const headers = new Headers(init.headers);
  headers.set("x-gloss-learner", learnerId);
  return { ...init, headers };
}

export function getMe(): Promise<ApiResult<MeResponse>> {
  if (meRequest) return meRequest;
  const epoch = sessionEpoch;
  const request = call("/api/me", { method: "GET" }, MeResponse).then((result) => {
    if (epoch === sessionEpoch) {
      if (result.ok) setCurrentSession(result.data);
      else if (isUnauthorized(result)) setCurrentSession(null);
    }
    return result;
  });
  meRequest = request;
  void request.then(() => {
    if (meRequest === request) meRequest = null;
  });
  return request;
}

// The first page visit checks guest availability before creating a learner.
// Sharing this promise also protects development StrictMode from duplicate
// guest creation when several page components ask for the session together.
export function bootstrapGuestAccess(): Promise<GuestBootstrapResult> {
  if (guestBootstrapRequest) return guestBootstrapRequest;
  const mutationEpoch = accessMutationEpoch;
  const request = (async (): Promise<GuestBootstrapResult> => {
    const me = await getMe();
    if (me.ok) return { kind: "ready" };
    if (!isUnauthorized(me)) return { kind: "unavailable" };

    const access = await call("/api/access/guest", { method: "GET" }, GuestAccessResponse);
    if (mutationEpoch !== accessMutationEpoch) {
      return getAccessSnapshot().session ? { kind: "ready" } : { kind: "unavailable" };
    }
    if (!access.ok || !access.data.available) return { kind: "unavailable" };
    if (access.data.localDesktop) return { kind: "local_desktop" };
    if (access.data.siteKey) return {
      kind: "turnstile",
      siteKey: access.data.siteKey,
      ...(access.data.action ? { action: access.data.action } : {}),
    };

    const created = await createGuestSession();
    return created.ok ? { kind: "ready" } : { kind: "unavailable", message: created.message };
  })();
  guestBootstrapRequest = request;
  void request.then(() => {
    if (guestBootstrapRequest === request) guestBootstrapRequest = null;
  });
  return request;
}

export function createGuestSession(turnstileToken?: string): Promise<ApiResult<MeResponse>> {
  const current = getAccessSnapshot().session;
  if (current) return Promise.resolve({ ok: true, data: current });
  if (guestSessionRequest) return guestSessionRequest;

  const mutationEpoch = accessMutationEpoch;
  const body = turnstileToken ? { turnstileToken } : {};
  const request = queueAccessMutation(async () => {
    const session = getAccessSnapshot().session;
    if (session) return { ok: true as const, data: session };
    if (mutationEpoch !== accessMutationEpoch) {
      return { ok: false as const, code: "unauthorized" as const, message: "Open Settings to set up AI and keep going." };
    }
    const result = await call("/api/access/guest", postJson(body), MeResponse);
    if (result.ok) {
      sessionEpoch += 1;
      meRequest = null;
      setCurrentSession(result.data);
    }
    return result;
  });
  guestSessionRequest = request;
  void request.then(() => {
    if (guestSessionRequest === request) guestSessionRequest = null;
  });
  return request;
}

async function paidCall<S extends z.ZodType>(path: string, init: RequestInit, schema: S): Promise<ApiResult<z.infer<S>>> {
  if (!getAccessSnapshot().session) {
    const me = await getMe();
    if (!me.ok) return me;
  }
  const key = getRequestProviderKey();
  const headers = new Headers(init.headers);
  if (key) headers.set(PROVIDER_HEADER, key);
  const result = await call(path, { ...init, headers }, schema, key);
  if (!result.ok && result.code === "provider_key_rejected") noteProviderKeyAnswer(true);
  else if (result.ok && !path.startsWith("/api/check-memory/")) noteProviderKeyAnswer(false);
  return result;
}

export async function enrollByok(value: string): Promise<ApiResult<ByokAccessResponse>> {
  const key = value.trim();
  if (!isProviderKey(key)) {
    return { ok: false, code: "invalid_request", message: PROVIDER_KEY_MESSAGE };
  }
  // Mark the intent before waiting for an in-flight session read or guest
  // creation. Stale reads and guest bootstrap results must not win this race.
  accessMutationEpoch += 1;
  sessionEpoch += 1;
  meRequest = null;
  return queueAccessMutation(async () => {
    const init = postJson({});
    const headers = new Headers(init.headers);
    headers.set(PROVIDER_HEADER, key);
    const result = await call("/api/access/byok", { ...init, headers }, ByokAccessResponse, key);
    if (result.ok) {
      sessionEpoch += 1;
      meRequest = null;
      const { keyCheck, ...session } = result.data;
      if (session.keySource === "browser") saveProviderKey(key, keyCheck);
      setCurrentSession(session);
    }
    return result;
  });
}

export async function signOut() {
  const result = await call("/api/access/signout", postJson({}), z.object({ ok: z.literal(true) }));
  if (result.ok) {
    sessionEpoch += 1;
    meRequest = null;
    clearDraft();
    forgetProviderKey();
    setCurrentSession(null);
  }
  return result;
}

export function proofread(text: string, requestId: string = newRequestId()) {
  return paidCall("/api/proofread", postJson({ requestId, text }), ProofreadResponse);
}

// Privacy-gated cloud call options: the caller's current text epoch travels
// with the request, and an explicit re-check after a forget bypasses the
// server read cache. Only the explicit button uses fresh, and only once.
export type CloudCheckOptions = {
  learnerId: string;
  knownEpoch?: number;
  fresh?: boolean;
  sentences?: string[];
  memoryOnly?: boolean;
};

export function proofreadGated(
  text: string,
  options: CloudCheckOptions,
  requestId: string = newRequestId(),
) {
  return paidCall(
    "/api/proofread",
    learnerPostJson(options.learnerId, {
      requestId,
      text,
      ...(options.knownEpoch !== undefined ? { knownEpoch: options.knownEpoch } : {}),
      ...(options.fresh ? { fresh: true } : {}),
      ...(options.sentences && options.sentences.length > 0 ? { sentences: options.sentences } : {}),
      ...(options.memoryOnly ? { memoryOnly: true } : {}),
    }),
    ProofreadResponse,
  );
}

// Classifies changed sentences after a typing pause. Sentences are identified by
// the SHA-256 of their normalized text; the response carries probabilities only.
export function detect(sentences: DetectSentenceRequest[], requestId: string = newRequestId()) {
  return paidCall("/api/detect", postJson({ requestId, sentences }), DetectResponse);
}

// Same guard as detect: the caller's epoch travels with the request.
export function detectGated(
  sentences: DetectSentenceRequest[],
  options: CloudCheckOptions,
  requestId: string = newRequestId(),
) {
  return paidCall(
    "/api/detect",
    learnerPostJson(options.learnerId, {
      requestId,
      ...(options.knownEpoch !== undefined ? { knownEpoch: options.knownEpoch } : {}),
      sentences,
    }),
    DetectResponse,
  );
}

/** Saves the languages writing checks cover, for every app of this learner. */
export function saveCheckLanguages(languages: readonly string[]) {
  return call("/api/ai-settings/check-languages", { ...postJson({ languages }), method: "PUT" }, CheckLanguagesResponse);
}

/** The dictionary this computer's gloss keeps; other servers have none. */
export function getAppearance() {
  return call("/api/ai-settings/appearance", { method: "GET" }, AppearanceBody);
}

export function getDictionary() {
  return call("/api/ai-settings/dictionary", { method: "GET" }, DictionaryResponse);
}

export function changeDictionary(change: DictionaryRequest) {
  return call("/api/ai-settings/dictionary", postJson(change), DictionaryResponse);
}

// Check-memory endpoints (wave 4): revisions and dismissal keys travel
// without any text except the applied post, whose `before` is one sentence
// the learner's own applied fix touched. Every call is learner-gated the
// same way as proofread: the epoch fence travels, and the caller re-checks
// currency after the await.

/** `GET /api/check-memory/state`: both revisions and the epoch, no text. */
export function checkMemoryStateGated(options: CloudCheckOptions) {
  const headers = new Headers();
  headers.set("x-gloss-learner", options.learnerId);
  return call("/api/check-memory/state", { method: "GET", headers }, CheckMemoryState);
}

/** `GET /api/check-memory/dismissed?since=N`: keys dismissed since a revision. */
export function checkMemoryDismissedGated(since: number, options: CloudCheckOptions) {
  const headers = new Headers();
  headers.set("x-gloss-learner", options.learnerId);
  return call(`/api/check-memory/dismissed?since=${encodeURIComponent(String(since))}`, { method: "GET", headers }, CheckMemoryDismissed);
}

/** `POST /api/check-memory/dismissed`: remember one dismissal by decision key. */
export function postCheckMemoryDismissedGated(decisionKey: string, options: CloudCheckOptions) {
  return paidCall(
    "/api/check-memory/dismissed",
    learnerPostJson(options.learnerId, {
      knownEpoch: options.knownEpoch ?? 0,
      decisionKey,
    }),
    CheckMemoryState,
  );
}

/** `POST /api/check-memory/applied`: one previously checked sentence changed
 * by applied fixes; ranges are relative to that sentence. */
export function postCheckMemoryAppliedGated(
  before: string,
  edits: Array<{ start: number; end: number; replacement: string }>,
  options: CloudCheckOptions & { settingsRevision?: string },
) {
  return paidCall(
    "/api/check-memory/applied",
    learnerPostJson(options.learnerId, {
      knownEpoch: options.knownEpoch ?? 0,
      ...(options.settingsRevision === undefined ? {} : { settingsRevision: options.settingsRevision }),
      before,
      edits,
    }),
    z.object({ derived: z.boolean() }),
  );
}

export function recordDecision(suggestionId: string, decision: SuggestionDecision, textHash: string) {
  return call(`/api/suggestions/${encodeURIComponent(suggestionId)}`, postJson({ decision, textHash }), SuggestionDecisionResponse);
}

// An accepted correction counts as one mistake; the answer says whether it was
// the third in 14 days and a grammar point was added to practice.
export function recordMistake(request: RecordMistakeRequest) {
  return call("/api/mistakes", postJson(request), RecordMistakeResponse);
}

// Undo took the correction back, so it no longer counts.
export function forgetMistake(suggestionId: string) {
  return call(`/api/mistakes?suggestionId=${encodeURIComponent(suggestionId)}`, { method: "DELETE" }, z.object({ forgotten: z.boolean() }));
}

export function getEdgeWords() {
  return call("/api/words/edge", { method: "GET" }, EdgeWordsResponse);
}

export function listGrammarPoints() {
  return call("/api/grammar", { method: "GET" }, GrammarPointsResponse);
}

// "Not for me".
export function hideGrammarPoint(pointId: string) {
  return call(`/api/grammar/${encodeURIComponent(pointId)}/hide`, postJson({}), GrammarHideResponse);
}

export function getGrammarRewrite(sessionId: string) {
  return call(`/api/practice/sessions/${encodeURIComponent(sessionId)}/grammar`, { method: "GET" }, GrammarRewriteNextResponse);
}

export function answerGrammarRewrite(taskId: string, answer: string) {
  return call(`/api/practice/grammar/${encodeURIComponent(taskId)}/answer`, postJson({ answer }), GrammarRewriteAnswerResponse);
}

export function skipGrammarRewrite(taskId: string) {
  return call(`/api/practice/grammar/${encodeURIComponent(taskId)}/skip`, postJson({}), z.object({ skipped: z.literal(true) }));
}

export function createExpression(request: CreateExpressionRequest) {
  return call("/api/expressions", postJson(request), CreateExpressionResponse);
}

export function listExpressions() {
  return call("/api/expressions", { method: "GET" }, ExpressionsResponse);
}

// Saved expressions and practice words together, for My words.
export function listWords(query: { search?: string; status?: "learning" | "ready" | "active" | "hidden"; sort?: "recent" | "alpha" | "status" } = {}) {
  const params = new URLSearchParams();
  if (query.search?.trim()) params.set("search", query.search.trim());
  if (query.status) params.set("status", query.status);
  if (query.sort && query.sort !== "recent") params.set("sort", query.sort);
  const suffix = params.size ? `?${params.toString()}` : "";
  return call(`/api/words${suffix}`, { method: "GET" }, WordsResponse);
}

// Move one word by hand: mark it known, hide it, or bring it back to learning.
export function setWordStatus(expressionId: string, status: "learning" | "ready" | "hidden") {
  return call(`/api/words/${encodeURIComponent(expressionId)}`, postJson({ status }), WordStatusResponse);
}

// Undo the last hand move of a word; the server restores the exact state.
export function undoWordMove(expressionId: string) {
  return call(`/api/words/${encodeURIComponent(expressionId)}/undo`, postJson({}), WordStatusResponse);
}

export function learnExpressions(text: string, requestId: string = newRequestId()) {
  return paidCall("/api/learning", postJson({ requestId, text }), LearningResponse);
}

// Same guard as the other cloud calls: the caller's epoch travels along.
export function learnExpressionsGated(
  text: string,
  options: CloudCheckOptions,
  requestId: string = newRequestId(),
) {
  return paidCall(
    "/api/learning",
    learnerPostJson(options.learnerId, {
      requestId,
      ...(options.knownEpoch !== undefined ? { knownEpoch: options.knownEpoch } : {}),
      text,
    }),
    LearningResponse,
  );
}

export function recordWritingEvidence(input: WritingEvidenceRequest) {
  return call("/api/expressions/writing", postJson(input), WritingEvidenceResponse);
}

// `audio` must be RIFF/WAVE mono 16-bit PCM (see src/features/speech/wav.ts).
export function transcribe(attemptId: string, audio: Blob, signal?: AbortSignal) {
  const form = new FormData();
  form.set("attemptId", attemptId);
  form.set("audio", audio, "answer.wav");
  return paidCall("/api/speech/transcribe", { method: "POST", body: form, signal }, TranscribeResponse);
}

// Same audio format as transcribe. Returns text ready to insert where the learner writes.
export function dictate(audio: Blob, signal?: AbortSignal) {
  const form = new FormData();
  form.set("audio", audio, "dictation.wav");
  return paidCall("/api/speech/dictate", { method: "POST", body: form, signal }, DictationResponse);
}

export function isUnauthorized(failure: ApiFailure): boolean {
  return failure.code === "unauthorized";
}

// Cloud features are off for today (kill switch or spent budget).
export function isAiOff(failure: ApiFailure): boolean {
  return failure.code === "ai_disabled" || failure.code === "budget_exhausted";
}

export function isQuota(failure: ApiFailure): boolean {
  return failure.code === "quota_exceeded";
}

export function isTextsForgotten(failure: ApiFailure): boolean {
  return failure.code === "texts_forgotten";
}

// "Forget my texts": asks the server to erase readable fragments and bump the
// text epoch. The Settings UI calls this with no arguments, so the privacy
// hold lives inside: the registered scope (editor session) drops its grants
// and L1 answers synchronously before the POST, adopts the returned epoch
// afterwards, and reconciles from a fresh /api/me when the network outcome
// is unknown. Holds and epochs propagate across same-origin tabs through the
// shared text-privacy channel, so every open editor drops at once.
export type ForgetScope = {
  learnerId: string | null;
  // Synchronous: close the scope and clear L1, before the POST goes out.
  hold: () => void;
  // A positive epoch from pending/done: re-arm the scope.
  adopt: (epoch: number) => void;
  // The network outcome is unknown: re-read the scope identity from the server.
  reconcile: () => Promise<void>;
};

let forgetScope: ForgetScope | null = null;

export function registerForgetScope(scope: ForgetScope | null): void {
  forgetScope = scope;
}

export function forgetTexts() {
  const learnerId = getAccessSnapshot().session?.learner.id ?? forgetScope?.learnerId ?? null;
  const scope = forgetScope?.learnerId === learnerId ? forgetScope : null;
  scope?.hold();
  clearDraft();
  if (learnerId) publishTextPrivacy(learnerId, null);
  return (async () => {
    const body = { requestId: newRequestId() };
    const init = learnerId ? learnerPostJson(learnerId, body) : postJson(body);
    const result = await call("/api/privacy/forget-texts", init, ForgetTextsResponse);
    if (result.ok) {
      if (forgetScope === scope) scope?.adopt(result.data.epoch);
      if (learnerId) publishTextPrivacy(learnerId, result.data.epoch);
    } else if (result.code === "network" || result.code === "bad_response") {
      if (forgetScope === scope) await scope?.reconcile();
    }
    return result;
  })();
}

// Follows one forget-texts operation until it reports done.
export function forgetTextsStatus(operationId: number) {
  const learnerId = getAccessSnapshot().session?.learner.id;
  return call(
    `/api/privacy/forget-texts/${encodeURIComponent(String(operationId))}`,
    { method: "GET", headers: learnerId ? { "x-gloss-learner": learnerId } : undefined },
    ForgetTextsResponse,
  );
}
