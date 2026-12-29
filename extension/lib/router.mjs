import { MAX_CHECK_LENGTH, readUnknown } from "./api.mjs";
import {
  EXTENSION_DECISIONS_READ_MS, WATCH_EXPIRY_MS, WATCH_SESSION_KEY, nextReadAtFor,
} from "./check-memory-watch.mjs";
import { UPDATE_MESSAGES } from "./compat.mjs";
import { pageChecks } from "./settings.mjs";

// Messages from this extension's content scripts and pages, answered by the
// background. The background is the only part that talks to the server:
// content scripts run inside web pages, whose CORS rules would apply to them.

const WORDS_TTL_MS = 2 * 60_000;
const TODAY_WORDS_TTL_MS = 30_000;
const CHECK_CACHE_SIZE = 200;
const MAX_CONTEXT_TOKENS = 400;
const AUX_CACHE_TTL_MS = 2 * 60_000;
const MAX_DETECT_SENTENCES = 8;
const MAX_MEMORY_SENTENCES = 256;
const MAX_LOCAL_RANGES = 32;
const MAX_ASSISTED_RANGES = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Automatic checks spend the learner's daily proofreading quota, so the
// background caps them however many tabs or fields are busy.
export const MAX_CHECKS_PER_MINUTE = 12;
// After one of these errors no check is sent for a while: the answer would
// be the same, and each attempt may cost quota.
const PAUSE_MS = {
  signed_out: 60_000,
  settings: 30_000,
  not_allowed: 30_000,
  unreachable: 30_000,
  rate_limited: 60_000,
  paused: 10 * 60_000,
  update_extension: 60_000,
  update_app: 60_000,
  update_server: 60_000,
  mac_unlinked: 30_000,
};
// The server's retry time after a provider limit is only an upper bound. The
// extension asks again sooner (the server answers from its own pause record
// without calling a provider while the limit lasts), so a model that
// recovered early is used again and no pause outlives the refusal. These
// values match `pauseHoldUntilMs` in the shared status line.
const PROVIDER_RECHECK_MS = { noFallback: 60_000, fallbackConfigured: 3 * 60_000 };
// A learner hears about the same problem at most this often.
const NOTIFY_EVERY_MS = 30 * 60_000;
const DECISIONS = new Set(["accepted", "rejected"]);
const HASH = /^[a-f0-9]{64}$/;
export { EXTENSION_DECISIONS_READ_MS, DECISIONS_WATCH_GRACE_MS, DECISIONS_DELIVERY_BUDGET_MS, DECISIONS_POLL_MS } from "./check-memory-watch.mjs";

const isText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;
const TASKS = new Set(["dictation", "writing", "practice"]);
const normalizeMeaning = (value) => typeof value === "string"
  ? value.normalize("NFC").replace(/\s+/gu, " ").trim()
  : "";

function nextUtcMidnight(now) {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}

const SAVE_ERRORS = {
  settings: { text: "The address under Advanced in the extension settings is not valid.", action: "options" },
  not_allowed: { text: "Allow gloss to reach websites in your browser's extension settings.", action: "options" },
  unreachable: { text: "gloss is not answering. Check that it is running." },
  signed_out: { text: "The word was not saved. Open gloss in this browser first, then add it again.", action: "app" },
  app_closed: { text: "The word was not saved. Open gloss for Mac, then add it again." },
  no_app: { text: "Saving a word needs gloss for Mac.", action: "get-mac" },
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

// What the page shows when "Check with gloss" has no editor to open: `error` is
// "no_app", "app_closed" or an update message.
export function checkToast(error) {
  if (error === "no_app") return { tone: "info", text: "Checking a selection needs gloss for Mac.", action: "get-mac" };
  return { tone: "info", text: UPDATE_MESSAGES[error] ?? "Open gloss for Mac, then check the selection again." };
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
  not_allowed: "Allow gloss to reach websites in your browser's extension settings.",
  texts_forgotten: "Writing checks were cleared. Check your text again to refresh them.",
  ...UPDATE_MESSAGES,
};

export function createRouter({
  api, extensionId, getSettings, getKnownSettings = getSettings, now = () => Date.now(), randomToken,
  epochStorage = /** @type {{ get(key: string): Promise<Record<string, unknown>>, set(values: Record<string, number>): Promise<void> } | undefined} */ (undefined),
  sessionStorage = /** @type {{ get(key: string): Promise<Record<string, unknown>>, set(values: Record<string, unknown>): Promise<void> } | undefined} */ (undefined),
  sendToTab = /** @type {((tabId: number, frameId: number, message: Record<string, unknown>) => Promise<unknown>) | undefined} */ (undefined),
  scheduleTimer = (fn, ms) => setTimeout(fn, ms),
  cancelTimer = (handle) => clearTimeout(handle),
  // Told the shortened pause end whenever a pause starts, so the background
  // can arm an alarm wake-up that survives this worker stopping.
  onPauseUntil = (..._args) => {},
}) {
  let generation = 0;
  let activeIdentityKey = null;
  let wordsCache = null;
  const wordsPending = new Map();
  let todayWordsCache = null;
  const todayWordsPending = new Map();
  // One answer cache across pages and fields (D-plan 5.8): an entry is the
  // checked answer itself; action authority lives in per-binding context
  // tokens minted from it. Paid and memory-only in-flight requests stay in
  // separate maps so a memory-only miss can never serve a paid check.
  const answers = new Map();
  const inflight = new Map();
  const memoryInflight = new Map();
  const auxiliaryCache = new Map();
  const auxiliaryPending = new Map();
  const contexts = new Map();
  // Decision calls serialize per reused suggestion so a concurrent opposite
  // decision from another field observes the confirmed first record instead
  // of sending a predictable conflicting POST.
  const decisionChains = new Map();
  const sent = [];
  let pause = null;
  const notified = new Map();
  // Text epoch per identity, from /api/me or a 409 texts_forgotten. Monotonic:
  // an increase drops every cached cloud answer at once. Requests carry the
  // epoch they were authorized under; the server rejects a stale one with 409.
  const epochs = new Map();
  const forgetting = new Set();
  // Bumped whenever an epoch increase drops the caches, so in-flight answers
  // resolve stale instead of repopulating them.
  let cacheGeneration = 0;
  // Check-memory watch (G4): registrations by (tabId, frameId), the revisions
  // last seen anywhere, and dismissal keys fetched once per revision rise.
  const watchRegs = new Map();
  let watchTimer = null;
  let watchRunning = null;
  let watchFetch = null;
  let watchIdentity = null;
  let watchSettingsFence = 0;
  let knownDecisionsRevision = -1;
  let knownSettingsRevision = null;
  let knownKeysRevision = 0;
  const dismissedKeys = new Set();
  const dismissedKeysByRevision = new Map();
  let watchSessionLoaded = false;
  let watchSessionRecord = null;

  function identityKey(identity) {
    return JSON.stringify([identity.origin, identity.learnerId]);
  }

  function expectedIdentity(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)
      || !isText(value.learnerId, 200) || !isText(value.origin, 500)) return null;
    try {
      const origin = new URL(value.origin);
      if ((origin.protocol !== "http:" && origin.protocol !== "https:") || origin.origin !== value.origin) return null;
      return { learnerId: value.learnerId, origin: value.origin };
    } catch {
      return null;
    }
  }

  function clearState(clearNotices = true) {
    generation += 1;
    activeIdentityKey = null;
    wordsCache = null;
    wordsPending.clear();
    todayWordsCache = null;
    todayWordsPending.clear();
    answers.clear();
    inflight.clear();
    memoryInflight.clear();
    auxiliaryCache.clear();
    auxiliaryPending.clear();
    contexts.clear();
    decisionChains.clear();
    pause = null;
    if (clearNotices) notified.clear();
    stopWatchTimer();
    watchRegs.clear();
    watchRunning = null;
    watchFetch = null;
    watchIdentity = null;
    knownDecisionsRevision = -1;
    knownSettingsRevision = null;
    knownKeysRevision = 0;
    dismissedKeys.clear();
    dismissedKeysByRevision.clear();
    watchSessionLoaded = false;
    watchSessionRecord = null;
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
    if (!Number.isSafeInteger(sender?.frameId) || sender.frameId < 0
      || !Number.isSafeInteger(sender?.tab?.id) || sender.tab.id < 0) return null;
    const frameUrl = typeof sender.url === "string" && sender.url ? sender.url : null;
    const tabUrl = typeof sender.tab?.url === "string" && sender.tab.url ? sender.tab.url : frameUrl;
    if (!frameUrl || !tabUrl) return null;
    let frame;
    let top;
    try {
      frame = new URL(frameUrl);
      top = new URL(tabUrl);
    } catch {
      return null;
    }
    if (!["http:", "https:"].includes(frame.protocol) || !["http:", "https:"].includes(top.protocol)) return null;
    const document = typeof sender.documentId === "string" && sender.documentId
      ? `document:${sender.documentId}`
      : `frame:${sender.frameId}:url:${frame.href}`;
    return {
      tabId: sender.tab.id,
      frameId: sender.frameId,
      document,
      pageUrl: frame.href,
      host: top.hostname,
      origin: top.origin,
      key: JSON.stringify([sender.tab.id, sender.frameId, document]),
    };
  }

  async function safeSettings(read = getSettings) {
    try {
      return await read();
    } catch {
      return null;
    }
  }

  async function authorizePage(sender, expectedOrigin, expectedIdentity, read) {
    const page = pageContext(sender);
    if (!page) return { ok: false, error: "not_allowed" };
    const settings = await safeSettings(read);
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

  function epochFor(identity) {
    return epochs.get(identityKey(identity)) ?? 0;
  }

  function dropCloudCaches() {
    cacheGeneration += 1;
    watchSettingsFence += 1;
    answers.clear();
    inflight.clear();
    memoryInflight.clear();
    auxiliaryCache.clear();
    auxiliaryPending.clear();
    contexts.clear();
  }

  // Adopts a reported epoch. An increase drops every cached cloud answer and
  // retires in-flight ones; anything older never wins. Only the epoch number
  // is persisted. The answer cache lives in the worker.
  function adoptEpoch(identity, reported) {
    const key = identityKey(identity);
    const epoch = Number.isInteger(reported) && reported >= 0 ? reported : 0;
    if (epoch > (epochs.get(key) ?? 0)) {
      epochs.set(key, epoch);
      void epochStorage?.set({ [`writing-epoch:${key}`]: epoch })?.catch(() => undefined);
      dropCloudCaches();
      if (key === activeIdentityKey) {
        dismissedKeys.clear();
        dismissedKeysByRevision.clear();
        knownKeysRevision = 0;
      }
      return true;
    }
    return false;
  }


  // ---- check-memory watch (G4) ----
  function stopWatchTimer() {
    if (watchTimer !== null) { cancelTimer(watchTimer); watchTimer = null; }
  }

  function watchContext() {
    const identity = watchIdentity;
    if (!identity) return null;
    const fence = watchSettingsFence;
    const epoch = epochFor(identity);
    return {
      origin: identity.origin,
      learnerId: identity.learnerId,
      ...(epoch > 0 ? { knownEpoch: epoch } : {}),
      canDispatch: () => isCurrent(identity) && watchSettingsFence === fence && epochFor(identity) === epoch,
      validateBeforeRequest: async (target) => {
        if (!isCurrent(identity) || watchSettingsFence !== fence || epochFor(identity) !== epoch) return { ok: false, error: "stale" };
        if (target.origin !== identity.origin) return { ok: false, error: "settings" };
        const settings = await safeSettings();
        return isCurrent(identity) && settings && settings.appOrigin === identity.origin ? true : { ok: false, error: "settings" };
      },
    };
  }

  function watchFenceCurrent(fence) {
    return watchIdentity && isCurrent(watchIdentity)
      && watchSettingsFence === fence.settingsFence
      && epochFor(watchIdentity) === fence.textEpoch
      && identityKey(watchIdentity) === fence.identityKey;
  }

  function currentFence() {
    return {
      generation: watchIdentity?.generation, settingsFence: watchSettingsFence,
      textEpoch: watchIdentity ? epochFor(watchIdentity) : 0,
      identityKey: watchIdentity ? identityKey(watchIdentity) : null,
    };
  }

  function pruneWatchRegs(exceptKey = null) {
    const at = now();
    for (const [key, reg] of watchRegs) {
      if (key !== exceptKey && at - reg.lastHeartbeatAt > WATCH_EXPIRY_MS) watchRegs.delete(key);
    }
  }

  function scheduleWatchTimer(at) {
    stopWatchTimer();
    if (!watchRegs.size) return;
    const delay = Math.max(0, at - now());
    watchTimer = scheduleTimer(() => { watchTimer = null; pruneWatchRegs(); if (watchRegs.size) void runWatchCycle(); }, delay);
  }

  function applyDismissedKeys(keys) {
    for (const key of keys) dismissedKeys.add(key);
    if (!dismissedKeys.size) return;
    for (const entry of answers.values()) {
      entry.suggestions = entry.suggestions.filter((sug) => !sug?.decisionKey || !dismissedKeys.has(sug.decisionKey));
    }
    for (const ctx of contexts.values()) {
      for (const [id, decisionKey] of ctx.suggestionIds) {
        if (dismissedKeys.has(decisionKey)) ctx.suggestionIds.delete(id);
      }
    }
  }

  function keysSince(revision) {
    const out = [];
    for (const [rev, keys] of dismissedKeysByRevision) if (rev > revision) out.push(...keys);
    return out;
  }

  async function broadcastWatchResult(result) {
    if (typeof sendToTab !== "function") return;
    await Promise.all([...watchRegs.values()].map(async (reg) => {
      try {
        await sendToTab(reg.tabId, reg.frameId, {
          type: "check-memory.result", ...result,
          identity: { origin: watchIdentity?.origin, learnerId: watchIdentity?.learnerId },
        });
      } catch {
        watchRegs.delete(reg.key);
      }
    }));
    if (!watchRegs.size) stopWatchTimer();
  }

  function fetchDismissals(since) {
    if (watchFetch) return watchFetch;
    const fence = currentFence();
    const context = watchContext();
    if (!context) return Promise.resolve(null);
    watchFetch = (async () => {
      try {
        const result = await api.checkMemoryDismissals(since, context);
        if (!result?.ok || !watchFenceCurrent(fence)) return null;
        if (Number.isInteger(result.textEpoch) && watchIdentity) adoptEpoch(watchIdentity, result.textEpoch);
        if (!watchFenceCurrent(fence)) return null;
        const keys = Array.isArray(result.keys) ? result.keys : [];
        const rev = Number.isSafeInteger(result.decisionsRevision) ? result.decisionsRevision : since;
        if (rev > since) dismissedKeysByRevision.set(rev, keys);
        knownKeysRevision = Math.max(knownKeysRevision, rev);
        knownDecisionsRevision = Math.max(knownDecisionsRevision, rev);
        applyDismissedKeys(keys);
        return { keys, decisionsRevision: rev, textEpoch: result.textEpoch };
      } catch {
        return null;
      } finally {
        watchFetch = null;
      }
    })();
    return watchFetch;
  }

  async function fetchAndBroadcast(since, base) {
    const fetched = await fetchDismissals(since);
    if (!fetched || !watchIdentity) return;
    await broadcastWatchResult({
      readAt: base?.readAt ?? now(), nextReadAt: base?.nextReadAt ?? nextReadAtFor(now()),
      textEpoch: epochFor(watchIdentity), decisionsRevision: fetched.decisionsRevision,
      settingsRevision: knownSettingsRevision, keys: fetched.keys,
    });
  }

  function observeRevisions(identity, rev, adoptSettings = true) {
    if (!identity || !rev) return;
    watchIdentity = { origin: identity.origin, learnerId: identity.learnerId, generation: identity.generation ?? generation };
    if (adoptSettings && typeof rev.settingsRevision === "string" && rev.settingsRevision.length <= 64) {
      if (knownSettingsRevision !== null && rev.settingsRevision !== knownSettingsRevision) {
        dropCloudCaches();
      }
      knownSettingsRevision = rev.settingsRevision;
    }
    if (Number.isSafeInteger(rev.decisionsRevision) && rev.decisionsRevision >= 0) {
      const rose = rev.decisionsRevision > knownDecisionsRevision;
      knownDecisionsRevision = Math.max(knownDecisionsRevision, rev.decisionsRevision);
      if (rose && rev.decisionsRevision > knownKeysRevision) {
        if (watchRegs.size) {
          void fetchAndBroadcast(knownKeysRevision, null);
        } else if (knownDecisionsRevision === rev.decisionsRevision && !answers.size) {
          knownKeysRevision = rev.decisionsRevision;
        }
      }
    }
  }

  async function loadWatchSession() {
    if (watchSessionLoaded) return watchSessionRecord;
    watchSessionLoaded = true;
    if (!sessionStorage) return null;
    try {
      const stored = await sessionStorage.get(WATCH_SESSION_KEY);
      const rec = stored?.[WATCH_SESSION_KEY];
      watchSessionRecord = rec && typeof rec === "object" ? rec : null;
    } catch {
      watchSessionRecord = null;
    }
    return watchSessionRecord;
  }

  async function runWatchCycle() {
    if (watchRunning) return watchRunning.promise;
    pruneWatchRegs();
    if (!watchRegs.size || !watchIdentity) return null;
    const readAt = now();
    const fence = currentFence();
    let resolveDone;
    const promise = new Promise((resolve) => { resolveDone = resolve; });
    watchRunning = { readAt, promise };
    (async () => {
      let resultKeys = [];
      let record = null;
      try {
        const context = watchContext();
        let state = null;
        try { state = context ? await api.checkMemoryState(context) : null; } catch { state = null; }
        if (!watchFenceCurrent(fence)) { resolveDone(null); return; }
        if (state?.ok) {
          adoptEpoch(watchIdentity, state.textEpoch);
          if (!watchFenceCurrent({ ...fence, textEpoch: epochFor(watchIdentity) })) {
            // Epoch moved: caches already dropped; report the new epoch only.
            record = { readAt, textEpoch: state.textEpoch, decisionsRevision: state.decisionsRevision, settingsRevision: state.settingsRevision, identity: { origin: watchIdentity.origin, learnerId: watchIdentity.learnerId } };
            knownDecisionsRevision = Math.max(knownDecisionsRevision, state.decisionsRevision);
            knownSettingsRevision = state.settingsRevision;
          } else {
            if (knownSettingsRevision !== null && state.settingsRevision !== knownSettingsRevision) dropCloudCaches();
            knownSettingsRevision = state.settingsRevision;
            knownDecisionsRevision = Math.max(knownDecisionsRevision, state.decisionsRevision);
            if (state.decisionsRevision > knownKeysRevision) {
              const fetched = await fetchDismissals(knownKeysRevision);
              if (fetched) resultKeys = fetched.keys;
              if (!watchFenceCurrent(fence)) { resolveDone(null); return; }
            }
            record = { readAt, textEpoch: epochFor(watchIdentity), decisionsRevision: state.decisionsRevision, settingsRevision: state.settingsRevision, identity: { origin: watchIdentity.origin, learnerId: watchIdentity.learnerId } };
          }
        } else {
          record = {
            readAt, textEpoch: epochFor(watchIdentity),
            decisionsRevision: knownDecisionsRevision < 0 ? 0 : knownDecisionsRevision,
            settingsRevision: knownSettingsRevision ?? "",
            identity: { origin: watchIdentity.origin, learnerId: watchIdentity.learnerId },
          };
        }
        if (sessionStorage) {
          try { await sessionStorage.set({ [WATCH_SESSION_KEY]: record }); } catch { /* local only */ }
        }
        watchSessionRecord = record;
        const result = {
          readAt, nextReadAt: nextReadAtFor(readAt), textEpoch: record.textEpoch,
          decisionsRevision: record.decisionsRevision, settingsRevision: record.settingsRevision, keys: resultKeys,
        };
        await broadcastWatchResult(result);
        resolveDone(result);
      } finally {
        if (watchRunning && watchRunning.readAt === readAt) watchRunning = null;
        if (watchRegs.size && watchFenceCurrent(fence)) scheduleWatchTimer(nextReadAtFor(readAt));
      }
    })();
    return promise;
  }

  async function handleWatch(message, sender) {
    const page = pageContext(sender);
    if (!page) return { ok: false, error: "invalid" };
    const tabRevision = Number.isSafeInteger(message.decisionsRevision) && message.decisionsRevision >= 0 ? message.decisionsRevision : 0;
    const key = JSON.stringify([page.tabId, page.frameId]);
    pruneWatchRegs(key);
    watchRegs.set(key, { key, tabId: page.tabId, frameId: page.frameId, decisionsRevision: tabRevision, lastHeartbeatAt: now() });

    if (!watchIdentity || !isCurrent(watchIdentity)) {
      const record = await loadWatchSession();
      const recIdentity = record?.identity;
      if (recIdentity && typeof recIdentity.origin === "string" && typeof recIdentity.learnerId === "string") {
        const settings = await safeSettings();
        if (settings && settings.appOrigin === recIdentity.origin) {
          watchIdentity = { origin: recIdentity.origin, learnerId: recIdentity.learnerId, generation };
          activeIdentityKey = identityKey(watchIdentity);
          if (Number.isInteger(record.textEpoch)) adoptEpoch(watchIdentity, record.textEpoch);
        }
      }
      if (!watchIdentity) {
        const identity = await currentIdentity(null, sender, true);
        if (!identity.ok) return identity;
        watchIdentity = { origin: identity.origin, learnerId: identity.learnerId, generation: identity.generation };
      }
    }

    const baseReply = () => ({
      ok: true,
      nextReadAt: watchRunning ? nextReadAtFor(watchRunning.readAt) : (watchSessionRecord ? nextReadAtFor(watchSessionRecord.readAt ?? now()) : nextReadAtFor(now())),
      running: Boolean(watchRunning),
      textEpoch: epochFor(watchIdentity),
      decisionsRevision: knownDecisionsRevision < 0 ? (watchSessionRecord?.decisionsRevision ?? tabRevision) : knownDecisionsRevision,
      settingsRevision: knownSettingsRevision ?? watchSessionRecord?.settingsRevision ?? "",
    });

    if (watchRunning) return baseReply();

    const record = await loadWatchSession();
    const recordReadAt = Number.isSafeInteger(record?.readAt) ? record.readAt : null;
    const overdue = recordReadAt === null || now() - recordReadAt >= EXTENSION_DECISIONS_READ_MS;
    if (overdue) {
      void runWatchCycle();
      return { ...baseReply(), running: true, nextReadAt: nextReadAtFor(watchRunning?.readAt ?? now()) };
    }
    if (knownDecisionsRevision > tabRevision && knownDecisionsRevision > knownKeysRevision) {
      void fetchAndBroadcast(knownKeysRevision, null);
      if (!watchTimer) scheduleWatchTimer(nextReadAtFor(now()));
      return { ...baseReply(), running: true };
    }
    if (record && Number.isSafeInteger(record.decisionsRevision) && record.decisionsRevision > tabRevision && record.decisionsRevision > knownKeysRevision) {
      knownDecisionsRevision = Math.max(knownDecisionsRevision, record.decisionsRevision);
      void fetchAndBroadcast(knownKeysRevision, { readAt: record.readAt, nextReadAt: nextReadAtFor(record.readAt) });
      if (!watchTimer) scheduleWatchTimer(nextReadAtFor(record.readAt));
      return { ...baseReply(), running: true };
    }
    const keys = keysSince(tabRevision);
    if (!watchTimer && watchRegs.size) {
      // A fresh worker rebuilt registrations from heartbeats: resume the
      // schedule from the recorded cycle without an extra read.
      const at = recordReadAt !== null ? nextReadAtFor(recordReadAt) : now() + EXTENSION_DECISIONS_READ_MS;
      scheduleWatchTimer(at);
    }
    return keys.length ? { ...baseReply(), keys } : baseReply();
  }

  function handleUnwatch(sender) {
    const page = pageContext(sender);
    if (!page) return { ok: false, error: "invalid" };
    watchRegs.delete(JSON.stringify([page.tabId, page.frameId]));
    if (!watchRegs.size) stopWatchTimer();
    return { ok: true };
  }

  function requestContext(identity, sender, requirePage) {
    const knownEpoch = epochFor(identity);
    const allowed = () => isCurrent(identity) && epochFor(identity) === knownEpoch;
    return {
      origin: identity.origin,
      learnerId: identity.learnerId,
      ...(knownEpoch > 0 ? { knownEpoch } : {}),
      canDispatch: allowed,
      validateBeforeRequest: async (target) => {
        if (!allowed() || target.origin !== identity.origin) return { ok: false, error: "stale" };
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
      if (generation !== startedAt || (expected && activeIdentityKey !== null && activeIdentityKey !== identityKey(expected))) {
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
      canDispatch: () => generation === startedAt && (!expected || activeIdentityKey === null || activeIdentityKey === identityKey(expected)),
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
    const key = identityKey(identity);
    if (!epochs.has(key) && epochStorage) {
      const storageKey = `writing-epoch:${key}`;
      const stored = await epochStorage.get(storageKey).catch(() => ({}));
      if (generation !== startedAt) return stale();
      const saved = stored[storageKey];
      if (Number.isSafeInteger(saved) && saved > (epochs.get(key) ?? 0)) adoptEpoch(identity, saved);
    }
    const nextGeneration = observeIdentity(identity);
    // A newer epoch from /api/me retires every cached answer at once; the
    // content script re-reads the epoch from this answer and drops its own.
    adoptEpoch(identity, result.textEpoch);
    observeRevisions({ ...identity, generation: nextGeneration }, result);
    if (expected && identityKey(identity) !== identityKey(expected)) return fail("signed_out", expected);
    return { ok: true, ...result, ...identity, textEpoch: epochFor(identity), generation: nextGeneration };
  }

  function answerKeyFor(identity, settingsRevision, channel, textKey) {
    // Epoch and settings revision scope the entry: answers from before a
    // forget or a settings change never match. Page and field are binding
    // concerns (context tokens), not part of the answer key.
    return JSON.stringify([identity.origin, identity.learnerId, epochFor(identity), settingsRevision, channel, textKey]);
  }

  function removeAnswer(key) {
    if (!answers.delete(key)) return;
    for (const [token, ctx] of contexts) {
      if (ctx.answerKey === key) contexts.delete(token);
    }
  }

  function storeAnswer(key, identity, result, memoryOnly = false) {
    const previous = answers.get(key);
    // A late memory-only reply must never downgrade a complete paid answer
    // that landed while it was in flight.
    if (memoryOnly && previous && previous.unknown === undefined) return previous;
    const entry = {
      ok: true,
      identity: { learnerId: identity.learnerId, origin: identity.origin },
      textEpoch: epochFor(identity),
      textHash: result.textHash,
      suggestions: (Array.isArray(result.suggestions) ? result.suggestions : [])
        .filter((suggestion) => !suggestion?.decisionKey || !dismissedKeys.has(suggestion.decisionKey)),
      decisionKeys: new Set((Array.isArray(result.suggestions) ? result.suggestions : [])
        .map((x) => x?.decisionKey).filter((k) => typeof k === "string" && k.length > 0)),
      // Decisions the server already recorded for this answer's suggestion
      // ids, whichever field binding made them.
      decisions: new Map(),
      ...(memoryOnly ? {
        unknown: Array.isArray(result.unknown) ? [...result.unknown] : [],
        outdated: Array.isArray(result.outdated) ? [...result.outdated] : [],
      } : {}),
    };
    // A new field can refresh a partial lookup while the original field is
    // still showing actionable fixes. Keep its binding until the LRU evicts
    // this key. Replacing a completed answer retires the old bindings.
    if (previous?.unknown?.length) answers.delete(key);
    else removeAnswer(key);
    answers.set(key, entry);
    while (answers.size > CHECK_CACHE_SIZE) removeAnswer(answers.keys().next().value);
    return entry;
  }

  function canServe(entry, memoryOnly) {
    if (memoryOnly) return true;
    // A paid check is served only by a complete answer: a paid entry (no
    // unknown) or a full memory-only hit. A partial memory entry never
    // satisfies a paid check.
    // Nor does one that still holds answers of the previous prompt.
    return entry.unknown === undefined || (entry.unknown.length === 0 && !entry.outdated?.length);
  }

  function hasFieldBinding(key, page, fieldId) {
    return [...contexts.values()].some((context) =>
      context.answerKey === key && context.pageKey === page.key && context.fieldId === fieldId);
  }

  function publicAnswer(entry, token, memoryOnly) {
    const unknown = entry.unknown !== undefined ? [...entry.unknown] : (memoryOnly ? [] : undefined);
    return {
      ok: true,
      identity: entry.identity,
      textEpoch: entry.textEpoch,
      textHash: entry.textHash,
      suggestions: entry.suggestions.filter((sug) => !sug?.decisionKey || !dismissedKeys.has(sug.decisionKey)),
      contextToken: token,
      ...(unknown !== undefined ? { unknown, outdated: [...(entry.outdated ?? [])] } : {}),
    };
  }

  // Mints (or reuses, for the same binding) a context token authorizing
  // actions from one page field on one cached answer.
  function mintBinding(entry, key, identity, page, fieldId, memoryOnly, servedSentences = undefined) {
    for (const [token, ctx] of contexts) {
      if (ctx.answerKey === key && ctx.pageKey === page.key && ctx.fieldId === fieldId
        && ctx.generation === identity.generation && ctx.answerDecisions === entry.decisions) {
        contexts.delete(token);
        contexts.set(token, ctx);
        return publicAnswer(entry, token, memoryOnly);
      }
    }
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
    contexts.set(token, {
      answerKey: key,
      origin: identity.origin,
      learnerId: identity.learnerId,
      identityKey: identityKey(identity),
      generation: identity.generation,
      pageKey: page.key,
      fieldId,
      textHash: entry.textHash,
      suggestionIds: new Map(entry.suggestions
        .filter((suggestion) => typeof suggestion?.id === "string")
        .map((suggestion) => [suggestion.id, suggestion.decisionKey])),
      decisionKeys: entry.decisionKeys,
      sentences: Array.isArray(servedSentences)
        ? servedSentences.filter((x, index) => typeof x === "string" && !entry.unknown?.includes(index)).slice(0, MAX_MEMORY_SENTENCES)
        : [],
      decisions: new Map(),
      answerDecisions: entry.decisions,
    });
    while (contexts.size > MAX_CONTEXT_TOKENS) contexts.delete(contexts.keys().next().value);
    return publicAnswer(entry, token, memoryOnly);
  }

  function stale() {
    return { ok: false, error: "stale", notice: null };
  }

  // Every cloud text request carries the content script's intent: a deliberate
  // check of an exact visible scope, or fresh trusted typing, under the
  // current epoch. Anything else (panel opens, focus, restores, automation)
  // is invalid and sends nothing.
  function intentFailure(message, identity) {
    const epoch = epochFor(identity);
    if (forgetting.has(identityKey(identity))) return fail("unavailable", identity);
    const intent = message.intent;
    if (epoch === 0 && (intent === undefined || intent.epoch === 0)) return null;
    if (intent?.epoch !== epoch) return fail("texts_forgotten", identity, { textEpoch: epoch });
    if (intent.kind !== "human-edit" && intent.kind !== "explicit") return fail("invalid", identity);
    return null;
  }

  // 409 texts_forgotten from the server: drop every cached answer for the new
  // epoch and report it, so the content script drops its own L1 and suggestions.
  function forgotten(identity, result) {
    adoptEpoch(identity, result?.textEpoch);
    return fail("texts_forgotten", identity, result);
  }

  function notice(error) {
    const text = CHECK_NOTICES[error];
    if (!text) return null;
    const last = notified.get(error);
    if (last !== undefined && now() - last < NOTIFY_EVERY_MS) return null;
    notified.set(error, now());
    return text;
  }

  function pauseDetails(result) {
    if (!Number.isSafeInteger(result?.retryAt) || result.retryAt <= now()
      || !TASKS.has(result?.task) || typeof result?.fallbackConfigured !== "boolean") return null;
    return { retryAt: result.retryAt, task: result.task, fallbackConfigured: result.fallbackConfigured };
  }

  function fail(error, scopedIdentity = null, result = null) {
    const pauseIdentity = scopedIdentity ? identityKey(scopedIdentity) : activeIdentityKey;
    const providerPause = error === "rate_limited" ? pauseDetails(result) : null;
    if (error === "quota") pause = { error, until: nextUtcMidnight(now()), identityKey: pauseIdentity };
    else if (providerPause) {
      const recheck = providerPause.fallbackConfigured ? PROVIDER_RECHECK_MS.fallbackConfigured : PROVIDER_RECHECK_MS.noFallback;
      pause = { error, until: Math.min(providerPause.retryAt, now() + recheck), identityKey: pauseIdentity, providerPause };
    }
    else if (PAUSE_MS[error]) pause = { error, until: now() + PAUSE_MS[error], identityKey: pauseIdentity };
    if (pause && typeof onPauseUntil === "function") {
      try { onPauseUntil(pause.until); } catch { /* The wake-up is a backup; the page timer still drives the retry. */ }
    }
    const provider = error === "provider_key_rejected" && typeof result?.provider === "string" && result.provider.length <= 40
      ? { provider: result.provider } : {};
    const epoch = Number.isInteger(result?.textEpoch) && result.textEpoch >= 0 ? { textEpoch: result.textEpoch } : {};
    return { ok: false, error, notice: notice(error), ...(providerPause ?? {}), ...provider, ...epoch };
  }

  function takeCloudSlot() {
    while (sent.length && now() - sent[0] >= 60_000) sent.shift();
    if (sent.length >= MAX_CHECKS_PER_MINUTE) return false;
    sent.push(now());
    return true;
  }

  function auxiliaryKey(identity, page, channel, fieldId, payload) {
    return JSON.stringify([identity.origin, identity.learnerId, epochFor(identity), page.key, channel, fieldId, payload]);
  }

  function cacheAuxiliary(key, result) {
    auxiliaryCache.set(key, { at: now(), result });
    while (auxiliaryCache.size > CHECK_CACHE_SIZE) auxiliaryCache.delete(auxiliaryCache.keys().next().value);
  }

  function readDetectSentences(value) {
    if (!Array.isArray(value) || value.length < 1 || value.length > MAX_DETECT_SENTENCES) return null;
    const seen = new Set();
    let total = 0;
    const sentences = [];
    for (const sentence of value) {
      if (!sentence || !HASH.test(sentence.hash ?? "") || !isText(sentence.text, MAX_CHECK_LENGTH)) return null;
      total += sentence.text.length;
      if (total > MAX_CHECK_LENGTH || seen.has(sentence.hash)) return null;
      seen.add(sentence.hash);
      const localRanges = sentence.localRanges ?? [];
      if (!Array.isArray(localRanges) || localRanges.length > MAX_LOCAL_RANGES) return null;
      const ranges = [];
      for (const range of localRanges) {
        if (!Number.isInteger(range?.start) || !Number.isInteger(range?.end)
          || range.start < 0 || range.end <= range.start || range.end > sentence.text.length) return null;
        ranges.push({ start: range.start, end: range.end });
      }
      sentences.push({ hash: sentence.hash, text: sentence.text, ...(ranges.length ? { localRanges: ranges } : {}) });
    }
    return sentences;
  }

  async function confirmPageIdentity(identity, sender) {
    const confirmation = await currentIdentity(identity, sender, true);
    if (!confirmation.ok) return confirmation;
    if (!isCurrent(identity) || confirmation.generation !== identity.generation) return stale();
    const access = await authorizePage(sender, identity.origin, identity);
    if (generation !== identity.generation) return stale();
    return access.ok ? { ok: true } : fail(access.error, identity);
  }

  async function loadWords(force, sender, requestedIdentity) {
    const expected = requestedIdentity === undefined ? null : expectedIdentity(requestedIdentity);
    if (requestedIdentity !== undefined && !expected) return { ok: false, error: "invalid" };
    const identity = await currentIdentity(expected, sender, false);
    if (!identity.ok) return identity;
    const key = identityKey(identity);
    if (!force && wordsCache?.key === key && now() - wordsCache.at < WORDS_TTL_MS) {
      return { ok: true, identity: { learnerId: identity.learnerId, origin: identity.origin }, words: wordsCache.words };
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
      return { ...result, identity: { learnerId: identity.learnerId, origin: identity.origin } };
    })();
    wordsPending.set(key, pending);
    try {
      const result = await pending;
      return isCurrent(identity) ? result : stale();
    } finally {
      if (wordsPending.get(key) === pending) wordsPending.delete(key);
    }
  }

  async function loadTodayWords(message, sender) {
    if (Object.keys(message).some((key) => !["type", "fieldId", "expectedIdentity"].includes(key))) {
      return { ok: false, error: "invalid" };
    }
    if (!isText(message.fieldId, 100)) return { ok: false, error: "invalid" };
    const expected = message.expectedIdentity === undefined ? null : expectedIdentity(message.expectedIdentity);
    if (!expected) return { ok: false, error: "invalid" };
    const startedAt = generation;
    const initialAccess = await authorizePage(sender, expected.origin, expected);
    if (generation !== startedAt) return stale();
    if (!initialAccess.ok) return fail(initialAccess.error);
    const identity = await currentIdentity(expected, sender, true);
    if (!identity.ok) return identity;
    if (!isCurrent(identity)) return stale();
    const key = identityKey(identity);
    if (todayWordsCache?.key === key && now() - todayWordsCache.at < TODAY_WORDS_TTL_MS) {
      const confirmed = await confirmPageIdentity(identity, sender);
      return confirmed.ok
        ? { ...todayWordsCache.result, fieldId: message.fieldId }
        : confirmed;
    }
    if (todayWordsPending.has(key)) {
      const result = await todayWordsPending.get(key);
      return isCurrent(identity) ? { ...result, fieldId: message.fieldId } : stale();
    }
    const request = requestContext(identity, sender, true);
    let pending;
    pending = (async () => {
      let result;
      try { result = await api.wordsOfTheDay(request); }
      catch { result = { ok: false, error: "unavailable" }; }
      if (!isCurrent(identity)) return stale();
      if (!result?.ok) {
        if (["signed_out", "settings"].includes(result?.error)) invalidateExpected(identity);
        return fail(result?.error ?? "unavailable", identity);
      }
      const confirmed = await confirmPageIdentity(identity, sender);
      if (!confirmed.ok) return confirmed;
      const answer = {
        ok: true,
        identity: { learnerId: identity.learnerId, origin: identity.origin },
        day: result.day,
        words: result.words,
        ownWords: result.ownWords,
      };
      todayWordsCache = { key, at: now(), result: answer };
      return answer;
    })();
    todayWordsPending.set(key, pending);
    try {
      const result = await pending;
      return isCurrent(identity) ? { ...result, fieldId: message.fieldId } : stale();
    } finally {
      if (todayWordsPending.get(key) === pending) todayWordsPending.delete(key);
    }
  }

  async function recordOwnUse(message, sender) {
    if (Object.keys(message).some((key) => !["type", "fieldId", "documentId", "wordIds", "expectedIdentity"].includes(key))) {
      return { ok: false, error: "invalid" };
    }
    if (!isText(message.fieldId, 100) || !UUID.test(message.documentId ?? "")
      || !Array.isArray(message.wordIds) || message.wordIds.length < 1 || message.wordIds.length > 50
      || message.wordIds.some((id) => !isText(id, 100))) return { ok: false, error: "invalid" };
    const expected = expectedIdentity(message.expectedIdentity);
    if (!expected) return { ok: false, error: "invalid" };
    const wordIds = [...new Set(message.wordIds)];
    const initialAccess = await authorizePage(sender, expected.origin, expected);
    if (!initialAccess.ok) return fail(initialAccess.error);
    const identity = await currentIdentity(expected, sender, true);
    if (!identity.ok) return identity;
    const access = await authorizePage(sender, identity.origin, identity);
    if (!isCurrent(identity)) return stale();
    if (!access.ok) return fail(access.error, identity);
    const request = requestContext(identity, sender, true);
    let result;
    try { result = await api.recordOwnUse(message.documentId, wordIds, request); }
    catch { result = { ok: false, error: "unavailable" }; }
    if (!isCurrent(identity)) return stale();
    if (!result?.ok) {
      if (["signed_out", "settings"].includes(result?.error)) invalidateExpected(identity);
      return fail(result?.error ?? "unavailable", identity);
    }
    const confirmed = await confirmPageIdentity(identity, sender);
    if (!confirmed.ok) return confirmed;
    if (todayWordsCache?.key === identityKey(identity)) {
      todayWordsCache = {
        ...todayWordsCache,
        at: now(),
        result: { ...todayWordsCache.result, day: result.day, words: result.words },
      };
    }
    return {
      ok: true,
      fieldId: message.fieldId,
      identity: { learnerId: identity.learnerId, origin: identity.origin },
      day: result.day,
      recorded: result.recorded,
      words: result.words,
    };
  }

  async function check(message, sender, channel = "ai", requireExpectedIdentity = false) {
    const memoryOnly = message.memoryOnly === true;
    if (memoryOnly && (channel !== "ai" || message.fresh === true)) return { ok: false, error: "invalid" };
    if (!isText(message.text, MAX_CHECK_LENGTH) || !isText(message.fieldId, 100)) return { ok: false, error: "invalid" };
    const expected = message.expectedIdentity === undefined ? null : expectedIdentity(message.expectedIdentity);
    if ((message.expectedIdentity !== undefined && !expected) || (requireExpectedIdentity && !expected)) {
      return { ok: false, error: "invalid" };
    }
    const startedAt = generation;
    const initialAccess = await authorizePage(sender);
    if (generation !== startedAt) return stale();
    if (!initialAccess.ok) return fail(initialAccess.error);

    const identity = await currentIdentity(expected, sender, true);
    if (!identity.ok) return identity;
    const access = await authorizePage(sender, identity.origin, identity);
    if (generation !== identity.generation) return stale();
    if (!access.ok) return fail(access.error);
    const denied = intentFailure(message, identity);
    if (denied) return denied;
    const page = access.page;
    // Unknown positions use the exact boundaries of the lookup. A legacy
    // text-only request and a sentence batch have distinct payloads.
    const textKey = [message.text, channel === "ai" ? message.sentences ?? null : null];
    const settingsRevision = typeof identity.settingsRevision === "string"
      ? identity.settingsRevision
      : (knownSettingsRevision ?? "");
    const key = answerKeyFor(identity, settingsRevision, channel, textKey);
    const pendingEntries = memoryOnly ? memoryInflight : inflight;

    const fresh = !memoryOnly && channel === "ai" && message.intent?.kind === "explicit" && message.fresh === true;
    const cacheGenAtStart = cacheGeneration;
    const cached = answers.get(key);
    // Unknown sentences can become known on another client. Keep partial
    // lookups for actions and repeats in the same field, and let a new field
    // ask the engine again.
    if (!fresh && cached && (canServe(cached, false)
      || (memoryOnly && hasFieldBinding(key, page, message.fieldId)))) {
      answers.delete(key);
      answers.set(key, cached);
      return mintBinding(cached, key, identity, page, message.fieldId, memoryOnly, message.sentences);
    }
    // Focus may ask for an answer this browser already holds; that question
    // carries text the person did not change, so it never leaves the browser.
    if (message.cacheOnly === true) return { ok: false, error: "not_cached" };
    // A partial memory-only entry does not satisfy a paid check and is not
    // poison: it stays for later memory-only lookups while this check pays.
    const finishFromEntry = async () => {
      if (cacheGenAtStart !== cacheGeneration || !isCurrent(identity)) return stale();
      const reAccess = await authorizePage(sender, identity.origin, identity);
      if (generation !== identity.generation) return stale();
      if (!reAccess.ok) return fail(reAccess.error, identity);
      if (cacheGenAtStart !== cacheGeneration || !isCurrent(identity)) return stale();
      const entry = answers.get(key);
      if (!entry || !canServe(entry, memoryOnly)) return stale();
      answers.delete(key);
      answers.set(key, entry);
      return mintBinding(entry, key, identity, reAccess.page, message.fieldId, memoryOnly, message.sentences);
    };
    // Coalescing is by identical effective payload (same answer key in the
    // same paid/memory-only lane). Each waiter revalidates its own
    // page/identity/cache generation above before minting its own token.
    if (!fresh && pendingEntries.has(key)) {
      const answer = await pendingEntries.get(key);
      return answer?.ok ? finishFromEntry() : answer;
    }
    if (!memoryOnly) {
      if (pause && now() < pause.until) return { ok: false, error: pause.error, notice: null, ...(pause.providerPause ?? {}) };
      pause = null;
      if (!takeCloudSlot()) return { ok: false, error: "busy", notice: null };
    }

    const request = requestContext(identity, sender, true);
    const cacheGen = cacheGeneration;
    let pending;
    pending = (async () => {
      let result;
      try {
        result = channel === "learning"
          ? await api.learning(message.text, request)
          : memoryOnly
            ? await api.check(message.text, request, message.sentences, { memoryOnly: true })
            : await api.check(message.text, { ...request, fresh }, message.sentences);
      } catch {
        result = { ok: false, error: "unavailable" };
      }
      if (!isCurrent(identity) || cacheGen !== cacheGeneration) return stale();
      if (!result?.ok) {
        if (result?.error === "texts_forgotten") return forgotten(identity, result);
        if (["signed_out", "settings"].includes(result?.error)) invalidateExpected(identity);
        if (memoryOnly) {
          const epoch = Number.isSafeInteger(result?.textEpoch) && result.textEpoch >= 0 ? { textEpoch: result.textEpoch } : {};
          return { ok: false, error: result?.error ?? "unavailable", ...epoch };
        }
        return fail(result?.error ?? "unavailable", identity, result);
      }

      const confirmation = await currentIdentity(identity, sender, true);
      if (!confirmation.ok) return confirmation;
      if (!isCurrent(identity) || confirmation.generation !== identity.generation || cacheGen !== cacheGeneration) return stale();
      const currentAccess = await authorizePage(sender, identity.origin, identity);
      if (generation !== identity.generation) return stale();
      if (!currentAccess.ok) return fail(currentAccess.error, identity);
      if (!HASH.test(result.textHash ?? "")) return fail("unavailable", identity);
      // A versioned result produced under an older settings revision than
      // the latest /api/me is discarded, never stored.
      const latestRevision = typeof confirmation.settingsRevision === "string"
        ? confirmation.settingsRevision
        : (knownSettingsRevision ?? settingsRevision);
      if (typeof result.settingsRevision === "string" && result.settingsRevision !== latestRevision) return stale();
      // The fresh /api/me just confirmed the current revisions; a proofread
      // answer produced earlier must not roll the settings revision back.
      observeRevisions(identity, result, false);
      if (memoryOnly) {
        const unknown = readUnknown(result.unknown, message.sentences?.length);
        if (!unknown) return { ok: false, error: "unavailable" };
        return storeAnswer(key, identity, { ...result, unknown }, true);
      }
      return storeAnswer(key, identity, result, false);
    })();
    if (!fresh) pendingEntries.set(key, pending);
    try {
      const answer = await pending;
      return answer?.ok ? finishFromEntry() : answer;
    } finally {
      if (pendingEntries.get(key) === pending) pendingEntries.delete(key);
    }
  }

  async function detect(message, sender) {
    if (!isText(message.fieldId, 100)) return { ok: false, error: "invalid" };
    const expected = expectedIdentity(message.expectedIdentity);
    if (!expected) return { ok: false, error: "invalid" };
    const sentences = readDetectSentences(message.sentences);
    if (!sentences) return { ok: false, error: "invalid" };
    const startedAt = generation;
    const initialAccess = await authorizePage(sender);
    if (generation !== startedAt) return stale();
    if (!initialAccess.ok) return fail(initialAccess.error);
    const identity = await currentIdentity(expected, sender, true);
    if (!identity.ok) return identity;
    const access = await authorizePage(sender, identity.origin, identity);
    if (generation !== identity.generation) return stale();
    if (!access.ok) return fail(access.error, identity);
    const denied = intentFailure(message, identity);
    if (denied) return denied;
    const key = auxiliaryKey(identity, access.page, "detect", message.fieldId, sentences);
    const cached = auxiliaryCache.get(key);
    if (cached && now() - cached.at < AUX_CACHE_TTL_MS) return cached.result;
    if (cached) auxiliaryCache.delete(key);
    if (auxiliaryPending.has(key)) {
      const pending = await auxiliaryPending.get(key);
      return isCurrent(identity) ? pending : stale();
    }
    if (pause && now() < pause.until) return { ok: false, error: pause.error, notice: null, ...(pause.providerPause ?? {}) };
    pause = null;
    if (!takeCloudSlot()) return { ok: false, error: "busy", notice: null };

    const request = requestContext(identity, sender, true);
    const cacheGen = cacheGeneration;
    let pending;
    pending = (async () => {
      let result;
      try {
        result = await api.detect(sentences, request);
      } catch {
        result = { ok: false, error: "unavailable" };
      }
      if (!isCurrent(identity) || cacheGen !== cacheGeneration) return stale();
      if (!result?.ok) {
        if (result?.error === "texts_forgotten") return forgotten(identity, result);
        if (["signed_out", "settings"].includes(result?.error)) invalidateExpected(identity);
        return fail(result?.error ?? "unavailable", identity, result);
      }
      const confirmed = await confirmPageIdentity(identity, sender);
      if (!confirmed.ok) return confirmed;
      if (cacheGen !== cacheGeneration) return stale();
      const answer = {
        ok: true, fieldId: message.fieldId,
        identity: { learnerId: identity.learnerId, origin: identity.origin },
        sentences: result.sentences, quota: result.quota ?? null,
        textEpoch: epochFor(identity),
      };
      cacheAuxiliary(key, answer);
      return answer;
    })();
    auxiliaryPending.set(key, pending);
    try {
      return await pending;
    } finally {
      if (auxiliaryPending.get(key) === pending) auxiliaryPending.delete(key);
    }
  }

  async function writingEvidence(message, sender) {
    if (!isText(message.fieldId, 100) || !UUID.test(message.documentId ?? "")
      || !isText(message.text, MAX_CHECK_LENGTH) || !Array.isArray(message.assistedRanges)
      || message.assistedRanges.length > MAX_ASSISTED_RANGES) return { ok: false, error: "invalid" };
    const expected = expectedIdentity(message.expectedIdentity);
    if (!expected) return { ok: false, error: "invalid" };
    const assistedRanges = [];
    for (const range of message.assistedRanges) {
      if (!Number.isInteger(range?.start) || !Number.isInteger(range?.end)
        || range.start < 0 || range.end <= range.start || range.end > message.text.length) return { ok: false, error: "invalid" };
      assistedRanges.push({ start: range.start, end: range.end });
    }
    const startedAt = generation;
    const initialAccess = await authorizePage(sender);
    if (generation !== startedAt) return stale();
    if (!initialAccess.ok) return fail(initialAccess.error);
    const identity = await currentIdentity(expected, sender, true);
    if (!identity.ok) return identity;
    const access = await authorizePage(sender, identity.origin, identity);
    if (generation !== identity.generation) return stale();
    if (!access.ok) return fail(access.error, identity);
    const denied = intentFailure(message, identity);
    if (denied) return denied;
    const body = { documentId: message.documentId, text: message.text, assistedRanges };
    const key = auxiliaryKey(identity, access.page, "writing-evidence", message.fieldId, body);
    const cached = auxiliaryCache.get(key);
    if (cached && now() - cached.at < AUX_CACHE_TTL_MS) return cached.result;
    if (cached) auxiliaryCache.delete(key);
    if (auxiliaryPending.has(key)) {
      const pending = await auxiliaryPending.get(key);
      return isCurrent(identity) ? pending : stale();
    }
    const request = requestContext(identity, sender, true);
    const cacheGen = cacheGeneration;
    let pending;
    pending = (async () => {
      let result;
      try {
        result = await api.writingEvidence(body.documentId, body.text, body.assistedRanges, request);
      } catch {
        result = { ok: false, error: "unavailable" };
      }
      if (!isCurrent(identity) || cacheGen !== cacheGeneration) return stale();
      if (!result?.ok) {
        if (result?.error === "texts_forgotten") return forgotten(identity, result);
        if (["signed_out", "settings"].includes(result?.error)) invalidateExpected(identity);
        return fail(result?.error ?? "unavailable", identity);
      }
      const confirmed = await confirmPageIdentity(identity, sender);
      if (!confirmed.ok) return confirmed;
      const answer = {
        ok: true, fieldId: message.fieldId,
        identity: { learnerId: identity.learnerId, origin: identity.origin },
        expressionIds: result.expressionIds,
      };
      cacheAuxiliary(key, answer);
      return answer;
    })();
    auxiliaryPending.set(key, pending);
    try {
      return await pending;
    } finally {
      if (auxiliaryPending.get(key) === pending) auxiliaryPending.delete(key);
    }
  }

  async function decide(message, sender) {
    if (!isText(message.id, 100) || !DECISIONS.has(message.decision)
      || !HASH.test(message.textHash ?? "") || !isText(message.fieldId, 100)
      || !isText(message.contextToken, 200)) return { ok: false, error: "invalid" };
    const context = contexts.get(message.contextToken);
    if (!context || !answers.has(context.answerKey)
      || context.fieldId !== message.fieldId
      || context.textHash !== message.textHash
      || !context.suggestionIds.has(message.id)) return { ok: false, error: "invalid" };

    const identity = { origin: context.origin, learnerId: context.learnerId, generation: context.generation };
    const stillBound = () => isCurrent(identity) && contexts.get(message.contextToken) === context
      && answers.has(context.answerKey) && context.suggestionIds.has(message.id);
    const initialAccess = await authorizePage(sender, identity.origin, identity);
    if (!initialAccess.ok) return fail(initialAccess.error);
    if (initialAccess.page.key !== context.pageKey || !isCurrent(identity)) return { ok: false, error: "invalid" };
    const current = await currentIdentity(identity, sender, true);
    if (!current.ok) return current;
    const access = await authorizePage(sender, identity.origin, identity);
    if (generation !== identity.generation) return stale();
    if (!access.ok) return fail(access.error);
    if (access.page.key !== context.pageKey || !stillBound()) return { ok: false, error: "invalid" };

    const runDecision = async () => {
      const authorized = await authorizePage(sender, identity.origin, identity);
      if (!authorized.ok) return fail(authorized.error);
      if (authorized.page.key !== context.pageKey || !stillBound()) return { ok: false, error: "invalid" };
      const previous = context.decisions.get(message.id);
      if (previous) return previous === message.decision ? { ok: true } : { ok: false, error: "invalid" };
      // Another trusted field binding already recorded a decision for this
      // reused suggestion id. The server keeps its first record (a second,
      // different decision is a 409 there, which api.decide reports only as
      // "unavailable"), so this field's local action stands without a call.
      // The same binding keeps the strict same-field semantics above. An
      // unrelated failure never reaches this branch: entry.decisions is set
      // only after a confirmed successful first decision.
      if (context.answerDecisions.has(message.id)) {
        context.decisions.set(message.id, message.decision);
        return { ok: true };
      }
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
      if (!result?.ok) return fail(result?.error ?? "unavailable", identity);
      if (!stillBound()) return stale();
      context.decisions.set(message.id, message.decision);
      context.answerDecisions.set(message.id, message.decision);
      return { ok: true };
    };
    const chainKey = JSON.stringify([context.answerKey, message.id]);
    const tail = decisionChains.get(chainKey) ?? Promise.resolve();
    const outcome = tail.then(runDecision, runDecision);
    const settled = outcome.then(() => undefined, () => undefined);
    decisionChains.set(chainKey, settled);
    try {
      return await outcome;
    } finally {
      if (decisionChains.get(chainKey) === settled) decisionChains.delete(chainKey);
    }
  }

  async function forgetTexts(message, sender) {
    if (Object.keys(message).some((key) => !["type", "expectedIdentity"].includes(key))) {
      return { ok: false, error: "invalid" };
    }
    const expected = expectedIdentity(message.expectedIdentity);
    if (!expected) return { ok: false, error: "invalid" };
    const identity = await currentIdentity(expected, sender, false);
    if (!identity.ok) return identity;
    if (!isCurrent(identity)) return stale();
    const key = identityKey(identity);
    forgetting.add(key);
    dropCloudCaches();
    let result;
    try {
      result = await api.forgetTexts(requestContext(identity, sender, false));
    } catch {
      result = { ok: false, error: "unavailable" };
    }
    if (!isCurrent(identity)) return stale();
    if (!result?.ok) {
      if (result?.error === "texts_forgotten") return forgotten(identity, result);
      if (["signed_out", "settings"].includes(result?.error)) {
        invalidateExpected(identity);
      } else {
        const confirmed = await currentIdentity(identity, sender, false);
        if (confirmed.ok && isCurrent(confirmed)) forgetting.delete(key);
      }
      return fail(result?.error ?? "unavailable", identity, result);
    }
    adoptEpoch(identity, result.epoch);
    forgetting.delete(key);
    return { ok: true, operationId: result.operationId, epoch: epochFor(identity), status: result.status };
  }

  async function forgetTextsStatus(message, sender) {
    if (Object.keys(message).some((key) => !["type", "operationId", "expectedIdentity"].includes(key))
      || !Number.isSafeInteger(message.operationId) || message.operationId <= 0) {
      return { ok: false, error: "invalid" };
    }
    const expected = expectedIdentity(message.expectedIdentity);
    if (!expected) return { ok: false, error: "invalid" };
    const identity = await currentIdentity(expected, sender, false);
    if (!identity.ok) return identity;
    if (!isCurrent(identity)) return stale();
    let result;
    try {
      result = await api.forgetTextsStatus(message.operationId, requestContext(identity, sender, false));
    } catch {
      result = { ok: false, error: "unavailable" };
    }
    if (!isCurrent(identity)) return stale();
    if (!result?.ok) {
      if (result?.error === "texts_forgotten") return forgotten(identity, result);
      return fail(result?.error ?? "unavailable", identity, result);
    }
    adoptEpoch(identity, result.epoch);
    return { ok: true, operationId: result.operationId, epoch: epochFor(identity), status: result.status };
  }

  // The settings page reads and changes the shared languages. A change arrives
  // in open pages with the next settings revision they read.
  async function checkLanguages(message, sender) {
    const { languages } = message;
    if (pageContext(sender) || (languages !== undefined && (!Array.isArray(languages) || languages.length > 20
      || !languages.every((code) => typeof code === "string" && /^[a-z]{2}$/.test(code))))) return { ok: false, error: "invalid" };
    const identity = await currentIdentity(null, sender, false);
    if (!identity.ok) return identity;
    let result;
    try {
      result = await api.checkLanguages(languages, requestContext(identity, sender, false));
    } catch {
      result = { ok: false, error: "unavailable" };
    }
    if (!isCurrent(identity)) return { ok: false, error: "stale" };
    if (!result?.ok) return { ok: false, error: result?.error ?? "unavailable" };
    observeRevisions(identity, result);
    return { ok: true, languages: result.languages, available: result.available };
  }

  // Check saved provider setup without turning a failed lookup into a missing-key warning.
  async function aiSetup(sender) {
    const identity = await currentIdentity(null, sender, false);
    if (!identity.ok) return identity;
    if (!identity.byok) return { ok: true, needsKey: false };
    let result;
    try {
      result = await api.hasProviderKey(requestContext(identity, sender, false));
    } catch {
      result = { ok: false, error: "unavailable" };
    }
    if (!isCurrent(identity)) return { ok: false, error: "stale" };
    return result?.ok ? { ok: true, needsKey: result.hasKey === false } : { ok: true, needsKey: false };
  }


  // Posts one dismissal whose key this router actually served: provenance is
  // checked against the cached contexts, the learner and epoch are fenced by
  // the same identity confirmation as a check, and the key is then applied
  // to every cached answer at once.
  async function checkMemoryDismiss(message, sender) {
    const key = message.decisionKey;
    if (typeof key !== "string" || key.length < 1 || key.length > 200) return { ok: false, error: "invalid" };
    const expected = message.expectedIdentity === undefined ? null : expectedIdentity(message.expectedIdentity);
    if (message.expectedIdentity !== undefined && !expected) return { ok: false, error: "invalid" };
    const page = pageContext(sender);
    if (!page) return { ok: false, error: "invalid" };
    const served = [...contexts.values()].some((ctx) => ctx.decisionKeys?.has(key)
      && ctx.pageKey === page.key);
    if (!served) return { ok: false, error: "invalid" };
    const identity = await currentIdentity(expected, sender, true);
    if (!identity.ok) return identity;
    const access = await authorizePage(sender, identity.origin, identity);
    if (generation !== identity.generation) return stale();
    if (!access.ok) return fail(access.error, identity);
    if ((message.knownEpoch ?? 0) !== epochFor(identity)) return fail("texts_forgotten", identity, { textEpoch: epochFor(identity) });
    if (![...contexts.values()].some((ctx) => ctx.decisionKeys?.has(key) && ctx.pageKey === page.key && ctx.identityKey === identityKey(identity))) return { ok: false, error: "invalid" };
    const request = requestContext(identity, sender, true);
    const cacheGen = cacheGeneration;
    const settingsFenceAtSend = watchSettingsFence;
    let result;
    try { result = await api.checkMemoryDismissed(key, request); }
    catch { result = { ok: false, error: "unavailable" }; }
    if (!isCurrent(identity) || cacheGen !== cacheGeneration || watchSettingsFence !== settingsFenceAtSend) return stale();
    if (!result?.ok) {
      if (result?.error === "texts_forgotten") return forgotten(identity, result);
      if (["signed_out", "settings"].includes(result?.error)) invalidateExpected(identity);
      return fail(result?.error ?? "unavailable", identity);
    }
    observeRevisions(identity, result);
    dismissedKeysByRevision.set(Math.max(knownDecisionsRevision, 0), [key]);
    applyDismissedKeys([key]);
    return { ok: true, textEpoch: epochFor(identity), decisionsRevision: knownDecisionsRevision >= 0 ? knownDecisionsRevision : undefined, settingsRevision: knownSettingsRevision ?? undefined };
  }

  // Posts one applied fix (one sentence, ranges relative to it) on behalf of
  // the content script. Local derive already happened in the page; this only
  // lets the engine derive its stored answer. The server decide path is
  // untouched.
  async function checkMemoryApplied(message, sender) {
    const before = message.before;
    const edits = message.edits;
    if (typeof before !== "string" || before.length < 1 || before.length > MAX_CHECK_LENGTH
      || !Array.isArray(edits) || edits.length < 1 || edits.length > 32
      || edits.some((edit) => !edit || !Number.isInteger(edit.start) || !Number.isInteger(edit.end)
        || edit.start < 0 || edit.end < edit.start || edit.end > before.length
        || typeof edit.replacement !== "string" || edit.replacement.length > MAX_CHECK_LENGTH)) {
      return { ok: false, error: "invalid" };
    }
    const expected = message.expectedIdentity === undefined ? null : expectedIdentity(message.expectedIdentity);
    if (message.expectedIdentity !== undefined && !expected) return { ok: false, error: "invalid" };
    const identity = await currentIdentity(expected, sender, true);
    if (!identity.ok) return identity;
    const access = await authorizePage(sender, identity.origin, identity);
    if (generation !== identity.generation) return stale();
    if (!access.ok) return fail(access.error, identity);
    if ((message.knownEpoch ?? 0) !== epochFor(identity)) return fail("texts_forgotten", identity, { textEpoch: epochFor(identity) });
    // At a positive epoch the source sentence must be one this router served
    // to this page and field under this learner, at an occurrence the served
    // batch can account for; arbitrary stale field text never goes out.
    if (epochFor(identity) > 0) {
      const page = pageContext(sender);
      const occurrence = message.sourceOccurrence;
      const servedCount = [...contexts.entries()]
        .filter(([token, ctx]) => ctx.pageKey === page?.key && ctx.fieldId === message.fieldId
          && ctx.identityKey === identityKey(identity) && token === message.contextToken
          && Array.isArray(ctx.sentences) && ctx.sentences.includes(before))
        .reduce((count, [, ctx]) => Math.max(count, ctx.sentences.filter((x) => x === before).length), 0);
      if (!page || servedCount === 0 || !Number.isSafeInteger(occurrence) || occurrence < 0 || occurrence > servedCount) {
        return { ok: false, error: "invalid" };
      }
    }
    const request = requestContext(identity, sender, true);
    const cacheGen = cacheGeneration;
    const settingsFenceAtSend = watchSettingsFence;
    let result;
    try {
      result = await api.checkMemoryApplied({
        before, edits: edits.map(({ start, end, replacement }) => ({ start, end, replacement })),
        ...(typeof message.settingsRevision === "string" ? { settingsRevision: message.settingsRevision } : {}),
      }, request);
    } catch { result = { ok: false, error: "unavailable" }; }
    if (!isCurrent(identity) || cacheGen !== cacheGeneration || watchSettingsFence !== settingsFenceAtSend) return stale();
    if (!result?.ok) {
      if (result?.error === "texts_forgotten") return forgotten(identity, result);
      if (["signed_out", "settings"].includes(result?.error)) invalidateExpected(identity);
      return fail(result?.error ?? "unavailable", identity);
    }
    observeRevisions(identity, result);
    return { ok: true, derived: result.derived === true, textEpoch: epochFor(identity) };
  }

  async function handle(message, sender) {
    if (!sender || sender.id !== extensionId || !message || typeof message.type !== "string") {
      return { ok: false, error: "invalid" };
    }
    switch (message.type) {
      case "words":
        return loadWords(message.force === true, sender, message.expectedIdentity);
      case "today-words":
        return loadTodayWords(message, sender);
      case "own-use":
        return recordOwnUse(message, sender);
      case "analyze":
      case "check": {
        if (message.memoryOnly !== undefined && typeof message.memoryOnly !== "boolean") {
          return { ok: false, error: "invalid" };
        }
        const memoryOnly = message.memoryOnly === true;
        if (memoryOnly && message.type !== "check") return { ok: false, error: "invalid" };
        if (message.cacheOnly !== undefined && (typeof message.cacheOnly !== "boolean" || !memoryOnly)) {
          return { ok: false, error: "invalid" };
        }
        if (message.sentences !== undefined) {
          if (!Array.isArray(message.sentences) || message.sentences.length < 1
            || message.sentences.length > (memoryOnly ? MAX_MEMORY_SENTENCES : MAX_DETECT_SENTENCES)
            || message.sentences.some((sentence) => !isText(sentence, MAX_CHECK_LENGTH) || sentence.trim() !== sentence)) {
            return { ok: false, error: "invalid" };
          }
          const joined = message.sentences.join(" ");
          if (!isText(joined, MAX_CHECK_LENGTH)) return { ok: false, error: "invalid" };
          if (memoryOnly ? (message.text !== undefined && message.text !== joined) : message.text !== joined) {
            return { ok: false, error: "invalid" };
          }
          return check({ ...message, text: joined }, sender, "ai", true);
        }
        if (memoryOnly) return { ok: false, error: "invalid" };
        return check(message, sender, "ai", true);
      }
      case "learning":
        return check(message, sender, "learning", true);
      case "detect":
        return detect(message, sender);
      case "writing-evidence":
        return writingEvidence(message, sender);
      case "decide":
        return decide(message, sender);
      case "forget-texts":
        return forgetTexts(message, sender);
      case "forget-texts-status":
        return forgetTextsStatus(message, sender);
      case "save": {
        if (!isText(message.text, 80) || (message.meaning !== undefined && !isText(message.meaning, 200))) {
          return { ok: false, error: "invalid" };
        }
        const result = await api.saveWord(message.text, message.meaning);
        if (result.ok) wordsCache = null;
        const meaningMatches = message.meaning === undefined ||
          normalizeMeaning(result.word?.meaning ?? "") === normalizeMeaning(message.meaning);
        const confirmed = result.ok && meaningMatches;
        return {
          ...result,
          ok: confirmed,
          ...(result.ok && !meaningMatches ? { error: "unavailable" } : {}),
          toast: message.meaning ? null : saveToast(result, message.text),
        };
      }
      case "status":
        return currentIdentity(null, sender, false);
      case "check-languages":
        return checkLanguages(message, sender);
      case "ai-setup":
        return aiSetup(sender);
      case "page": {
        const page = pageContext(sender);
        if (!page) return { ok: false, error: "invalid" };
        const settings = await safeSettings();
        if (!settings) return { ok: false, error: "settings" };
        return { ok: true, checks: pageChecks(settings, { host: page.host, origin: page.origin }) };
      }
      case "check-memory.watch":
        return handleWatch(message, sender);
      case "check-memory.unwatch":
        return handleUnwatch(sender);
      case "check-memory.dismiss":
        return checkMemoryDismiss(message, sender);
      case "check-memory.applied":
        return checkMemoryApplied(message, sender);
      default:
        return { ok: false, error: "invalid" };
    }
  }

  return {
    handle,
    async authorizeLocal(sender) {
      const access = await authorizePage(sender, undefined, undefined, getKnownSettings);
      return access.ok ? { ok: true, page: access.page } : { ok: false, error: access.error };
    },
    // A saved word must show up the next time a page asks for the list.
    forgetWords() { wordsCache = null; },
    // New settings may fix what an earlier error reported.
    reset() { clearState(); },
  };
}
