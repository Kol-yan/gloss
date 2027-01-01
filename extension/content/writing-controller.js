// Per-field writing state. The shared reducer is the single source of truth
// for local, AI, and Learning suggestions shown here and in inline cards.
(() => {
  const G = globalThis.GlossWriting;
  const F = globalThis.glossFields;
  const Geometry = globalThis.glossGeometry;
  const ui = globalThis.glossUi;
  const panel = globalThis.glossPanel;
  const EMPTY = () => ({ ok: false, error: "unavailable" });
  // The packaged platform always includes the shared check core: no legacy
  // automatic fallback exists below.
  if (!G || !F || !Geometry || !ui || !panel || typeof G.createDoc !== "function"
    || typeof G.editorReducer !== "function"
    || typeof G.SentenceCheckSession !== "function" || typeof G.mergeCheckSuggestions !== "function"
    || typeof G.AdviceCheck !== "function"
    || typeof G.buildCheckRows !== "function" || typeof G.fixAllCandidates !== "function") {
    globalThis.glossWritingChecks = Object.freeze({
      setEnabled() {},
      setDictionary() {},
      isEnabled: () => false,
      unsupportedEditorOnPage: () => F?.unsupportedEditorIn?.(document.activeElement)?.name ?? null,
    });
    return;
  }

  const MAX_SENTENCE_LENGTH = 6000;
  // Single-line inputs shorter than this are never checked and get no badge,
  // as in the reference product.
  const MIN_FIELD_HEIGHT = 38;
  // A textarea or an editor may be one line high until the person writes more.
  // The invisible ones that code editors keep for the keyboard are smaller or
  // almost without width.
  const MIN_MULTILINE_HEIGHT = 18;
  const MIN_MULTILINE_WIDTH = 60;
  const OWN_USE_BATCH_SIZE = 50;
  const LOCAL_PAUSE_MS = 280;
  // In a longer text the answers and the window wait for that pause too:
  // finding every sentence again after each letter would slow the letter.
  const LONG_TEXT = 6000;
  // Always present in the packaged platform: no legacy automatic fallback.
  const { CHECK_PAUSE_MS, MAX_CHECKS_IN_FLIGHT, UNFINISHED_PAUSE_MS, sentenceReady } = G;
  const MAX_REMOTE_SENTENCES = 8;
  // How long the window offers one Undo after an Accept, a Dismiss or a whole
  // "Fix all".
  const FIX_ALL_UNDO_MS = 10_000;
  // How much text before a dismissed finding tells its place; the same length
  // as LEAD_LENGTH in lib/dismissals.mjs.
  const DISMISSED_LEAD_LENGTH = 80;
  // The same words as MAC_ONLY in lib/status.mjs.
  const MAC_ONLY_NOTE = "AI and My words work only with gloss for Mac.";
  const NO_APP_NOTE = "Spelling and grammar work. AI needs gloss for Mac.";
  const TOO_SHORT_NOTE = "Too short for AI. Checked on this device only.";
  const SHORT_LINES_NOTE = "Lines under three words were checked without AI.";
  const UNTOUCHED_NOTE = "gloss checks only what you change.";
  const CHANGES_ONLY_NOTE = "Only your changes were checked.";
  // A long session keeps the newest sentences the person wrote.
  const MAX_EDITED_SENTENCES = 500;
  const fields = new Map();
  const managedTimers = new Map();
  let enabled = false;
  // The learner's own words: no check on the page may mark them.
  let dictionaryWords = [];
  let listening = false;
  // Codes of lib/api.mjs: the extension and its server no longer fit together.
  const UPDATE_NEEDED = new Set(["update_extension", "update_app", "update_server"]);
  // Why gloss does not answer.
  const CONNECTION_REASONS = Object.freeze({
    app_closed: "gloss for Mac is not open. Spelling and grammar checks still work.",
    mac_unlinked: "This browser can't connect to gloss for Mac. Use Chrome, Edge, Brave, Arc, Dia, Vivaldi or Firefox.",
    not_allowed: "Allow gloss to reach websites in your browser's extension settings.",
    settings: "The address under Advanced in the extension settings is not valid.",
    unreachable: "gloss is not answering. Check that it is running.",
    unavailable: "gloss could not answer just now. Spelling and grammar checks still work.",
  });
  const NAMED_PROBLEMS = new Set([...UPDATE_NEEDED, ...Object.keys(CONNECTION_REASONS)]);
  // Why one check did not finish, when more is known than that.
  const CHECK_REASONS = Object.freeze({
    slow: "The model took too long to answer. Try again, or choose a faster model in Settings.",
    unreachable: "gloss stopped answering. Check that it is running.",
    rate_limited: "Your AI provider keeps asking gloss to wait. Try again later.",
  });
  // The answer did not come because the server is away or came back at another
  // address. The page looks for it again by itself.
  const CONNECTION_ERRORS = new Set(["unavailable", "settings", "stale", "app_closed"]);
  // A decision that met one of these was not received and is sent once more.
  const LOST_CONNECTION = new Set([...CONNECTION_ERRORS, "unreachable"]);
  const RECONNECT_FIRST_MS = 3_000;
  const RECONNECT_MAX_MS = 60_000;
  const SETUP_ERROR_MESSAGES = Object.freeze({
    provider_key_missing: "Add the provider key in gloss Settings, Providers.",
    model_not_selected: "Choose a model in gloss Settings, Models.",
    builtin_model_unavailable: "The model on this Mac is not available. Open gloss Settings, Models.",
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
  let statusRequest = 0;
  let identity = null;
  let identityFresh = false;
  let localDesktop = false;
  // This computer is not a Mac, so there is no gloss app to open.
  let macOnly = false;
  // There is no gloss app here yet, so there is nothing to open.
  let noApp = false;
  // gloss does not answer now. The account is still the one it last named, so
  // what is on the page stays there; nothing new is asked until it answers.
  let connectionLost = false;
  let pointer = null;
  let pointerFrame = 0;
  let renderFrame = 0;
  // The next frame only moves the lines: the text and the answers are as before.
  let onlyMoved = true;
  let applyCard = null;
  let resizeObserver = null;
  let mutationObserver = null;
  let visibilityListening = false;
  // What the person wrote in the rich field that left the page last. A mail or
  // chat page may build its editor anew with the same text; without this the
  // person's sentences would turn into the page's.
  let leftField = null;
  const LEFT_FIELD_MS = 10_000;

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

  // Whether what belongs to the account may be on the page.
  const accountShown = () => identity !== null && (identityFresh || connectionLost);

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

  // The sentences an edit changed or made by splitting one. A neighbour that
  // reads as before is not one of them, even right at the edge of the edit.
  // No sentence crosses a line break, so only the changed lines are read.
  function sentencesTouched(before, text, change) {
    if (!change || !text) return [];
    const start = change.start;
    const end = change.newEnd;
    const shift = change.newEnd - change.oldEnd;
    const from = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
    const sentencesOfLines = (whole, at) => {
      const lineEnd = whole.indexOf("\n", at);
      return G.splitSentences(whole.slice(from, lineEnd < 0 ? whole.length : lineEnd))
        .map((sentence) => ({ text: sentence.text, start: sentence.start + from, end: sentence.end + from }));
    };
    const previous = new Map(sentencesOfLines(before, change.oldEnd).map((sentence) => [sentence.start, sentence.text]));
    return sentencesOfLines(text, end)
      .filter((sentence) => sentence.start <= end && start <= sentence.end
        && !(sentence.end <= start && previous.get(sentence.start) === sentence.text)
        && !(sentence.start >= end && previous.get(sentence.start - shift) === sentence.text))
      .map(({ start: from, end: to }) => ({ start: from, end: to }));
  }

  // Enter in the middle of a sentence, or taking such a break out again,
  // changes no word. The pieces belong to the person only when the sentence did.
  function onlyLineBreaks(before, after, change) {
    const moved = before.slice(change.start, change.oldEnd) + after.slice(change.start, change.newEnd);
    return moved.includes("\n") && !moved.trim();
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
      const touched = sentencesTouched(pending.text, snapshot.text, change);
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

  // Short single-line inputs are never checked: no underlines, no badge, no
  // model calls for them.
  function fieldTallEnough({ element, kind }) {
    try {
      const { width, height } = element.getBoundingClientRect();
      if (kind !== "input") return Math.round(height) >= MIN_MULTILINE_HEIGHT && width >= MIN_MULTILINE_WIDTH;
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
      return F.resolve(state.element) === state.field && fieldTallEnough(state.field);
    } catch {
      return false;
    }
  }

  function readCurrent(state, fresh = false) {
    if (!fieldStillValid(state)) {
      if (state && !state.removed) untrack(state);
      return null;
    }
    try {
      const snapshot = F.snapshot(state.field, { fresh });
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
    if (!fieldTallEnough(field)) return null;
    const existing = fields.get(field.element);
    if (existing) return fieldStillValid(existing) ? existing : null;
    const snapshot = F.snapshot(field);
    if (!snapshot) return null;
    for (const other of [...fields.values()]) if (!other.element?.isConnected) untrack(other);
    const same = field.kind === "editable" && leftField?.text === snapshot.text && snapshot.text !== ""
      && Date.now() - leftField.at < LEFT_FIELD_MS ? leftField : null;
    if (same) leftField = null;
    // Typed here before gloss had started on this page.
    const wrote = same ? null : globalThis.glossEarlyTyping?.take(field.element);
    const sentences = G.splitSentences(snapshot.text).map((sentence) => sentence.text);
    const early = wrote ? sentences.filter(wrote) : [];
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
      // Exact sentences the person changed here (typed, deleted or pasted) or
      // asked to check with the whole text. Only these leave the browser.
      editedSentences: new Set(same?.edited),
      // Sentences the page brought. Text typed right before one joins it until
      // the typed sentence ends; then it is the page's sentence again.
      pageSentences: same?.page ?? new Set(sentences.filter((sentence) => !early.includes(sentence))),
      // Sentences written before gloss started, until an account is known.
      earlySentences: early,
      suggestionsContext: new Map(),
      dismissedSuggestions: new Map(),
      // What the person dismissed here, by content. The value tells whether it
      // belongs to one account (an AI or My words suggestion) or to this device.
      refused: new Map(),
      // Brought back by the person: an older stored Dismiss no longer counts.
      restored: new Set(),
      // The device checker's own form of each finding, by content.
      localOrigins: new Map(),
      showDismissed: false,
      providerPause: null,
      aiSetupFailure: null,
      aiSetupProvider: null,
      aiSetupReason: null,
      problemDot: false,
      learningGeneration: 0,
      evidenceTried: new Set(),
      ownUseReported: new Set(),
      ownUseDetected: new Set(),
      ownUseMarks: new Map(),
      ownUseMarkTimers: new Map(),
      personalKey: identityKey(identity),
      personalStatus: identity ? "ready" : "unknown",
      localStatus: "idle",
      localTimer: 0,
      localRun: 0,
      localRefusals: 0,
      // The parts of a long text, and what the checker said about each.
      localParts: [],
      localAnswers: new Map(),
      syncTimer: 0,
      restTimer: 0,
      localFindings: [],
      localFindingsText: null,
      checkError: null,
      checkTimer: 0,
      checkSession: newCheckSession(),
      checkAnswerMeta: new Map(),
      checkSentenceTokens: new Map(),
      memoryLookupKey: null,
      focusText: null,
      // The account and the text were looked at since this field was entered.
      entered: false,
      intentRanges: [],
      editedAt: null,
      lastCaret: null,
      // Set by the panel's deliberate retry action; the next automatic batch
      // goes out as explicit intent for the exact visible scope, once.
      explicitCheck: false,
      // The person has left this field, and its last sentences are on their way.
      leaving: false,
      // The failed check was a check of the whole text: "Try again" repeats that.
      wholeCheckFailed: false,
      reconnectUsed: false,
      recheckOnConnect: false,
      retryOnConnect: false,
      settledTimers: new Set(),
      composing: null,
      pendingInput: null,
      warmingModel: false,
      warmedAt: -Infinity,
      pendingApply: null,
      applying: false,
      fixingAll: false,
      fixAllUndo: null,
      dismissUndo: null,
      marks: [],
      activeTab: "checks",
      removed: false,
    };
    // The page's own text is only the starting point. What was written before
    // gloss started was the person's, and a large paste among it waits.
    const written = early.join(" ");
    if (written.length > G.LARGE_TEXT_LIMIT) state.checkSession.observe(state.fieldId, snapshot.text);
    else state.checkSession.observe(state.fieldId, snapshot.text, "page");
    fields.set(field.element, state);
    resizeObserver?.observe(field.element);
    return state;
  }

  function untrack(state) {
    if (!state || state.removed) return;
    state.removed = true;
    if (enabled && state.field?.kind === "editable" && state.editedSentences.size && !state.element?.isConnected) {
      leftField = { text: state.text, edited: [...state.editedSentences], page: new Set(state.pageSentences), at: Date.now() };
    }
    // The shared check session survives ordinary focus loss: its exact
    // sentence cache is scoped to the page identity, not to this field.
    clearManagedTimeout(state.checkTimer);
    invalidatePanelWork(state);
    clearManagedTimeout(state.localTimer);
    clearManagedTimeout(state.syncTimer);
    clearManagedTimeout(state.restTimer);
    for (const timer of [...state.settledTimers]) clearManagedTimeout(timer);
    resizeObserver?.unobserve(state.element);
    F.release?.(state.element);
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
    state.editedSentences.clear();
    state.earlySentences = [];
    state.suggestionsContext.clear();
    state.dismissedSuggestions.clear();
    state.showDismissed = false;
    state.providerPause = null;
    state.aiSetupFailure = null;
    state.evidenceTried.clear();
    state.evidenceIds = [];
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
    return G.proseSentences(state.text).filter((sentence) => sentence.text.length <= MAX_SENTENCE_LENGTH
      && state.cloudRanges.some((range) => rangesOverlap(range, sentence)));
  }

  // Exact sentence answers last as long as the confirmed page identity.
  let checkPausedUntil = 0;
  // Checks on their way. Each keeps its field and the fixes written while it
  // was out: its answer is moved through them, so a corrected sentence needs no
  // request of its own.
  const flights = new Set();
  const beingChecked = (state) => [...flights].some((flight) => flight.state === state);
  let batchEpoch = 0;
  // Text epoch from /api/me (status answers) or a 409 texts_forgotten. Every
  // cloud request carries it as its intent epoch; an increase drops every
  // cloud answer and suggestion at once. Draft text and local checks stay.
  let textEpoch = 0;
  let lastEpoch = { key: null, epoch: 0 };
  // AI dismissals that did not reach the server, by decision key. They are
  // sent again when the same account is back.
  const unsentDismissals = new Map();
  // Check-memory watchdog: the router owns the read schedule; this tab only
  // heartbeats while its active field shows model fixes. Settings revisions
  // are tracked beside the text epoch: a change drops model answers but
  // keeps dismissals learned in this session.
  let checkWatch = null;
  let watchListenerRegistered = false;
  let lastSettingsRevision = null;

  function watchIsActive() {
    return enabled && !document.hidden && active !== null && fieldStillValid(active)
      && active.doc.suggestions.some((item) => item.source === "ai");
  }

  function updateWatch() {
    if (!globalThis.glossCheckMemoryWatch?.createWatch) return;
    if (!checkWatch) {
      const extApi = globalThis.GlossExtensionApi?.api;
      checkWatch = globalThis.glossCheckMemoryWatch.createWatch({
        send: (message) => sender(message),
        onResult: handleWatchResult,
        onContextGone: handleWatchContextGone,
        isActive: watchIsActive,
        contextValid: () => {
          const api = globalThis.GlossExtensionApi?.api;
          return !api ? true : Boolean(api.runtime?.id);
        },
      });
      if (!watchListenerRegistered && extApi?.runtime?.onMessage?.addListener) {
        watchListenerRegistered = true;
        extApi.runtime.onMessage.addListener((message, snd) => {
          if (message?.type === "check-memory.result" && snd?.id === extApi.runtime.id) {
            checkWatch?.handleResult(message);
          }
        });
      }
    }
    checkWatch.setActive(watchIsActive());
  }

  function handleWatchContextGone() {
    dropCloudWork();
    for (const state of fields.values()) {
      if (!fieldStillValid(state)) continue;
      const locals = state.doc.suggestions.filter((item) => item.source === "local");
      state.doc = { ...state.doc, suggestions: locals };
      for (const [id, ctx] of state.suggestionsContext) {
        if (ctx) state.suggestionsContext.delete(id);
      }
    }
    closeCard();
    requestRender();
  }

  function handleWatchResult(result) {
    if (!result || typeof result !== "object") return;
    if ((result.identity && !sameIdentity(identity, result.identity)) || result.textEpoch < textEpoch) return;
    observeTextEpoch(result);
    observeSettingsRevision(result);
    const keys = Array.isArray(result.keys) ? result.keys.filter((k) => typeof k === "string" && k) : [];
    if (keys.length) {
      const keySet = new Set(keys);
      for (const state of fields.values()) {
        state.checkSession.applyDismissed?.(keys);
        const kept = state.doc.suggestions.filter((item) => !item.decisionKey || !keySet.has(item.decisionKey));
        if (kept.length !== state.doc.suggestions.length) {
          state.doc = { ...state.doc, suggestions: kept };
          for (const [id, entry] of state.dismissedSuggestions) {
            if (entry?.suggestion?.decisionKey && keySet.has(entry.suggestion.decisionKey)) state.dismissedSuggestions.delete(id);
          }
          if (applyCard && keySet.has(applyCard.suggestion?.decisionKey)) closeCard();
        }
      }
    }
    updateWatch();
    requestRender();
  }

  // One for the page: a large text that waits still waits in another field.
  const largeText = new G.LargeTextHold();

  // The settings revision names the languages to check and says whether
  // sentences with a key or a card number stay here.
  function newCheckSession() {
    const session = new G.SentenceCheckSession(largeText);
    session.applySettings?.(lastSettingsRevision);
    return session;
  }

  // A new document for the same text. What the person dismissed stays dismissed,
  // whatever the connection answers. Account suggestions are kept only while
  // the account is the same.
  function freshDoc(state, locals, sameAccount) {
    if (!sameAccount) {
      for (const [key, personal] of state.refused) if (personal) state.refused.delete(key);
      for (const [id, entry] of state.dismissedSuggestions) {
        if (!visibleWithoutIdentity(entry.suggestion)) state.dismissedSuggestions.delete(id);
      }
      if (state.dismissUndo?.ids.some((id) => !state.dismissedSuggestions.has(id))) clearDismissUndo(state);
      if (!state.dismissedSuggestions.size) state.showDismissed = false;
    }
    return { ...G.createDoc(state.text, locals), dismissed: [...state.refused.keys()] };
  }

  function observeSettingsRevision(answer) {
    const rev = answer?.settingsRevision;
    if (typeof rev !== "string" || !rev) return;
    for (const state of fields.values()) state.checkSession.applySettings?.(rev);
    const changed = lastSettingsRevision !== null && rev !== lastSettingsRevision;
    lastSettingsRevision = rev;
    if (!changed) return;
    // An answer is about the text, not about the model that gave it: it stays.
    // A sentence in a language that was taken out loses its marks by itself.
    for (const state of fields.values()) {
      state.checkSession.retryFailed(state.text);
      if (fieldStillValid(state)) applySessionResults(state);
    }
  }

  function dropCloudWork(sameTexts = false) {
    leftField = null;
    dropCheckSessions(false, sameTexts);
    for (const state of fields.values()) {
      if (!fieldStillValid(state)) continue;
      const locals = state.doc.suggestions.filter((item) => item.source === "local" && item.origin !== "learning");
      state.typedRanges = [];
      state.cloudRanges = [];
      state.editedSentences.clear();
      state.suggestionsContext.clear();
      state.providerPause = null;
      state.checkError = null;
      state.evidenceTried.clear();
      state.doc = freshDoc(state, locals, sameTexts);
      clearManagedTimeout(state.checkTimer);
      scheduleLocal(state);
    }
    requestRender();
  }

  function observeTextEpoch(answer) {
    const epoch = answer?.textEpoch;
    if (Number.isInteger(epoch) && epoch >= 0 && epoch > textEpoch) {
      textEpoch = epoch;
      // After a reconnect the known epoch is reported again: nothing new was
      // forgotten, so the person's own decisions stay.
      const key = identityKey(identity);
      const sameTexts = lastEpoch.key === key && lastEpoch.epoch === epoch;
      lastEpoch = { key, epoch };
      dropCloudWork(sameTexts);
    }
  }

  // Intent for one cloud text request: a deliberate check of the exact visible
  // scope, or fresh trusted typing, under the current epoch. Panel opens,
  // focus, restores and automation never produce one.
  function intentFor(kind) {
    return { kind, epoch: textEpoch };
  }

  function cancelModelCheck(state) {
    if (!state) return;
    clearManagedTimeout(state.checkTimer);
    state.checkDue = undefined;
    state.explicitCheck = false;
    state.leaving = false;
  }

  // The person went on to something else. What they wrote last is finished now,
  // so it goes out at once instead of waiting for a pause that never comes.
  function leaveField(state) {
    if (!state) return;
    if (state.checkDue === undefined) {
      state.intentRanges = [];
      cancelModelCheck(state);
      return;
    }
    state.leaving = true;
    state.checkDue = Date.now();
    scheduleAutoCheck(state);
  }

  const takesPart = (state) => state === active || state.leaving;

  // A place among the running checks is free: the open field first, then the
  // ones the person has left.
  function scheduleNext() {
    scheduleAutoCheck(active);
    for (const state of [...fields.values()]) if (state !== active && state.leaving) scheduleAutoCheck(state);
  }

  function dropCheckSessions(preserveEdit = false, keepDismissals = preserveEdit) {
    checkPausedUntil = 0;
    flights.clear();
    batchEpoch += 1;
    for (const state of fields.values()) {
      state.checkSession.reset({ keepDismissals });
      state.checkAnswerMeta.clear();
      state.checkSentenceTokens.clear();
      state.memoryLookupKey = null;
      state.intentRanges = [];
      if (!preserveEdit) cancelModelCheck(state);
    }
  }

  const typingInLongText = (state) => Boolean(state.restTimer);

  // The answers and the window catch up when the person rests.
  function waitForRest(state) {
    clearManagedTimeout(state.restTimer);
    state.restTimer = scheduleManaged(() => {
      state.restTimer = 0;
      noticeOwnUse(state);
      scheduleAutoCheck(state);
      requestRender();
    }, LOCAL_PAUSE_MS, () => { state.restTimer = 0; });
  }

  function scheduleAutoCheck(state, changed = false) {
    // An editor may draw the last key only after the person has left the field.
    if (changed && state && state !== active) state.leaving = true;
    if (!state || !takesPart(state) || !fieldStillValid(state)) return;
    if (changed) {
      state.editedAt = Date.now();
      // The caret and the sentences of a long text are looked up at rest only.
      state.checkDue = state.editedAt + CHECK_PAUSE_MS;
      if (typingInLongText(state)) {
        clearManagedTimeout(state.checkTimer);
        return;
      }
      state.checkDue = state.editedAt + G.firstPause(state.text, F.selectionOffset(state.field, state.snapshot));
    }
    if (state.checkDue === undefined) return;
    clearManagedTimeout(state.checkTimer);
    if (flights.size >= MAX_CHECKS_IN_FLIGHT || !identityFresh || !identity || state.personalKey !== identityKey(identity)) return;
    applySessionResults(state);
    if (!state.checkSession.pending(state.text, (sentence) => mayLeave(state, sentence)).length) {
      cancelModelCheck(state);
      if (state !== active) state.intentRanges = [];
      return;
    }
    warmWritingModel(state);
    const now = Date.now();
    const wait = Math.max(0, state.checkDue - now, checkPausedUntil - now);
    state.checkTimer = scheduleManaged(() => {
      state.checkTimer = 0;
      void runAutoCheck(state);
    }, wait, () => { state.checkTimer = 0; });
  }

  function warmWritingModel(state) {
    if (!localDesktop || state.warmingModel || Date.now() - state.warmedAt < G.WRITING_MODEL_WARM_TTL_MS) return;
    const expectedIdentity = { learnerId: identity.learnerId, origin: identity.origin };
    const knownEpoch = textEpoch;
    const current = () => takesPart(state) && fieldStillValid(state) && identityFresh &&
      sameIdentity(identity, expectedIdentity) && textEpoch === knownEpoch;
    state.warmingModel = true;
    void G.waitForWritingModel(async () => {
      const answer = await sender({ type: "warm-writing-model", expectedIdentity, knownEpoch });
      return answer?.ok === true && answer.loading === true;
    }, current).catch(() => undefined).finally(() => {
      state.warmingModel = false;
      if (current()) {
        state.warmedAt = Date.now();
        scheduleAutoCheck(state);
      } else if (takesPart(state) && fieldStillValid(state)) {
        scheduleAutoCheck(state);
      }
    });
  }

  function unknownIndices(value, count) {
    if (!Array.isArray(value) || !Number.isInteger(count) || count < 1) return null;
    const seen = new Set();
    for (const index of value) {
      if (!Number.isInteger(index) || index < 0 || index >= count || seen.has(index)) return null;
      seen.add(index);
    }
    return value;
  }

  async function requestMemoryLookup(state, textAtFocus, checkOnItsWay = false) {
    if (!state || state !== active || !fieldStillValid(state)) return;
    if (!identityFresh || !identity || state.personalKey !== identityKey(identity)) return;
    if (textAtFocus !== state.text || readCurrent(state)?.text !== textAtFocus) return;
    const lookupKey = JSON.stringify([identityKey(identity), textEpoch, state.text]);
    if (state.memoryLookupKey === lookupKey) return;
    state.memoryLookupKey = lookupKey;
    // Focus alone sends nothing: a quoted letter or a form the site filled in
    // stays in the browser until the person changes a sentence of it. Answers
    // the extension already holds may be shown for any sentence.
    const changed = (sentence) => mayLeave(state, sentence) && !largeText.holds(sentence.text);
    const untouched = (sentence) => !state.editedSentences.has(sentence.text) && sentenceAuthorized(state, sentence);
    if (state.checkSession.pending(state.text, untouched).length) {
      await lookUpAnswers(state, (sentence) => sentenceAuthorized(state, sentence), true);
      if (state !== active || !fieldStillValid(state) || state.text !== textAtFocus || !identityFresh
        || !identity || lookupKey !== JSON.stringify([identityKey(identity), textEpoch, state.text])) {
        // The changed sentences were not asked about: the next focus does it.
        if (state.memoryLookupKey === lookupKey) state.memoryLookupKey = null;
        return;
      }
    }
    if (!checkOnItsWay) await lookUpAnswers(state, changed, false);
  }

  // One lookup of known answers. With `cacheOnly` the extension answers from
  // its own memory and never asks the server.
  async function lookUpAnswers(state, permitted, cacheOnly) {
    const batch = state.checkSession.takeMemory(state.text, (_text, _occurrence, sentence) => permitted(sentence));
    if (!batch) return;
    const epoch = batchEpoch;
    const expected = { learnerId: identity.learnerId, origin: identity.origin };
    const currentSession = () => batchEpoch === epoch && sameIdentity(identity, expected);
    let answer;
    try {
      answer = await sender({
        type: "check", fieldId: state.fieldId, sentences: batch.sentences, memoryOnly: true,
        ...(cacheOnly ? { cacheOnly: true } : {}),
        expectedIdentity: expected,
        intent: intentFor(textEpoch > 0 ? "human-edit" : "automatic"),
      });
    } catch {
      answer = EMPTY();
    }
    if (!currentSession()) return;
    if (answer?.error === "texts_forgotten" || (Number.isSafeInteger(answer?.textEpoch) && answer.textEpoch > textEpoch)) {
      observeTextEpoch(answer);
      if (!Number.isInteger(answer?.textEpoch) || answer.textEpoch === textEpoch) dropCloudWork();
      return;
    }
    if (answer?.ok && responseIdentityMatches(answer, expected) && Array.isArray(answer.suggestions)) {
      const unknown = unknownIndices(answer.unknown, batch.sentences.length);
      if (!unknown) {
        state.checkSession.defer(batch);
        return;
      }
      // After a forget only sentences that are still in the field keep their answer.
      const gone = textEpoch > 0 ? G.sentencesGone(batch, state.text) : [];
      state.checkSession.complete(batch, answer.suggestions, answer.textHash, [...new Set([...unknown, ...gone])],
        unknownIndices(answer.outdated, batch.sentences.length) ?? []);
      const unknownSet = new Set(unknown);
      batch.sentences.forEach((text, index) => {
        if (!unknownSet.has(index) && answer.contextToken) state.checkSentenceTokens.set(text, answer.contextToken);
      });
      for (const suggestion of answer.suggestions) {
        state.checkAnswerMeta.set(suggestion.id, { fieldId: state.fieldId, textHash: answer.textHash, contextToken: answer.contextToken });
      }
      applySessionResults(state);
      requestRender();
      return;
    }
    // A focus-only read never becomes a visible check error; the sentences
    // stay new and a later edit can send them to the model.
    state.checkSession.defer(batch);
  }

  async function runAutoCheck(state) {
    if (state.warmingModel || flights.size >= MAX_CHECKS_IN_FLIGHT || !takesPart(state) ||
      !identityFresh || !identity || !fieldStillValid(state)) return;
    if (readCurrent(state, true)?.text !== state.text) return;
    const explicit = state.explicitCheck;
    const dueAtSend = state.checkDue;
    const caret = F.selectionOffset(state.field, state.snapshot);
    const now = Date.now();
    const idle = state.editedAt === null ? UNFINISHED_PAUSE_MS : now - state.editedAt;
    const permitted = (sentence) => mayLeave(state, sentence);
    const ready = G.mayLeaveNow(state.text, caret, idle);
    const batch = state.checkSession.take(state.text, (_text, _occurrence, sentence) =>
      permitted(sentence) && (explicit || state.leaving || ready(sentence)));
    if (!batch) {
      const pause = explicit || state.editedAt === null ? null
        : G.nextPause(state.text, caret, idle, state.checkSession.pending(state.text, permitted));
      if (pause !== null) {
        state.checkDue = state.editedAt + pause;
        scheduleAutoCheck(state);
        return;
      }
      // The answer on its way looks again for what is left to send.
      if (beingChecked(state)) return;
      cancelModelCheck(state);
      return;
    }
    // One press, one question past the waits; the batches after it follow them.
    const retry = explicit?.retry === true;
    if (retry) explicit.retry = false;
    const intent = intentFor(explicit ? "explicit" : textEpoch > 0 ? "human-edit" : "automatic");
    const flight = { state, batch, written: [] };
    const { written } = flight;
    flights.add(flight);
    state.recheckOnConnect = false;
    const epoch = batchEpoch;
    const expected = { learnerId: identity.learnerId, origin: identity.origin };
    const currentSession = () => batchEpoch === epoch && sameIdentity(identity, expected);
    requestRender();
    // Another sentence may leave beside this one, or after its own pause.
    scheduleAutoCheck(state);

    let answer;
    try {
      answer = await sender({
        type: "check", fieldId: state.fieldId, text: batch.text, sentences: batch.sentences, expectedIdentity: expected,
        intent, ...(retry ? { retry: true } : {}),
      });
    } catch {
      answer = EMPTY();
    }
    flights.delete(flight);
    if (!currentSession()) return;
    if (answer?.error === "texts_forgotten" || (Number.isSafeInteger(answer?.textEpoch) && answer.textEpoch > textEpoch)) {
      // The scope moved on: drop every cloud answer at once and adopt the epoch.
      observeTextEpoch(answer);
      if (!Number.isInteger(answer?.textEpoch) || answer.textEpoch === textEpoch) dropCloudWork();
      return;
    }
    if (answer?.ok && responseIdentityMatches(answer, expected) && Array.isArray(answer.suggestions)) {
      // After a forget only sentences that are still in the field keep their
      // answer. The person may have typed on after them.
      state.checkSession.complete(batch, answer.suggestions, answer.textHash,
        textEpoch > 0 ? G.sentencesGone(batch, state.text, ...written.map(({ before }) => before)) : []);
      for (const { before, after, edits } of written) state.checkSession.derive(before, after, edits);
      if (answer.contextToken) for (const text of batch.sentences) state.checkSentenceTokens.set(text, answer.contextToken);
      for (const suggestion of answer.suggestions) {
        state.checkAnswerMeta.set(suggestion.id, { fieldId: state.fieldId, textHash: answer.textHash, contextToken: answer.contextToken });
      }
      state.checkError = null;
      state.reconnectUsed = false;
      state.providerPause = null;
      state.aiSetupFailure = null;
      if (state !== active && fieldStillValid(state)) applySessionResults(state);
      scheduleNext();
    } else {
      const error = answer?.error ?? "unavailable";
      const pause = providerPauseFromAnswer(answer);
      if (pause) {
        const mayRetry = state.checkSession.deferForRetry(batch, pause.retryAt, Date.now());
        checkPausedUntil = G.pauseHoldUntilMs(pause.retryAt, pause.fallbackConfigured, Date.now());
        if (active) active.providerPause = pause;
        if (!mayRetry) {
          // No more automatic attempts: say so and offer "Try again".
          state.providerPause = null;
          state.checkError = error;
        }
        scheduleNext();
      } else if (error === "busy") {
        // This browser's own limit per minute: nothing was sent, so waiting for
        // a free place costs nothing and is not counted.
        state.checkSession.defer(batch);
        if (state.checkDue === dueAtSend) state.checkDue = Date.now() + CHECK_PAUSE_MS;
        scheduleNext();
      } else {
        state.checkSession.fail(batch);
        state.wholeCheckFailed = explicit?.whole === true;
        state.checkError = error;
        if (CONNECTION_ERRORS.has(error) && !state.reconnectUsed) {
          state.reconnectUsed = true;
          state.recheckOnConnect = true;
          scheduleReconnect();
        }
        state.aiSetupFailure = setupFailureMessage(error) ? error : null;
        state.aiSetupProvider = typeof answer?.provider === "string" ? answer.provider : null;
        state.aiSetupReason = typeof answer?.reason === "string" ? answer.reason : null;
        scheduleNext();
      }
    }
    requestRender();
  }

  function applySessionResults(state) {
    if (readCurrent(state)?.text !== state.text) return;
    const learner = identityKey(identity);
    const model = state.checkSession.results(state.text).map(({ suggestion, remoteId, textHash }) => {
      const meta = state.checkAnswerMeta.get(remoteId);
      const context = {
        fieldId: state.fieldId,
        textHash: textHash ?? meta?.textHash ?? null,
        contextToken: meta?.contextToken ?? null,
        identityKey: learner,
      };
      const previous = state.suggestionsContext.get(suggestion.id);
      if (!previous || Object.keys(context).some((key) => context[key] !== previous[key])) {
        state.suggestionsContext.set(suggestion.id, context);
      }
      return { ...suggestion, remoteId };
    });
    const locals = state.localFindingsText === state.text
      ? state.localFindings : state.doc.suggestions.filter(visibleWithoutIdentity);
    // A dismissed correction no longer holds back the AI wording of its sentence.
    const merged = G.mergeCheckSuggestions(state.text, locals, adviceFor(state).review(state.text, model, dictionaryWords), (item) => state.refused.has(G.suggestionKey(item)), dictionaryWords);
    state.doc = G.editorReducer(state.doc, {
      type: "receive", source: "ai", forText: state.text, suggestions: merged.filter((item) => item.source === "ai"),
    });
    state.doc = G.editorReducer(state.doc, {
      type: "receive", source: "local", forText: state.text, suggestions: merged.filter((item) => item.source === "local"),
    });
  }

  // What advice would leave in the field goes through the device check first.
  function adviceFor(state) {
    state.advice ??= new G.AdviceCheck(async (text) => {
      const answer = await answerInTime(Promise.resolve(sender({ type: "local-check", fieldId: state.fieldId, text })));
      return answer?.ok && answer.text === G.normalizeText(text) && Array.isArray(answer.suggestions) ? answer.suggestions : null;
    }, () => {
      if (!fieldStillValid(state) || !accountShown()) return;
      applySessionResults(state);
      requestRender();
    });
    return state.advice;
  }

  let reportedDot = false;
  function reportProblemDot(on) {
    if (on === reportedDot) return;
    reportedDot = on;
    try { Promise.resolve(sender({ type: "problem-dot", on })).catch(() => undefined); } catch { /* The page is closing. */ }
  }

  function setupFailureMessage(error) {
    return SETUP_ERROR_MESSAGES[error] ?? null;
  }

  // Whether the text of this sentence may leave the browser for a check: the
  // person changed it, or asked for exactly this check.
  function mayLeave(state, sentence) {
    const { scope } = state.explicitCheck || {};
    if (scope) return rangesOverlap(scope, sentence);
    return state.editedSentences.has(sentence.text) && sentenceAuthorized(state, sentence);
  }

  // Whether the person asked for this exact sentence after the last "Forget my texts".
  function sentenceAuthorized(state, sentence) {
    if (textEpoch === 0) return true;
    const explicit = state.explicitCheck;
    return (explicit && (explicit.scope === null || rangesOverlap(explicit.scope, sentence))) ||
      state.intentRanges.some((range) => rangesOverlap(range, sentence));
  }

  function explicitSentence(state, offset) {
    const scope = G.proseSentences(state.text).find((sentence) => sentence.start <= offset && offset <= sentence.end);
    if (!scope) return;
    state.checkSession.letThrough(state.text, (sentence) => rangesOverlap(scope, sentence));
    state.intentRanges = [{ start: scope.start, end: scope.end }];
    state.explicitCheck = { scope };
    state.checkDue = Date.now();
    scheduleAutoCheck(state);
  }

  // The person asked for the whole text: from now on all of it may be sent.
  function checkWholeText(state) {
    if (!fieldStillValid(state)) return;
    rememberOwnSentences(state, G.splitSentences(state.text));
    state.checkSession.letThrough(state.text);
    checkOwnSentences(state, true);
  }

  // "Check with AI" on a large text that waited.
  function checkWaitingText(state) {
    if (!fieldStillValid(state)) return;
    state.checkSession.letThrough(state.text, (sentence) => state.editedSentences.has(sentence.text));
    checkOwnSentences(state);
  }

  // Sends every sentence that may leave and has no answer yet, without the
  // typing pause. An answered sentence never goes out again.
  let reconnectTimer = 0;
  let reconnectDelay = RECONNECT_FIRST_MS;

  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = scheduleManaged(() => {
      reconnectTimer = 0;
      const state = active;
      if (!state || !fieldStillValid(state)) return;
      if (document.visibilityState !== "hidden") {
        void refreshIdentity(state);
        return;
      }
      scheduleReconnect();
    }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
  }

  // A check that failed only because the server was away runs once more when it
  // is back. A second failure with the server there waits for the person.
  function connected(state) {
    clearManagedTimeout(reconnectTimer);
    reconnectTimer = 0;
    reconnectDelay = RECONNECT_FIRST_MS;
    for (const other of fields.values()) {
      if (other === state || !CONNECTION_ERRORS.has(other.checkError)) continue;
      other.recheckOnConnect = false;
      other.leaving = true;
      checkOwnSentences(other, other.wholeCheckFailed);
    }
    if (!state.recheckOnConnect) return;
    state.recheckOnConnect = false;
    const retry = state.retryOnConnect;
    state.retryOnConnect = false;
    checkOwnSentences(state, state.wholeCheckFailed, retry);
  }

  function checkOwnSentences(state, whole = false, retry = false) {
    if (retry) {
      checkPausedUntil = 0;
      state.providerPause = null;
    }
    state.checkSession.retryFailed(state.text);
    state.checkError = null;
    state.wholeCheckFailed = false;
    if (textEpoch > 0) state.intentRanges = [{ start: 0, end: state.text.length }];
    state.explicitCheck = { scope: null, whole, retry };
    state.checkDue = Date.now();
    scheduleAutoCheck(state);
    requestRender();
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

  const WORD = /[\p{L}\p{M}\p{N}]+(?:['\u2019][\p{L}\p{M}]+)*/gu;
  const MAX_KNOWN_TOKENS = 5_000;
  let ownWordIndex = null;

  // Which of the learner's words can start with this one, in any of its forms.
  // Each different word of the text is compared with all of them only once.
  function ownWordsStartingWith(token, ownWords) {
    if (ownWordIndex?.ownWords !== ownWords) {
      ownWordIndex = {
        ownWords, tokens: new Map(),
        starts: ownWords.flatMap((word) => {
          const parts = word.text.match(WORD);
          return parts ? [{ text: parts[0], word, length: parts.length }] : [];
        }),
      };
    }
    const { tokens, starts } = ownWordIndex;
    let found = tokens.get(token);
    if (!found) {
      if (tokens.size >= MAX_KNOWN_TOKENS) tokens.clear();
      tokens.set(token, found = G.matchExpressions(token, starts).map((match) => match.expression));
    }
    return found;
  }

  // The learner's own words inside the text they typed themselves.
  function ownUseMatches(state) {
    const current = todayFor(identity);
    if (!current || !state.text || !state.doc) return [];
    const typed = unassistedTypedRanges(state);
    const { text } = state;
    const matches = [];
    for (const range of typed) {
      // Half a word at an edge is read whole, and then is not all typed.
      let from = range.start;
      let to = range.end;
      while (from > 0 && /\S/u.test(text[from - 1])) from -= 1;
      while (to < text.length && /\S/u.test(text[to])) to += 1;
      const tokens = [...text.slice(from, to).matchAll(WORD)];
      tokens.forEach((token, index) => {
        for (const { word, length } of ownWordsStartingWith(token[0], current.ownWords)) {
          const last = tokens[index + length - 1];
          if (!last) continue;
          const start = from + token.index;
          const end = from + last.index + last[0].length;
          if (start < range.start || end > range.end) continue;
          if (length === 1 || G.matchExpressions(text.slice(start, end), [word]).some((match) => match.start === 0)) {
            matches.push({ expression: word, start, end });
          }
        }
      });
    }
    // Everything here is already counted and its mark is gone.
    if (matches.every(({ expression: { id } }) => state.ownUseDetected.has(id) && state.ownUseReported.has(id) && !state.ownUseMarks.has(id))) return [];
    // A word counted before stays counted. Whether a new one stands in code or
    // in a quote takes the whole text, so a long text is asked at the next rest.
    const known = ({ expression: { id } }) => state.ownUseDetected.has(id);
    const counted = typingInLongText(state) || matches.every(known) ? null : G.forOwnUse(text);
    return matches.filter((match) => known(match)
      || (counted !== null && counted.slice(match.start, match.end) === text.slice(match.start, match.end)))
      .sort((a, b) => a.start - b.start || a.end - b.end);
  }

  function noticeOwnUse(state) {
    const matches = ownUseMatches(state);
    registerOwnUseMarks(state, matches);
    void reportOwnUse(state, matches);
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
      noticeOwnUse(field);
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

  // Text the page or gloss wrote never gets here. A sentence stays known after
  // it left the text, so Undo brings it back as the person's own.
  function rememberOwnSentences(state, sentences) {
    for (const { text } of sentences) {
      state.editedSentences.delete(text);
      state.editedSentences.add(text);
    }
    for (const text of state.editedSentences) {
      if (state.editedSentences.size <= MAX_EDITED_SENTENCES) break;
      state.editedSentences.delete(text);
    }
  }

  // After a line break only: the pieces of sentences that were the person's.
  function piecesOfOwnSentences(state, before, change, touched) {
    const shift = change.newEnd - change.oldEnd;
    const own = G.splitSentences(before).filter((sentence) => state.editedSentences.has(sentence.text))
      .map(({ start, end }) => ({
        start: start >= change.oldEnd ? start + shift : start,
        end: end > change.start ? end + shift : end,
      }));
    return touched.filter((piece) => own.some((range) => rangesOverlap(range, piece)));
  }

  // A fix the person accepted leaves their sentence theirs. Without this the
  // new wording would count as the page's text, and a fix accepted before the
  // AI answered would keep the sentence from ever being checked.
  function keepOwnAfterFix(state, before, after, fix) {
    const sources = G.splitSentences(before).filter((sentence) => rangesOverlap(fix, sentence));
    if (!sources.length || !sources.every((sentence) => state.editedSentences.has(sentence.text))) return;
    const change = diff(before, after);
    rememberOwnSentences(state, sentencesTouched(before, after, change)
      .map(({ start, end }) => ({ text: after.slice(start, end) })));
  }

  function rememberEdit(state, snapshot, trusted, authorized = null, modelEdit = trusted, inputType = undefined) {
    const before = state.text;
    const after = snapshot.text;
    if (before === after) {
      state.snapshot = snapshot;
      return false;
    }
    const change = diff(before, after);
    state.checkSession.observe(state.fieldId, after, modelEdit ? G.changeFromInput(inputType) : "page");
    state.explicitCheck = false;
    let touched = sentencesTouched(before, after, change);
    if (modelEdit && onlyLineBreaks(before, after, change)) touched = piecesOfOwnSentences(state, before, change, touched);
    const own = modelEdit ? touched.filter(({ start, end }) => !state.pageSentences.has(after.slice(start, end))) : [];
    rememberOwnSentences(state, own.map(({ start, end }) => ({ text: after.slice(start, end) })));
    // All sentences changed since the texts were last cleared, not only the
    // last one: a person types more than one before a pause.
    state.intentRanges = authorized ? mergeRanges([...moveUntouched(state.intentRanges, change), authorized, ...own]) : [];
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
      state.typedRanges = [];
      state.cloudRanges = [];
      state.suggestionsContext.clear();
      state.dismissedSuggestions.clear();
      state.showDismissed = false;
      state.refused.clear();
      state.restored.clear();
      state.localOrigins.clear();
      state.providerPause = null;
      state.aiSetupFailure = null;
      state.checkError = null;
      state.evidenceTried.clear();
      state.ownUseReported.clear();
      state.ownUseDetected.clear();
      for (const timer of state.ownUseMarkTimers.values()) clearManagedTimeout(timer);
      state.ownUseMarkTimers.clear();
      state.ownUseMarks.clear();
      state.documentId = uniqueId("document", ++documentSerial);
      state.doc = G.createDoc("");
    } else {
      state.doc = G.editorReducer(state.doc, { type: "edit", text: after });
    }
    state.text = after;
    state.snapshot = snapshot;
    state.pendingInput = null;
    if (after.length > LONG_TEXT) waitForRest(state);
    noticeOwnUse(state);
    requestRender();
    scheduleLocal(state);
    if (modelEdit) scheduleAutoCheck(state, true);
    else cancelModelCheck(state);
    if (state.activeTab === "learning") void recordOwnWriting(state);
    return true;
  }

  const CHECKED_NOT_TYPED = new Set(["insertFromPaste", "insertFromDrop", "insertReplacementText", "deleteByCut", "deleteByDrag"]);

  function inputTypeAllowed(type) {
    if (["insertText", "insertCompositionText", "insertFromComposition", "insertLineBreak", "insertParagraph"].includes(type)) return true;
    return typeof type === "string" && type.startsWith("delete")
      && !["deleteByCut", "deleteByDrag"].includes(type);
  }

  function scheduleLocal(state) {
    state.localRefusals = 0;
    clearManagedTimeout(state.localTimer);
    state.localTimer = scheduleManaged(() => {
      state.localTimer = 0;
      void runLocal(state);
    }, LOCAL_PAUSE_MS);
  }

  // The learner's own words. Fixes already on the page follow a change at once.
  function setDictionary(words) {
    dictionaryWords = Array.isArray(words) ? words : [];
    if (!enabled) return;
    for (const state of fields.values()) {
      if (!fieldStillValid(state)) continue;
      applySessionResults(state);
      if (active === state) requestRender();
    }
  }

  function refreshLocalChecks() {
    if (!enabled) return;
    for (const state of fields.values()) {
      if (!fieldStillValid(state)) continue;
      state.localAnswers = new Map();
      scheduleLocal(state);
    }
  }

  // A worker that starts again just then, as after an update, can lose the
  // question. Without a second one the field would wait for ever.
  const LOCAL_ANSWER_MS = 8_000;
  const LOCAL_TRIES = 3;
  // The checker refuses at once while its queue is full, as after a quick walk
  // through many fields. The question comes back until there is room.
  const LOCAL_REFUSED_MS = 1_000;
  const LOCAL_REFUSALS = 60;

  function answerInTime(question) {
    return new Promise((resolve) => {
      const timer = scheduleManaged(() => resolve(null), LOCAL_ANSWER_MS, () => resolve(EMPTY()));
      question.then((answer) => answer, EMPTY).then((answer) => {
        resolve(answer);
        clearManagedTimeout(timer);
      });
    });
  }

  // The first good answer to any of the questions, or a refusal once all of
  // them were refused.
  function firstAnswer(questions) {
    return new Promise((resolve) => {
      let open = questions.length;
      const settle = (answer) => {
        open -= 1;
        if (answer?.ok || open === 0) resolve(answer);
      };
      for (const question of questions) question.then(settle, () => settle(EMPTY()));
    });
  }

  // What the checker says about one piece of text, or null once nobody waits for
  // it. It can need longer than that to start on a busy computer. Its answer
  // counts whenever it comes, so asking again never throws one away.
  async function askDevice(state, question, wanted) {
    const asked = [];
    for (let tries = LOCAL_TRIES; tries > 0; tries -= 1) {
      asked.push(Promise.resolve(sender(question)));
      const answer = await answerInTime(firstAnswer(asked));
      if (answer !== null) return answer;
      if (!wanted()) return null;
    }
    state.localStatus = "unavailable";
    requestRender();
    return firstAnswer(asked);
  }

  // A long text goes to the checker in parts, one question at a time, and the
  // part with the caret goes first. Parts that did not change keep their answer.
  const LOCAL_SHOW_MS = 1_000;

  async function runLocal(state) {
    if (!fieldStillValid(state) || !readCurrent(state, true)) return;
    const text = state.text;
    const parts = G.localParts(text, state.localParts);
    state.localParts = parts.length > 1 ? parts.map((part) => part.text) : [];
    if (!text.trim()) {
      state.localStatus = "idle";
      requestRender();
      return;
    }
    const fieldId = state.fieldId;
    const capturedGeneration = generation;
    // A dictionary change puts a new map here, so a late answer from before it
    // is not taken for a new one.
    const known = state.localAnswers;
    // A check started later, as after a dictionary change, replaces this one.
    const run = (state.localRun += 1);
    const running = () => capturedGeneration === generation && fieldStillValid(state)
      && state.fieldId === fieldId && state.localRun === run;
    const wanted = () => running() && state.text === text;

    const answers = new Map(parts.length > 1 ? parts.flatMap((part) => known.has(part.text) ? [[part, known.get(part.text)]] : []) : []);
    const caret = parts.length > 1 ? F.selectionOffset(state.field, state.snapshot) : null;
    const open = parts.filter((part) => !answers.has(part) && part.text.trim());
    const here = open.findIndex((part) => Number.isInteger(caret) && caret >= part.start && caret <= part.start + part.text.length);
    if (here > 0) open.unshift(...open.splice(here, 1));
    if (open.length) {
      state.localStatus = "pending";
      requestRender();
    }
    let failed = 0;
    let shownAt = -Infinity;
    for (const part of open) {
      const question = {
        type: "local-check", fieldId, text: G.normalizeText(part.text),
        lead: G.normalizeText(text.slice(Math.max(0, part.start - DISMISSED_LEAD_LENGTH), part.start)),
      };
      const answer = await askDevice(state, question, wanted);
      const good = answer?.ok && answer.fieldId === fieldId && answer.text === question.text && Array.isArray(answer.suggestions);
      if (good && parts.length > 1) known.set(part.text, answer.suggestions);
      if (!running()) return;
      if (state.text !== text) {
        // A newer text has its own question on the way.
        if (!state.localTimer) scheduleLocal(state);
        return;
      }
      if (answer?.error === "busy" && state.localRefusals < LOCAL_REFUSALS) {
        state.localRefusals += 1;
        // A newer text or dictionary already has its own question on the way.
        if (!state.localTimer) state.localTimer = scheduleManaged(() => {
          state.localTimer = 0;
          void runLocal(state);
        }, LOCAL_REFUSED_MS);
        return;
      }
      state.localRefusals = 0;
      if (!good) {
        failed += 1;
        // One part may be too much for the checker. Two in a row: it is off.
        if (failed > 1) break;
        continue;
      }
      answers.set(part, answer.suggestions);
      if (parts.length > 1 && Date.now() - shownAt >= LOCAL_SHOW_MS) {
        shownAt = Date.now();
        showLocalAnswers(state, parts, answers);
      }
    }
    state.localStatus = failed ? "unavailable" : "ready";
    if (answers.size) showLocalAnswers(state, parts, answers);
    for (const old of known.keys()) if (!state.localParts.includes(old)) known.delete(old);
    requestRender();
  }

  // Puts the findings of the answered parts on the page. The other parts keep
  // the underlines they have until their own answer is here.
  function showLocalAnswers(state, parts, answers) {
    const text = state.text;
    if (readCurrent(state)?.text !== text) return;
    const before = (state.localFindingsText === text ? state.localFindings : state.doc.suggestions)
      .filter((suggestion) => suggestion.source === "local" && suggestion.origin !== "learning");
    const origins = new Map();
    const remembered = new Set();
    let waiting = false;
    const suggestions = parts.flatMap((part) => {
      const found = answers.get(part);
      if (!found) {
        if (!part.text.trim()) return [];
        waiting = true;
        return before.filter(({ start }) => start >= part.start && start < part.start + part.text.length);
      }
      return found
        .filter((suggestion) => Number.isInteger(suggestion.start) && Number.isInteger(suggestion.end)
          && suggestion.start >= part.from && suggestion.end >= suggestion.start && suggestion.end <= part.to)
        .map((answer) => {
          const { dismissed, ...suggestion } = answer;
          const completed = G.completeThirdPersonNegativePair(part.text, suggestion);
          const key = G.suggestionKey(completed);
          const start = suggestion.start + part.start;
          // The same words at the same place of two parts are two findings.
          const id = part.start ? `${completed.id}-${part.start}` : completed.id;
          origins.set(key, [...(origins.get(key) ?? []), {
            answer,
            finding: {
              category: suggestion.category, original: suggestion.original, replacement: suggestion.replacement,
              lead: text.slice(Math.max(0, start - DISMISSED_LEAD_LENGTH), start),
            },
          }]);
          if (dismissed === true) remembered.add(id);
          return {
            ...completed,
            id,
            source: "local",
            start: completed.start + part.start,
            end: completed.end + part.start,
          };
        });
    });
    state.localFindings = suggestions;
    state.localFindingsText = text;
    state.localOrigins = waiting ? new Map([...state.localOrigins, ...origins]) : origins;
    adoptStoredDismissals(state, remembered);
    if (accountShown()) {
      applySessionResults(state);
    } else {
      state.doc = G.editorReducer(state.doc, {
        type: "receive", source: "local", forText: text,
        suggestions: G.mergeCheckSuggestions(text, suggestions, [], undefined, dictionaryWords),
      });
    }
    requestRender();
  }

  // Findings the person dismissed before this page was loaded count as
  // dismissed here. One whose words around it changed is stored anew.
  function adoptStoredDismissals(state, remembered) {
    for (const suggestion of state.localFindings) {
      const key = G.suggestionKey(suggestion);
      if (!remembered.has(suggestion.id) || state.restored.has(key) || state.refused.has(key)) continue;
      state.refused.set(key, false);
      state.dismissedSuggestions.set(suggestion.id, { suggestion });
    }
    state.doc = { ...state.doc, dismissed: [...new Set([...state.doc.dismissed, ...state.refused.keys()])] };
    for (const key of state.refused.keys()) {
      if (state.localOrigins.get(key)?.some(({ answer }) => answer.dismissed !== true)) storeDismissal(state, "remember", key);
    }
  }

  // Goes to the extension itself, which needs no connection for it.
  function storeDismissal(state, operation, key) {
    const dismissed = operation === "remember";
    const origins = (state.localOrigins.get(key) ?? [])
      .filter(({ answer }) => !dismissed || answer.dismissed !== true).slice(0, 100);
    if (!origins.length) return;
    const items = origins.map((origin) => origin.finding);
    try {
      Promise.resolve(sender({ type: "dismissed-findings", operation, items })).then((stored) => {
        // The answer about an unchanged part is used again, with this in it.
        if (stored?.ok) for (const { answer } of origins) answer.dismissed = dismissed;
      }).catch(() => undefined);
    } catch { /* The page is closing. */ }
  }

  // The app on this computer may answer on another port after it restarts. It is
  // still the same person's own app.
  function sameLocalPerson(left, right) {
    const local = (value) => /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/u.test(value.origin);
    return Boolean(left && right) && left.learnerId === right.learnerId && local(left) && local(right);
  }

  // gloss stopped answering. Nobody else took over, so everything stays.
  function loseConnection(status) {
    identityFresh = false;
    connectionLost = identity !== null;
    for (const state of fields.values()) state.personalStatus = status;
  }

  // The same person's app came back at another address. Its old requests get no
  // answer any more; the sentences in them go out again.
  function moveToAddress(nextIdentity) {
    const key = identityKey(nextIdentity);
    for (const entry of unsentDismissals.values()) if (entry.account === identityKey(identity)) entry.account = key;
    identity = nextIdentity;
    identityGeneration += 1;
    batchEpoch += 1;
    for (const { state, batch } of flights) {
      state.checkSession.defer(batch);
      state.checkDue ??= Date.now();
    }
    flights.clear();
    todayWords = null;
    todayWordsKey = null;
    for (const state of fields.values()) {
      state.personalKey = key;
      state.memoryLookupKey = null;
      state.checkSentenceTokens.clear();
      for (const meta of state.checkAnswerMeta.values()) meta.contextToken = null;
    }
  }

  function clearPersonalState(nextIdentity) {
    // A typed sentence keeps its place in line until the first account is known.
    // Signing out or another account drops it.
    const keepEdit = nextIdentity !== null && !identityFresh && identity === null;
    identityGeneration += 1;
    identity = nextIdentity;
    identityFresh = false;
    connectionLost = false;
    textEpoch = 0;
    todayWords = null;
    todayWordsKey = null;
    // A card about a finding on this device does not depend on the account.
    if (!visibleWithoutIdentity(applyCard?.suggestion)) closeCard();
    if (!keepEdit) {
      leftField = null;
      unsentDismissals.clear();
    }
    dropCheckSessions(keepEdit);
    const key = identityKey(nextIdentity);
    for (const state of fields.values()) {
      state.marks = [];
      ui.setLines(state, []);
      ui.setOwnUseMarks?.(state, []);
      const locals = state.doc.suggestions.filter((item) => item.source === "local" && item.origin !== "learning");
      state.cloudRanges = [];
      state.typedRanges = [];
      if (!keepEdit) {
        state.editedSentences.clear();
        state.earlySentences = [];
      }
      state.suggestionsContext.clear();
      state.providerPause = null;
      state.aiSetupFailure = null;
      state.checkError = null;
      state.evidenceTried.clear();
      state.ownUseReported.clear();
      state.ownUseDetected.clear();
      for (const timer of state.ownUseMarkTimers.values()) clearManagedTimeout(timer);
      state.ownUseMarkTimers.clear();
      state.ownUseMarks.clear();
      ui.setOwnUseMarks?.(state, []);
      state.personalKey = key;
      state.personalStatus = nextIdentity ? "ready" : "signed_out";
      state.doc = freshDoc(state, locals, keepEdit);
    }
    requestRender();
  }

  function identityFrom(answer) {
    const returned = answer?.identity && typeof answer.identity === "object" ? answer.identity : answer;
    if (!answer?.ok || typeof returned?.learnerId !== "string" || !returned.learnerId.trim()
      || typeof returned?.origin !== "string" || !returned.origin.trim()) return null;
    return { learnerId: returned.learnerId, origin: returned.origin };
  }

  // What the person wrote before gloss started is theirs like anything typed
  // later: it waits one normal pause and goes out in one check.
  function adoptEarlySentences(state) {
    const early = new Set(state.earlySentences);
    state.earlySentences = [];
    const own = G.splitSentences(state.text).filter(({ text }) => early.has(text) && !state.editedSentences.has(text));
    if (!own.length) return false;
    rememberOwnSentences(state, own);
    state.intentRanges = mergeRanges([...state.intentRanges, ...own.map(({ start, end }) => ({ start, end }))]);
    state.editedAt ??= Date.now();
    state.checkDue ??= Date.now() + CHECK_PAUSE_MS;
    return true;
  }

  async function refreshIdentity(state) {
    if (!fieldStillValid(state)) return null;
    const request = ++statusRequest;
    const enabledGeneration = generation;
    let answer;
    try { answer = await sender({ type: "status" }); } catch { answer = EMPTY(); }
    if (request !== statusRequest || enabledGeneration !== generation || !fieldStillValid(state)) return null;
    const observed = identityFrom(answer);
    localDesktop = observed !== null && answer?.localDesktop === true;
    macOnly = answer?.macOnly === true;
    noApp = answer?.noApp === true;
    if (observed) {
      if (!sameIdentity(identity, observed)) {
        if (sameLocalPerson(identity, observed)) moveToAddress(observed);
        else clearPersonalState(observed);
      }
      connectionLost = false;
      // The status answer carries the text epoch; a newer one drops every
      // cloud answer and suggestion synchronously.
      observeTextEpoch(answer);
      observeSettingsRevision(answer);
      identityFresh = true;
      state.personalStatus = "ready";
      state.personalKey = identityKey(observed);
    } else {
      // Nothing is asked or counted until gloss answers again. Device-local
      // checks do not depend on this request.
      if (CONNECTION_ERRORS.has(state.checkError)) state.recheckOnConnect = true;
      const signedOut = answer?.error === "signed_out";
      if (!signedOut) loseConnection(NAMED_PROBLEMS.has(answer?.error) ? answer.error : "unavailable");
      else if (identity || fields.size) clearPersonalState(null);
      identityFresh = signedOut;
      if (signedOut) state.personalStatus = "signed_out";
      if (LOST_CONNECTION.has(state.personalStatus)) {
        state.reconnectUsed = false;
        scheduleReconnect();
      }
      requestRender();
      return null;
    }
    const expected = { learnerId: observed.learnerId, origin: observed.origin };
    const expectedKey = identityKey(expected);
    applySessionResults(state);
    for (const [decisionKey, { account, contentKey }] of [...unsentDismissals]) {
      if (account !== expectedKey) continue;
      unsentDismissals.delete(decisionKey);
      sendDismissal(state, decisionKey, contentKey);
    }
    connected(state);
    const early = adoptEarlySentences(state);
    scheduleNext();
    if (state.focusText !== null) {
      const textAtFocus = state.focusText;
      state.focusText = null;
      // The check on its way covers the sentences the person wrote.
      void requestMemoryLookup(state, textAtFocus, early);
    }
    void refreshTodayWords(state, expected);
    requestRender();
    return sameIdentity(identity, expected) ? expected : null;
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
    // One changed sentence at a time: text the person did not write, such as a
    // quoted letter, is no evidence and stays in the browser.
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
          intent: intentFor("human-edit"),
        });
        if (answer?.error === "texts_forgotten") {
          observeTextEpoch(answer);
          if (!Number.isInteger(answer?.textEpoch)) dropCloudWork();
          return;
        }
        if (!learningViewStillActive(state, viewGeneration) || !sameIdentity(identity, expected)
          || identityGeneration !== identityEpochAtStart) return;
        if (answer?.ok && responseIdentityMatches(answer, expected)) state.evidenceIds = answer.expressionIds ?? [];
      } catch { /* Continue only while the same field and learner still own this text. */ }
    }
  }

  // Words to learn come with the check of the text. The open Learning tab only
  // records which saved words the person wrote without help.
  async function recordOwnWriting(state) {
    if (state.applying || !isLearningViewActive(state)) return;
    const viewGeneration = ++state.learningGeneration;
    const expected = await refreshIdentity(state);
    if (!expected || !learningViewStillActive(state, viewGeneration) || !sameIdentity(identity, expected)) return;
    await sendEvidence(state, expected, viewGeneration);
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
    state.learningGeneration += 1;
  }

  function updatePanel(state) {
    if (!state || !fieldStillValid(state)) return;
    // Signed out, only what this device found is here, and it can be undone too.
    const shown = identityFresh || connectionLost;
    const all = shown ? state.doc.suggestions : state.doc.suggestions.filter(visibleWithoutIdentity);
    const counts = G.railIndicators(all, 0);
    const tab = state.activeTab;
    const suggestions = all.filter((suggestion) => G.tabForSuggestion(suggestion) === tab);
    const dismissedSuggestions = [...state.dismissedSuggestions.values()]
      .map((entry) => entry.suggestion)
      .filter((suggestion) => (shown || visibleWithoutIdentity(suggestion))
        && G.tabForSuggestion(suggestion) === tab
        && state.text.slice(suggestion.start, suggestion.end) === suggestion.original)
      .sort((left, right) => left.start - right.start || left.end - right.end);
    if (!dismissedSuggestions.length && !state.dismissedSuggestions.size) state.showDismissed = false;
    // Progress is plain text; every problem is one shared status line: a dot,
    // at most five words, one action and a "?" with the reason.
    let status = "";
    let statusLine = null;
    let statusActionTarget = "";
    let retryCheck = false;
    let retryIdentity = false;
    const problemLine = (problem, action = null, target = "") => {
      const line = G.statusLineFor?.(problem) ?? null;
      if (!line) return;
      statusLine = action ? { ...line, action } : line;
      statusActionTarget = target;
    };
    const notConnected = (code) => {
      const closed = code === "app_closed";
      problemLine({ kind: "not_connected", reason: CONNECTION_REASONS[code], canOpen: closed },
        closed ? null : { id: "retry", label: "Try again" }, closed ? "mac" : "");
      retryIdentity = !closed;
    };
    const setupProblem = (code) => {
      if (code === "provider_key_rejected") problemLine({ kind: "key_rejected", provider: state.aiSetupProvider }, null, "settings");
      else if (code === "provider_key_missing") problemLine({ kind: "key_missing" }, null, "settings");
      else if (code === "model_not_selected") problemLine({ kind: "no_model" }, null, "settings");
      else if (code === "builtin_model_unavailable") problemLine({ kind: "mac_model", reason: state.aiSetupReason ?? "" }, null, "writing-models");
    };
    // Why AI does not answer now; true when there is such a line.
    const aiProblem = () => {
      if (state.providerPause && state.providerPause.retryAt > Date.now()) {
        problemLine({
          kind: "paused",
          retryAtMs: state.providerPause.retryAt,
          fallbackConfigured: state.providerPause.fallbackConfigured,
          task: state.providerPause.task,
        }, null, "fallback");
      } else if (state.aiSetupFailure) setupProblem(state.aiSetupFailure);
      else if (state.checkError === "paused") problemLine({ kind: "ai_off" });
      else if (state.checkError) {
        problemLine({ kind: "check_failed", reason: state.aiSetupReason ?? CHECK_REASONS[state.checkError] });
        retryCheck = true;
      }
      return statusLine !== null;
    };
    if (tab === "checks" && state.localStatus === "pending") status = "Checking this field on your device…";
    else if (tab === "checks" && state.localStatus === "unavailable") problemLine({ kind: "device_unavailable" });
    else if (UPDATE_NEEDED.has(state.personalStatus)) {
      problemLine({ kind: "update", target: state.personalStatus });
      retryIdentity = true;
    } else if (!identityFresh && CONNECTION_REASONS[state.personalStatus]) notConnected(state.personalStatus);
    else if (!identityFresh) status = "Checking your account…";
    else if (tab !== "checks" && state.personalStatus === "signed_out") problemLine({ kind: "signed_out" }, null, "sign-in");
    else aiProblem();
    const statusAction = () => {
      const [again, account, target] = [retryCheck, retryIdentity, statusActionTarget];
      return () => {
        // A deliberate retry repeats the check that failed, no more than that.
        if (again && CONNECTION_ERRORS.has(state.checkError)) {
          state.recheckOnConnect = true;
          state.retryOnConnect = true;
          void refreshIdentity(state);
        } else if (again) checkOwnSentences(state, state.wholeCheckFailed, true);
        else if (account) void refreshIdentity(state);
        else if (target) void sender({ type: "open", target });
      };
    };
    const lasting = () => (statusLine && statusLine.severity !== "good" ? statusLine : null);
    const tabLine = statusLine;
    const runTabAction = statusAction();
    // The badge and the card name the problem whatever tab is open, so a
    // correction from this device is not taken for everything AI has to say.
    if (!lasting() && identityFresh) aiProblem();
    state.problem = lasting();
    state.runProblemAction = statusAction();
    state.problemDot = state.problem !== null;
    statusLine = tabLine;
    reportProblemDot(state.problemDot);
    const empty = tab === "checks"
      ? "No local suggestions on this field."
      : tab === "ai"
        ? "No wording suggestions for this text."
        : "No words for this text yet.";
    if (state.fixAllUndo && state.fixAllUndo.texts.at(-1) !== state.text) clearFixAllUndo(state);
    if (state.dismissUndo && state.dismissUndo.text !== state.text) clearDismissUndo(state);
    const checking = fixesChecking(state);
    state.compactItems = buildCompactItems(state, all, checking);
    // The shared core decides which rows the bulk action covers; the panel
    // only renders the ids it is given.
    const fixAllIds = G.fixAllCandidates(state.text, all.filter((item) => !checking(item)))
      .map((item) => item?.id ?? item).filter((id) => typeof id === "string");
    const dismissedAll = [...state.dismissedSuggestions.values()]
      .map((entry) => entry.suggestion)
      .filter((suggestion) => (shown || visibleWithoutIdentity(suggestion))
        && state.text.slice(suggestion.start, suggestion.end) === suggestion.original)
      .sort((left, right) => left.start - right.start || left.end - right.end);
    const lastAction = !shown ? null : state.fixAllUndo ? { kind: "fixed", count: state.fixAllUndo.count }
      : state.dismissUndo ? { kind: "dismissed", count: state.dismissUndo.count } : null;
    const unanswered = unansweredByAi(state);
    const settled = identityFresh && Boolean(identity) && !statusLine && unanswered !== "waiting";
    // A sentence AI could not answer for stays unchecked after the problem is over.
    const unchecked = settled && state.checkSession.hasFailed?.(state.text) === true;
    const aiWaits = settled && (unchecked
      || state.checkSession.waitsForPerson(state.text, (sentence) => state.editedSentences.has(sentence.text)));
    const heldBack = identityFresh && Boolean(identity) && state.checkSession.holdsBack?.(state.text) === true;
    const leftAlone = heldBack || !settled ? "" : state.checkSession.uncheckedNote?.(state.text) ?? "";
    const short = settled ? state.checkSession.tooShort?.(state.text) ?? null : null;
    const checksNotice = short === "some" ? SHORT_LINES_NOTE : "";
    const canCheckAll = !statusLine && !aiWaits && (unanswered === "untouched" || unanswered === "changes_only");
    panel.render({
      tab,
      counts,
      compactItems: state.compactItems,
      fixAllIds,
      suggestions,
      dismissedSuggestions,
      dismissedAll,
      showDismissed: shown && state.showDismissed,
      scanning: state.localStatus === "pending" || (identityFresh && beingChecked(state) && state.checkSession.pending(state.text, (sentence) => mayLeave(state, sentence)).length > 0),
      lastAction,
      waiting: unanswered === "waiting" && !statusLine,
      notChecked: statusLine?.reason ?? (unanswered === "signed_out" ? (macOnly ? MAC_ONLY_NOTE : noApp ? NO_APP_NOTE : G.statusLineFor?.({ kind: "signed_out" })?.reason)
        : aiWaits ? "" : unanswered === "untouched" ? UNTOUCHED_NOTE : unanswered === "changes_only" ? CHANGES_ONLY_NOTE
          : unchecked ? G.AI_OFF_NOTE : leftAlone || (short === "all" && !heldBack ? TOO_SHORT_NOTE : "")),
      heldBack,
      canCheckAll,
      aiWaits,
      checksNotice,
      todayWords: identityFresh ? todayFor(identity)?.words ?? [] : [],
      todayStatus: identityFresh && todayFor(identity) ? "ready" : "unavailable",
      status,
      statusLine,
      problem: state.problemDot === true,
      problemLine: state.problem ?? null,
      empty: !identityFresh || statusLine || suggestions.length || dismissedSuggestions.length ? "" : empty,
      canUndo: shown && G.canUndo?.(state.doc) === true,
      undoFixAll: shown && state.fixAllUndo ? { count: state.fixAllUndo.count } : null,
      applying: Boolean(state.applying || state.fixingAll),
    }, {
      onStatusAction: runTabAction,
      onCheckAll: () => checkWholeText(state),
      onCheckAi: () => checkWaitingText(state),
      onSetup: () => void sender({ type: "open", target: "settings" }),
      onOpen: () => void refreshIdentity(state),
      onClose: () => {
        invalidatePanelWork(state);
        if (applyCard?.state === state) closeCard();
        ui.hideSentenceHighlight?.();
      },
      onTab: (next) => {
        const previous = state.activeTab;
        if (previous !== next) invalidatePanelWork(state);
        state.activeTab = next;
        requestRender();
        if (next === "learning") void recordOwnWriting(state);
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
      wordsRect: (id) => rowWordsRect(state, id),
      onAddToDictionary: (id) => void addToDictionary(state, id),
      onFixAll: (ids) => void fixAll(state, ids),
      onUndoFixAll: () => void undoFixAll(state),
    });
  }

  // Why an empty window may not claim that all is good although nothing went
  // wrong: the answer is still on its way, there is no account to ask, or part
  // of the text was in the field before the person changed anything.
  function unansweredByAi(state) {
    if (state.localStatus === "pending") return "waiting";
    if (!identityFresh) return NAMED_PROBLEMS.has(state.personalStatus) ? null : "waiting";
    if (!identity) return "signed_out";
    if (state.checkError === "paused") return null;
    const open = state.checkSession.pending(state.text, (sentence) => sentenceReady(sentence, null, 0));
    if (!open.length) return null;
    if (state.checkDue !== undefined || beingChecked(state)) return "waiting";
    const own = (sentence) => state.editedSentences.has(sentence.text);
    return G.splitSentences(state.text).some(own) && !open.some((range) => own({ text: state.text.slice(range.start, range.end) }))
      ? "changes_only" : "untouched";
  }

  // Sentences whose AI check is running right now: a dashed grey underline
  // and a card that says the sentence is being checked.
  function checkingSentences(state) {
    if (!identityFresh || !identity || !beingChecked(state) || checkPausedUntil > Date.now()) return [];
    return state.checkSession.pending(state.text, (sentence) => mayLeave(state, sentence)).map(({ start, end }) => ({
      id: `checking:${start}:${end}`, checking: true, start, end, original: state.text.slice(start, end),
    }));
  }

  // Underlines by kind: corrections, AI suggestions, words to learn, and the
  // sentences still being checked.
  function measureState(state, moved) {
    const visible = accountShown() ? state.doc.suggestions : state.doc.suggestions.filter(visibleWithoutIdentity);
    // A quiet hint waits in the list and has no line.
    const suggestions = [...visible.filter((suggestion) => !suggestion.quiet), ...checkingSentences(state)];
    return Geometry.measureAll(state.field, state.snapshot, suggestions, moved)
      .map((rects, index) => ({
        suggestion: suggestions[index], rects,
        kind: suggestions[index].checking ? "waiting" : G.suggestionKind(suggestions[index]),
      }))
      .filter((mark) => mark.rects?.length)
      .sort((a, b) => Number(b.kind === "correction") - Number(a.kind === "correction"));
  }

  // True once the extension was reloaded or removed under this page.
  function orphaned() {
    const api = globalThis.GlossExtensionApi?.api;
    return Boolean(api) && !api.runtime?.id;
  }

  // `moved`: the page scrolled or changed around the fields, nothing else.
  function requestRender(moved = false) {
    if (enabled && orphaned()) {
      setEnabled(false);
      return;
    }
    if (moved !== true) {
      onlyMoved = false;
      updateWatch();
    }
    if (!enabled || document.hidden || renderFrame) return;
    renderFrame = requestAnimationFrame(render);
  }

  function render() {
    renderFrame = 0;
    const moved = onlyMoved;
    onlyMoved = true;
    for (const state of [...fields.values()]) {
      if (!fieldStillValid(state)) {
        untrack(state);
        continue;
      }
      state.marks = enabled ? measureState(state, moved) : [];
      // Paint the red fix over the blue sentence where they intersect.
      const paintOrder = [...state.marks].sort((a, b) => Number(a.kind === "correction") - Number(b.kind === "correction"));
      ui.setLines(state, paintOrder.flatMap((mark) => mark.rects.map((rect) => ({ rect, kind: mark.kind }))));
      ui.setOwnUseMarks?.(state, enabled ? measureOwnUseMarks(state) : []);
    }
    if (applyCard && !applyCard.state.marks.some((mark) => applyCard.suggestion.sentenceGroup
      ? applyCard.suggestion.memberIds.includes(mark.suggestion.id)
      : mark.suggestion.id === applyCard.suggestion.id) && !followRecheck(applyCard) && !showReplacement(applyCard)) closeCard();
    if (active && !moved && !typingInLongText(active)) updatePanel(active);
    panel.position?.();
  }

  // The id of a finding holds its place in the text, so a recheck after an
  // edit above finds the same mistake under a new id. The open card stays.
  function followRecheck(open) {
    const { suggestion } = open;
    if (suggestion.sentenceGroup || suggestion.checking) return false;
    const same = open.state.marks.find(({ suggestion: found }) => found.start === suggestion.start && found.end === suggestion.end
      && found.origin === suggestion.origin && G.suggestionKey(found) === G.suggestionKey(suggestion));
    if (!same) return false;
    open.suggestion = { ...suggestion, id: same.suggestion.id };
    return true;
  }

  // An answer can put another finding in place of the one on the open card, as
  // when AI corrects more words around a misspelling. The text and the pointer
  // stayed as they were, so the card goes on with the finding that is there now.
  function showReplacement(open) {
    const { state, suggestion } = open;
    if (!pointer || state.text !== open.text) return false;
    const hit = hitTest(pointer.x, pointer.y);
    if (!hit || hit.state !== state || hit.suggestion.checking
      || hit.suggestion.start >= suggestion.end || hit.suggestion.end <= suggestion.start) return false;
    openCard(state, hit.suggestion, hit.rect);
    return applyCard !== null && applyCard !== open;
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

  // The row of one suggestion in the shared core's list: a sentence row
  // bundling a model rewrite, or the word row itself. The core decides;
  // the controller never regroups.
  function checkRowFor(state, suggestion) {
    if (!suggestion) return null;
    const visible = accountShown() ? state.doc.suggestions : state.doc.suggestions.filter(visibleWithoutIdentity);
    let rows = [];
    try {
      rows = G.buildCheckRows(state.text, visible);
    } catch {
      return null;
    }
    return rows.find((row) => row.id === suggestion.id)
      ?? rows.find((row) => row.group && row.memberIds.includes(suggestion.id))
      ?? null;
  }

  // Whose suggestion is this? Writing it into the field needs no connection, so
  // while gloss does not answer the account it named last counts.
  async function confirmAccount(state) {
    return await refreshIdentity(state) !== null || connectionLost;
  }

  async function applySentenceGroup(state, grouped) {
    if (!fieldStillValid(state) || state.applying) return false;
    const members = state.doc.suggestions.filter((item) => grouped.memberIds.includes(item.id));
    if (!members.length) return false;
    for (const member of members) {
      if (member.source === "ai" && !state.suggestionsContext.get(member.id)?.identityKey) return false;
    }
    if (!await confirmAccount(state) || !fieldStillValid(state)) return false;
    const before = readCurrent(state);
    if (!before || before.text !== state.doc.text) return false;
    if (before.text.slice(grouped.sentenceStart, grouped.sentenceEnd) !== grouped.original) return false;
    const actionGeneration = identityGeneration;
    const actionEpoch = textEpoch;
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
    const groupContextToken = members.map((member) => state.suggestionsContext.get(member.id)?.contextToken).find(Boolean) ?? null;
    let next = state.doc;
    for (const member of members) {
      // An accepted wording counts like any other accepted fix.
      sendDecision(state, member, "accepted", state.suggestionsContext.get(member.id));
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
    keepOwnAfterFix(state, before.text, after.text, { start: grouped.sentenceStart, end: grouped.sentenceEnd });
    state.doc = { ...next, suggestions: rebased, text: after.text };
    state.text = after.text;
    state.checkSession.observe(state.fieldId, after.text, "fix");
    state.snapshot = after;
    closeCard();
    scheduleLocal(state);
    if (actionGeneration === identityGeneration && actionEpoch === textEpoch) {
      const edits = members.map(({ start, end, replacement }) => ({ start, end, replacement })).sort((a, b) => a.start - b.start);
      deriveAndPostApplied(state, before.text, after.text, edits, { post: "known", contextToken: groupContextToken });
    }
    scheduleAutoCheck(state);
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
    // Dismiss on a sentence fix also ends its card, whatever else is under it.
    if (applyCard?.state === state && applyCard.suggestion.memberIds?.some((id) => present.includes(id))) closeCard();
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

  // The rows come from the shared core: word rows for word fixes, one
  // sentence row only for a model rewrite. The controller only marks rows
  // whose sentence is being checked again.
  function buildCompactItems(state, suggestions, checking) {
    return G.buildCheckRows(state.text, suggestions).map((row) => ({
      id: row.id,
      tab: row.tab,
      group: row.group,
      // The shared core already added the words around a word fix.
      suggestion: markChecking(state, row.suggestion, checking),
    }));
  }

  // An AI fix in a sentence whose AI check is running again (the sentence
  // changed elsewhere) is not confirmed yet: it shows, but neither the card
  // nor the window lets it be accepted until the answer arrives.
  function aiFixChecking(state, view) {
    return fixesChecking(state)(view);
  }

  // The same question for many fixes of one text, which is read once.
  function fixesChecking(state) {
    let waiting = null;
    let sentences = null;
    return (view) => {
      if (!view || view.source !== "ai" || !identityFresh || !identity) return false;
      const start = view.sentenceGroup ? view.sentenceStart : view.start;
      const end = view.sentenceGroup ? view.sentenceEnd : view.end;
      if (!Number.isInteger(start) || !Number.isInteger(end)) return false;
      waiting ??= checkPausedUntil > Date.now() ? [] : state.checkSession.pending(state.text, (sentence) => mayLeave(state, sentence));
      if (!waiting.length) return false;
      sentences ??= G.splitSentences(state.text);
      const scope = sentences.find((part) => part.start <= start && end <= part.end) ?? { start, end };
      return waiting.some((part) => part.start < scope.end && scope.start < part.end);
    };
  }

  function markChecking(state, view, checking = fixesChecking(state)) {
    return checking(view) ? { ...view, checking: true } : view;
  }

  function withSentenceContext(state, suggestion) {
    return G.checkRowContext(state.text, suggestion);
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
    ui.showSentenceHighlight?.(rowRects(state, item), G.suggestionKind(target));
  }

  // The box around the words of one row, or null while they are not on screen.
  function rowWordsRect(state, id) {
    if (!fieldStillValid(state)) return null;
    const rects = rowRects(state, compactItemById(state, id)) ?? [];
    if (!rects.length) return null;
    return {
      left: Math.min(...rects.map((rect) => rect.left)),
      top: Math.min(...rects.map((rect) => rect.top)),
      right: Math.max(...rects.map((rect) => rect.left + rect.width)),
      bottom: Math.max(...rects.map((rect) => rect.top + rect.height)),
    };
  }

  function rowRects(state, item) {
    const target = item?.suggestion;
    if (!target) return null;
    const range = item.group && target.sentenceStart !== undefined
      ? { start: target.sentenceStart, end: target.sentenceEnd }
      : { start: target.start, end: target.end };
    return Geometry.measure(state.field, state.snapshot, range) ?? null;
  }

  function openCard(state, suggestion, rect, { focus = false } = {}) {
    if (!fieldStillValid(state) || (!accountShown() && !visibleWithoutIdentity(suggestion))) return;
    const grouped = suggestion.checking === true
      ? suggestion : markChecking(state, checkRowFor(state, suggestion)?.suggestion ?? withSentenceContext(state, suggestion));
    const cardId = grouped.sentenceGroup ? grouped.id : suggestion.id;
    if (applyCard?.suggestion.id === cardId && applyCard.state === state) {
      if (focus) ui.focusCard?.();
      return;
    }
    const opened = { state, suggestion: grouped, text: state.text };
    applyCard = opened;
    const detail = G.localDetailsText?.(grouped);
    // Only a sentence with a fix is tinted; a sentence still being checked
    // keeps its dashed line and no tint, as nothing is wrong with it yet.
    const sentenceRects = grouped.sentenceGroup && grouped.sentenceStart !== undefined
      ? Geometry.measure(state.field, state.snapshot, { start: grouped.sentenceStart, end: grouped.sentenceEnd }) ?? null
      : null;
    const common = {
      hover: () => undefined,
      details: detail && identityFresh && identity ? async () => {
        const expected = { learnerId: identity.learnerId, origin: identity.origin };
        const generationAtSend = identityGeneration;
        const epochAtSend = textEpoch;
        const result = await sender({
          type: "proofread-details", ...detail, knownEpoch: epochAtSend, expectedIdentity: expected,
        });
        if (applyCard !== opened || !fieldStillValid(state) || state.text !== opened.text
          || generationAtSend !== identityGeneration || textEpoch !== epochAtSend
          || !sameIdentity(identity, expected)) return null;
        observeTextEpoch(result);
        return result?.ok ? result.details : null;
      } : null,
      status: state.problem ?? null,
      statusAction: () => state.runProblemAction?.(),
      close: (options) => closeCard(options),
      // A card closed from the keyboard hands focus back to its field.
      returnFocus: () => {
        if (!fieldStillValid(state)) return;
        try { state.element.focus({ preventScroll: true }); } catch { /* The page may refuse focus. */ }
      },
    };
    const seeMore = () => {
      closeCard({ restoreFocus: false });
      updatePanel(state);
      panel.showInList?.(opened.suggestion.id);
    };
    let handlers;
    if (suggestion.checking === true) {
      // The model answer for this sentence is on its way: nothing to accept.
      handlers = common;
    } else if (grouped.origin === "learning") {
      const word = suggestion.replacement || suggestion.original;
      handlers = {
        ...common,
        apply: () => {
          if (!state.fixingAll) void acceptDecision(state, opened.suggestion.id);
        },
        dismiss: () => dismissDecision(state, [opened.suggestion.id]),
        openWords: () => void sender({ type: "open", target: "words" }),
        listen: (button) => panel.pronounce?.(word, button),
        listenAvailable: panel.canPronounce?.(word) === true,
        seeMore,
      };
    } else {
      handlers = {
        ...common,
        apply: (replacement) => {
          if (state.fixingAll) return;
          void acceptDecision(state, grouped.sentenceGroup ? grouped : opened.suggestion.id, replacement);
        },
        addToDictionary: () => void addToDictionary(state, opened.suggestion.id),
        dismiss: () => dismissDecision(state, grouped.sentenceGroup ? grouped.memberIds : [opened.suggestion.id]),
        seeMore,
      };
    }
    ui.showCard(rect, grouped, handlers, { focus, avoid: () => panel.widgetBounds?.() });
    // After the card: opening a card first closes the previous one together
    // with its sentence highlight.
    ui.showSentenceHighlight?.(sentenceRects, G.suggestionKind(grouped));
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
    if (textEpoch > 0 && event.isTrusted) {
      explicitSentence(state, offset);
    }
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

  // After a successful write: derive the stored answers through the edit so
  // the corrected sentence needs no model call. Send only previously checked
  // and authorized source sentences so the engine can derive the same answer.
  function deriveAndPostApplied(state, beforeText, afterText, edits, { post = "never", contextToken = null } = {}) {
    let derived = false;
    for (const flight of flights) if (flight.state === state) flight.written.push({ before: beforeText, after: afterText, edits });
    try { derived = state.checkSession.derive?.(beforeText, afterText, edits) === true; } catch { derived = false; }
    if (derived) applySessionResults(state);
    if (post !== "never") postAppliedFixes(state, beforeText, edits, { requireKnown: post === "known", contextToken });
    return derived;
  }

  function sessionKnowsSentence(state, sentenceText) {
    try { return state.checkSession.cacheSummary(sentenceText).hits > 0; } catch { return false; }
  }

  function postAppliedFixes(state, beforeText, edits, { requireKnown = false, contextToken = null } = {}) {
    if (!identity || !identityFresh) return;
    const sentences = G.splitSentences ? G.splitSentences(beforeText) : [];
    const occurrences = new Map();
    for (const sentence of sentences) {
      const occurrence = occurrences.get(sentence.text) ?? 0;
      occurrences.set(sentence.text, occurrence + 1);
      const rel = [];
      for (const edit of edits) {
        if (edit.start < sentence.start || edit.end > sentence.end) continue;
        rel.push({
          start: edit.start - sentence.start,
          end: edit.end - sentence.start,
          replacement: edit.replacement,
        });
      }
      if (!rel.length) continue;
      // A local fix posts only when the session knows this exact source
      // sentence and the epoch authorization still covers this occurrence;
      // an unknown source sends no text at all.
      if (!sentenceAuthorized(state, sentence) || (requireKnown && !sessionKnowsSentence(state, sentence.text))) continue;
      const token = contextToken ?? state.checkSentenceTokens.get(sentence.text) ?? state.doc.suggestions
        .filter((item) => item.source === "ai" && item.start < sentence.end && sentence.start < item.end)
        .map((item) => state.suggestionsContext.get(item.id)?.contextToken)
        .find(Boolean) ?? null;
      const expected = { learnerId: identity.learnerId, origin: identity.origin };
      const generationAtSend = identityGeneration;
      void Promise.resolve(sender({
        type: "check-memory.applied",
        before: sentence.text,
        edits: rel,
        sourceOccurrence: occurrence,
        fieldId: state.fieldId,
        ...(token ? { contextToken: token } : {}),
        knownEpoch: textEpoch,
        ...(lastSettingsRevision ? { settingsRevision: lastSettingsRevision } : {}),
        expectedIdentity: expected,
      })).then((answer) => {
        if (!fieldStillValid(state) || identityGeneration !== generationAtSend || !sameIdentity(identity, expected)) return;
        observeTextEpoch(answer);
        observeSettingsRevision(answer);
      }, () => undefined);
    }
  }

  function postDismissal(state, suggestion) {
    const key = suggestion?.decisionKey;
    if (typeof key !== "string" || !key || !identity || suggestion.source !== "ai") return;
    state.checkSession.dismiss?.(key);
    sendDismissal(state, key, G.suggestionKey(suggestion));
  }

  function sendDismissal(state, key, contentKey) {
    const expected = { learnerId: identity.learnerId, origin: identity.origin };
    const generationAtSend = identityGeneration;
    void Promise.resolve(sender({
      type: "check-memory.dismiss",
      decisionKey: key,
      knownEpoch: textEpoch,
      expectedIdentity: expected,
    })).then((answer) => {
      // Only a lost connection is worth another try, once the account is back.
      if (answer?.ok || !LOST_CONNECTION.has(answer?.error)) unsentDismissals.delete(key);
      else if (state.refused.has(contentKey)) unsentDismissals.set(key, { account: identityKey(expected), contentKey });
      if (!fieldStillValid(state) || identityGeneration !== generationAtSend || !sameIdentity(identity, expected)) return;
      observeTextEpoch(answer);
      observeSettingsRevision(answer);
    }, () => undefined);
  }

  function sendDecision(state, suggestion, decision, context) {
    if (suggestion.source !== "ai" || !context || !fieldStillValid(state) || !identity
      || context.fieldId !== state.fieldId || context.identityKey !== identityKey(identity)
      || !context.contextToken || !context.textHash) return;
    const expected = { learnerId: identity.learnerId, origin: identity.origin };
    const generationAtSend = identityGeneration;
    void Promise.resolve(sender({
      type: "decide",
      // The server acknowledges the suggestion it sent: prefer the remote id
      // from the check result when the core kept one.
      id: suggestion.remoteId ?? suggestion.id,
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
    state.refused.delete(dismissedKey);
    state.restored.add(dismissedKey);
    // A correction that is back holds the AI wording of its sentence again.
    if (accountShown() && suggestion.source === "local") applySessionResults(state);
    if (suggestion.decisionKey) unsentDismissals.delete(suggestion.decisionKey);
    storeDismissal(state, "forget", dismissedKey);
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
    const key = G.suggestionKey(suggestion);
    state.refused.set(key, !visibleWithoutIdentity(suggestion));
    state.restored.delete(key);
    storeDismissal(state, "remember", key);
    state.doc = G.editorReducer(state.doc, { type: "dismiss", id });
    state.suggestionsContext.delete(id);
    if (applyCard?.suggestion.id === id) closeCard();
    postDismissal(state, suggestion);
    sendDecision(state, suggestion, "rejected", context);
    if (accountShown() && suggestion.source === "local") applySessionResults(state);
    requestRender();
  }

  async function applySuggestion(state, id, replacementOverride) {
    if (!fieldStillValid(state) || state.applying) return;
    let suggestion = state.doc.suggestions.find((item) => item.id === id);
    if (!suggestion) return;
    if (replacementOverride !== undefined
      && (suggestion.source !== "local" || !suggestion.candidates?.includes(replacementOverride))) return;
    if (replacementOverride !== undefined) suggestion = { ...suggestion, replacement: replacementOverride };
    let context = state.suggestionsContext.get(id);
    if (suggestion.source === "ai") {
      if (!context?.identityKey) return;
      if (!await confirmAccount(state) || !fieldStillValid(state)) return;
      suggestion = state.doc.suggestions.find((item) => item.id === id);
      context = state.suggestionsContext.get(id);
      if (suggestion?.source !== "ai" || context?.identityKey !== identityKey(identity)) return;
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
      textEpoch,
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
      // Words typed while the change was on its way are the person's own.
      void reportOwnUse(state, ownUseMatches(state));
      requestRender();
      if (state.activeTab === "learning") void recordOwnWriting(state);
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
    keepOwnAfterFix(state, before.text, after.text, suggestion);
    state.doc = next;
    shiftDismissedSuggestionsAfterApply(state, suggestion, before.text, after.text);
    state.pendingApply = null;
    state.text = after.text;
    state.checkSession.observe(state.fieldId, after.text, "fix");
    state.snapshot = after;
    state.suggestionsContext.delete(id);
    closeCard();
    if (context) sendDecision(state, suggestion, "accepted", context);
    scheduleLocal(state);
    if (pendingApply.identityGeneration === identityGeneration && pendingApply.textEpoch === textEpoch) {
      deriveAndPostApplied(state, before.text, after.text,
        [{ start: suggestion.start, end: suggestion.end, replacement: suggestion.replacement }],
        { post: "known", contextToken: context?.contextToken ?? null });
    }
    // An apply never schedules a model check: sentences the derive could not
    // cover stay pending for the next natural typing pause.
    scheduleAutoCheck(state);
    void reportOwnUse(state, ownUseMatches(state));
    requestRender();
    if (state.activeTab === "learning") void recordOwnWriting(state);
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
  async function replacementRaisesNewFinding(state, suggestion) {
    const text = state.text;
    const fieldId = state.fieldId;
    const safe = await G.verifyLocalFix(text, suggestion, state.doc.suggestions, async (fragment) => {
      let answer;
      try {
        answer = await sender({ type: "local-check", fieldId, text: fragment });
      } catch {
        return null;
      }
      return answer?.ok && answer.fieldId === fieldId && answer.text === fragment && Array.isArray(answer.suggestions)
        ? answer.suggestions : null;
    });
    return !safe || !fieldStillValid(state) || state.fieldId !== fieldId || state.text !== text;
  }

  async function fixAll(state, ids) {
    if (!fieldStillValid(state) || state.applying || state.fixingAll || !Array.isArray(ids)) return;
    const wanted = new Set(ids);
    const targets = G.fixAllCandidates(state.text, state.doc.suggestions.filter((item) => !aiFixChecking(state, item)))
      .filter((item) => wanted.has(item.id))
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
        const keepCaret = F.selectionKeeper(state.field, readCurrent(state));
        let undone = false;
        try { undone = F.undo(state.field); } catch { undone = false; }
        const landed = await settledText(state, texts[step - 1]);
        if (!undone || landed !== texts[step - 1]) break;
        keepCaret(diff(texts[step], texts[step - 1]));
        step -= 1;
      }
      if (step === texts.length - 1 && readCurrent(state)?.text === texts.at(-1)) await restoreOriginals(state, texts);
    } finally {
      state.fixingAll = false;
    }
    if (!fieldStillValid(state)) return;
    syncText(state);
    requestRender();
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
      if (after) {
        try { state.checkSession.derive?.(texts[step], after.text, [{ start: change.start, end: change.newEnd, replacement: texts[step - 1].slice(change.start, change.oldEnd) }]); } catch { /* local undo only */ }
        applySessionResults(state);
      }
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
    const looked = refresh || local || active !== state;
    if (active !== state) {
      const left = active;
      closeCard();
      active = state;
      state.leaving = false;
      leaveField(left);
      invalidatePanelWork(left);
      panel.setField(state.element);
    }
    const caret = F.selectionOffset(state.field, state.snapshot);
    if (Number.isInteger(caret)) state.lastCaret = caret;
    ui.setNotice(null);
    // While the person types here, the next frame redraws the window once.
    if (looked) updatePanel(state);
    if (refresh) {
      state.entered = true;
      state.focusText = state.text;
      void refreshIdentity(state).then((current) => {
        if (!current || active !== state || !fieldStillValid(state)) return;
        if (state.activeTab === "learning" && panel.isOpen()) void recordOwnWriting(state);
      });
    }
    if (local) scheduleLocal(state);
    // Activation never arms the model: it asks memory once for unanswered
    // sentences the person changed; only a text change or an explicit action
    // sends a model check.
  }

  function onFocus(event) {
    const target = asElement(event);
    if (!target || panel.isOwnNode(target) || ui.isOwnNode(target)) return;
    const unsupported = F.unsupportedEditorIn(target);
    if (unsupported) {
      const left = active;
      active = null;
      leaveField(left);
      closeCard();
      panel.setField(null);
      ui.setNotice("writing");
      return;
    }
    const state = stateFor(target);
    if (!state) {
      const left = active;
      active = null;
      leaveField(left);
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
      const left = active;
      active = null;
      leaveField(left);
      closeCard();
      panel.setField(null);
      ui.setNotice(null);
    }, 0);
  }

  // A page can fill in text without an input event, such as a mail page that
  // opens a shortened quote. It is taken in before the person's own edit, so
  // the edit covers only what they changed.
  function absorbPageText(state, snapshot) {
    if (state.applying || state.composing || snapshot.text === state.text) return;
    const change = diff(state.text, snapshot.text);
    // Editors that handle Enter themselves report nothing. The pieces of the
    // person's own sentence are still theirs.
    if (onlyLineBreaks(state.text, snapshot.text, change)) {
      rememberEdit(state, snapshot, false, null, true);
      return;
    }
    for (const { start, end } of sentencesTouched(state.text, snapshot.text, change)) {
      const sentence = snapshot.text.slice(start, end);
      // An editor's own undo brings back a sentence the person wrote.
      if (!state.editedSentences.has(sentence)) state.pageSentences.add(sentence);
    }
    rememberEdit(state, snapshot, false);
  }

  // How long after the person's key press an editor may still draw its result.
  const EDITOR_DRAW_MS = 1_000;

  // Whether the new text is what the person's own input asked for. The page
  // cancelled that input and wrote the text itself, so it must add nothing the
  // person did not type or paste.
  function madeByPerson(input, before, after) {
    if (!input?.trusted || input.text !== before || input.epoch !== textEpoch
      || Date.now() - input.at > EDITOR_DRAW_MS || typeof input.type !== "string") return false;
    const change = diff(before, after);
    const plain = (text) => text.replace(/\s+/gu, " ");
    const added = plain(after.slice(change.start, change.newEnd));
    if (input.type.startsWith("delete")) return added === "";
    if (["insertParagraph", "insertLineBreak"].includes(input.type)) return added.trim() === "";
    return typeof input.data === "string" && added !== "" && plain(input.data).includes(added);
  }

  // Takes in text that arrived without an input event: an editor library that
  // writes the person's typing itself, its own undo, or text from the page.
  function takeUnreportedText(state, snapshot) {
    if (state.applying || state.fixingAll || state.composing || snapshot.text === state.text) return;
    const input = state.pendingInput;
    state.pendingInput = null;
    const typed = inputTypeAllowed(input?.type);
    if (!madeByPerson(input, state.text, snapshot.text) || !(typed || CHECKED_NOT_TYPED.has(input.type))) {
      absorbPageText(state, snapshot);
      return;
    }
    const at = F.selectionOffset(state.field, snapshot);
    const authorized = Number.isInteger(input.caret) && Number.isInteger(at)
      && G.attributedTextChange?.(state.text, snapshot.text, { start: input.caret, end: input.caret }, at, input.type);
    rememberEdit(state, snapshot, typed, authorized || null, true, input.type);
  }

  function syncText(state) {
    const snapshot = readCurrent(state);
    if (snapshot) takeUnreportedText(state, snapshot);
  }

  // After the input event of the same key press, which knows more.
  function scheduleSync(state, delay = 0) {
    if (state.syncTimer) return;
    state.syncTimer = scheduleManaged(() => {
      state.syncTimer = 0;
      // A fix or a composition reads the text itself; look again after it.
      if (state.applying || state.fixingAll || state.composing) scheduleSync(state, 100);
      else syncText(state);
    }, delay, () => { state.syncTimer = 0; });
  }

  function onBeforeInput(event) {
    const target = asElement(event);
    if (!target || panel.isOwnNode(target) || ui.isOwnNode(target)) return;
    const state = stateFor(target);
    if (!state || state.composing) return;
    const snapshot = readCurrent(state);
    if (!snapshot) return;
    takeUnreportedText(state, snapshot);
    const caret = F.selectionOffset(state.field, snapshot);
    // An editor may draw several fast letters at once.
    const waiting = state.pendingInput;
    const undrawn = waiting?.trusted && waiting.type === "insertText" && event.inputType === "insertText"
      && waiting.text === snapshot.text && Date.now() - waiting.at <= EDITOR_DRAW_MS ? waiting.data ?? "" : "";
    state.pendingInput = {
      type: event.inputType, trusted: event.isTrusted === true, caret,
      text: snapshot.text, epoch: textEpoch, at: Date.now(),
      data: typeof event.data === "string" ? undrawn + event.data : event.dataTransfer?.getData?.("text/plain") ?? null,
    };
  }

  // Editor libraries insert a paste themselves, with no input event at all. In
  // other fields the `beforeinput` that follows replaces this.
  function onPaste(event) {
    const target = asElement(event);
    if (event.isTrusted !== true || !target || panel.isOwnNode(target) || ui.isOwnNode(target)) return;
    const state = stateFor(target);
    if (!state || state.composing || state.field.kind !== "editable") return;
    const snapshot = readCurrent(state);
    if (!snapshot) return;
    takeUnreportedText(state, snapshot);
    state.pendingInput = {
      type: "insertFromPaste", trusted: true, caret: F.selectionOffset(state.field, snapshot),
      text: snapshot.text, epoch: textEpoch, at: Date.now(), data: event.clipboardData?.getData("text/plain") ?? null,
    };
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
    // A field that only now grew tall enough was not looked at on focus.
    const grown = !state.entered;
    activate(state, { refresh: grown, local: grown });
    const snapshot = readCurrent(state);
    if (!snapshot) return;
    if (state.composing || event.isComposing === true) {
      if (state.composing) state.composing.latest = snapshot;
      return;
    }
    const prior = state.pendingInput;
    const type = typeof event.inputType === "string" && event.inputType ? event.inputType : prior?.type;
    const trusted = event.isTrusted === true || (prior?.trusted === true && event.isTrusted !== false);
    state.pendingInput = null;
    const at = F.selectionOffset(state.field, snapshot);
    const authorized = event.isTrusted === true && prior?.trusted && prior.type === type &&
      prior.epoch === textEpoch && prior.text === state.text && Number.isInteger(prior.caret) && Number.isInteger(at) &&
      G.attributedTextChange?.(state.text, snapshot.text, { start: prior.caret, end: prior.caret }, at, type);
    const typed = trusted && inputTypeAllowed(type);
    // Text the person pasted or dropped in, or a sentence they cut from, is
    // checked without counting as independent use of words. OS input can also
    // insert a trusted replacement.
    const modelEdit = typed || (trusted && CHECKED_NOT_TYPED.has(type));
    rememberEdit(state, snapshot, typed, authorized || null, modelEdit, type);
  }

  function onCompositionStart(event) {
    const target = asElement(event);
    if (!target || panel.isOwnNode(target) || ui.isOwnNode(target)) return;
    const state = stateFor(target);
    if (!state || state.applying) return;
    activate(state, { refresh: false, local: false });
    const snapshot = readCurrent(state);
    if (!snapshot) return;
    takeUnreportedText(state, snapshot);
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

  // Closing our own card takes nothing from the page, so it does not depend on
  // whether the page lets the key travel on.
  function onEscapeCapture(event) {
    if (event.key !== "Escape" || !applyCard || event.defaultPrevented === true || event.repeat === true || event.isComposing === true
      || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = asElement(event);
    if (!panel.isOwnNode(target) && !ui.isOwnNode(target)) closeCard();
  }

  function onKeyDown(event) {
    const composing = event.isComposing === true || event.keyCode === 229;
    if (event.key === "Enter" && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
      && !event.defaultPrevented && event.repeat !== true && !composing) openCardAtCaret(event);
  }

  function onScroll() {
    requestRender(true);
  }

  function mutationIsOurs(node) {
    return panel.isOwnNode(node) || ui.isOwnNode(node);
  }

  function onMutations(records) {
    let pageChanged = false;
    for (const record of records) {
      if (mutationIsOurs(record.target)) continue;
      if (record.type === "attributes") {
        pageChanged = true;
        continue;
      }
      if (record.type === "characterData") {
        pageChanged = true;
        continue;
      }
      const nodes = [...record.addedNodes, ...record.removedNodes];
      if (nodes.some((node) => !(node instanceof Element) || !mutationIsOurs(node))) pageChanged = true;
    }
    const restyled = records.filter((record) => record.type === "attributes");
    for (const state of [...fields.values()]) {
      // Only a change of the field or of what it stands in can end it here. The
      // next frame and every request look at the field again in any case.
      const around = state.element?.isConnected && restyled.some((record) => record.target.contains(state.element));
      if (around) F.forgetRead?.(state.element);
      if (!state.element?.isConnected || (around && !fieldStillValid(state))) untrack(state);
      else if (state.field.kind === "editable"
        && records.some((record) => record.type !== "attributes" && state.element.contains(record.target))) scheduleSync(state);
    }
    if (pageChanged) requestRender(true);
  }

  function startListeners() {
    if (listening) return;
    listening = true;
    document.addEventListener("focusin", onFocus, true);
    document.addEventListener("focusout", onFocusOut, true);
    document.addEventListener("beforeinput", onBeforeInput, true);
    document.addEventListener("paste", onPaste, true);
    document.addEventListener("input", onInput, true);
    document.addEventListener("compositionstart", onCompositionStart, true);
    document.addEventListener("compositionend", onCompositionEnd, true);
    document.addEventListener("pointermove", onPointerMove, true);
    document.addEventListener("pointerup", onPointerUp, true);
    // Host editors get first refusal on explicit shortcuts such as Alt+Enter.
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("keydown", onEscapeCapture, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => requestRender(true)) : null;
    mutationObserver = typeof MutationObserver === "function" ? new MutationObserver(onMutations) : null;
    mutationObserver?.observe(document.documentElement, {
      attributes: true, childList: true, characterData: true, subtree: true,
      attributeFilter: ["type", "data-gloss", "data-gramm", "data-enable-grammarly", "spellcheck", "autocomplete", "name", "id", "aria-label", "aria-labelledby", "placeholder", "readonly", "disabled", "contenteditable", "hidden", "class", "style"],
    });
  }

  function stopListeners() {
    if (!listening) return;
    listening = false;
    document.removeEventListener("focusin", onFocus, true);
    document.removeEventListener("focusout", onFocusOut, true);
    document.removeEventListener("beforeinput", onBeforeInput, true);
    document.removeEventListener("paste", onPaste, true);
    document.removeEventListener("input", onInput, true);
    document.removeEventListener("compositionstart", onCompositionStart, true);
    document.removeEventListener("compositionend", onCompositionEnd, true);
    document.removeEventListener("pointermove", onPointerMove, true);
    document.removeEventListener("pointerup", onPointerUp, true);
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("keydown", onEscapeCapture, true);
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
    connectionLost = false;
    identityFresh = false;
    dropCheckSessions();
    stopListeners();
    for (const state of [...fields.values()]) untrack(state);
    fields.clear();
    leftField = null;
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
    ui.setNotice(null);
    ui.hideCard();
  }

  // Hiding the page pauses checks and hides personal results until identity
  // comes back. Completed sentence answers stay scoped to that identity.
  function suspendPage() {
    generation += 1;
    statusRequest += 1;
    identityFresh = false;
    connectionLost = false;
    stopListeners();
    for (const state of [...fields.values()]) {
      // Keep checkDue/checkPausedUntil: the pending ask-again (for example
      // after a provider pause) must resume when the page is shown again,
      // not be thrown away with the hidden page's timers. The run itself
      // still waits for a fresh identity in resumePage/refreshIdentity.
      invalidatePanelWork(state);
      state.marks = [];
      ui.setLines(state, []);
      ui.setOwnUseMarks?.(state, []);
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
    for (const state of [...fields.values()]) {
      resizeObserver?.observe(state.element);
      // The page may have changed the text while nobody was looking.
      syncText(state);
    }
    const state = stateFor(document.activeElement);
    if (state) {
      // Revalidate identity before using the saved answers.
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
    if (document.hidden) { checkWatch?.setActive(false); suspendPage(); }
    else { resumePage(); updateWatch(); }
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
      checkWatch?.stop();
      checkWatch = null;
      if (visibilityListening) document.removeEventListener("visibilitychange", onVisibilityChange);
      visibilityListening = false;
      resetPage();
      return;
    }
    if (!visibilityListening) document.addEventListener("visibilitychange", onVisibilityChange);
    visibilityListening = true;
    resumePage();
  }

  // Why the field with the cursor is not checked, for the toolbar popup. The
  // page keeps its cursor while the popup is open. Fields in a frame of another
  // site cannot be seen from here.
  function refusedFieldOnPage() {
    try {
      let element = document.activeElement;
      for (let inside = element; inside; inside = element.shadowRoot?.activeElement ?? element.contentDocument?.activeElement) element = inside;
      if (!element || F.unsupportedEditorIn(element)) return null;
      while (element.isContentEditable && element.parentElement?.isContentEditable) element = element.parentElement;
      const refused = globalThis.glossFieldPolicy?.refusalForElement(element) ?? null;
      if (refused) return refused;
      const kind = globalThis.glossFieldPolicy?.fieldKindForElement(element);
      return kind && !fieldTallEnough({ element, kind }) ? "small" : null;
    } catch {
      return null;
    }
  }

  function unsupportedEditorOnPage() {
    try { return F.unsupportedEditorIn(document.activeElement)?.name ?? null; } catch { return null; }
  }

  // Background alarm wake-up (see background.js): re-arm the pending check.
  // scheduleAutoCheck recomputes the wait from checkDue/checkPausedUntil and
  // refuses to run without a fresh identity or pending sentences.
  function resumeAutoCheck() {
    if (!enabled || document.hidden) return;
    scheduleNext();
  }

  globalThis.glossWritingChecks = Object.freeze({
    setEnabled,
    refreshLocalChecks,
    setDictionary,
    resumeAutoCheck,
    isEnabled: () => enabled,
    unsupportedEditorOnPage,
    refusedFieldOnPage,
  });
})();
