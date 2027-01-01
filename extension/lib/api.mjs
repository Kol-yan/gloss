// Calls to the learner's gloss server. Requests carry the browser's gloss
// session cookie (credentials: "include") and nothing about the page they
// came from: no page address, title or referrer.

import { prepareCaptureSentence } from "../capture.mjs";
import { outdatedSide } from "./compat.mjs";

export const MAX_CHECK_LENGTH = 6000;
// A session token from the Mac app belongs only to an engine on this
// computer. It is a header, never a cookie or a stored setting.
export function isLoopbackOrigin(origin) {
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:")
      && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  } catch {
    return false;
  }
}
const DEFAULT_TIMEOUT_MS = 10_000;
// A check waits for a model, and the engine decides how long that may take: a
// model on this computer gets 75 seconds there, and its fallback more. This
// limit only ends a request that nobody will answer any more.
const CHECK_TIMEOUT_MS = 180_000;
// How long one answer of /api/meta counts. An updated app or server is noticed
// within a minute.
const META_TTL_MS = 60_000;
const META_TIMEOUT_MS = 3_000;
// Failures that say nothing about versions: no request reached a server.
const NOT_ANSWERED = new Set(["settings", "not_allowed", "unreachable", "slow", "stale"]);
const CATEGORIES = new Set(["error", "style", "expression"]);
const SOURCES = new Set(["local", "ai"]);
const FAMILIARITIES = new Set(["new", "known_unused", "used"]);

// Extension-level error codes. They name what the learner can do about it,
// not what the server said.
// - settings: no valid server address is saved.
// - not_allowed: the browser has not granted access to that address.
// - unreachable: the server did not answer.
// - slow: the server took the check, but the answer did not come in time.
// - signed_out: no gloss session in this browser.
// - paused: cloud checks are off.
// - update_extension, update_app, update_server: this extension and the server
//   no longer fit together; the code names which one to update.
// - mac_unlinked: gloss for Mac runs, but this browser cannot connect to it.
// - setup error codes: add, choose, or replace the configured model credentials.
// - builtin_model_unavailable: the model on this Mac cannot answer; the reason
//   says why.
// - rate_limited, invalid, unavailable: try again later, or never for this input.
export function errorFromResponse(status, body) {
  const code = body?.error?.code;
  switch (code) {
    case "unauthorized": return "signed_out";
    case "texts_forgotten": return "texts_forgotten";
    case "rate_limited": return "rate_limited";
    case "ai_disabled": return "paused";
    case "provider_key_missing":
    case "model_not_selected":
    case "builtin_model_unavailable":
    case "provider_key_rejected": return code;
    case "invalid_request": return "invalid";
    default: return status === 401 ? "signed_out" : "unavailable";
  }
}

function providerPauseFromResponse(body) {
  const pause = body?.error;
  const tasks = new Set(["dictation", "writing", "practice"]);
  if (!Number.isSafeInteger(pause?.retryAt) || pause.retryAt <= 0
    || !tasks.has(pause?.task) || typeof pause?.fallbackConfigured !== "boolean") return null;
  return {
    retryAt: pause.retryAt,
    task: pause.task,
    fallbackConfigured: pause.fallbackConfigured,
  };
}

// The provider's display name, sent only with a rejected key.
function providerNameFromResponse(body) {
  const name = body?.error?.provider;
  return typeof name === "string" && name.length > 0 && name.length <= 40 ? name : null;
}

// Why a model on this computer cannot answer: the built-in one, or the person's
// own model server. gloss writes the sentence itself.
function modelReasonFromResponse(body) {
  const message = body?.error?.message;
  return typeof message === "string" && message.length > 0 && message.length <= 200 ? message : null;
}

const isText = (value) => typeof value === "string";
const isIndex = (value) => Number.isInteger(value) && value >= 0;
const normalizeText = (text) => text.normalize("NFC").replace(/\r\n?/g, "\n");

// The caller's text epoch travels with model-backed requests when the router
// knows it. The server answers 409 texts_forgotten when the scope moved on.
function withEpoch(body, context) {
  const epoch = context?.knownEpoch;
  return Number.isInteger(epoch) && epoch > 0 ? { ...body, knownEpoch: epoch } : body;
}

async function hashText(text) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Keeps only suggestions that can be placed in the checked text. Ranges are
// UTF-16 indices into the normalized text the server checked, and a
// suggestion applies only where that text still reads `original`.
//
// Older engines answer the same hunks without an `id`, a `category` or a
// `reason`, and without a top-level `textHash` on the response. Dropping
// those answers leaves the learner with only the local guess and an empty
// badge, so the reader fills the gaps: a stable derived id, the `error`
// category, an empty reason (the sentence UI never shows it), and a locally
// computed text hash. A derived id cannot be decided server-side; reporting
// it is still attempted and the server ignores what it does not know.
export function readSuggestions(text, list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((s) =>
      s && (s.id === undefined || (isText(s.id) && s.id.length <= 100))
      && (s.category === undefined || CATEGORIES.has(s.category))
      && (s.source === undefined || SOURCES.has(s.source))
      && (s.origin === undefined || s.origin === "learning")
      && (s.ipa === undefined || s.ipa === null || isText(s.ipa))
      && isIndex(s.start) && isIndex(s.end) && s.end >= s.start && s.end <= text.length
      && isText(s.original) && isText(s.replacement)
      && (s.reason === undefined || isText(s.reason))
      && (s.decisionKey === undefined || (isText(s.decisionKey) && s.decisionKey.length <= 200))
      && text.slice(s.start, s.end) === s.original,
    ).map((s, index) => ({
      id: isText(s.id) && s.id.length <= 100 ? s.id : `ai-${s.start}-${s.end}-${index}`,
      source: SOURCES.has(s.source) ? s.source : "ai",
      ...(s.origin === "learning" ? { origin: "learning" } : {}),
      ...(s.decisionKey === undefined ? {} : { decisionKey: s.decisionKey }),
      category: CATEGORIES.has(s.category) ? s.category : "error",
      start: s.start,
      end: s.end,
      original: s.original,
      replacement: s.replacement,
      reason: isText(s.reason) ? s.reason : "",
      meaningChange: s.meaningChange === true,
      meaning: isText(s.meaning) ? s.meaning : null,
      ...(isText(s.ipa) || s.ipa === null ? { ipa: s.ipa } : {}),
      ...(isText(s.word?.text) && isIndex(s.word?.rank) ? { word: { text: s.word.text, rank: s.word.rank } } : {}),
    }));
}

// Memory-only answers name the sentences the engine did not know by their
// zero-based index in the request. Missing or malformed metadata is an
// unavailable answer, never a guess that every sentence was known.
export function readUnknown(value, count) {
  if (!Array.isArray(value) || !Number.isInteger(count) || count < 1) return null;
  const seen = new Set();
  for (const index of value) {
    if (!Number.isInteger(index) || index < 0 || index >= count || seen.has(index)) return null;
    seen.add(index);
  }
  return [...value];
}

export function readWords(body) {
  const items = Array.isArray(body?.expressions) ? body.expressions : [];
  const words = [];
  for (const item of items) {
    const expression = item?.expression;
    if (!isText(expression?.text) || !expression.text.trim()) continue;
    words.push({
      ...(isText(expression.id) ? { id: expression.id } : {}),
      text: expression.text,
      meaning: isText(expression.meaning) ? expression.meaning : "",
      ipa: isText(expression.ipa) ? expression.ipa : null,
      ...(FAMILIARITIES.has(expression.familiarity) ? { familiarity: expression.familiarity } : {}),
    });
  }
  return words;
}

function readTodayWords(body) {
  if (!body || typeof body.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.day)
    || !Array.isArray(body.words) || !Array.isArray(body.ownWords)) return null;
  const words = body.words.filter((word) => isText(word?.id, 100) && isText(word?.text, 120)
    && isText(word?.reason, 250) && typeof word?.usedToday === "boolean")
    .map(({ id, text, reason, usedToday }) => ({ id, text, reason, usedToday }));
  const ownWords = body.ownWords.filter((word) => isText(word?.id, 100) && isText(word?.text, 120))
    .map(({ id, text }) => ({ id, text }));
  if (words.length !== body.words.length || ownWords.length !== body.ownWords.length) return null;
  return { day: body.day, words, ownWords };
}

export function readRevisions(data) {
  const out = {};
  if (Number.isSafeInteger(data?.decisionsRevision) && data.decisionsRevision >= 0) out.decisionsRevision = data.decisionsRevision;
  if (typeof data?.settingsRevision === "string" && data.settingsRevision.length <= 64) out.settingsRevision = data.settingsRevision;
  return out;
}

// `resolveOrigin` answers { origin } or { error }, so a missing setting or
// permission is reported without a request. `version` and `platform` describe
// this extension: 0.1.0-alpha.1 and chrome. `sharesVersion` says whether the
// person lets it name them to the server.
export function createApi({ fetch, resolveOrigin, randomId, version = "", platform = "", sharesVersion = async () => true, now = () => Date.now() }) {
  const clientLabel = version ? `extension/${version}${platform ? ` (${platform})` : ""}` : "extension";
  let checkedServer = { origin: null, at: 0, error: null };

  // Runs beside the first request of an operation. A server that is too old to
  // know the route answers "not found" and stays usable.
  async function updateNeeded(context) {
    const target = await resolveOrigin(context?.origin);
    if (!target.origin) return null;
    if (checkedServer.origin === target.origin && now() - checkedServer.at < META_TTL_MS) return checkedServer.error;
    const meta = await call("/api/meta", { context, timeoutMs: META_TIMEOUT_MS });
    if (!meta.ok && NOT_ANSWERED.has(meta.error)) return null;
    const side = meta.ok ? outdatedSide(meta.data, version) : null;
    const error = side === "client" ? "update_extension"
      // The engine on this computer is part of the Mac app.
      : side === "server" ? (target.sessionToken ? "update_app" : "update_server") : null;
    checkedServer = { origin: target.origin, at: now(), error };
    return error;
  }

  async function call(path, { method = "GET", body, timeoutMs = DEFAULT_TIMEOUT_MS, context, learnerBound = false, onDispatch } = {}) {
    // A router operation pins its origin before checking the learner. Later
    // requests in that operation must keep using this origin even if settings
    // change while an earlier request is pending.
    const target = await resolveOrigin(context?.origin);
    if (!target.origin) return { ok: false, error: target.error ?? "settings" };
    if (context?.origin && target.origin !== context.origin) return { ok: false, error: "settings" };

    if (typeof context?.validateBeforeRequest === "function") {
      try {
        const validation = await context.validateBeforeRequest(target);
        if (validation !== true) {
          return { ok: false, error: validation?.error ?? "stale" };
        }
      } catch {
        return { ok: false, error: "stale" };
      }
    }
    const named = await sharesVersion().catch(() => false);
    // The asynchronous permission and site checks can yield. Recheck the
    // router generation synchronously at the last point before dispatch.
    if (typeof context?.canDispatch === "function") {
      try {
        if (context.canDispatch() !== true) return { ok: false, error: "stale" };
      } catch {
        return { ok: false, error: "stale" };
      }
    }

    const headers = body === undefined
      ? { Accept: "application/json" }
      : { Accept: "application/json", "Content-Type": "application/json" };
    if (learnerBound && isText(context?.learnerId) && context.learnerId.trim()) {
      headers["X-Gloss-Learner"] = context.learnerId;
    }
    // Names this extension, its version and the browser family to the learner's
    // own server. It is a header on the existing host access, not a new
    // permission. Without consent only the word "extension" goes.
    headers["X-Gloss-Client"] = named ? clientLabel : "extension";
    // Only an engine on this computer gets the app's session token. A custom
    // non-loopback server, or a hosted request, must never see it.
    if (isLoopbackOrigin(target.origin) && isText(target.sessionToken) && target.sessionToken) {
      headers["X-Gloss-Session"] = target.sessionToken;
    }

    onDispatch?.();
    let response;
    try {
      response = await fetch(`${target.origin}${path}`, {
        method,
        credentials: "include",
        cache: "no-store",
        // API routes never redirect; following one could leave the server.
        redirect: "error",
        referrerPolicy: "no-referrer",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      return { ok: false, error: cause?.name === "TimeoutError" && timeoutMs === CHECK_TIMEOUT_MS ? "slow" : "unreachable" };
    }

    let json = null;
    try {
      json = await response.json();
    } catch {
      // Not a gloss answer; handled below by status.
    }
    if (!response.ok) {
      const error = errorFromResponse(response.status, json);
      const providerPause = error === "rate_limited" ? providerPauseFromResponse(json) : null;
      const provider = error === "provider_key_rejected" ? providerNameFromResponse(json) : null;
      const reason = error === "builtin_model_unavailable" || typeof json?.error?.localProblem === "string" ? modelReasonFromResponse(json) : null;
      const epoch = Number.isSafeInteger(json?.error?.textEpoch) && json.error.textEpoch >= 0
        ? { textEpoch: json.error.textEpoch }
        : {};
      return { ok: false, error, ...(providerPause ?? {}), ...(provider ? { provider } : {}), ...(reason ? { reason } : {}), ...epoch };
    }
    if (json === null || typeof json !== "object") return { ok: false, error: "unavailable" };
    return { ok: true, data: json, origin: target.origin };
  }

  return {
    async proofreadDetails({ original, corrected }, context) {
      const result = await call("/api/proofread/details", {
        method: "POST", body: withEpoch({ original, corrected }, context), context, learnerBound: true,
      });
      return result.ok ? { ok: true, details: result.data } : result;
    },

    async warmWritingModel(context) {
      if (!isLoopbackOrigin(context?.origin)) return { ok: false, error: "unavailable" };
      const result = await call("/api/proofread/warm", {
        method: "POST", timeoutMs: 14_000, context, learnerBound: true,
      });
      return result.ok ? { ok: true, loading: result.data?.loading === true } : result;
    },

    async me(context) {
      // The version check leaves together with this request, once the access
      // checks have passed, so it does not delay the answer.
      let versionCheck = null;
      const result = await call("/api/me", {
        context,
        onDispatch: () => { versionCheck = updateNeeded(context).catch(() => null); },
      });
      const outdated = await versionCheck;
      if (outdated && (result.ok || !NOT_ANSWERED.has(result.error))) return { ok: false, error: outdated };
      if (!result.ok) return result;
      const learnerId = result.data.learner?.id;
      if (!isText(learnerId) || !learnerId.trim()) return { ok: false, error: "unavailable" };
      const epoch = result.data.textEpoch;
      return {
        ok: true,
        learnerId,
        origin: context?.origin ?? result.origin,
        aiEnabled: result.data.aiEnabled === true,
        ...(result.data.localDesktop === true ? { localDesktop: true } : {}),
        byok: result.data.accessMode === "byok",
        ...(Number.isInteger(epoch) && epoch >= 0 ? { textEpoch: epoch } : {}),
        ...readRevisions(result.data),
      };
    },

    // Whether any provider key is added for this learner. The answer never
    // carries a key.
    async hasProviderKey(context) {
      const result = await call("/api/ai-settings", { context, learnerBound: true });
      if (!result.ok) return result;
      const providers = result.data?.providers;
      if (!Array.isArray(providers)) return { ok: false, error: "unavailable" };
      return { ok: true, hasKey: providers.some((provider) => provider?.keyAdded === true) };
    },

    async listWords(context) {
      const result = await call("/api/expressions", { context, learnerBound: true });
      return result.ok ? { ok: true, words: readWords(result.data) } : result;
    },

    async wordsOfTheDay(context) {
      const result = await call("/api/words/today", { context, learnerBound: true });
      if (!result.ok) return result;
      const today = readTodayWords(result.data);
      return today ? { ok: true, ...today } : { ok: false, error: "unavailable" };
    },

    async recordOwnUse(documentId, wordIds, context) {
      const result = await call("/api/words/today", {
        method: "POST",
        body: { documentId, wordIds },
        context,
        learnerBound: true,
      });
      if (!result.ok) return result;
      const today = readTodayWords({ ...result.data, ownWords: [] });
      const recorded = result.data?.recorded;
      if (!today || !Array.isArray(recorded) || recorded.some((id) => !isText(id, 100))) {
        return { ok: false, error: "unavailable" };
      }
      return { ok: true, day: today.day, words: today.words, recorded };
    },

    async saveWord(text, meaning, context, sourceSentence) {
      const sentence = prepareCaptureSentence(sourceSentence);
      const result = await call("/api/expressions/capture", {
        method: "POST",
        body: {
          text,
          ...(meaning ? { meaning } : {}),
          ...(sentence ? { sentence } : {}),
        },
        context,
        learnerBound: true,
      });
      if (!result.ok) return result;
      const expression = result.data.expression;
      if (!isText(expression?.text)) return { ok: false, error: "unavailable" };
      return {
        ok: true,
        created: result.data.created === true,
        word: { text: expression.text, meaning: isText(expression.meaning) ? expression.meaning : "" },
      };
    },

    async check(text, context, sentences, options = {}) {
      const memoryOnly = options?.memoryOnly === true;
      if (memoryOnly && context?.fresh) return { ok: false, error: "invalid" };
      if (sentences !== undefined) {
        if (!Array.isArray(sentences) || !sentences.every((sentence) => typeof sentence === "string")) {
          return { ok: false, error: "invalid" };
        }
      }
      if (memoryOnly && (!Array.isArray(sentences) || sentences.length < 1)) {
        return { ok: false, error: "invalid" };
      }
      const body = memoryOnly
        ? withEpoch({ requestId: randomId(), memoryOnly: true, sentences: [...sentences], knownEpoch: 0 }, context)
        : withEpoch({ requestId: randomId(), text, ...(context?.fresh ? { fresh: true } : {}) }, context);
      if (!memoryOnly && sentences !== undefined) body.sentences = sentences;
      const result = await call("/api/proofread", {
        method: "POST",
        body,
        timeoutMs: CHECK_TIMEOUT_MS,
        context,
        learnerBound: true,
      });
      if (!result.ok) return result;
      // Older engines omit the text hash; fall back to hashing the checked
      // text the same way, so their hunks still reach the sentence grouping
      // instead of failing the whole check.
      let textHash = isText(result.data.textHash) ? result.data.textHash : "";
      if (!textHash) {
        try {
          textHash = await hashText(text);
        } catch {
          return { ok: false, error: "unavailable" };
        }
      }
      if (memoryOnly) {
        const unknown = readUnknown(result.data.unknown, sentences.length);
        if (!unknown) return { ok: false, error: "unavailable" };
        return {
          ok: true,
          textHash,
          suggestions: readSuggestions(text, result.data.suggestions),
          unknown,
          outdated: readUnknown(result.data.outdated ?? [], sentences.length) ?? [],
          ...readRevisions(result.data),
        };
      }
      return {
        ok: true,
        textHash,
        suggestions: readSuggestions(text, result.data.suggestions),
        ...readRevisions(result.data),
      };
    },

    async decide(id, decision, textHash, context) {
      const result = await call(`/api/suggestions/${encodeURIComponent(id)}`, {
        method: "POST",
        body: { decision, textHash },
        context,
        learnerBound: true,
      });
      return result.ok ? { ok: true } : result;
    },

    // "Forget my texts": erases readable fragments server-side and bumps the
    // text epoch. The router drops every cached answer for the new epoch.
    async forgetTexts(context) {
      const result = await call("/api/privacy/forget-texts", {
        method: "POST",
        body: { requestId: randomId() },
        context,
        learnerBound: true,
      });
      if (!result.ok) return result;
      const { operationId, epoch, status } = result.data ?? {};
      return Number.isSafeInteger(operationId) && operationId > 0
        && Number.isInteger(epoch) && epoch >= 0 && (status === "pending" || status === "done")
        ? { ok: true, operationId, epoch, status }
        : { ok: false, error: "unavailable" };
    },

    async forgetTextsStatus(operationId, context) {
      if (!Number.isSafeInteger(operationId) || operationId <= 0) return { ok: false, error: "invalid" };
      const result = await call(`/api/privacy/forget-texts/${encodeURIComponent(String(operationId))}`, {
        context,
        learnerBound: true,
      });
      if (!result.ok) return result;
      const { epoch, status } = result.data ?? {};
      return Number.isInteger(epoch) && epoch >= 0 && (status === "pending" || status === "done")
        ? { ok: true, operationId, epoch, status }
        : { ok: false, error: "unavailable" };
    },

    // The languages writing checks cover: read, or saved when `languages` is given.
    async checkLanguages(languages, context) {
      const result = await call("/api/ai-settings/check-languages", {
        ...(languages ? { method: "PUT", body: { languages } } : {}), context, learnerBound: true,
      });
      if (!result.ok) return result;
      const { languages: chosen, available } = result.data ?? {};
      if (!Array.isArray(chosen) || !chosen.every((code) => isText(code, 3)) || !Array.isArray(available)
        || !available.every((language) => isText(language?.code, 3) && isText(language?.label, 40))) {
        return { ok: false, error: "unavailable" };
      }
      return { ok: true, languages: chosen, available: available.map(({ code, label }) => ({ code, label })), ...readRevisions(result.data) };
    },

    // The dictionary gloss for Mac keeps: read, or changed when words to add or
    // remove are given. Only the engine on this computer has one, and only it is
    // asked: these words never go to another server.
    async dictionary(change, context) {
      if (!isLoopbackOrigin(context?.origin)) return { ok: false, error: "unavailable" };
      const result = await call("/api/ai-settings/dictionary", { ...(change ? { method: "POST", body: change } : {}), context });
      if (!result.ok) return result;
      const { id, words } = result.data ?? {};
      if (!isText(id) || !id || !Array.isArray(words) || !words.every(isText)) return { ok: false, error: "unavailable" };
      return { ok: true, id, words };
    },

    // Light or dark as chosen in gloss for Mac, or "system".
    async appearance(context) {
      if (!isLoopbackOrigin(context?.origin)) return { ok: false, error: "unavailable" };
      const result = await call("/api/ai-settings/appearance", { context });
      if (!result.ok) return result;
      const { appearance } = result.data ?? {};
      return ["system", "light", "dark"].includes(appearance) ? { ok: true, appearance } : { ok: false, error: "unavailable" };
    },

    async checkMemoryState(context) {
      const result = await call("/api/check-memory/state", { context, learnerBound: true });
      if (!result.ok) return result;
      const rev = readRevisions(result.data);
      const epoch = result.data?.textEpoch;
      if (rev.decisionsRevision === undefined || rev.settingsRevision === undefined
        || !(Number.isInteger(epoch) && epoch >= 0)) return { ok: false, error: "unavailable" };
      return { ok: true, textEpoch: epoch, decisionsRevision: rev.decisionsRevision, settingsRevision: rev.settingsRevision };
    },

    // One dismissal learned by the extension, posted so every client hides
    // the same fix. The engine bumps its decisions revision; `knownEpoch`
    // fences the post to the text epoch the learner was verified under.
    async checkMemoryDismissed(decisionKey, context) {
      if (!isText(decisionKey) || decisionKey.length < 1 || decisionKey.length > 200) return { ok: false, error: "invalid" };
      const epoch = Number.isInteger(context?.knownEpoch) && context.knownEpoch >= 0 ? context.knownEpoch : 0;
      const result = await call("/api/check-memory/dismissed", {
        method: "POST",
        body: { knownEpoch: epoch, decisionKey },
        context,
        learnerBound: true,
      });
      if (!result.ok) return result;
      return { ok: true, ...readRevisions(result.data) };
    },

    // One applied fix, posted so the engine can derive the stored answer for
    // the corrected sentence in every client. Ranges are relative to the
    // single `before` sentence. Never sends the field's whole text.
    async checkMemoryApplied(payload, context) {
      const before = payload?.before;
      const edits = payload?.edits;
      if (!isText(before) || before.length < 1 || before.length > MAX_CHECK_LENGTH
        || !Array.isArray(edits) || edits.length < 1 || edits.length > 32
        || edits.some((edit) => !edit || !isIndex(edit.start) || !isIndex(edit.end)
          || edit.end < edit.start || edit.end > before.length
          || !isText(edit.replacement) || edit.replacement.length > MAX_CHECK_LENGTH)) {
        return { ok: false, error: "invalid" };
      }
      const epoch = Number.isInteger(context?.knownEpoch) && context.knownEpoch >= 0 ? context.knownEpoch : 0;
      const result = await call("/api/check-memory/applied", {
        method: "POST",
        body: {
          knownEpoch: epoch,
          ...(typeof payload.settingsRevision === "string" && payload.settingsRevision.length <= 64
            ? { settingsRevision: payload.settingsRevision } : {}),
          before,
          edits: edits.map(({ start, end, replacement }) => ({ start, end, replacement })),
        },
        context,
        learnerBound: true,
      });
      if (!result.ok) return result;
      return { ok: true, derived: result.data?.derived === true, ...readRevisions(result.data) };
    },

    async checkMemoryDismissals(since, context) {
      if (!Number.isSafeInteger(since) || since < 0) return { ok: false, error: "invalid" };
      const result = await call(`/api/check-memory/dismissed?since=${since}`, { context, learnerBound: true });
      if (!result.ok) return result;
      const rev = readRevisions(result.data);
      const epoch = result.data?.textEpoch;
      const keys = result.data?.keys;
      if (rev.decisionsRevision === undefined || !(Number.isInteger(epoch) && epoch >= 0)
        || !Array.isArray(keys)
        || keys.some((k) => !isText(k) || k.length < 1 || k.length > 200)) {
        return { ok: false, error: "unavailable" };
      }
      return { ok: true, textEpoch: epoch, ...rev, keys: [...keys] };
    },

    async learning(text, context) {
      const normalized = normalizeText(text);
      const result = await call("/api/learning", {
        method: "POST",
        body: withEpoch({ requestId: randomId(), text: normalized }, context),
        timeoutMs: CHECK_TIMEOUT_MS,
        context,
        learnerBound: true,
      });
      if (!result.ok) return result;
      let textHash;
      try {
        textHash = await hashText(normalized);
      } catch {
        return { ok: false, error: "unavailable" };
      }
      const suggestions = readSuggestions(normalized, result.data.suggestions)
        .slice(0, 2)
        .map((suggestion) => ({ ...suggestion, origin: "learning" }));
      return { ok: true, textHash, suggestions };
    },

    async writingEvidence(documentId, text, assistedRanges, context) {
      const result = await call("/api/expressions/writing", {
        method: "POST",
        body: {
          documentId,
          text: normalizeText(text),
          assistedRanges: Array.isArray(assistedRanges)
            ? assistedRanges.map((range) => ({ start: range?.start, end: range?.end }))
            : [],
        },
        context,
        learnerBound: true,
      });
      if (!result.ok) return result;
      const expressionIds = Array.isArray(result.data.expressionIds)
        ? result.data.expressionIds.filter((id) => isText(id) && id.length <= 100)
        : null;
      return expressionIds ? { ok: true, expressionIds } : { ok: false, error: "unavailable" };
    },
  };
}
