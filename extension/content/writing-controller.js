// Per-field writing state. The shared reducer is the single source of truth
// for local, AI, and Learning suggestions shown here and in inline cards.
(() => {
  const G = globalThis.GlossWriting;
  const F = globalThis.glossFields;
  const Geometry = globalThis.glossGeometry;
  const ui = globalThis.glossUi;
  const panel = globalThis.glossPanel;
  const EMPTY = () => ({ ok: false, error: "unavailable" });
  if (!G || !F || !Geometry || !ui || !panel || typeof G.createDoc !== "function"
    || typeof G.editorReducer !== "function" || typeof G.SentenceDetector !== "function") {
    globalThis.glossWritingChecks = Object.freeze({
      setEnabled() {},
      isEnabled: () => false,
      unsupportedEditorOnPage: () => F?.unsupportedEditorIn?.(document.activeElement)?.name ?? null,
    });
    return;
  }

  const MAX_LOCAL_LENGTH = 6000;
  const MAX_SENTENCE_LENGTH = 6000;
  // Fields shorter than this are never checked and get no badge, as in the
  // reference product: single-line inputs have no room for the badge.
  const MIN_FIELD_HEIGHT = 38;
  const OWN_USE_BATCH_SIZE = 50;
  const LOCAL_PAUSE_MS = 280;
  const DETECT_PAUSE_MS = 800;
  const MAX_REMOTE_SENTENCES = 8;
  // A flagged sentence is proofread on its own, without opening the panel:
  // only a likely correction starts the request, the same way the reference
  // product underlines a mistake as soon as it is typed.
  const PREFETCH_MIN_CORRECTION = 0.5;
  const MAX_LEARNING_SUGGESTIONS = 2;
  // How much text on each side of a finding Fix all re-checks before it applies the finding.
  const FIX_ALL_FRAGMENT_CHARS = 200;
  // How long the window offers one Undo after an Accept, a Dismiss or a whole
  // "Fix all".
  const FIX_ALL_UNDO_MS = 10_000;
  const fields = new Map();
  const managedTimers = new Map();
  let enabled = false;
  let listening = false;
  const SETUP_PROMPT = Object.freeze({
    line: "AI needs gloss for Mac.",
    link: "Get it",
    url: "https://gloss.li",
    action: "Open Settings",
  });
  const SETUP_ERROR_MESSAGES = Object.freeze({
    provider_key_missing: "Add the provider key in gloss Settings, Providers.",
    model_not_selected: "Choose a model in gloss Settings, Models.",
    provider_key_rejected: "Check the provider key in gloss Settings, Providers.",
  });
  let sender = async () => EMPTY();
  let active = null;
  let fieldSerial = 0;
  let documentSerial = 0;
  let generation = 0;
  let identityGeneration = 0;
  let todayWords = null;
  let todayWordsKey = null;
  const reminderPending = new Set();
  let reminderClaim = Promise.resolve();
  let statusRequest = 0;
  let identity = null;
  let identityFresh = false;
  let pointer = null;
  let pointerFrame = 0;
  let renderFrame = 0;
  let applyCard = null;
  let resizeObserver = null;
  let mutationObserver = null;
  let visibilityListening = false;

  function scheduleManaged(callback, delay, onCancel) {
    const timer = window.setTimeout(() => {
      managedTimers.delete(timer);
      callback();
    }, delay);
    managedTimers.set(timer, onCancel ?? null);
    return timer;
  }

  function clearManagedTimeout(timer) {
    if (!timer) return;
    window.clearTimeout(timer);
    const onCancel = managedTimers.get(timer);
    managedTimers.delete(timer);
    onCancel?.();
  }

  function clearManagedTimers() {
    for (const timer of [...managedTimers.keys()]) clearManagedTimeout(timer);
  }

  const asElement = (event) => {
    const path = event?.composedPath?.() ?? [];
    const first = path.find((node) => node instanceof Element);
    const target = first ?? event?.target;
    return target instanceof Element ? target : target?.parentElement ?? null;
  };

  function identityKey(value) {
    return value ? JSON.stringify([value.origin, value.learnerId]) : null;
  }

  function sameIdentity(a, b) {
    return identityKey(a) !== null && identityKey(a) === identityKey(b);
  }

  function visibleWithoutIdentity(suggestion) {
    return suggestion?.source === "local" && suggestion?.origin !== "learning";
  }

  function uniqueId(prefix, serial) {
    try {
      const value = globalThis.crypto?.randomUUID?.();
      if (typeof value === "string" && value) return value;
    } catch {
      // Old or insecure sites may not expose randomUUID; local checks still work.
    }
    const seed = `${prefix}-${serial}-${Date.now()}-${Math.random()}`;
    let cursor = 0;
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (marker) => {
      const random = (seed.charCodeAt(cursor++ % seed.length) + Math.floor(Math.random() * 16)) % 16;
      return (marker === "x" ? random : (random & 0x3) | 0x8).toString(16);
    });
  }

  function diff(before, after) {
    if (before === after) return null;
    const common = Math.min(before.length, after.length);
    let start = 0;
    while (start < common && before.charCodeAt(start) === after.charCodeAt(start)) start += 1;
    let oldEnd = before.length;
    let newEnd = after.length;
    while (oldEnd > start && newEnd > start
      && before.charCodeAt(oldEnd - 1) === after.charCodeAt(newEnd - 1)) {
      oldEnd -= 1;
      newEnd -= 1;
    }
    return { start, oldEnd, newEnd };
  }

  function moveUntouched(ranges, change) {
    if (!change) return ranges.map((range) => ({ ...range }));
    const shift = change.newEnd - change.oldEnd;
    const moved = [];
    for (const range of ranges) {
      if (change.oldEnd <= range.start) moved.push({ start: range.start + shift, end: range.end + shift });
      else if (change.start >= range.end) moved.push({ ...range });
      // Any range changed in the middle is dropped rather than guessed.
    }
    return moved.filter((range) => range.end > range.start);
  }

  function mergeRanges(ranges) {
    const sorted = ranges
      .filter((range) => Number.isInteger(range.start) && Number.isInteger(range.end) && range.end > range.start)
      .map((range) => ({ start: range.start, end: range.end }))
      .sort((a, b) => a.start - b.start || a.end - b.end);
    const merged = [];
    for (const range of sorted) {
      const last = merged.at(-1);
      if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
      else merged.push(range);
    }
    return merged;
  }

  function rangesOverlap(a, b) {
    return a.start < b.end && b.start < a.end;
  }

  // Persistent rule: a local suggestion overlapped by any current AI error
  // hunk is superseded and must never re-enter the document while the hunk
  // is open. Learning matches are exempt (separate origin pipeline).
  function withoutSupersededLocals(docSuggestions, aiHunks) {
    if (!aiHunks.length) return docSuggestions;
    return docSuggestions.filter((item) => {
      if (item.source !== "local" || item.origin === "learning") return true;
      return !aiHunks.some((hunk) => rangesOverlap(item, hunk));
    });
  }

  function sentencesTouched(text, change) {
    if (!change || !text) return [];
    const start = change.start;
    const end = change.newEnd;
    const sentences = G.splitSentences(text);
    const touched = sentences.filter((sentence) => end > start
      ? sentence.start < end && start < sentence.end
      : sentence.start <= start && start <= sentence.end);
    return touched.map(({ start: from, end: to }) => ({ start: from, end: to }));
  }

  function complementRanges(text, included) {
    const length = text.length;
    const typed = mergeRanges(included)
      .map(({ start, end }) => ({ start: Math.max(0, Math.min(length, start)), end: Math.max(0, Math.min(length, end)) }))
      .filter((range) => range.end > range.start);
    const excluded = [];
    let cursor = 0;
    for (const range of typed) {
      if (range.start > cursor) excluded.push({ start: cursor, end: range.start });
      cursor = Math.max(cursor, range.end);
    }
    if (cursor < length) excluded.push({ start: cursor, end: length });
    return excluded;
  }

  function rangeFullyIncluded(start, end, ranges) {
    let cursor = start;
    for (const range of mergeRanges(ranges)) {
      if (range.end <= cursor) continue;
      if (range.start > cursor) return false;
      cursor = Math.max(cursor, range.end);
      if (cursor >= end) return true;
    }
    return cursor >= end;
  }

  function hasFullyTypedToken(text, sentence, typedRanges) {
    const slice = text.slice(sentence.start, sentence.end);
    for (const match of slice.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}]+)*/gu)) {
      const start = sentence.start + match.index;
      const end = start + match[0].length;
      if (rangeFullyIncluded(start, end, typedRanges)) return true;
    }
    return false;
  }

  function subtractRanges(ranges, excluded) {
    const blocks = mergeRanges(excluded);
    const result = [];
    for (const range of mergeRanges(ranges)) {
      let cursor = range.start;
      for (const block of blocks) {
        if (block.end <= cursor) continue;
        if (block.start >= range.end) break;
        if (block.start > cursor) result.push({ start: cursor, end: Math.min(block.start, range.end) });
        cursor = Math.max(cursor, block.end);
        if (cursor >= range.end) break;
      }
      if (cursor < range.end) result.push({ start: cursor, end: range.end });
    }
    return mergeRanges(result);
  }

  function unassistedTypedRanges(state) {
    const pending = state.pendingApply?.text === state.text ? state.pendingApply.assisted : [];
    return subtractRanges(state.typedRanges, mergeRanges([...(state.doc?.assisted ?? []), ...pending]));
  }

  function observePendingApply(state, snapshot, trusted = false, inputType = "") {
    const pending = state.pendingApply;
    if (!pending || !snapshot || snapshot.element !== state.element) return;
    if (snapshot.text !== pending.text) {
      const change = diff(pending.text, snapshot.text);
      const touched = sentencesTouched(snapshot.text, change);
      pending.assisted = G.moveAssistedRanges(pending.text, snapshot.text, pending.assisted);
      pending.typedRanges = moveUntouched(pending.typedRanges, change);
      pending.cloudRanges = moveUntouched(pending.cloudRanges, change)
        .filter((range) => !touched.some((part) => rangesOverlap(range, part)));
      pending.text = snapshot.text;
      const isApplyMutation = !pending.mutationObserved && snapshot.text === pending.expectedText;
      if (isApplyMutation) {
        pending.assisted = mergeRanges([...pending.assisted, pending.expectedRange]);
        pending.mutationObserved = true;
      } else if (trusted && inputTypeAllowed(inputType) && change?.newEnd > change.start) {
        pending.typedRanges = mergeRanges([...pending.typedRanges, { start: change.start, end: change.newEnd }]);
        pending.cloudRanges = mergeRanges([...pending.cloudRanges, ...touched]);
      } else if (trusted && inputTypeAllowed(inputType) && change) {
        pending.cloudRanges = mergeRanges([...pending.cloudRanges, ...touched]);
      }
    }
    if (pending.mutationObserved && snapshot.text === pending.originalText) {
      pending.assisted = mergeRanges([...pending.assisted, pending.originalRange]);
    }
  }

  // Short fields (single-line inputs) are never checked: no underlines,
  // no badge, no model calls for them.
  function fieldTallEnough(element) {
    try {
      const height = element?.getBoundingClientRect?.().height;
      // Browser zoom can turn the minimum 38px field into a fractional box just below the threshold.
      return typeof height === "number" && Math.round(height) >= MIN_FIELD_HEIGHT;
    } catch {
      return false;
    }
  }

  function fieldStillValid(state) {
    if (!enabled || document.hidden || !state || state.removed || state.fieldId === null || !state.element?.isConnected) return false;
    try {
      if (state.element.closest?.("[hidden], [aria-hidden='true']")) return false;
      for (let element = state.element; element; element = element.parentElement) {
        const style = getComputedStyle(element);
        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
      }
      return F.resolve(state.element) === state.field && fieldTallEnough(state.element);
    } catch {
      return false;
    }
  }

  function readCurrent(state) {
    if (!fieldStillValid(state)) {
      if (state && !state.removed) untrack(state);
      return null;
    }
    try {
      const snapshot = F.snapshot(state.field);
      if (snapshot?.element === state.element && typeof snapshot.text === "string") return snapshot;
    } catch {
      // A page-owned editor may have changed shape while the request was pending.
    }
    untrack(state);
    return null;
  }

  function stateFor(target) {
    if (!(target instanceof Element) || panel.isOwnNode(target) || ui.isOwnNode(target)) return null;
    let field;
    try { field = F.resolve(target); } catch { field = null; }
    if (!field) return null;
    if (!fieldTallEnough(field.element)) return null;
    const existing = fields.get(field.element);
    if (existing) return fieldStillValid(existing) ? existing : null;
    const snapshot = F.snapshot(field);
    if (!snapshot) return null;
    if (fields.size >= 24) untrack(fields.values().next().value);
    const state = {
      element: field.element,
      field,
      fieldId: uniqueId("field", ++fieldSerial),
      documentId: uniqueId("document", ++documentSerial),
      text: snapshot.text,
      snapshot,
      doc: G.createDoc(snapshot.text),
      typedRanges: [],
      cloudRanges: [],
      suggestionsContext: new Map(),
      dismissedSuggestions: new Map(),
      showDismissed: false,
      analysisStatus: new Map(),
      analysisErrors: new Map(),
      providerPause: null,
      aiSetupFailure: null,
      aiSetupProvider: null,
      problemDot: false,
      analysisQueueGeneration: 0,
      analysisQueueRunning: false,
      analysisQueueRequested: false,
      learningTried: new Set(),
      learningQuotaDay: null,
      remoteLearningCount: 0,
      learningGeneration: 0,
      evidenceTried: new Set(),
      ownUseReported: new Set(),
      ownUseDetected: new Set(),
      ownUseMarks: new Map(),
      ownUseMarkTimers: new Map(),
      dailyReminderPending: false,
      expressions: [],
      personalKey: identityKey(identity),
      personalStatus: identity ? "ready" : "unknown",
      localStatus: "idle",
      learningStatus: "idle",
      detector: null,
      localTimer: 0,
      settledTimers: new Set(),
      composing: null,
      pendingInput: null,
      pendingApply: null,
      applying: false,
      fixingAll: false,
      fixAllUndo: null,
      dismissUndo: null,
      marks: [],
      activeTab: "checks",
      removed: false,
    };
    replaceDetector(state);
    fields.set(field.element, state);
    resizeObserver?.observe(field.element);
    return state;
  }

  function stopDetector(state) {
    try { state.detector?.stop(); } catch { /* A disabled field must still be cleared. */ }
  }

  function replaceDetector(state) {
    try { state.detectorUnsubscribe?.(); } catch { /* Nothing to detach. */ }
    stopDetector(state);
    state.detector = new G.SentenceDetector({
      pauseMs: DETECT_PAUSE_MS,
      detect: async (sentences) => detectSentences(state, sentences),
    });
    state.detectorUnsubscribe = state.detector.subscribe(() => {
      requestRender();
      if (state.activeTab === "ai") requestAnalysisQueue(state);
      else maybePrefetch(state);
    });
  }

  function untrack(state) {
    if (!state || state.removed) return;
    state.removed = true;
    invalidatePanelWork(state);
    clearManagedTimeout(state.localTimer);
    for (const timer of [...state.settledTimers]) clearManagedTimeout(timer);
    stopDetector(state);
    try { state.detectorUnsubscribe?.(); } catch { /* Nothing to detach. */ }
    state.detector = null;
    state.detectorUnsubscribe = null;
    resizeObserver?.unobserve(state.element);
    ui.setLines(state, []);
    ui.setOwnUseMarks?.(state, []);
    if (applyCard?.state === state) closeCard();
    clearFixAllUndo(state);
    clearDismissUndo(state);
    for (const timer of state.ownUseMarkTimers.values()) clearManagedTimeout(timer);
    state.ownUseMarkTimers.clear();
    state.ownUseMarks.clear();
    fields.delete(state.element);
    if (active === state) {
      active = null;
      panel.setField(null);
    }
    state.fieldId = null;
    state.text = "";
    state.typedRanges = [];
    state.cloudRanges = [];
    state.suggestionsContext.clear();
    state.dismissedSuggestions.clear();
    state.showDismissed = false;
    state.analysisStatus.clear();
    state.analysisErrors.clear();
    state.providerPause = null;
    state.aiSetupFailure = null;
    state.learningTried.clear();
    state.remoteLearningCount = 0;
    state.evidenceTried.clear();
    state.evidenceIds = [];
    state.expressions = [];
    state.doc = G.createDoc("");
    state.snapshot = null;
    state.composing = null;
    state.pendingInput = null;
    state.pendingApply = null;
    state.element = null;
    state.field = null;
  }

  function eligibleSentences(state) {
    if (!state.text || !state.cloudRanges.length) return [];
    return G.detectableSentences(state.text).filter((sentence) => sentence.text.length <= MAX_SENTENCE_LENGTH
      && state.cloudRanges.some((range) => rangesOverlap(range, sentence)));
  }

  function heldSentences(state) {
    return G.splitSentences(state.text)
      .filter((sentence) => !state.cloudRanges.some((range) => rangesOverlap(range, sentence)))
      .map(({ start, end }) => ({ start, end }));
  }

  async function detectSentences(state, sentences) {
        const expected = identity ? { learnerId: identity.learnerId, origin: identity.origin } : null;
        const expectedKey = identityKey(expected);
        const expectedGeneration = identityGeneration;
        if (!expected || !stateStillBound(state, expectedKey)) return { ok: false, reason: "cancelled" };
        const snapshot = readCurrent(state);
        if (!snapshot || snapshot.text !== state.text) return { ok: false, reason: "cancelled" };
        const eligible = eligibleSentences(state);
        const selected = sentences.filter((item) => eligible.some((sentence) => sentence.text === item.text));
        if (!selected.length) return { ok: false, reason: "cancelled" };
        let answer;
        try {
          answer = await sender({ type: "detect", fieldId: state.fieldId, sentences: selected, expectedIdentity: expected });
        } catch {
          answer = EMPTY();
        }
        if (!stateStillBound(state, expectedKey) || identityGeneration !== expectedGeneration) {
          return { ok: false, reason: "cancelled" };
        }
        if (!answer?.ok) {
          state.aiSetupFailure = setupFailureMessage(answer?.error) ? answer.error : null;
          state.aiSetupProvider = typeof answer?.provider === "string" ? answer.provider : null;
          state.providerPause = providerPauseFromAnswer(answer);
          return { ok: false, reason: reasonOf(answer?.error) };
        }
        state.aiSetupFailure = null;
        state.providerPause = null;
        if (!responseIdentityMatches(answer, expected)) return { ok: false, reason: "cancelled" };
        const results = Array.isArray(answer.sentences) ? answer.sentences : answer.results;
        return {
          ok: true,
          results: (Array.isArray(results) ? results : []).map((item) => ({
            hash: item.hash,
            scores: {
              correction: item.needs_correction ?? item.scores?.correction ?? 0,
              clarity: item.needs_clarity ?? item.scores?.clarity ?? 0,
              word_choice: item.needs_word_choice ?? item.scores?.word_choice ?? 0,
            },
          })),
        };
  }

  function reasonOf(error) {
    if (error === "quota") return "quota";
    if (error === "unavailable" || error === "paused") return "unavailable";
    if (error === "busy" || error === "rate_limited") return "busy";
    if (error === "stale" || error === "signed_out" || error === "settings" || error === "identity") return "cancelled";
    return "failed";
  }

  // The dot on the toolbar icon follows the problem: told to the background
  // page only when it changes.
  let reportedDot = false;
  function reportProblemDot(on) {
    if (on === reportedDot) return;
    reportedDot = on;
    try { Promise.resolve(sender({ type: "problem-dot", on })).catch(() => undefined); } catch { /* the page is going away */ }
  }

  function setupFailureMessage(error) {
    return SETUP_ERROR_MESSAGES[error] ?? null;
  }

  function providerPauseFromAnswer(answer) {
    return answer?.error === "rate_limited" && answer.task === "writing"
      && Number.isSafeInteger(answer.retryAt) && answer.retryAt > Date.now()
      && typeof answer.fallbackConfigured === "boolean"
      ? { retryAt: answer.retryAt, task: answer.task, fallbackConfigured: answer.fallbackConfigured }
      : null;
  }

  function responseIdentityMatches(answer, expected) {
    if (!expected) return false;
    const returned = answer?.identity;
    return Boolean(returned && typeof returned === "object"
      && returned.learnerId === expected.learnerId && returned.origin === expected.origin);
  }

  function todayFor(expected) {
    return expected && todayWordsKey === identityKey(expected) ? todayWords : null;
  }

  function ownUseMatches(state) {
    const current = todayFor(identity);
    if (!current || !state.text || !state.doc) return [];
    const typed = unassistedTypedRanges(state);
    return G.unassistedMatches(state.text, current.ownWords, state.doc.assisted ?? [])
      .filter((match) => rangeFullyIncluded(match.start, match.end, typed));
  }

  function registerOwnUseMarks(state, matches) {
    const now = Date.now();
    for (const match of matches) {
      const id = match.expression.id;
      if (!id || state.ownUseDetected.has(id)) continue;
      state.ownUseDetected.add(id);
      const until = now + 2000;
      state.ownUseMarks.set(id, { until });
      const timer = scheduleManaged(() => {
        state.ownUseMarkTimers.delete(id);
        if (state.ownUseMarks.get(id)?.until === until) state.ownUseMarks.delete(id);
        requestRender();
      }, 2000);
      state.ownUseMarkTimers.set(id, timer);
    }
  }

  async function reportOwnUse(state, matches) {
    if (!matches.length || !identity || !fieldStillValid(state)) return;
    const ids = [...new Set(matches.map((match) => match.expression.id))]
      .filter((id) => id && !state.ownUseReported.has(id));
    if (!ids.length) return;
    const expected = { learnerId: identity.learnerId, origin: identity.origin };
    const expectedKey = identityKey(expected);
    const identityEpoch = identityGeneration;
    for (let start = 0; start < ids.length; start += OWN_USE_BATCH_SIZE) {
      const batch = ids.slice(start, start + OWN_USE_BATCH_SIZE);
      for (const id of batch) state.ownUseReported.add(id);
      let answer;
      try {
        answer = await sender({
          type: "own-use", fieldId: state.fieldId, documentId: state.documentId,
          wordIds: batch, expectedIdentity: expected,
        });
      } catch {
        answer = EMPTY();
      }
      if (!fieldStillValid(state) || identityGeneration !== identityEpoch || identityKey(identity) !== expectedKey
        || !responseIdentityMatches(answer, expected)) {
        for (const id of batch) state.ownUseReported.delete(id);
        return;
      }
      if (answer?.ok && Array.isArray(answer.words)) {
        const current = todayFor(expected);
        if (current) todayWords = { ...current, day: answer.day, words: answer.words };
        requestRender();
      } else {
        for (const id of batch) state.ownUseReported.delete(id);
        return;
      }
    }
  }

  function storageLocal() {
    return globalThis.GlossExtensionApi?.api?.storage?.local ?? null;
  }

  function maybeShowDailyReminder(state) {
    if (!identityFresh || !identity) return;
    const current = todayFor(identity);
    const expected = { learnerId: identity.learnerId, origin: identity.origin };
    const expectedIdentityGeneration = identityGeneration;
    const largeWritingField = state.field?.kind === "textarea" || state.field?.kind === "editable";
    if (!largeWritingField || !state.dailyReminderPending || !current?.words.length
      || !fieldStillValid(state) || active !== state || panel.isOpen()) return;
    const anchor = panel.widgetElement?.();
    if (!anchor?.isConnected || anchor.hidden) return;
    const marker = `${expected.learnerId}:${current.day}`;
    if (reminderPending.has(marker)) return;
    state.dailyReminderPending = false;
    reminderPending.add(marker);
    reminderClaim = reminderClaim.then(async () => {
      let seen = false;
      let shown = false;
      try {
        const storage = storageLocal();
        const key = `wordsOfDayReminder:${expected.learnerId}`;
        try {
          const saved = await storage?.get?.(key);
          seen = saved?.[key] === current.day;
        } catch {
          seen = false;
        }
        // Storage can resolve after a tab pause or account change; check freshness again before rendering personal words.
        if (!seen && identityFresh && identityGeneration === expectedIdentityGeneration
          && identityKey(identity) === identityKey(expected) && fieldStillValid(state)
          && active === state && todayFor(expected)?.day === current.day
          && ui.showTodayReminder?.(anchor, current.words)) {
          shown = true;
          try { await storage?.set?.({ [key]: current.day }); } catch { /* In-page suppression still prevents another reminder this visit. */ }
        }
      } finally {
        reminderPending.delete(marker);
        // Preserve the reminder for this learner when freshness or field checks cancel this attempt.
        if (!seen && !shown && identityGeneration === expectedIdentityGeneration
          && identityKey(identity) === identityKey(expected)) state.dailyReminderPending = true;
      }
    });
  }

  async function refreshTodayWords(state, expected) {
    const expectedKey = identityKey(expected);
    if (!stateStillBound(state, expectedKey)) return;
    const requestedGeneration = identityGeneration;
    let answer;
    try {
      answer = await sender({ type: "today-words", fieldId: state.fieldId, expectedIdentity: expected });
    } catch {
      answer = EMPTY();
    }
    if (!stateStillBound(state, expectedKey) || identityGeneration !== requestedGeneration
      || !answer?.ok || !responseIdentityMatches(answer, expected)
      || typeof answer.day !== "string" || !Array.isArray(answer.words) || !Array.isArray(answer.ownWords)) return;
    todayWords = { day: answer.day, words: answer.words, ownWords: answer.ownWords };
    todayWordsKey = expectedKey;
    for (const field of fields.values()) {
      if (!fieldStillValid(field)) continue;
      const matches = ownUseMatches(field);
      registerOwnUseMarks(field, matches);
      void reportOwnUse(field, matches);
      maybeShowDailyReminder(field);
    }
    requestRender();
  }

  function measureOwnUseMarks(state) {
    if (!identityFresh) return [];
    const current = todayFor(identity);
    if (!current) return [];
    const matches = ownUseMatches(state);
    registerOwnUseMarks(state, matches);
    const byId = new Map(matches.map((match) => [match.expression.id, match]));
    const marks = [];
    for (const [id, activeMark] of state.ownUseMarks) {
      if (activeMark.until <= Date.now()) continue;
      const match = byId.get(id);
      if (!match) continue;
      const rects = Geometry.measure(state.field, state.snapshot, { start: match.start, end: match.end });
      const followingOffset = state.text.slice(match.end).search(/\S/u);
      const nextRect = followingOffset < 0 ? null : Geometry.measure(state.field, state.snapshot, {
        start: match.end + followingOffset,
        end: match.end + followingOffset + 1,
      })[0] ?? null;
      for (const rect of rects) marks.push({ rect, nextRect, today: current.words.some((word) => word.id === id) });
    }
    return marks;
  }

  function stateStillBound(state, key) {
    return fieldStillValid(state) && identityKey(identity) === key && state.personalKey === key;
  }

  function rememberEdit(state, snapshot, trusted) {
    const before = state.text;
    const after = snapshot.text;
    if (before === after) {
      state.snapshot = snapshot;
      return false;
    }
    const change = diff(before, after);
    const touched = sentencesTouched(after, change);
    state.typedRanges = moveUntouched(state.typedRanges, change);
    state.cloudRanges = moveUntouched(state.cloudRanges, change);

    // A supplied replacement invalidates the changed sentence's eligibility,
    // even when another edit in that sentence was typed earlier this session.
    state.cloudRanges = state.cloudRanges.filter((range) => !touched.some((part) => rangesOverlap(range, part)));
    if (trusted) {
      if (change.newEnd > change.start) {
        state.typedRanges = mergeRanges([...state.typedRanges, { start: change.start, end: change.newEnd }]);
      }
      state.cloudRanges = mergeRanges([...state.cloudRanges, ...touched]);
    }
    if (!after) {
      replaceDetector(state);
      state.typedRanges = [];
      state.cloudRanges = [];
      state.suggestionsContext.clear();
      state.dismissedSuggestions.clear();
      state.showDismissed = false;
      state.analysisStatus.clear();
      state.analysisErrors.clear();
      state.providerPause = null;
      state.aiSetupFailure = null;
      state.analysisQueueGeneration += 1;
      state.learningTried.clear();
      state.remoteLearningCount = 0;
      state.evidenceTried.clear();
      state.ownUseReported.clear();
      state.ownUseDetected.clear();
      for (const timer of state.ownUseMarkTimers.values()) clearManagedTimeout(timer);
      state.ownUseMarkTimers.clear();
      state.ownUseMarks.clear();
      state.dailyReminderPending = false;
      state.documentId = uniqueId("document", ++documentSerial);
      state.doc = G.createDoc("");
    } else {
      state.doc = G.editorReducer(state.doc, { type: "edit", text: after });
    }
    state.text = after;
    state.snapshot = snapshot;
    state.pendingInput = null;
    refreshLearningMatches(state);
    const typedInsertion = trusted && change.newEnd > change.start;
    const largeWritingField = state.field?.kind === "textarea" || state.field?.kind === "editable";
    if (typedInsertion && largeWritingField) state.dailyReminderPending = true;
    const ownMatches = ownUseMatches(state);
    registerOwnUseMarks(state, ownMatches);
    void reportOwnUse(state, ownMatches);
    maybeShowDailyReminder(state);
    if (state.cloudRanges.length) scheduleDetect(state);
    else stopDetector(state);
    requestRender();
    scheduleLocal(state);
    if (state.activeTab === "learning") void loadLearning(state);
    return true;
  }

  function inputTypeAllowed(type) {
    if (["insertText", "insertCompositionText", "insertFromComposition", "insertLineBreak", "insertParagraph"].includes(type)) return true;
    return typeof type === "string" && type.startsWith("delete")
      && !["deleteByCut", "deleteByDrag"].includes(type);
  }

  function scheduleLocal(state) {
    clearManagedTimeout(state.localTimer);
    state.localTimer = scheduleManaged(() => {
      state.localTimer = 0;
      void runLocal(state);
    }, LOCAL_PAUSE_MS);
  }

  function refreshLocalChecks() {
    if (!enabled) return;
    for (const state of fields.values()) {
      if (fieldStillValid(state)) scheduleLocal(state);
    }
  }

  function localSlice(state, snapshot) {
    const text = snapshot.text;
    if (text.length <= MAX_LOCAL_LENGTH) return { start: 0, text };
    const caret = F.selectionOffset(state.field, snapshot);
    if (!Number.isInteger(caret)) return null;
    const start = Math.max(0, Math.min(text.length - MAX_LOCAL_LENGTH, caret - Math.floor(MAX_LOCAL_LENGTH / 2)));
    return { start, text: text.slice(start, start + MAX_LOCAL_LENGTH) };
  }

  // Common suffix forms are not safe to assume they are present-tense verbs.
  const UNSAFE_THIRD_PERSON_FORMS = new Set([
    "afterwards", "always", "backwards", "besides", "forwards", "hers", "indoors", "inwards",
    "its", "nowadays", "ours", "outdoors", "outwards", "perhaps", "series", "sideways",
    "sometimes", "theirs", "this", "thus", "towards", "unless", "upwards", "was", "yours", "yes",
  ]);

  function thirdPersonBaseForm(word) {
    const lower = word.toLocaleLowerCase("en");
    if (UNSAFE_THIRD_PERSON_FORMS.has(lower)) return null;
    const irregular = { dies: "die", has: "have", is: "be", lies: "lie", ties: "tie" };
    if (irregular[lower]) return irregular[lower];
    if (/[^aeiou]ies$/u.test(lower)) return `${lower.slice(0, -3)}y`;
    if (/(?:ches|shes|sses|xes|zes|oes)$/u.test(lower)) return lower.slice(0, -2);
    if (/^[a-z]{2,}s$/u.test(lower) && !/(?:ss|us|is)$/u.test(lower)) return lower.slice(0, -1);
    return null;
  }

  // Harper flags "don't" here but does not also inflect the verb after it.
  // Extend that local finding only when the third-person subject and a regular
  // present-tense verb form make the complete correction unambiguous.
  function completeThirdPersonNegativePair(text, suggestion) {
    if (!/^(?:don't|do not)$/iu.test(suggestion.original)
      || !/^(?:doesn't|does not)$/iu.test(suggestion.replacement.trim())
      || text.slice(suggestion.start, suggestion.end) !== suggestion.original
      || !/(?:^|[^A-Za-z])(?:he|she|it)\s+$/iu.test(text.slice(0, suggestion.start))) return suggestion;
    const following = /^\s+([A-Za-z]+)\b/u.exec(text.slice(suggestion.end));
    if (!following) return suggestion;
    const base = thirdPersonBaseForm(following[1]);
    if (!base) return suggestion;
    const wordStart = suggestion.end + following[0].length - following[1].length;
    const wordEnd = wordStart + following[1].length;
    const preservedBase = following[1] === following[1].toLocaleUpperCase("en")
      ? base.toLocaleUpperCase("en")
      : /^\p{Lu}/u.test(following[1])
        ? `${base[0].toLocaleUpperCase("en")}${base.slice(1)}`
        : base;
    const spacing = text.slice(suggestion.end, wordStart);
    const paired = {
      ...suggestion,
      end: wordEnd,
      original: text.slice(suggestion.start, wordEnd),
      replacement: `${suggestion.replacement}${spacing}${preservedBase}`,
      reason: `Use ${suggestion.replacement} with the base form of the verb.`,
      meaningChange: false,
    };
    delete paired.candidates;
    return paired;
  }

  async function runLocal(state) {
    if (!fieldStillValid(state)) return;
    const snapshot = readCurrent(state);
    if (!snapshot) return;
    const slice = localSlice(state, snapshot);
    if (!slice || !slice.text.trim()) {
      state.localStatus = "idle";
      requestRender();
      return;
    }
    const fieldId = state.fieldId;
    const capturedText = state.text;
    const capturedGeneration = generation;
    state.localStatus = "pending";
    requestRender();
    let answer;
    try {
      answer = await sender({ type: "local-check", fieldId, text: G.normalizeText(slice.text) });
    } catch {
      answer = EMPTY();
    }
    if (capturedGeneration !== generation || !fieldStillValid(state) || state.fieldId !== fieldId) return;
    const current = readCurrent(state);
    if (!current) return;
    state.localStatus = answer?.ok ? "ready" : answer?.error === "busy" ? "idle" : "unavailable";
    if (answer?.ok && answer.fieldId === fieldId && answer.text === G.normalizeText(slice.text)
      && Array.isArray(answer.suggestions)) {
      const suggestions = answer.suggestions
        .filter((suggestion) => Number.isInteger(suggestion.start) && Number.isInteger(suggestion.end)
          && suggestion.start >= 0 && suggestion.end >= suggestion.start && suggestion.end <= slice.text.length)
        .map((suggestion) => {
          const completed = completeThirdPersonNegativePair(slice.text, suggestion);
          return {
            ...completed,
            source: "local",
            start: completed.start + slice.start,
            end: completed.end + slice.start,
          };
        });
      const aiHunks = state.doc.suggestions.filter((item) => item.source === "ai"
        && typeof item.replacement === "string");
      const kept = withoutSupersededLocals(suggestions, aiHunks);
      state.doc = G.editorReducer(state.doc, {
        type: "receive", source: "local", forText: capturedText, suggestions: kept,
      });
      refreshLearningMatches(state);
    }
    requestRender();
  }

  function scheduleDetect(state) {
    if (!identityFresh || !identity || state.personalKey !== identityKey(identity) || !eligibleSentences(state).length) return;
    const read = () => {
      if (!fieldStillValid(state)) return { text: "", localRanges: [], holdRanges: [] };
      const current = readCurrent(state);
      if (!current || current.text !== state.text) return { text: "", localRanges: [], holdRanges: [] };
      return {
        text: state.text,
        localRanges: state.doc.suggestions.filter((item) => item.source === "local" && item.origin !== "learning")
          .map(({ start, end }) => ({ start, end })),
        holdRanges: heldSentences(state),
      };
    };
    state.detector.schedule(read);
    requestRender();
  }

  function flagsFor(state) {
    if (!identityFresh) return [];
    try { return state.detector.flagsFor(state.text, heldSentences(state)); } catch { return []; }
  }

  function learningSuggestions(state) {
    if (!state.expressions.length || !state.text) return [];
    const typed = unassistedTypedRanges(state);
    const matches = G.unassistedMatches(state.text, state.expressions, complementRanges(state.text, typed));
    return matches
      .filter((match) => rangeFullyIncluded(match.start, match.end, typed))
      .map(({ expression, start, end }) => ({
        id: `learning-local-${expression.id}-${start}-${end}`,
        source: "local",
        origin: "learning",
        category: "expression",
        start,
        end,
        original: state.text.slice(start, end),
        replacement: expression.text,
        reason: "You used a phrase from My words.",
        meaningChange: false,
        meaning: expression.meaning ?? "",
        ipa: expression.ipa ?? null,
      }));
  }

  function updateLearningSuggestions(state, remoteSuggestions) {
    if (!state.doc) return;
    state.doc = G.editorReducer(state.doc, {
      type: "receiveLearning",
      forText: state.doc.text,
      suggestions: [...remoteSuggestions, ...learningSuggestions(state)].slice(0, MAX_LEARNING_SUGGESTIONS),
    });
  }

  function refreshLearningMatches(state) {
    if (!state.doc) return;
    const remote = state.doc.suggestions.filter((suggestion) => suggestion.origin === "learning" && suggestion.source === "ai");
    updateLearningSuggestions(state, remote);
  }

  function normalizedExpressions(answer) {
    const list = Array.isArray(answer?.expressions) ? answer.expressions : Array.isArray(answer?.words) ? answer.words : [];
    const result = [];
    for (const entry of list) {
      const expression = entry?.expression && typeof entry.expression === "object" ? entry.expression : entry;
      if (typeof expression?.text !== "string" || !expression.text.trim()) continue;
      result.push({
        id: typeof expression.id === "string" && expression.id ? expression.id : `word-${expression.text}`,
        text: expression.text,
        meaning: typeof expression.meaning === "string" ? expression.meaning : "",
        ipa: typeof expression.ipa === "string" ? expression.ipa : null,
        familiarity: expression.familiarity ?? "new",
      });
    }
    return result;
  }

  function clearPersonalState(nextIdentity) {
    identityGeneration += 1;
    identity = nextIdentity;
    identityFresh = false;
    todayWords = null;
    todayWordsKey = null;
    ui.hideDailyTip?.();
    ui.hideTodayReminder?.();
    closeCard();
    const key = identityKey(nextIdentity);
    for (const state of fields.values()) {
      state.marks = [];
      ui.setLines(state, []);
      ui.setOwnUseMarks?.(state, []);
      const locals = state.doc.suggestions.filter((item) => item.source === "local" && item.origin !== "learning");
      replaceDetector(state);
      state.cloudRanges = [];
      state.typedRanges = [];
      state.suggestionsContext.clear();
      state.dismissedSuggestions.clear();
      state.showDismissed = false;
      state.analysisStatus.clear();
      state.analysisErrors.clear();
      state.providerPause = null;
      state.aiSetupFailure = null;
      state.analysisQueueGeneration += 1;
      state.learningTried.clear();
      state.remoteLearningCount = 0;
      state.evidenceTried.clear();
      state.ownUseReported.clear();
      state.ownUseDetected.clear();
      for (const timer of state.ownUseMarkTimers.values()) clearManagedTimeout(timer);
      state.ownUseMarkTimers.clear();
      state.ownUseMarks.clear();
      ui.setOwnUseMarks?.(state, []);
      state.dailyReminderPending = false;
      state.expressions = [];
      state.personalKey = key;
      state.personalStatus = nextIdentity ? "ready" : "signed_out";
      state.learningStatus = "idle";
      state.learningQuotaDay = null;
      state.doc = G.createDoc(state.text, locals);
    }
    requestRender();
  }

  function identityFrom(answer) {
    const returned = answer?.identity && typeof answer.identity === "object" ? answer.identity : answer;
    if (!answer?.ok || typeof returned?.learnerId !== "string" || !returned.learnerId.trim()
      || typeof returned?.origin !== "string" || !returned.origin.trim()) return null;
    return { learnerId: returned.learnerId, origin: returned.origin };
  }

  async function refreshIdentity(state) {
    if (!fieldStillValid(state)) return null;
    const request = ++statusRequest;
    const enabledGeneration = generation;
    let answer;
    try { answer = await sender({ type: "status" }); } catch { answer = EMPTY(); }
    if (request !== statusRequest || enabledGeneration !== generation || !fieldStillValid(state)) return null;
    const observed = identityFrom(answer);
    if (observed) {
      if (!sameIdentity(identity, observed)) clearPersonalState(observed);
      identityFresh = true;
      state.personalStatus = "ready";
      state.personalKey = identityKey(observed);
    } else {
      // Without a fresh identity, private caches are hidden until they can be
      // confirmed again. Device-local checks do not depend on this request.
      if (identity || fields.size) clearPersonalState(null);
      identityFresh = answer?.error === "signed_out";
      state.personalStatus = answer?.error === "signed_out" ? "signed_out" : "unavailable";
      requestRender();
      return null;
    }
    const expected = { learnerId: observed.learnerId, origin: observed.origin };
    const expectedKey = identityKey(expected);
    const expectedGeneration = identityGeneration;
    void refreshTodayWords(state, expected);
    try {
      const words = await sender({ type: "words", force: true, expectedIdentity: expected });
      if (request !== statusRequest || enabledGeneration !== generation || expectedGeneration !== identityGeneration
        || !fieldStillValid(state) || !sameIdentity(identity, expected)) return null;
      if (words?.ok && responseIdentityMatches(words, expected)) {
        state.expressions = normalizedExpressions(words);
        state.personalStatus = "ready";
        state.personalKey = expectedKey;
        refreshLearningMatches(state);
      } else if (words?.error === "signed_out" || words?.error === "identity") {
        clearPersonalState(null);
        state.personalStatus = "signed_out";
      } else {
        state.expressions = [];
        refreshLearningMatches(state);
        state.personalStatus = "unavailable";
      }
    } catch {
      if (request === statusRequest && expectedGeneration === identityGeneration) {
        state.expressions = [];
        refreshLearningMatches(state);
        state.personalStatus = "unavailable";
      }
    }
    if (sameIdentity(identity, expected) && state.cloudRanges.length) scheduleDetect(state);
    requestRender();
    return sameIdentity(identity, expected) ? expected : null;
  }

  function analysisKey(flag) {
    return `${identityKey(identity)}\u0000${flag.id}`;
  }

  function queueAnalyze(state) {
    if (!identityFresh || !isAIViewActive(state) || state.analysisQueueRunning || !identity) return;
    const queueGeneration = ++state.analysisQueueGeneration;
    state.analysisQueueRunning = true;
    void (async () => {
      try {
        while (isAIViewActive(state) && state.analysisQueueGeneration === queueGeneration
          && identity && fieldStillValid(state)) {
          const next = flagsFor(state).find((flag) => !["pending", "ready", "failed"].includes(state.analysisStatus.get(analysisKey(flag))));
          if (!next) return;
          await analyze(state, next, { queueGeneration });
        }
      } finally {
        state.analysisQueueRunning = false;
        requestRender();
        const restart = state.analysisQueueRequested || state.analysisQueueGeneration !== queueGeneration;
        state.analysisQueueRequested = false;
        if (restart && isAIViewActive(state)) queueAnalyze(state);
      }
    })();
  }

  function requestAnalysisQueue(state) {
    if (!isAIViewActive(state)) return;
    if (state.analysisQueueRunning) {
      state.analysisQueueRequested = true;
      return;
    }
    queueAnalyze(state);
  }

  // The next flagged sentence worth a proofread on its own: a likely
  // correction that no analysis has looked at yet. Runs with the panel
  // closed, so typing alone reaches the sentence check and the badge.
  function prefetchCandidate(state) {
    if (!identityFresh || !identity || !fieldStillValid(state)) return null;
    try {
      return flagsFor(state).find((flag) => flag.scores.correction >= PREFETCH_MIN_CORRECTION
        && !["pending", "ready", "failed"].includes(state.analysisStatus.get(analysisKey(flag)))) ?? null;
    } catch {
      return null;
    }
  }

  function maybePrefetch(state) {
    if (!identityFresh || state.prefetchRunning || !identity || !fieldStillValid(state)) return;
    const next = prefetchCandidate(state);
    if (!next) return;
    state.prefetchRunning = true;
    void analyze(state, next, { prefetch: true }).finally(() => {
      state.prefetchRunning = false;
      if (prefetchCandidate(state)) maybePrefetch(state);
    });
  }

  // A flagged range is only proofread while it is still a complete current
  // sentence: the same start, end and text. A bare slice match also passes
  // when typing extends the old sentence (the old text is a prefix of the new
  // one), and the stale reply then duplicates the ending.
  function flagSentenceIntact(text, flag) {
    if (typeof text !== "string" || !flag || !Number.isInteger(flag.start) || !Number.isInteger(flag.end)) return false;
    if (text.slice(flag.start, flag.end) !== flag.text) return false;
    try {
      return G.splitSentences(text).some((sentence) => sentence.start === flag.start
        && sentence.end === flag.end && sentence.text === flag.text);
    } catch {
      return false;
    }
  }

  async function analyze(state, flag, options = {}) {
    const prefetch = options.prefetch === true;
    if (!identityFresh || (!prefetch && !isAIViewActive(state)) || !identity || !flag
      || !eligibleSentences(state).some((sentence) => sentence.text === flag.text)) return;
    const expected = { learnerId: identity.learnerId, origin: identity.origin };
    const expectedKey = identityKey(expected);
    const expectedGeneration = identityGeneration;
    // A reply that arrives after the page was hidden or disabled belongs to the
    // paused visit and must not re-enter the resumed state.
    const pageGeneration = generation;
    const snapshot = readCurrent(state);
    if (!snapshot || !flagSentenceIntact(snapshot.text, flag)) return;
    const key = analysisKey(flag);
    const previous = state.analysisStatus.get(key);
    if (previous === "pending" || previous === "ready" || (previous === "failed" && options.retry !== true)) return;
    if (options.queueGeneration !== undefined
      && (state.activeTab !== "ai" || state.analysisQueueGeneration !== options.queueGeneration)) return;
    state.analysisStatus.set(key, "pending");
    state.learningStatus = "idle";
    requestRender();
    let answer;
    try {
      answer = await sender({ type: "analyze", fieldId: state.fieldId, text: flag.text, expectedIdentity: expected });
    } catch {
      answer = EMPTY();
    }
    if (!fieldStillValid(state) || !sameIdentity(identity, expected) || expectedGeneration !== identityGeneration
      || pageGeneration !== generation) return;
    const current = readCurrent(state);
    if (!current || !flagSentenceIntact(current.text, flag) || !answer?.ok
      || !responseIdentityMatches(answer, expected) || typeof answer.contextToken !== "string"
      || !answer.contextToken || typeof answer.textHash !== "string" || !Array.isArray(answer.suggestions)) {
      state.analysisStatus.set(key, "failed");
      state.analysisErrors.set(key, setupFailureMessage(answer?.error) ? answer.error : null);
      if (typeof answer?.provider === "string") state.aiSetupProvider = answer.provider;
      state.providerPause = providerPauseFromAnswer(answer);
      requestRender();
      return false;
    }
    const suggestions = answer.suggestions.map((suggestion) => ({
      ...suggestion,
      source: "ai",
      start: suggestion.start + flag.start,
      end: suggestion.end + flag.start,
    }));
    // Instant local guesses are superseded by the model's answer: drop local
    // findings that overlap any new AI error hunk before merging, so an
    // identical local fix cannot win the merge dedupe and a wrong local guess
    // (e.g. go->goes) does not survive next to the sentence fix.
    const aiHunks = suggestions.filter((suggestion) => typeof suggestion.replacement === "string");
    let base = state.doc;
    if (aiHunks.length) {
      const kept = withoutSupersededLocals(base.suggestions, aiHunks);
      if (kept.length !== base.suggestions.length) {
        base = { ...base, suggestions: kept };
      }
    }
    state.doc = G.editorReducer(base, {
      type: "receiveSentence", sentenceText: flag.text, start: flag.start, end: flag.end, suggestions,
    });
    for (const suggestion of suggestions) {
      state.suggestionsContext.set(suggestion.id, {
        fieldId: state.fieldId,
        textHash: answer.textHash,
        contextToken: answer.contextToken,
        identityKey: expectedKey,
      });
    }
    state.analysisStatus.set(key, "ready");
    state.analysisErrors.delete(key);
    state.providerPause = null;
    try { state.detector.markHandled(flag.id); } catch { /* The suggestion still appears in the AI tab. */ }
    requestRender();
    return true;
  }

  function eligibleEvidenceSentences(state) {
    const eligible = eligibleSentences(state);
    return eligible.slice(0, MAX_REMOTE_SENTENCES);
  }

  async function sendEvidence(state, expected, viewGeneration) {
    if (!state.typedRanges.length || !sameIdentity(identity, expected)
      || !learningViewStillActive(state, viewGeneration)) return;
    const expectedKey = identityKey(expected);
    const identityEpochAtStart = identityGeneration;
    const snapshot = readCurrent(state);
    if (!snapshot || snapshot.text !== state.text) return;
    if (state.text.length <= MAX_LOCAL_LENGTH) {
      const typedOnly = unassistedTypedRanges(state);
      if (!typedOnly.length || !hasFullyTypedToken(state.text, { start: 0, end: state.text.length }, typedOnly)) return;
      const key = `${expectedKey}\u0000${state.documentId}\u0000${state.text}`;
      if (state.evidenceTried.has(key)) return;
      state.evidenceTried.add(key);
      if (!learningViewStillActive(state, viewGeneration) || !sameIdentity(identity, expected)) return;
      try {
        const answer = await sender({
          type: "writing-evidence", fieldId: state.fieldId, documentId: state.documentId,
          text: state.text, assistedRanges: complementRanges(state.text, typedOnly), expectedIdentity: expected,
        });
        if (learningViewStillActive(state, viewGeneration) && sameIdentity(identity, expected) && identityGeneration === identityEpochAtStart
          && answer?.ok && responseIdentityMatches(answer, expected)) state.evidenceIds = answer.expressionIds ?? [];
      } catch { /* Evidence is optional; no writing state is changed on failure. */ }
      return;
    }
    for (const sentence of eligibleEvidenceSentences(state)) {
      if (!learningViewStillActive(state, viewGeneration) || !sameIdentity(identity, expected)) return;
      const typedOnly = unassistedTypedRanges(state);
      if (!hasFullyTypedToken(state.text, sentence, typedOnly)) continue;
      const key = `${expectedKey}\u0000${state.documentId}\u0000${sentence.start}\u0000${sentence.text}`;
      if (state.evidenceTried.has(key)) continue;
      state.evidenceTried.add(key);
      const typed = typedOnly
        .filter((range) => rangesOverlap(range, sentence))
        .map((range) => ({ start: Math.max(range.start, sentence.start) - sentence.start, end: Math.min(range.end, sentence.end) - sentence.start }));
      try {
        const answer = await sender({
          type: "writing-evidence", fieldId: state.fieldId, documentId: state.documentId,
          text: sentence.text, assistedRanges: complementRanges(sentence.text, typed), expectedIdentity: expected,
        });
        if (!learningViewStillActive(state, viewGeneration) || !sameIdentity(identity, expected)
          || identityGeneration !== identityEpochAtStart) return;
        if (answer?.ok && responseIdentityMatches(answer, expected)) state.evidenceIds = answer.expressionIds ?? [];
      } catch { /* Continue only while the same field and learner still own this text. */ }
    }
  }

  function appendLearning(state, range, suggestions) {
    const keptRemote = state.doc.suggestions.filter((item) => item.origin === "learning" && item.source === "ai"
      && !(item.start < range.end && range.start < item.end));
    const remote = suggestions.filter((item) => item.origin === "learning" && item.source === "ai");
    updateLearningSuggestions(state, [...keptRemote, ...remote]);
  }

  async function loadLearning(state) {
    if (state.applying) {
      state.learningStatus = "pending";
      requestRender();
      return;
    }
    if (!isLearningViewActive(state)) return;
    const viewGeneration = ++state.learningGeneration;
    const initialQuotaDay = new Date().toISOString().slice(0, 10);
    state.learningStatus = state.learningQuotaDay === initialQuotaDay ? "quota" : "pending";
    requestRender();
    const expected = await refreshIdentity(state);
    if (!learningViewStillActive(state, viewGeneration)) return;
    if (!expected || !sameIdentity(identity, expected)) {
      state.learningStatus = "unavailable";
      requestRender();
      return;
    }
    await sendEvidence(state, expected, viewGeneration);
    if (!learningViewStillActive(state, viewGeneration)) return;
    const expectedKey = identityKey(expected);
    const identityEpochAtStart = identityGeneration;
    const quotaDay = new Date().toISOString().slice(0, 10);
    const quotaWasKnown = state.learningQuotaDay === quotaDay;
    if (state.learningQuotaDay && !quotaWasKnown) {
      state.learningQuotaDay = null;
      state.learningTried.clear();
    }
    state.learningStatus = quotaWasKnown ? "quota" : "pending";
    requestRender();
    const snapshot = readCurrent(state);
    if (!snapshot) return;
    if (state.remoteLearningCount >= MAX_LEARNING_SUGGESTIONS) {
      state.learningStatus = quotaWasKnown ? "quota" : "ready";
      requestRender();
      return;
    }
    const typedOnly = unassistedTypedRanges(state);
    const sentences = eligibleEvidenceSentences(state).filter((sentence) => sentence.text.length <= MAX_SENTENCE_LENGTH
      && hasFullyTypedToken(state.text, sentence, typedOnly));
    let anyFailure = false;
    let quotaExhausted = false;
    let quotaRefreshed = false;
    let anyRequest = false;
    for (const sentence of sentences) {
      if (!learningViewStillActive(state, viewGeneration)) return;
      if (state.remoteLearningCount >= MAX_LEARNING_SUGGESTIONS) break;
      const key = `${expectedKey}\u0000${state.fieldId}\u0000${sentence.start}\u0000${sentence.text}`;
      if (state.learningTried.has(key)) continue;
      state.learningTried.add(key);
      anyRequest = true;
      let answer;
      try {
        answer = await sender({ type: "learning", fieldId: state.fieldId, text: sentence.text, expectedIdentity: expected });
      } catch {
        answer = EMPTY();
      }
      if (!fieldStillValid(state) || !sameIdentity(identity, expected) || identityEpochAtStart !== identityGeneration) return;
      const current = readCurrent(state);
      if (!current || current.text.slice(sentence.start, sentence.end) !== sentence.text) continue;
      if (!answer?.ok || !responseIdentityMatches(answer, expected) || !Array.isArray(answer.suggestions)
        || typeof answer.contextToken !== "string" || !answer.contextToken
        || typeof answer.textHash !== "string") {
        if (answer?.error === "quota") {
          quotaExhausted = true;
          break;
        }
        anyFailure = true;
        continue;
      }
      quotaRefreshed = true;
      const remaining = Math.max(0, MAX_LEARNING_SUGGESTIONS - state.remoteLearningCount);
      const eligible = answer.suggestions.filter((suggestion) => Number.isInteger(suggestion.start)
        && Number.isInteger(suggestion.end) && suggestion.start >= 0 && suggestion.end > suggestion.start
        && suggestion.end <= sentence.text.length
        && sentence.text.slice(suggestion.start, suggestion.end) === suggestion.original
        && rangeFullyIncluded(sentence.start + suggestion.start, sentence.start + suggestion.end, unassistedTypedRanges(state)));
      const suggestions = eligible.slice(0, remaining).map((suggestion) => ({
        ...suggestion,
        source: "ai",
        origin: "learning",
        category: "expression",
        start: suggestion.start + sentence.start,
        end: suggestion.end + sentence.start,
      }));
      appendLearning(state, { start: sentence.start, end: sentence.end }, suggestions);
      state.remoteLearningCount += suggestions.length;
      for (const suggestion of suggestions) {
        state.suggestionsContext.set(suggestion.id, {
          fieldId: state.fieldId,
          textHash: answer.textHash,
          contextToken: answer.contextToken,
          identityKey: expectedKey,
        });
      }
    }
    if (!learningViewStillActive(state, viewGeneration) || !sameIdentity(identity, expected)
      || identityEpochAtStart !== identityGeneration) return;
    const currentQuotaDay = new Date().toISOString().slice(0, 10);
    if (quotaExhausted) state.learningQuotaDay = currentQuotaDay;
    else if (quotaRefreshed || state.learningQuotaDay !== currentQuotaDay) state.learningQuotaDay = null;
    const quotaStillKnown = state.learningQuotaDay === currentQuotaDay;
    state.learningStatus = quotaStillKnown ? "quota"
      : anyFailure ? "failed" : anyRequest ? "ready" : state.expressions.length ? "ready" : "idle";
    refreshLearningMatches(state);
    requestRender();
  }

  function isAIViewActive(state) {
    return Boolean(identityFresh && enabled && state && active === state && state.activeTab === "ai"
      && panel.isOpen() && fieldStillValid(state));
  }

  function isLearningViewActive(state) {
    return Boolean(identityFresh && enabled && state && active === state && state.activeTab === "learning"
      && panel.isOpen() && fieldStillValid(state));
  }

  function learningViewStillActive(state, viewGeneration) {
    return isLearningViewActive(state) && state.learningGeneration === viewGeneration;
  }

  function invalidatePanelWork(state) {
    if (!state) return;
    state.analysisQueueGeneration += 1;
    state.analysisQueueRequested = false;
    state.learningGeneration += 1;
  }

  // The AI tab asks the server once per visit whether this person has any
  // provider key. Only a definite "no key" shows the setup prompt; any other
  // answer leaves the tab as it was.
  async function refreshAiSetup(state) {
    let answer;
    try { answer = await sender({ type: "ai-setup" }); } catch { answer = null; }
    if (!fieldStillValid(state)) return;
    state.aiSetup = answer?.ok && answer.needsKey === true ? "needed" : "ready";
    requestRender();
  }

  function updatePanel(state) {
    if (!state || !fieldStillValid(state)) return;
    const flags = flagsFor(state).map((flag) => {
      const status = state.analysisStatus.get(analysisKey(flag));
      return { ...flag, busy: status === "pending", failed: status === "failed" };
    });
    const all = identityFresh ? state.doc.suggestions : state.doc.suggestions.filter(visibleWithoutIdentity);
    const counts = G.railIndicators(all, flags.length, 0);
    const tab = state.activeTab;
    const suggestions = all.filter((suggestion) => G.tabForSuggestion(suggestion) === tab);
    const dismissedSuggestions = [...state.dismissedSuggestions.values()]
      .map((entry) => entry.suggestion)
      .filter((suggestion) => (identityFresh || visibleWithoutIdentity(suggestion))
        && G.tabForSuggestion(suggestion) === tab
        && state.text.slice(suggestion.start, suggestion.end) === suggestion.original)
      .sort((left, right) => left.start - right.start || left.end - right.end);
    if (!dismissedSuggestions.length && !state.dismissedSuggestions.size) state.showDismissed = false;
    const failedFlag = tab === "ai" ? flags.find((flag) => flag.failed) : null;
    const setup = identityFresh && tab === "ai" && state.personalStatus === "ready" && state.aiSetup === "needed" ? SETUP_PROMPT : null;
    // Progress is plain text; every problem is one shared status line: a dot,
    // at most five words, one action and a "?" with the reason.
    let status = "";
    let statusLine = null;
    let statusActionTarget = "";
    let retryFlag = null;
    let retryIdentity = false;
    const problemLine = (problem, action = null, target = "") => {
      const line = G.statusLineFor?.(problem) ?? null;
      if (!line) return;
      statusLine = action ? { ...line, action } : line;
      statusActionTarget = target;
    };
    const offline = () => {
      problemLine({ kind: "offline", reason: "gloss could not reach its server. Check its address in extension settings." });
      retryIdentity = true;
    };
    const setupProblem = (code) => {
      if (code === "provider_key_rejected") problemLine({ kind: "key_rejected", provider: state.aiSetupProvider }, null, "settings");
      else if (code === "provider_key_missing") problemLine({ kind: "key_missing" }, null, "settings");
      else if (code === "model_not_selected") problemLine({ kind: "no_model" }, null, "settings");
    };
    if (tab === "checks" && state.localStatus === "pending") status = "Checking this field on your device…";
    else if (tab === "checks" && state.localStatus === "unavailable") problemLine({ kind: "device_unavailable" });
    else if (!identityFresh && state.personalStatus === "unavailable") offline();
    else if (!identityFresh) status = "Checking your account…";
    else if (tab !== "checks" && state.personalStatus === "signed_out") problemLine({ kind: "signed_out" }, null, "sign-in");
    else if (tab !== "checks" && state.personalStatus === "unavailable") offline();
    else if (tab === "ai" && state.detector.getStatus() === "scanning") status = "Checking changed sentences…";
    else if (tab === "ai" && state.detector.getStatus() === "quota") {
      problemLine({ kind: "quota" }, { id: "open-gloss", label: "Open gloss" }, "app");
    } else if (tab === "ai" && state.aiSetupFailure) {
      setupProblem(state.aiSetupFailure);
    } else if (tab === "ai" && state.detector.getStatus() === "unavailable") offline();
    else if (tab === "ai" && state.providerPause && state.providerPause.retryAt > Date.now()) {
      problemLine({
        kind: "paused",
        retryAtMs: state.providerPause.retryAt,
        fallbackConfigured: state.providerPause.fallbackConfigured,
        task: state.providerPause.task,
      }, null, "fallback");
    } else if (tab === "ai" && failedFlag) {
      const setupFailure = state.analysisErrors.get(analysisKey(failedFlag));
      if (setupFailureMessage(setupFailure)) setupProblem(setupFailure);
      else {
        problemLine({ kind: "check_failed" });
        retryFlag = failedFlag;
      }
    } else if (tab === "learning" && state.learningStatus === "pending") {
      status = "Looking for matches in changed sentences…";
    } else if (tab === "learning" && state.learningStatus === "quota") {
      problemLine({ kind: "quota" }, { id: "open-gloss", label: "Open gloss" }, "app");
    } else if (tab === "learning" && (state.learningStatus === "failed" || state.learningStatus === "unavailable")) offline();
    // The pause shows as the dot on the toolbar icon, never as a line of
    // its own while there is no AI tab to put it on.
    state.problemDot = Boolean(statusLine && statusLine.severity !== "good")
      || Boolean(state.providerPause && state.providerPause.retryAt > Date.now());
    reportProblemDot(state.problemDot);
    const empty = tab === "checks"
      ? "No local suggestions on this field."
      : tab === "ai"
        ? "AI flags appear only for sentences changed by typing in this session."
        : "Type a word or phrase in this field to find matches from My words.";
    if (state.fixAllUndo && state.fixAllUndo.texts.at(-1) !== state.text) clearFixAllUndo(state);
    if (state.dismissUndo && state.dismissUndo.text !== state.text) clearDismissUndo(state);
    state.compactItems = buildCompactItems(state, all);
    const dismissedAll = [...state.dismissedSuggestions.values()]
      .map((entry) => entry.suggestion)
      .filter((suggestion) => (identityFresh || visibleWithoutIdentity(suggestion))
        && state.text.slice(suggestion.start, suggestion.end) === suggestion.original)
      .sort((left, right) => left.start - right.start || left.end - right.end);
    const lastAction = !identityFresh ? null : state.fixAllUndo ? { kind: "fixed", count: state.fixAllUndo.count }
      : state.dismissUndo ? { kind: "dismissed", count: state.dismissUndo.count } : null;
    const checksNotice = "";
    panel.render({
      tab,
      counts,
      compactItems: state.compactItems,
      suggestions,
      dismissedSuggestions,
      dismissedAll,
      showDismissed: identityFresh && state.showDismissed,
      // Local checks, the sentence detector or a sentence check still running:
      // the badge shows its checking ring and nothing claims "All good".
      scanning: state.localStatus === "pending" || state.detector.getStatus() === "scanning"
        || flags.some((flag) => flag.busy),
      flagCount: flags.length,
      lastAction,
      checksNotice,
      flags: tab === "ai" && !retryFlag ? flags : [],
      todayWords: identityFresh ? todayFor(identity)?.words ?? [] : [],
      todayStatus: identityFresh && todayFor(identity) ? "ready" : "unavailable",
      status,
      statusLine,
      problem: state.problemDot === true,
      setup,
      empty: !identityFresh || statusLine || suggestions.length || dismissedSuggestions.length || (tab === "ai" && flags.length) ? "" : empty,
      canUndo: identityFresh && G.canUndo?.(state.doc) === true,
      undoFixAll: identityFresh && state.fixAllUndo ? { count: state.fixAllUndo.count } : null,
      applying: Boolean(state.applying || state.fixingAll),
    }, {
      onStatusAction: () => {
        if (retryFlag) void analyze(state, retryFlag, { retry: true });
        else if (retryIdentity) void refreshIdentity(state);
        else if (statusActionTarget) void sender({ type: "open", target: statusActionTarget });
      },
      onSetup: () => void sender({ type: "open", target: "settings" }),
      onOpen: () => {
        void refreshIdentity(state).then(async (current) => {
          if (current && isAIViewActive(state)) {
            await refreshAiSetup(state);
            if (state.aiSetup !== "needed") requestAnalysisQueue(state);
          }
        });
      },
      onWidgetHover: (anchor) => {
        if (!identityFresh || !identity) {
          ui.hideDailyTip?.();
          return;
        }
        const current = todayFor(identity);
        if (current) ui.showTodayWords?.(anchor, current.words);
        else ui.hideDailyTip?.();
      },
      onWidgetLeave: () => ui.hideDailyTip?.(),
      onClose: () => {
        invalidatePanelWork(state);
        if (applyCard?.state === state) closeCard();
        ui.hideSentenceHighlight?.();
        maybeShowDailyReminder(state);
      },
      onTab: (next) => {
        const previous = state.activeTab;
        if (previous !== next) invalidatePanelWork(state);
        state.activeTab = next;
        requestRender();
        if (next === "learning") void loadLearning(state);
        else if (next === "ai") {
          void refreshIdentity(state).then(async (current) => {
            if (current && isAIViewActive(state)) {
              await refreshAiSetup(state);
              if (state.aiSetup !== "needed") requestAnalysisQueue(state);
            }
          });
        }
      },
      onToggleDismissed: () => {
        state.showDismissed = !state.showDismissed;
        requestRender();
      },
      onRestore: (id) => restoreDismissedSuggestion(state, id),
      onApply: (id, replacement) => {
        if (state.fixingAll) return;
        const item = compactItemById(state, id);
        void acceptDecision(state, item?.group ? item.suggestion : id, replacement);
      },
      onDismiss: (id) => {
        const item = compactItemById(state, id);
        dismissDecision(state, item?.group ? item.suggestion.memberIds : [id]);
      },
      onUndo: () => {
        if (state.fixAllUndo) void undoFixAll(state);
        else undoDismiss(state);
      },
      onOpenWords: () => void sender({ type: "open", target: "words" }),
      onCompactPreview: (id) => previewCompactItem(state, id),
      onAddToDictionary: (id) => void addToDictionary(state, id),
      onFixAll: (ids) => void fixAll(state, ids),
      onUndoFixAll: () => void undoFixAll(state),
      onAnalyze: (flag) => void analyze(state, flag, {
        retry: state.analysisStatus.get(analysisKey(flag)) === "failed",
      }),
      onDismissFlag: (id) => {
        try { state.detector.markHandled(id); } catch { /* The tab remains usable. */ }
        requestRender();
      },
    });
  }

  // Sentences whose AI check is running right now: a dashed grey underline
  // and a card that says the sentence is being checked.
  function checkingSentences(state) {
    if (!identityFresh || !identity) return [];
    return flagsFor(state)
      .filter((flag) => state.analysisStatus.get(analysisKey(flag)) === "pending"
        && Number.isInteger(flag.start) && state.text.slice(flag.start, flag.end) === flag.text)
      .map((flag) => ({ id: `checking:${flag.id}`, checking: true, start: flag.start, end: flag.end, original: flag.text }));
  }

  // Underlines by kind: corrections, AI suggestions, words to learn, and the
  // sentences still being checked.
  function measureState(state) {
    if (!fieldStillValid(state)) return [];
    const marks = [];
    const suggestions = identityFresh ? state.doc.suggestions : state.doc.suggestions.filter(visibleWithoutIdentity);
    for (const suggestion of suggestions) {
      const rects = Geometry.measure(state.field, state.snapshot, suggestion);
      if (rects?.length) marks.push({ suggestion, rects, kind: G.suggestionKind(suggestion) });
    }
    for (const sentence of checkingSentences(state)) {
      const rects = Geometry.measure(state.field, state.snapshot, sentence);
      if (rects?.length) marks.push({ suggestion: sentence, rects, kind: "waiting" });
    }
    return marks;
  }

  function requestRender() {
    if (!enabled || document.hidden || renderFrame) return;
    renderFrame = requestAnimationFrame(render);
  }

  function render() {
    renderFrame = 0;
    for (const state of [...fields.values()]) {
      if (!fieldStillValid(state)) {
        untrack(state);
        continue;
      }
      state.marks = enabled ? measureState(state) : [];
      ui.setLines(state, state.marks.flatMap((mark) => mark.rects.map((rect) => ({ rect, kind: mark.kind }))));
      ui.setOwnUseMarks?.(state, enabled ? measureOwnUseMarks(state) : []);
    }
    if (applyCard && !applyCard.state.marks.some((mark) => applyCard.suggestion.sentenceGroup
      ? applyCard.suggestion.memberIds.includes(mark.suggestion.id)
      : mark.suggestion.id === applyCard.suggestion.id)) closeCard();
    if (active) updatePanel(active);
    panel.position?.();
  }

  function hitTest(x, y) {
    for (const state of fields.values()) {
      if (!fieldStillValid(state)) continue;
      for (const mark of state.marks) {
        for (const rect of mark.rects) {
          if (x >= rect.left - 2 && x <= rect.left + Math.max(rect.width, 6) + 2
            && y >= rect.top - 2 && y <= rect.bottom + 3) return { state, suggestion: mark.suggestion, rect };
        }
      }
    }
    return null;
  }

  function closeCard({ restoreFocus = true } = {}) {
    applyCard = null;
    ui.hideCard({ restoreFocus });
    panel.setWidgetSuppressed?.(false);
  }

  // One AI sentence suggestion for all error hunks in the same sentence.
  // Falls back to the word-level suggestion when the sentence holds no
  // other AI hunks. Local and Learning findings are never grouped, and
  // neither are AI wording suggestions: they stay their own AI items, so the
  // window counts them under the AI sparkle rather than as corrections.
  function sentenceGroupFor(state, suggestion) {
    if (!suggestion || suggestion.source !== "ai" || suggestion.origin === "learning"
      || suggestion.category !== "error" || typeof G.groupSentenceHunks !== "function") return null;
    const sentences = typeof G.splitSentences === "function" ? G.splitSentences(state.text) : [];
    const sentence = sentences.find((item) => item.start <= suggestion.start && suggestion.end <= item.end);
    if (!sentence) return null;
    const hunks = state.doc.suggestions.filter((item) => item.source === "ai"
      && item.origin !== "learning" && item.category === "error"
      && typeof item.replacement === "string"
      && item.start >= sentence.start && item.end <= sentence.end);
    if (hunks.length < 1) return null;
    if (hunks.length === 1 && state.doc.suggestions.filter((item) => item.source === "ai").length <= 1) return null;
    const corrected = G.correctedText(sentence.text, sentence.start, hunks);
    if (corrected === sentence.text) return null;
    return {
      ...suggestion,
      id: `sentence:${sentence.start}:${sentence.end}`,
      sentenceGroup: true,
      memberIds: hunks.map((hunk) => hunk.id),
      original: sentence.text,
      replacement: corrected,
      sentenceCorrected: corrected,
      sentenceStart: sentence.start,
      sentenceEnd: sentence.end,
      sentenceParts: typeof G.diffSentenceWords === "function"
        ? G.diffSentenceWords(sentence.text, corrected) : null,
      category: "correction",
    };
  }

  async function applySentenceGroup(state, grouped) {
    if (!fieldStillValid(state) || state.applying) return false;
    const members = state.doc.suggestions.filter((item) => grouped.memberIds.includes(item.id));
    if (!members.length) return false;
    for (const member of members) {
      if (member.source === "ai" && !state.suggestionsContext.get(member.id)?.identityKey) return false;
    }
    const confirmed = await refreshIdentity(state);
    if (!confirmed || !fieldStillValid(state)) return false;
    const before = readCurrent(state);
    if (!before || before.text !== state.doc.text) return false;
    if (before.text.slice(grouped.sentenceStart, grouped.sentenceEnd) !== grouped.original) return false;
    state.applying = true;
    let result;
    try {
      result = await F.apply(state.field, before, {
        start: grouped.sentenceStart, end: grouped.sentenceEnd,
        original: grouped.original, replacement: grouped.replacement,
      });
    } catch {
      result = { ok: false, reason: "rejected" };
    } finally {
      state.applying = false;
    }
    if (!fieldStillValid(state)) return false;
    const after = readCurrent(state);
    if (!after) return false;
    const expected = before.text.slice(0, grouped.sentenceStart) + grouped.replacement
      + before.text.slice(grouped.sentenceEnd);
    if (!result?.ok || after.text !== expected) {
      if (after.text !== state.text) rememberEdit(state, after, false);
      requestRender();
      return false;
    }
    let next = state.doc;
    for (const member of members) {
      next = G.editorReducer(next, { type: "dismiss", id: member.id });
      state.suggestionsContext.delete(member.id);
    }
    // The sentence replacement shifts every finding after it; rebase the
    // survivors so later groups keep valid offsets instead of going stale.
    // Anything still overlapping the replaced sentence describes text that no
    // longer exists and is dropped rather than guessed.
    const delta = grouped.replacement.length - grouped.original.length;
    const rebased = [];
    for (const item of next.suggestions) {
      if (item.end <= grouped.sentenceStart) {
        rebased.push(item);
      } else if (item.start >= grouped.sentenceEnd) {
        const moved = { ...item, start: item.start + delta, end: item.end + delta };
        if (after.text.slice(moved.start, moved.end) === moved.original) rebased.push(moved);
      }
    }
    state.doc = { ...next, suggestions: rebased, text: after.text };
    state.text = after.text;
    state.snapshot = after;
    closeCard();
    refreshLearningMatches(state);
    if (state.cloudRanges.length) scheduleDetect(state);
    scheduleLocal(state);
    requestRender();
    return true;
  }

  // A sentence preview's retained and inserted parts reconstruct the written
  // sentence. Advance over both, but only flash the visible inserted text.
  function fixedRanges(before, after, grouped) {
    if (grouped) {
      const parts = grouped.sentenceParts;
      const start = grouped.sentenceStart;
      if (!Array.isArray(parts)) return [];
      const ranges = [];
      let offset = start;
      for (const { kind, text } of parts) {
        if (kind === "removed") continue;
        const end = offset + text.length;
        if (after.slice(offset, end) !== text) return [];
        if (kind === "inserted" && text.trim()) {
          ranges.push({
            start: end - text.trimStart().length,
            end: offset + text.trimEnd().length,
          });
        }
        offset = end;
      }
      return offset === start + grouped.replacement.length ? ranges : [];
    }
    const change = diff(before, after);
    return change && change.newEnd > change.start ? [{ start: change.start, end: change.newEnd }] : [];
  }

  // One Accept from the card or the window: the fix goes through the same
  // write path as before; then the window offers one Undo for it and the new
  // words flash once in the field.
  async function acceptDecision(state, target, replacement) {
    if (!fieldStillValid(state) || state.applying || state.fixingAll) return false;
    const before = state.text;
    const grouped = typeof target === "object" && target?.sentenceGroup ? target : null;
    const view = grouped ?? state.doc.suggestions.find((item) => item.id === target);
    // Fail closed: a view already marked as checking is refused, and the
    // checking state is worked out again from the current text, so a stale
    // card or a click that began before the check started cannot write.
    if (view?.checking === true || aiFixChecking(state, view)) return false;
    const ok = grouped ? await applySentenceGroup(state, grouped) : await applySuggestion(state, target, replacement);
    if (ok !== true || !fieldStillValid(state) || state.text === before) return false;
    clearDismissUndo(state);
    rememberFixUndo(state, [before, state.text], 1);
    try {
      const rects = fixedRanges(before, state.text, grouped)
        .flatMap((range) => Geometry.measure(state.field, state.snapshot, range) ?? []);
      ui.flashRanges?.(rects);
    } catch { /* The flash is decoration only. */ }
    requestRender();
    return true;
  }

  // One Dismiss from the card or the window (all hunks of a sentence fix at
  // once); the window then offers one Undo that restores them.
  function dismissDecision(state, ids) {
    if (!fieldStillValid(state) || !Array.isArray(ids)) return;
    const present = ids.filter((id) => state.doc.suggestions.some((item) => item.id === id));
    if (!present.length) return;
    for (const id of present) dismissSuggestion(state, id);
    clearFixAllUndo(state);
    clearDismissUndo(state);
    const undo = { ids: present, text: state.text, count: 1, timer: 0 };
    undo.timer = scheduleManaged(() => {
      if (state.dismissUndo !== undo) return;
      state.dismissUndo = null;
      requestRender();
    }, FIX_ALL_UNDO_MS);
    state.dismissUndo = undo;
    requestRender();
  }

  function clearDismissUndo(state) {
    if (!state?.dismissUndo) return;
    clearManagedTimeout(state.dismissUndo.timer);
    state.dismissUndo = null;
  }

  function undoDismiss(state) {
    const undo = state?.dismissUndo;
    clearDismissUndo(state);
    if (!undo || !fieldStillValid(state) || state.text !== undo.text) {
      requestRender();
      return;
    }
    for (const id of undo.ids) restoreDismissedSuggestion(state, id);
    requestRender();
  }

  // One compact-window row per sentence: AI error hunks of the same sentence
  // collapse into their sentence group, everything else (local findings, AI
  // style/expression, learning) stays a single row. Sorted by position.
  function buildCompactItems(state, suggestions = state.doc.suggestions) {
    const seen = new Set();
    const items = [];
    const ordered = [...suggestions]
      .sort((left, right) => left.start - right.start || left.end - right.end);
    for (const suggestion of ordered) {
      const grouped = sentenceGroupFor(state, suggestion);
      if (grouped) {
        if (seen.has(grouped.id)) continue;
        seen.add(grouped.id);
        items.push({ id: grouped.id, tab: G.tabForSuggestion(suggestion), group: true, suggestion: markChecking(state, grouped) });
      } else {
        items.push({
          id: suggestion.id, tab: G.tabForSuggestion(suggestion), group: false,
          suggestion: markChecking(state, withSentenceContext(state, suggestion)),
        });
      }
    }
    return items;
  }

  // An AI fix in a sentence whose AI check is running again (the sentence
  // changed elsewhere) is not confirmed yet: it shows, but neither the card
  // nor the window lets it be accepted until the answer arrives.
  function aiFixChecking(state, view) {
    if (!view || view.source !== "ai" || view.origin === "learning") return false;
    const start = view.sentenceGroup ? view.sentenceStart : view.start;
    const end = view.sentenceGroup ? view.sentenceEnd : view.end;
    if (!Number.isInteger(start) || !Number.isInteger(end)) return false;
    return checkingSentences(state).some((sentence) => sentence.start < end && start < sentence.end);
  }

  function markChecking(state, view) {
    return aiFixChecking(state, view) ? { ...view, checking: true } : view;
  }

  // Wording, spacing and punctuation suggestions show the sentence around their edit.
  // Accept still writes only the suggestion's own span.
  function withSentenceContext(state, suggestion) {
    if (!suggestion || suggestion.sentenceGroup || suggestion.origin === "learning"
      || typeof G.splitSentences !== "function"
      || state.text.slice(suggestion.start, suggestion.end) !== suggestion.original) return suggestion;
    const hasReplacement = typeof suggestion.replacement === "string";
    const spacing = hasReplacement && G.whitespaceActionLabel?.(suggestion.original, suggestion.replacement);
    const punctuation = hasReplacement && suggestion.original !== suggestion.replacement
      && G.sameWordsIgnoringPunctuation?.(suggestion.original, suggestion.replacement);
    if (!spacing && !punctuation && G.suggestionKind?.(suggestion) !== "ai") return suggestion;
    const sentences = G.splitSentences(state.text);
    let sentence = sentences.find((item) => item.start <= suggestion.start && suggestion.end <= item.end);
    if (!sentence && spacing) {
      // Sentence ranges omit the trailing spaces a local check can fix.
      sentence = sentences.findLast((item) => item.end <= suggestion.start
        && !state.text.slice(item.end, suggestion.start).trim());
    }
    if (!sentence) return suggestion;
    return {
      ...suggestion,
      contextBefore: state.text.slice(sentence.start, suggestion.start),
      contextAfter: state.text.slice(suggestion.end, sentence.end),
    };
  }

  function compactItemById(state, id) {
    return (state.compactItems ?? []).find((item) => item.id === id) ?? null;
  }

  function previewCompactItem(state, id) {
    if (!fieldStillValid(state)) return;
    if (!id) {
      ui.hideSentenceHighlight?.();
      return;
    }
    const item = compactItemById(state, id);
    const target = item?.suggestion;
    if (!target) {
      ui.hideSentenceHighlight?.();
      return;
    }
    const range = item.group && target.sentenceStart !== undefined
      ? { start: target.sentenceStart, end: target.sentenceEnd }
      : { start: target.start, end: target.end };
    ui.showSentenceHighlight?.(Geometry.measure(state.field, state.snapshot, range) ?? null);
  }

  function openCard(state, suggestion, rect, { focus = false } = {}) {
    if (!fieldStillValid(state) || (!identityFresh && !visibleWithoutIdentity(suggestion))) return;
    const grouped = suggestion.checking === true || suggestion.origin === "learning"
      ? suggestion : markChecking(state, sentenceGroupFor(state, suggestion) ?? withSentenceContext(state, suggestion));
    const cardId = grouped.sentenceGroup ? grouped.id : suggestion.id;
    if (applyCard?.suggestion.id === cardId && applyCard.state === state) {
      if (focus) ui.focusCard?.();
      return;
    }
    applyCard = { state, suggestion: grouped };
    // Only a sentence with a fix is tinted; a sentence still being checked
    // keeps its dashed line and no tint, as nothing is wrong with it yet.
    const sentenceRects = grouped.sentenceGroup && grouped.sentenceStart !== undefined
      ? Geometry.measure(state.field, state.snapshot, { start: grouped.sentenceStart, end: grouped.sentenceEnd }) ?? null
      : null;
    const common = {
      hover: () => undefined,
      close: (options) => closeCard(options),
      // A card closed from the keyboard hands focus back to its field.
      returnFocus: () => {
        if (!fieldStillValid(state)) return;
        try { state.element.focus({ preventScroll: true }); } catch { /* The page may refuse focus. */ }
      },
    };
    let handlers;
    if (suggestion.checking === true) {
      // The model answer for this sentence is on its way: nothing to accept.
      handlers = common;
    } else if (grouped.origin === "learning") {
      // A word to learn is never written in from here.
      const word = suggestion.replacement || suggestion.original;
      handlers = {
        ...common,
        dismiss: () => dismissDecision(state, [suggestion.id]),
        openWords: () => void sender({ type: "open", target: "words" }),
        listen: (button) => panel.pronounce?.(word, button),
        listenAvailable: panel.canPronounce?.(word) === true,
      };
    } else {
      handlers = {
        ...common,
        apply: (replacement) => {
          if (state.fixingAll) return;
          void acceptDecision(state, grouped.sentenceGroup ? grouped : suggestion.id, replacement);
        },
        addToDictionary: () => void addToDictionary(state, suggestion.id),
        dismiss: () => dismissDecision(state, grouped.sentenceGroup ? grouped.memberIds : [suggestion.id]),
        seeMore: () => {
          closeCard({ restoreFocus: false });
          updatePanel(state);
          panel.showCompact?.(cardId);
        },
      };
    }
    ui.showCard(rect, grouped, handlers, { focus, avoid: () => panel.widgetBounds?.() });
    // After the card: opening a card first closes the previous one together
    // with its sentence highlight.
    ui.showSentenceHighlight?.(sentenceRects);
  }

  // Alt+Enter in a field opens the card for the finding at the caret and moves
  // focus into it, so every control of the card can be used from the keyboard.
  function openCardAtCaret(event) {
    const target = asElement(event);
    if (!target || panel.isOwnNode(target) || ui.isOwnNode(target)) return;
    const state = stateFor(target);
    if (!state) return;
    const snapshot = readCurrent(state);
    if (!snapshot) return;
    const offset = F.selectionOffset(state.field, snapshot);
    if (!Number.isInteger(offset)) return;
    const mark = state.marks.find((item) => item.suggestion.start <= offset && offset <= item.suggestion.end
      && item.rects?.length);
    if (!mark) return;
    event.preventDefault();
    event.stopPropagation();
    openCard(state, mark.suggestion, mark.rects[0], { focus: true });
  }

  function onPointerMove(event) {
    if (!fields.size || panel.isOwnNode(asElement(event)) || ui.isOwnNode(asElement(event))) return;
    pointer = { x: event.clientX, y: event.clientY };
    if (!pointerFrame) pointerFrame = requestAnimationFrame(() => {
      pointerFrame = 0;
      if (!pointer) return;
      const hit = hitTest(pointer.x, pointer.y);
      if (hit) openCard(hit.state, hit.suggestion, hit.rect);
    });
  }

  function onPointerUp(event) {
    const target = asElement(event);
    if (!target || panel.isOwnNode(target) || ui.isOwnNode(target)) return;
    const state = stateFor(target);
    if (!state) return;
    const snapshot = readCurrent(state);
    if (!snapshot) return;
    const offset = F.selectionOffset(state.field, snapshot);
    if (!Number.isInteger(offset)) return;
    const suggestion = state.doc.suggestions.find((item) => item.start <= offset && offset <= item.end);
    const mark = suggestion && state.marks.find((item) => item.suggestion.id === suggestion.id);
    if (mark) openCard(state, suggestion, mark.rects[0]);
  }

  function sendDecision(state, suggestion, decision, context) {
    if (suggestion.source !== "ai" || !context || !fieldStillValid(state) || !identity
      || context.fieldId !== state.fieldId || context.identityKey !== identityKey(identity)
      || !context.contextToken || !context.textHash) return;
    const expected = { learnerId: identity.learnerId, origin: identity.origin };
    const generationAtSend = identityGeneration;
    void Promise.resolve(sender({
      type: "decide",
      id: suggestion.id,
      decision,
      textHash: context.textHash,
      fieldId: context.fieldId,
      contextToken: context.contextToken,
      expectedIdentity: expected,
    })).then(() => {
      if (!fieldStillValid(state) || identityGeneration !== generationAtSend || !sameIdentity(identity, expected)) return;
      state.suggestionsContext.delete(suggestion.id);
    }, () => undefined);
  }

  function restoreDismissedSuggestion(state, id) {
    if (!fieldStillValid(state)) return;
    const entry = state.dismissedSuggestions.get(id);
    const suggestion = entry?.suggestion;
    if (!suggestion || state.doc.suggestions.some((item) => item.id === id)) return;
    if (state.doc.text.slice(suggestion.start, suggestion.end) !== suggestion.original) return;
    const sourceSuggestions = state.doc.suggestions.filter((item) => item.source === suggestion.source);
    const dismissedKey = G.suggestionKey(suggestion);
    state.doc = G.editorReducer({
      ...state.doc,
      dismissed: state.doc.dismissed.filter((key) => key !== dismissedKey),
    }, {
      type: "receive",
      source: suggestion.source,
      forText: state.doc.text,
      suggestions: [...sourceSuggestions, suggestion],
    });
    state.dismissedSuggestions.delete(id);
    if (entry.context) state.suggestionsContext.set(id, entry.context);
    requestRender();
  }

  function shiftDismissedSuggestionsAfterApply(state, applied, beforeText, afterText) {
    const delta = applied.replacement.length - applied.original.length;
    for (const [id, entry] of state.dismissedSuggestions) {
      const suggestion = entry?.suggestion;
      if (!suggestion || beforeText.slice(suggestion.start, suggestion.end) !== suggestion.original) continue;
      if (suggestion.end <= applied.start) continue;
      if (suggestion.start >= applied.end) {
        const shifted = { ...suggestion, start: suggestion.start + delta, end: suggestion.end + delta };
        if (afterText.slice(shifted.start, shifted.end) === shifted.original) {
          state.dismissedSuggestions.set(id, { ...entry, suggestion: shifted });
        } else {
          state.dismissedSuggestions.delete(id);
        }
        continue;
      }
      if (afterText.slice(suggestion.start, suggestion.end) !== suggestion.original) {
        state.dismissedSuggestions.delete(id);
      }
    }
  }

  function dismissSuggestion(state, id) {
    if (!fieldStillValid(state)) return;
    const suggestion = state.doc.suggestions.find((item) => item.id === id);
    if (!suggestion) return;
    const context = state.suggestionsContext.get(id);
    state.dismissedSuggestions.set(id, { suggestion, context });
    state.doc = G.editorReducer(state.doc, { type: "dismiss", id });
    state.suggestionsContext.delete(id);
    if (applyCard?.suggestion.id === id) closeCard();
    sendDecision(state, suggestion, "rejected", context);
    requestRender();
  }

  async function applySuggestion(state, id, replacementOverride) {
    if (!fieldStillValid(state) || state.applying) return;
    let suggestion = state.doc.suggestions.find((item) => item.id === id);
    if (!suggestion || suggestion.origin === "learning" || suggestion.category === "expression") return;
    if (replacementOverride !== undefined
      && (suggestion.source !== "local" || !suggestion.candidates?.includes(replacementOverride))) return;
    if (replacementOverride !== undefined) suggestion = { ...suggestion, replacement: replacementOverride };
    let context = state.suggestionsContext.get(id);
    if (suggestion.source === "ai") {
      if (!context?.identityKey) return;
      const confirmed = await refreshIdentity(state);
      if (!confirmed || identityKey(confirmed) !== context.identityKey || !fieldStillValid(state)) return;
      suggestion = state.doc.suggestions.find((item) => item.id === id);
      if (!suggestion || suggestion.source !== "ai" || suggestion.origin === "learning"
        || state.suggestionsContext.get(id) !== context) return;
    }
    const before = readCurrent(state);
    if (!before || before.text !== state.doc.text
      || before.text.slice(suggestion.start, suggestion.end) !== suggestion.original) return;
    context = state.suggestionsContext.get(id);
    const expected = before.text.slice(0, suggestion.start) + suggestion.replacement + before.text.slice(suggestion.end);
    const pendingApply = {
      text: before.text,
      originalText: before.text,
      expectedText: expected,
      expectedRange: { start: suggestion.start, end: suggestion.start + suggestion.replacement.length },
      originalRange: { start: suggestion.start, end: suggestion.end },
      assisted: [],
      typedRanges: state.typedRanges.map((range) => ({ ...range })),
      cloudRanges: state.cloudRanges.map((range) => ({ ...range })),
      mutationObserved: false,
      identityGeneration,
    };
    state.pendingApply = pendingApply;
    state.applying = true;
    let result;
    try {
      const applying = F.apply(state.field, before, {
        start: suggestion.start, end: suggestion.end,
        original: suggestion.original, replacement: suggestion.replacement,
      });
      const immediate = readCurrent(state);
      if (immediate) observePendingApply(state, immediate);
      result = await applying;
    } catch {
      result = { ok: false, reason: "rejected" };
    } finally {
      state.applying = false;
    }
    if (!fieldStillValid(state)) return;
    const after = readCurrent(state);
    if (!after) return;
    observePendingApply(state, after);
    if (!result?.ok || after.text !== expected || result.snapshot?.text !== expected) {
      if (after.text !== state.text) rememberEdit(state, after, false);
      if (pendingApply.mutationObserved) {
        state.doc = {
          ...state.doc,
          assisted: mergeRanges([...state.doc.assisted, ...pendingApply.assisted]),
        };
      }
      state.typedRanges = pendingApply.identityGeneration === identityGeneration
        ? pendingApply.typedRanges
        : [];
      state.cloudRanges = pendingApply.identityGeneration === identityGeneration
        ? pendingApply.cloudRanges
        : [];
      state.pendingApply = null;
      state.pendingInput = null;
      refreshLearningMatches(state);
      requestRender();
      if (state.activeTab === "learning") void loadLearning(state);
      return;
    }
    const next = G.editorReducer(state.doc, { type: "apply", id, ...(replacementOverride === undefined ? {} : { replacement: replacementOverride }) });
    if (next.text !== after.text) {
      rememberEdit(state, after, false);
      state.pendingApply = null;
      return;
    }
    state.typedRanges = pendingApply.identityGeneration === identityGeneration
      ? pendingApply.typedRanges
      : [];
    state.cloudRanges = pendingApply.identityGeneration === identityGeneration
      ? pendingApply.cloudRanges
      : [];
    state.doc = next;
    shiftDismissedSuggestionsAfterApply(state, suggestion, before.text, after.text);
    state.pendingApply = null;
    state.text = after.text;
    state.snapshot = after;
    state.suggestionsContext.delete(id);
    closeCard();
    refreshLearningMatches(state);
    if (context) sendDecision(state, suggestion, "accepted", context);
    if (state.cloudRanges.length) scheduleDetect(state);
    scheduleLocal(state);
    requestRender();
    if (state.activeTab === "learning") void loadLearning(state);
    return true;
  }

  function clearFixAllUndo(state) {
    if (!state?.fixAllUndo) return;
    clearManagedTimeout(state.fixAllUndo.timer);
    state.fixAllUndo = null;
  }

  // One Undo for the last Accept or Fix all: `texts` are the field texts
  // before and after each fix, oldest first.
  function rememberFixUndo(state, texts, count) {
    clearFixAllUndo(state);
    const batch = { texts, count, timer: 0 };
    batch.timer = scheduleManaged(() => {
      if (state.fixAllUndo !== batch) return;
      state.fixAllUndo = null;
      requestRender();
    }, FIX_ALL_UNDO_MS);
    state.fixAllUndo = batch;
  }

  // Applies the first suggestion of every listed device-local finding, right to
  // left so the findings still to come keep their offsets. Each fix takes the
  // same path as a single Apply, so the field's own undo takes them back one by
  // one; the panel also offers one Undo for the whole batch for a short while.
  // Findings that touch numbers, names or negation always need their own click.
  // Checks the sentence around a finding as it would read after the first
  // suggestion is applied. True when that check reports something the text does
  // not report now, or cannot be completed: the batch then leaves the finding
  // alone. Only the device-local checker is asked; nothing leaves the device.
  // The grammar engine stays silent on "He doesn't likes pizza.", so a
  // replacement that turns the auxiliary into does/doesn't while the verb after
  // it still carries the third-person -s is never applied in a batch.
  function leavesDoublyMarkedVerb(text, suggestion) {
    if (!/(?:^|\s)(?:does|doesn['\u2019]t)$/iu.test(suggestion.replacement.trim())
      && !/^(?:does|doesn['\u2019]t)$/iu.test(suggestion.replacement.trim())) return false;
    const next = /^\s*(?:not\s+)?([A-Za-z]+)/u.exec(text.slice(suggestion.end));
    return Boolean(next) && Boolean(thirdPersonBaseForm(next[1]));
  }

  async function replacementRaisesNewFinding(state, suggestion) {
    const text = state.text;
    let from = suggestion.start;
    let to = suggestion.end;
    while (from > 0 && from > suggestion.start - FIX_ALL_FRAGMENT_CHARS && !/[.!?\n]/u.test(text[from - 1])) from -= 1;
    while (to < text.length && to < suggestion.end + FIX_ALL_FRAGMENT_CHARS && !/[.!?\n]/u.test(text[to])) to += 1;
    const changed = text.slice(from, suggestion.start) + suggestion.replacement + text.slice(suggestion.end, to);
    const fragment = G.normalizeText(changed);
    if (!fragment.trim()) return false;
    const fieldId = state.fieldId;
    let answer;
    try {
      answer = await sender({ type: "local-check", fieldId, text: fragment });
    } catch {
      return true;
    }
    if (!fieldStillValid(state) || state.fieldId !== fieldId) return true;
    if (!answer?.ok || answer.fieldId !== fieldId || answer.text !== fragment || !Array.isArray(answer.suggestions)) return true;
    if (leavesDoublyMarkedVerb(text, suggestion)) return true;
    // The replaced words plus one word on each side.
    const changedStart = suggestion.start - from;
    let windowStart = changedStart;
    while (windowStart > 0 && /\s/u.test(fragment[windowStart - 1])) windowStart -= 1;
    while (windowStart > 0 && !/\s/u.test(fragment[windowStart - 1])) windowStart -= 1;
    let windowEnd = changedStart + suggestion.replacement.length;
    while (windowEnd < fragment.length && /\s/u.test(fragment[windowEnd])) windowEnd += 1;
    while (windowEnd < fragment.length && !/\s/u.test(fragment[windowEnd])) windowEnd += 1;
    const known = new Set(state.doc.suggestions
      .filter((item) => item.source === "local" && item.id !== suggestion.id)
      .map((item) => item.original));
    return answer.suggestions.some((item) => Number.isInteger(item.start) && Number.isInteger(item.end)
      && item.start < windowEnd && item.end > windowStart && !known.has(item.original));
  }

  async function fixAll(state, ids) {
    if (!fieldStillValid(state) || state.applying || state.fixingAll || !Array.isArray(ids)) return;
    const wanted = new Set(ids);
    const targets = state.doc.suggestions
      .filter((item) => wanted.has(item.id) && item.source === "local" && item.origin !== "learning"
        && item.category !== "expression" && !item.meaningChange && typeof item.replacement === "string")
      .map(({ id, start, original }) => ({ id, start, original }))
      .sort((a, b) => b.start - a.start);
    if (!targets.length) return;
    clearFixAllUndo(state);
    state.fixingAll = true;
    const texts = [state.text];
    let chained = true;
    try {
      for (const target of targets) {
        if (!fieldStillValid(state)) return;
        // A device-local re-check may have replaced the finding with an equal one.
        const current = state.doc.suggestions.find((item) => item.id === target.id)
          ?? state.doc.suggestions.find((item) => item.source === "local" && item.origin !== "learning"
            && item.start === target.start && item.original === target.original && !item.meaningChange);
        if (!current) continue;
        if (state.text !== texts.at(-1)) chained = false;
        // A replacement that makes the grammar checker flag the same fragment
        // again (a contraction turned into a wrong pair with the verb next to
        // it) stays an ordinary item for the person to look at.
        if (await replacementRaisesNewFinding(state, current)) continue;
        if (!fieldStillValid(state)) return;
        if (state.text !== texts.at(-1)) chained = false;
        if (await applySuggestion(state, current.id) === true) texts.push(state.text);
        else chained = false;
      }
    } finally {
      state.fixingAll = false;
    }
    if (chained && texts.length > 1 && fieldStillValid(state) && state.text === texts.at(-1)) {
      clearDismissUndo(state);
      rememberFixUndo(state, texts, texts.length - 1);
    }
    requestRender();
  }

  function waitForSettledTimer(state, delay) {
    return new Promise((resolve) => {
      let timer = 0;
      const finish = (elapsed) => {
        state.settledTimers.delete(timer);
        resolve(elapsed);
      };
      timer = scheduleManaged(() => finish(true), delay, () => finish(false));
      state.settledTimers.add(timer);
    });
  }

  async function settledText(state, expected) {
    let text = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const elapsed = await waitForSettledTimer(state, 20);
      if (!elapsed || !fieldStillValid(state)) return null;
      text = readCurrent(state)?.text ?? null;
      if (text === expected) return text;
    }
    return text;
  }

  // Takes the last Fix all back with the field's own undo, one step per fix,
  // and stops as soon as a step does not land on the text before that fix.
  // A field without an undo of its own gets the original words written back.
  async function undoFixAll(state) {
    const batch = state.fixAllUndo;
    if (!batch || !fieldStillValid(state) || state.applying || state.fixingAll) return;
    clearFixAllUndo(state);
    const { texts } = batch;
    if (state.text !== texts.at(-1)) {
      requestRender();
      return;
    }
    state.fixingAll = true;
    try {
      try { state.element.focus({ preventScroll: true }); } catch { /* Undo is still attempted. */ }
      let step = texts.length - 1;
      while (step > 0 && fieldStillValid(state)) {
        let undone = false;
        try { undone = document.execCommand("undo") === true; } catch { undone = false; }
        const landed = await settledText(state, texts[step - 1]);
        if (!undone || landed !== texts[step - 1]) break;
        step -= 1;
      }
      if (step === texts.length - 1 && readCurrent(state)?.text === texts.at(-1)) await restoreOriginals(state, texts);
    } finally {
      state.fixingAll = false;
    }
    if (fieldStillValid(state)) requestRender();
  }

  async function restoreOriginals(state, texts) {
    for (let step = texts.length - 1; step > 0; step -= 1) {
      const snapshot = readCurrent(state);
      if (!snapshot || snapshot.text !== texts[step]) return;
      const change = diff(texts[step - 1], texts[step]);
      if (!change) continue;
      let result = null;
      state.applying = true;
      try {
        result = await F.apply(state.field, snapshot, {
          start: change.start,
          end: change.newEnd,
          original: texts[step].slice(change.start, change.newEnd),
          replacement: texts[step - 1].slice(change.start, change.oldEnd),
        });
      } catch {
        result = null;
      } finally {
        state.applying = false;
      }
      if (!fieldStillValid(state)) return;
      const after = readCurrent(state);
      if (after) rememberEdit(state, after, false);
      if (!result?.ok) return;
    }
  }

  async function addToDictionary(state, id) {
    if (!fieldStillValid(state)) return;
    const suggestion = state.doc.suggestions.find((item) => item.id === id);
    if (!suggestion || suggestion.source !== "local" || !suggestion.candidates?.length) return;
    let answer;
    try {
      answer = await sender({ type: "dictionary.add", word: suggestion.original });
    } catch {
      answer = EMPTY();
    }
    if (!fieldStillValid(state)) return;
    if (!answer?.ok) {
      ui.showToast({ tone: "error", text: "This word could not be added to your personal dictionary." }, { open() {}, async saveMeaning() { return false; } });
      return;
    }
    ui.showToast({ tone: "success", text: `Added ${suggestion.original} to your personal dictionary.` }, { open() {}, async saveMeaning() { return false; } });
  }

  function activate(state, { refresh = true, local = true } = {}) {
    if (!state || !fieldStillValid(state)) return;
    if (active !== state) {
      if (active) {
        invalidatePanelWork(active);
        stopDetector(active);
      }
      closeCard();
      active = state;
      panel.setField(state.element);
    }
    ui.setNotice(null);
    updatePanel(state);
    if (refresh) {
      void refreshIdentity(state).then((current) => {
        if (!current || active !== state || !fieldStillValid(state)) return;
        if (state.activeTab === "ai" && panel.isOpen()) requestAnalysisQueue(state);
        if (state.activeTab === "learning" && panel.isOpen()) void loadLearning(state);
      });
    }
    if (local) scheduleLocal(state);
  }

  function onFocus(event) {
    const target = asElement(event);
    if (!target || panel.isOwnNode(target) || ui.isOwnNode(target)) return;
    const unsupported = F.unsupportedEditorIn(target);
    if (unsupported) {
      if (active) stopDetector(active);
      active = null;
      closeCard();
      panel.setField(null);
      ui.setNotice("writing");
      return;
    }
    const state = stateFor(target);
    if (!state) {
      if (active) stopDetector(active);
      active = null;
      panel.setField(null);
      ui.setNotice(null);
      return;
    }
    activate(state);
  }

  function onFocusOut(event) {
    if (panel.isOwnNode(asElement(event)) || ui.isOwnNode(asElement(event))) return;
    scheduleManaged(() => {
      if (!enabled || panel.isOwnNode(document.activeElement) || ui.isOwnNode(document.activeElement)) return;
      let next = null;
      try { next = F.resolve(document.activeElement); } catch { next = null; }
      if (next) {
        const state = fields.get(next.element);
        if (state) { activate(state); return; }
      }
      if (active) stopDetector(active);
      active = null;
      closeCard();
      panel.setField(null);
      ui.setNotice(null);
    }, 0);
  }

  function onBeforeInput(event) {
    const target = asElement(event);
    if (!target || panel.isOwnNode(target) || ui.isOwnNode(target)) return;
    const state = stateFor(target);
    if (!state || state.composing) return;
    state.pendingInput = { type: event.inputType, trusted: event.isTrusted === true };
  }

  function onInput(event) {
    const target = asElement(event);
    if (!target || panel.isOwnNode(target) || ui.isOwnNode(target)) return;
    const state = stateFor(target);
    if (!state) return;
    if (state.applying) {
      const snapshot = readCurrent(state);
      if (!snapshot) return;
      const prior = state.pendingInput;
      const type = typeof event.inputType === "string" && event.inputType ? event.inputType : prior?.type;
      const trusted = event.isTrusted === true || (prior?.trusted === true && event.isTrusted !== false);
      observePendingApply(state, snapshot, trusted, type);
      state.pendingInput = null;
      return;
    }
    activate(state, { refresh: false, local: false });
    const snapshot = readCurrent(state);
    if (!snapshot) return;
    if (state.composing || event.isComposing === true) {
      if (state.composing) state.composing.latest = snapshot;
      return;
    }
    const prior = state.pendingInput;
    const type = typeof event.inputType === "string" && event.inputType ? event.inputType : prior?.type;
    const trusted = event.isTrusted === true || (prior?.trusted === true && event.isTrusted !== false);
    rememberEdit(state, snapshot, trusted && inputTypeAllowed(type));
  }

  function onCompositionStart(event) {
    const target = asElement(event);
    if (!target || panel.isOwnNode(target) || ui.isOwnNode(target)) return;
    const state = stateFor(target);
    if (!state || state.applying) return;
    activate(state, { refresh: false, local: false });
    const snapshot = readCurrent(state);
    if (!snapshot) return;
    state.composing = { before: snapshot.text, trusted: event.isTrusted === true, latest: snapshot };
    state.pendingInput = null;
  }

  function onCompositionEnd(event) {
    const target = asElement(event);
    const state = target && fields.get(F.resolve(target)?.element);
    if (!state?.composing) return;
    const composition = state.composing;
    if (event.isTrusted !== true) composition.trusted = false;
    scheduleManaged(() => {
      if (!fieldStillValid(state) || state.composing !== composition) return;
      const snapshot = readCurrent(state);
      if (!snapshot) return;
      const trusted = composition.trusted && snapshot.text !== composition.before;
      state.composing = null;
      rememberEdit(state, snapshot, trusted);
    }, 0);
  }

  function onKeyDown(event) {
    const target = asElement(event);
    if (event.key === "Escape" && applyCard && !panel.isOwnNode(target) && !ui.isOwnNode(target)) closeCard();
    if (event.key === "Enter" && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
      && !event.isComposing) openCardAtCaret(event);
  }

  function onScroll() {
    requestRender();
  }

  function mutationIsOurs(node) {
    return panel.isOwnNode(node) || ui.isOwnNode(node);
  }

  function onMutations(records) {
    let pageChanged = false;
    for (const record of records) {
      if (mutationIsOurs(record.target)) continue;
      if (record.type === "attributes") {
        const state = fields.get(record.target);
        if (state && !fieldStillValid(state)) untrack(state);
        pageChanged = true;
        continue;
      }
      const nodes = [...record.addedNodes, ...record.removedNodes];
      if (nodes.some((node) => !(node instanceof Element) || !mutationIsOurs(node))) pageChanged = true;
    }
    for (const state of [...fields.values()]) {
      if (!state.element?.isConnected || !fieldStillValid(state)) untrack(state);
    }
    if (pageChanged) requestRender();
  }

  function startListeners() {
    if (listening) return;
    listening = true;
    document.addEventListener("focusin", onFocus, true);
    document.addEventListener("focusout", onFocusOut, true);
    document.addEventListener("beforeinput", onBeforeInput, true);
    document.addEventListener("input", onInput, true);
    document.addEventListener("compositionstart", onCompositionStart, true);
    document.addEventListener("compositionend", onCompositionEnd, true);
    document.addEventListener("pointermove", onPointerMove, true);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => requestRender()) : null;
    mutationObserver = typeof MutationObserver === "function" ? new MutationObserver(onMutations) : null;
    mutationObserver?.observe(document.documentElement, {
      attributes: true, childList: true, subtree: true,
      attributeFilter: ["type", "data-gloss", "data-gramm", "data-enable-grammarly", "spellcheck", "autocomplete", "readonly", "disabled", "contenteditable", "hidden", "class", "style"],
    });
  }

  function stopListeners() {
    if (!listening) return;
    listening = false;
    document.removeEventListener("focusin", onFocus, true);
    document.removeEventListener("focusout", onFocusOut, true);
    document.removeEventListener("beforeinput", onBeforeInput, true);
    document.removeEventListener("input", onInput, true);
    document.removeEventListener("compositionstart", onCompositionStart, true);
    document.removeEventListener("compositionend", onCompositionEnd, true);
    document.removeEventListener("pointermove", onPointerMove, true);
    document.removeEventListener("pointerup", onPointerUp, true);
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", onScroll);
    mutationObserver?.disconnect();
    mutationObserver = null;
    resizeObserver?.disconnect();
    resizeObserver = null;
  }

  // Hard reset: the extension was disabled or a privacy boundary was crossed.
  // The learner identity and everything checked for it must be forgotten.
  function resetPage() {
    generation += 1;
    statusRequest += 1;
    identityGeneration += 1;
    identity = null;
    identityFresh = false;
    stopListeners();
    for (const state of [...fields.values()]) untrack(state);
    fields.clear();
    active = null;
    pointer = null;
    clearManagedTimers();
    if (renderFrame) cancelAnimationFrame(renderFrame);
    if (pointerFrame) cancelAnimationFrame(pointerFrame);
    renderFrame = 0;
    pointerFrame = 0;
    closeCard();
    panel.setField(null);
    panel.setEnabled(false);
    panel.suspend?.();
    ui.hideToast?.();
    ui.hideTip?.();
    ui.hideDailyTip?.();
    ui.hideTodayReminder?.();
    ui.setNotice(null);
    ui.hideCard();
  }

  // Hiding the window or switching tabs pauses the page without forgetting the
  // session: the detector cache, finished analysis results and the learner
  // identity survive, so returning to the same text costs no model call.
  // Only in-flight work is cancelled, and only its pending status is dropped;
  // a later request reaches the router's cache or its in-flight promise.
  function suspendPage() {
    generation += 1;
    statusRequest += 1;
    identityFresh = false;
    stopListeners();
    for (const state of [...fields.values()]) {
      invalidatePanelWork(state);
      stopDetector(state);
      state.marks = [];
      ui.setLines(state, []);
      ui.setOwnUseMarks?.(state, []);
      for (const [key, status] of state.analysisStatus) {
        if (status === "pending") state.analysisStatus.delete(key);
      }
    }
    pointer = null;
    clearManagedTimers();
    for (const state of fields.values()) state.localTimer = 0;
    if (renderFrame) cancelAnimationFrame(renderFrame);
    if (pointerFrame) cancelAnimationFrame(pointerFrame);
    renderFrame = 0;
    pointerFrame = 0;
    closeCard();
    panel.setField(null);
    panel.setEnabled(false);
    panel.suspend?.();
    ui.hideToast?.();
    ui.hideTip?.();
    ui.hideDailyTip?.();
    ui.hideTodayReminder?.();
    ui.setNotice(null);
    ui.hideCard();
  }

  function resumePage() {
    if (!enabled || document.hidden || listening) return;
    // A field may have become private, removed or opted out while away.
    for (const state of [...fields.values()]) {
      if (!fieldStillValid(state)) untrack(state);
    }
    panel.resume?.();
    panel.setEnabled(true);
    startListeners();
    for (const state of fields.values()) resizeObserver?.observe(state.element);
    const state = stateFor(document.activeElement);
    if (state) {
      // Keep the saved state, including its detector cache and ready results.
      active = null;
      activate(state);
    } else {
      active = null;
      panel.setField(null);
      const unsupported = F.unsupportedEditorIn(document.activeElement);
      ui.setNotice(unsupported ? "writing" : null);
    }
  }

  function onVisibilityChange() {
    if (!enabled) return;
    if (document.hidden) suspendPage();
    else resumePage();
  }

  function setEnabled(value, send, handlers) {
    void handlers;
    sender = typeof send === "function" ? send : async () => EMPTY();
    const next = value === true;
    if (enabled === next) return;
    enabled = next;
    generation += 1;
    statusRequest += 1;
    if (!enabled) {
      if (visibilityListening) document.removeEventListener("visibilitychange", onVisibilityChange);
      visibilityListening = false;
      resetPage();
      return;
    }
    if (!visibilityListening) document.addEventListener("visibilitychange", onVisibilityChange);
    visibilityListening = true;
    resumePage();
  }

  function unsupportedEditorOnPage() {
    try { return F.unsupportedEditorIn(document.activeElement)?.name ?? null; } catch { return null; }
  }

  globalThis.glossWritingChecks = Object.freeze({
    setEnabled,
    refreshLocalChecks,
    isEnabled: () => enabled,
    unsupportedEditorOnPage,
  });
})();
