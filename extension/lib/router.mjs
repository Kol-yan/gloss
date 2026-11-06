import { MAX_CHECK_LENGTH } from "./api.mjs";
import { pageChecks } from "./settings.mjs";

// Messages from this extension's content scripts and pages, answered by the
// background. The background is the only part that talks to the server:
// content scripts run inside web pages, whose CORS rules would apply to them.

const WORDS_TTL_MS = 2 * 60_000;
// Each cached result retains one decision context for its lifetime. Keeping
// these limits equal means old handles disappear exactly when their result is
// evicted, while delayed Apply remains valid for as long as the result is kept.
const CHECK_CACHE_SIZE = 200;
// Automatic checks spend the learner's daily proofreading quota, so the
// background caps them however many tabs or fields are busy.
export const MAX_CHECKS_PER_MINUTE = 6;
// After one of these errors no check is sent for a while: the answer would
// be the same, and each attempt may cost quota.
const PAUSE_MS = {
  signed_out: 60_000,
  settings: 30_000,
  not_allowed: 30_000,
  unreachable: 30_000,
  rate_limited: 60_000,
  paused: 10 * 60_000,
};
// A learner hears about the same problem at most this often.
const NOTIFY_EVERY_MS = 30 * 60_000;
const DECISIONS = new Set(["accepted", "rejected"]);
const HASH = /^[a-f0-9]{64}$/;

const isText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;

function nextUtcMidnight(now) {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}

const SAVE_ERRORS = {
  settings: { text: "Set your gloss server address in the extension settings.", action: "options" },
  not_allowed: { text: "Allow gloss to reach your server in the extension settings.", action: "options" },
  unreachable: { text: "Could not reach your gloss server. Check that it is running." },
  signed_out: { text: "Open gloss in this browser to start.", action: "app" },
  invalid: { text: "Select a word or a short phrase to add." },
};

// What the page shows after "Add to My words". Learner-facing, short, and never
// a raw server message.
export function saveToast(result, word) {
  if (result.ok) {
    const text = result.word?.text ?? word;
    return result.created
      ? { tone: "success", text: `Added “${text}” to My words.`, word: text, canAddMeaning: !result.word?.meaning }
      : { tone: "info", text: `“${text}” is already in My words.`, word: text, canAddMeaning: !result.word?.meaning };
  }
  const known = SAVE_ERRORS[result.error];
  return known
    ? { tone: "error", ...known }
    : { tone: "error", text: "Could not save the word. Please try again." };
}

export function selectionToast(reason) {
  return reason === "too_long"
    ? { tone: "error", text: "Select a word or a short phrase (up to 80 characters)." }
    : { tone: "error", text: "Select a word or a short phrase to add." };
}

const CHECK_NOTICES = {
  signed_out: "Open gloss in this browser to start.",
  quota: "Today's writing checks are used up. They start again at midnight UTC.",
  paused: "Cloud writing checks are paused right now.",
  not_allowed: "Allow gloss to reach your server in the extension settings.",
};

export function createRouter({ api, extensionId, getSettings, now = () => Date.now(), randomToken }) {
  let generation = 0;
  let activeIdentityKey = null;
  let wordsCache = null;
  const wordsPending = new Map();
  const checks = new Map();
  const inflight = new Map();
  const contexts = new Map();
  const sent = [];
  let pause = null;
  const notified = new Map();

  function identityKey(identity) {
    return JSON.stringify([identity.origin, identity.learnerId]);
  }

  function clearState(clearNotices = true) {
    generation += 1;
    activeIdentityKey = null;
    wordsCache = null;
    wordsPending.clear();
    checks.clear();
    inflight.clear();
    contexts.clear();
    pause = null;
    if (clearNotices) notified.clear();
  }

  function invalidateExpected(identity) {
    if (!identity || activeIdentityKey === identityKey(identity)) clearState(false);
  }

  function observeIdentity(identity) {
    const key = identityKey(identity);
    if (activeIdentityKey !== null && activeIdentityKey !== key) clearState(false);
    if (pause && pause.identityKey !== key) pause = null;
    activeIdentityKey = key;
    return generation;
  }

  function isCurrent(identity) {
    return generation === identity.generation && activeIdentityKey === identityKey(identity);
  }

  function pageContext(sender) {
    if (sender?.frameId !== 0 || !Number.isSafeInteger(sender?.tab?.id) || sender.tab.id < 0) return null;
    const rawUrl = typeof sender.url === "string" && sender.url ? sender.url : sender.tab?.url;
    if (typeof rawUrl !== "string" || !rawUrl) return null;
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const document = typeof sender.documentId === "string" && sender.documentId
      ? `document:${sender.documentId}`
      : `url:${url.href}`;
    return {
      tabId: sender.tab.id,
      document,
      pageUrl: url.href,
      host: url.hostname,
      origin: url.origin,
      key: JSON.stringify([sender.tab.id, document]),
    };
  }

  async function safeSettings() {
    try {
      return await getSettings();
    } catch {
      return null;
    }
  }

  async function authorizePage(sender, expectedOrigin, expectedIdentity) {
    const page = pageContext(sender);
    if (!page) return { ok: false, error: "not_allowed" };
    const settings = await safeSettings();
    if (!settings) return { ok: false, error: "settings", page };
    if (expectedOrigin && settings.appOrigin !== expectedOrigin) {
      invalidateExpected(expectedIdentity);
      return { ok: false, error: "settings", page };
    }
    const checksState = pageChecks(settings, { host: page.host, origin: page.origin });
    return checksState.on
      ? { ok: true, page, settings, checks: checksState }
      : { ok: false, error: "not_allowed", page, settings, checks: checksState };
  }

  function requestContext(identity, sender, requirePage) {
    return {
      origin: identity.origin,
      learnerId: identity.learnerId,
      canDispatch: () => isCurrent(identity),
      validateBeforeRequest: async (target) => {
        if (!isCurrent(identity) || target.origin !== identity.origin) return { ok: false, error: "stale" };
        if (requirePage) {
          const access = await authorizePage(sender, identity.origin, identity);
          if (!access.ok) return { ok: false, error: access.error };
          return isCurrent(identity) ? true : { ok: false, error: "stale" };
        }
        const settings = await safeSettings();
        if (!isCurrent(identity)) return { ok: false, error: "stale" };
        if (!settings || settings.appOrigin !== identity.origin) {
          invalidateExpected(identity);
          return { ok: false, error: "settings" };
        }
        return true;
      },
    };
  }

  async function currentIdentity(expected, sender, requirePage = false) {
    const startedAt = generation;
    if (expected) {
      const before = await safeSettings();
      if (generation !== startedAt) return { ok: false, error: "stale", notice: null };
      if (!before || before.appOrigin !== expected.origin) {
        invalidateExpected(expected);
        return { ok: false, error: "settings", notice: null };
      }
    }

    const validation = async (target) => {
      if (generation !== startedAt || (expected && activeIdentityKey !== identityKey(expected))) {
        return { ok: false, error: "stale" };
      }
      if (requirePage) {
        const access = await authorizePage(sender, target.origin, expected);
        if (!access.ok) return { ok: false, error: access.error };
        return generation === startedAt ? true : { ok: false, error: "stale" };
      }
      const settings = await safeSettings();
      if (generation !== startedAt) return { ok: false, error: "stale" };
      if (!settings || settings.appOrigin !== target.origin) {
        invalidateExpected(expected);
        return { ok: false, error: "settings" };
      }
      return true;
    };
    const result = await api.me({
      ...(expected ?? {}),
      canDispatch: () => generation === startedAt && (!expected || activeIdentityKey === identityKey(expected)),
      validateBeforeRequest: validation,
    });
    if (generation !== startedAt) return { ok: false, error: "stale", notice: null };
    if (!result?.ok) {
      if (["signed_out", "settings", "not_allowed"].includes(result?.error)) invalidateExpected(expected);
      return fail(result?.error ?? "unavailable", expected);
    }
    if (typeof result.learnerId !== "string" || !result.learnerId.trim() || typeof result.origin !== "string") {
      invalidateExpected(expected);
      return fail("unavailable", expected);
    }

    const settings = await safeSettings();
    if (generation !== startedAt) return { ok: false, error: "stale", notice: null };
    if (!settings || settings.appOrigin !== result.origin || (expected && result.origin !== expected.origin)) {
      invalidateExpected(expected);
      return fail("settings", expected);
    }
    if (requirePage) {
      const page = pageContext(sender);
      if (!page) return fail("not_allowed");
      const currentChecks = pageChecks(settings, { host: page.host, origin: page.origin });
      if (!currentChecks.on) return fail("not_allowed");
    }

    const identity = { origin: result.origin, learnerId: result.learnerId };
    const nextGeneration = observeIdentity(identity);
    if (expected && identityKey(identity) !== identityKey(expected)) return fail("signed_out", expected);
    return { ok: true, ...identity, generation: nextGeneration };
  }

  function checkKey(identity, page, fieldId, text) {
    return JSON.stringify([identity.origin, identity.learnerId, page.key, fieldId, text]);
  }

  function removeCheck(key) {
    const entry = checks.get(key);
    if (!entry) return;
    checks.delete(key);
    contexts.delete(entry.contextToken);
  }

  function rememberCheck(key, identity, page, fieldId, text, result) {
    let token = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const candidate = typeof randomToken === "function"
        ? randomToken()
        : globalThis.crypto?.randomUUID?.();
      if (typeof candidate === "string" && candidate && !contexts.has(candidate)) {
        token = candidate;
        break;
      }
    }
    if (!token) return fail("unavailable");
    const entry = {
      ok: true,
      textHash: result.textHash,
      suggestions: Array.isArray(result.suggestions) ? result.suggestions : [],
      contextToken: token,
    };
    const suggestionIds = new Set(entry.suggestions.map((suggestion) => suggestion?.id).filter((id) => typeof id === "string"));
    contexts.set(token, {
      cacheKey: key,
      origin: identity.origin,
      learnerId: identity.learnerId,
      identityKey: identityKey(identity),
      generation: identity.generation,
      pageKey: page.key,
      fieldId,
      textHash: entry.textHash,
      suggestionIds,
      decisions: new Map(),
    });
    checks.set(key, entry);
    while (checks.size > CHECK_CACHE_SIZE) removeCheck(checks.keys().next().value);
    return entry;
  }

  function stale() {
    return { ok: false, error: "stale", notice: null };
  }

  function notice(error) {
    const text = CHECK_NOTICES[error];
    if (!text) return null;
    const last = notified.get(error);
    if (last !== undefined && now() - last < NOTIFY_EVERY_MS) return null;
    notified.set(error, now());
    return text;
  }

  function fail(error, scopedIdentity = null) {
    const pauseIdentity = scopedIdentity ? identityKey(scopedIdentity) : activeIdentityKey;
    if (error === "quota") pause = { error, until: nextUtcMidnight(now()), identityKey: pauseIdentity };
    else if (PAUSE_MS[error]) pause = { error, until: now() + PAUSE_MS[error], identityKey: pauseIdentity };
    return { ok: false, error, notice: notice(error) };
  }

  async function loadWords(force, sender) {
    const identity = await currentIdentity(null, sender, false);
    if (!identity.ok) return identity;
    const key = identityKey(identity);
    if (!force && wordsCache?.key === key && now() - wordsCache.at < WORDS_TTL_MS) {
      return { ok: true, words: wordsCache.words };
    }
    if (wordsPending.has(key)) {
      const pendingResult = await wordsPending.get(key);
      return isCurrent(identity) ? pendingResult : stale();
    }

    const request = requestContext(identity, sender, false);
    let pending;
    pending = (async () => {
      let result;
      try {
        result = await api.listWords(request);
      } catch {
        result = { ok: false, error: "unavailable" };
      }
      if (!isCurrent(identity)) return stale();
      if (!result?.ok) {
        if (["signed_out", "settings"].includes(result?.error)) invalidateExpected(identity);
        return fail(result?.error ?? "unavailable", identity);
      }
      const confirmation = await currentIdentity(identity, sender, false);
      if (!confirmation.ok) return confirmation;
      if (!isCurrent(identity) || confirmation.generation !== identity.generation) return stale();
      wordsCache = { key, at: now(), words: result.words };
      return result;
    })();
    wordsPending.set(key, pending);
    try {
      const result = await pending;
      return isCurrent(identity) ? result : stale();
    } finally {
      if (wordsPending.get(key) === pending) wordsPending.delete(key);
    }
  }

  async function check(message, sender) {
    if (!isText(message.text, MAX_CHECK_LENGTH) || !isText(message.fieldId, 100)) return { ok: false, error: "invalid" };
    const startedAt = generation;
    const initialAccess = await authorizePage(sender);
    if (generation !== startedAt) return stale();
    if (!initialAccess.ok) return fail(initialAccess.error);

    const identity = await currentIdentity(null, sender, true);
    if (!identity.ok) return identity;
    const access = await authorizePage(sender, identity.origin, identity);
    if (generation !== identity.generation) return stale();
    if (!access.ok) return fail(access.error);
    const page = access.page;
    const key = checkKey(identity, page, message.fieldId, message.text);

    const cached = checks.get(key);
    if (cached && contexts.has(cached.contextToken)) {
      checks.delete(key);
      checks.set(key, cached);
      return cached;
    }
    if (cached) removeCheck(key);
    if (inflight.has(key)) {
      const answer = await inflight.get(key);
      return isCurrent(identity) && answer?.contextToken && contexts.has(answer.contextToken) ? answer : answer?.ok ? stale() : answer;
    }
    if (pause && now() < pause.until) return { ok: false, error: pause.error, notice: null };
    pause = null;
    while (sent.length && now() - sent[0] >= 60_000) sent.shift();
    if (sent.length >= MAX_CHECKS_PER_MINUTE) return { ok: false, error: "busy", notice: null };
    sent.push(now());

    const request = requestContext(identity, sender, true);
    let pending;
    pending = (async () => {
      let result;
      try {
        result = await api.check(message.text, request);
      } catch {
        result = { ok: false, error: "unavailable" };
      }
      if (!isCurrent(identity)) return stale();
      if (!result?.ok) {
        if (["signed_out", "settings"].includes(result?.error)) invalidateExpected(identity);
        return fail(result?.error ?? "unavailable");
      }

      const confirmation = await currentIdentity(identity, sender, true);
      if (!confirmation.ok) return confirmation;
      if (!isCurrent(identity) || confirmation.generation !== identity.generation) return stale();
      const currentAccess = await authorizePage(sender, identity.origin, identity);
      if (generation !== identity.generation) return stale();
      if (!currentAccess.ok) return fail(currentAccess.error, identity);
      if (!HASH.test(result.textHash ?? "")) return fail("unavailable", identity);
      return rememberCheck(key, identity, currentAccess.page, message.fieldId, message.text, result);
    })();
    inflight.set(key, pending);
    try {
      const answer = await pending;
      return isCurrent(identity) && answer?.contextToken && contexts.has(answer.contextToken)
        ? answer
        : answer?.ok ? stale() : answer;
    } finally {
      if (inflight.get(key) === pending) inflight.delete(key);
    }
  }

  async function decide(message, sender) {
    if (!isText(message.id, 100) || !DECISIONS.has(message.decision)
      || !HASH.test(message.textHash ?? "") || !isText(message.fieldId, 100)
      || !isText(message.contextToken, 200)) return { ok: false, error: "invalid" };
    const context = contexts.get(message.contextToken);
    if (!context || checks.get(context.cacheKey)?.contextToken !== message.contextToken
      || context.fieldId !== message.fieldId || context.textHash !== message.textHash
      || !context.suggestionIds.has(message.id)) return { ok: false, error: "invalid" };

    const identity = { origin: context.origin, learnerId: context.learnerId, generation: context.generation };
    const initialAccess = await authorizePage(sender, identity.origin, identity);
    if (!initialAccess.ok) return fail(initialAccess.error);
    if (initialAccess.page.key !== context.pageKey || !isCurrent(identity)) return { ok: false, error: "invalid" };
    const current = await currentIdentity(identity, sender, true);
    if (!current.ok) return current;
    const access = await authorizePage(sender, identity.origin, identity);
    if (generation !== identity.generation) return stale();
    if (!access.ok) return fail(access.error);
    if (access.page.key !== context.pageKey || !isCurrent(identity)
      || contexts.get(message.contextToken) !== context
      || checks.get(context.cacheKey)?.contextToken !== message.contextToken) return { ok: false, error: "invalid" };

    const previous = context.decisions.get(message.id);
    if (previous) return previous === message.decision ? { ok: true } : { ok: false, error: "invalid" };
    context.decisions.set(message.id, message.decision);

    let result;
    try {
      result = await api.decide(message.id, message.decision, message.textHash, requestContext(identity, sender, true));
    } catch {
      result = { ok: false, error: "unavailable" };
    }
    if (!isCurrent(identity)) return stale();
    const confirmation = await currentIdentity(identity, sender, true);
    if (!confirmation.ok) return confirmation;
    if (!isCurrent(identity) || confirmation.generation !== identity.generation) return stale();
    const finalAccess = await authorizePage(sender, identity.origin, identity);
    if (generation !== identity.generation) return stale();
    if (!finalAccess.ok) return fail(finalAccess.error, identity);
    if (finalAccess.page.key !== context.pageKey) return { ok: false, error: "invalid" };
    return result?.ok ? { ok: true } : fail(result?.error ?? "unavailable", identity);
  }

  async function handle(message, sender) {
    if (!sender || sender.id !== extensionId || !message || typeof message.type !== "string") {
      return { ok: false, error: "invalid" };
    }
    switch (message.type) {
      case "words":
        return loadWords(message.force === true, sender);
      case "check":
        return check(message, sender);
      case "decide":
        return decide(message, sender);
      case "save": {
        if (!isText(message.text, 80) || (message.meaning !== undefined && !isText(message.meaning, 200))) {
          return { ok: false, error: "invalid" };
        }
        const result = await api.saveWord(message.text, message.meaning);
        if (result.ok) wordsCache = null;
        return { ...result, toast: message.meaning ? null : saveToast(result, message.text) };
      }
      case "status":
        return api.me();
      case "page": {
        const page = pageContext(sender);
        if (!page) return { ok: false, error: "invalid" };
        const settings = await safeSettings();
        if (!settings) return { ok: false, error: "settings" };
        return { ok: true, checks: pageChecks(settings, { host: page.host, origin: page.origin }) };
      }
      default:
        return { ok: false, error: "invalid" };
    }
  }

  return {
    handle,
    // A saved word must show up the next time a page asks for the list.
    forgetWords() { wordsCache = null; },
    // New settings may fix what an earlier error reported.
    reset() { clearState(); },
  };
}
