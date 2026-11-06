// Writing checks in text fields. After a typing pause the field's text goes to
// the learner's gloss server (through the background) for a cloud check, and
// each suggestion is underlined in place. Hovering or clicking an underline
// opens a card with Apply and Dismiss.
//
// Two kinds of fields share one flow and differ only in how text is read,
// measured and changed:
// - Textareas and single-line text inputs keep their text out of the DOM, so
//   positions are measured on an invisible copy (a "mirror") with the same
//   box and font, and fixes go through the field's selection.
// - Rich text editors (contenteditable) are read from their text nodes, with
//   block boundaries and <br> as line breaks, and measured with DOM ranges.
// Either way underlines are drawn over the page and the page is not changed
// except by an applied fix, which goes through the browser's own editing
// command so the site sees a normal edit and undo works.
(() => {
  const E = globalThis.glossEdits;
  const F = globalThis.glossFields;
  const G = globalThis.glossGeometry;
  const ui = globalThis.glossUi;
  const PAUSE_MS = 2000;
  // Each check spends one of the learner's daily cloud checks.
  const MIN_INTERVAL_MS = 8000;
  const FAILURE_RETRY_MS = [10_000, 30_000, 60_000];
  const MAX_FAILURE_RETRIES = FAILURE_RETRY_MS.length;
  const RETRY_COOLDOWN_MS = 60_000;
  const MAX_FIELDS = 20;
  const HIDE_DELAY_MS = 300;
  const NOTICE_ACTIONS = { signed_out: "app", not_allowed: "options", settings: "options" };
  const FAILURE_NOTICES = {
    settings: "Set your gloss server address in extension settings.",
    unreachable: "Could not reach your gloss server.",
    not_allowed: "Allow gloss to reach your server in extension settings.",
  };
  let enabled = false;
  let send = async () => ({ ok: false, error: "unavailable" });
  let handlers = { open: () => undefined };
  const fields = new Map();
  let fieldSequence = 0;
  let frame = 0;
  let pointer = null;
  let hoverFrame = 0;
  let card = null;
  let hideTimer = 0;
  const resizes = typeof ResizeObserver === "function" ? new ResizeObserver(() => requestRender()) : null;
  const layoutChanges = typeof MutationObserver === "function" ? new MutationObserver((records) => {
    const pageChanged = records.some((record) => {
      if (record.type === "attributes") return !ui.isOwnNode(record.target);
      const changed = [...record.addedNodes, ...record.removedNodes];
      return changed.some((node) => !(node instanceof Element && ui.isOwnNode(node)));
    });
    if (pageChanged) requestRender();
  }) : null;
  layoutChanges?.observe(document.documentElement, {
    attributes: true,
    childList: true,
    subtree: true,
    attributeFilter: ["class", "hidden", "style"],
  });

  function targetOf(event) {
    // A field inside an open shadow root reaches the document retargeted to its host.
    const target = event.composedPath?.()[0] ?? event.target;
    return target instanceof Element ? target : target?.parentElement ?? null;
  }

  // Keep the legacy status API scoped to the active field.
  function unsupportedEditorOnPage() {
    return F.unsupportedEditorIn(document.activeElement)?.name ?? null;
  }

  function newFieldId() {
    try {
      const id = globalThis.crypto?.randomUUID?.();
      if (typeof id === "string" && id) return id;
    } catch {
      // Keep checking available in older browsers without crypto.randomUUID.
    }
    return `${Date.now().toString(36)}-${(++fieldSequence).toString(36)}-${Math.random().toString(36).slice(2)}`;
  }

  function validState(state) {
    try {
      if (state && fields.get(state.element) === state && state.element.isConnected
        && F.resolve(state.element) === state.field) return true;
    } catch {
      // If the host changed or detached the field, discard its cached text.
    }
    if (state) untrack(state);
    return false;
  }

  function clearSuggestions(state) {
    state.suggestions = [];
    state.suggestionContexts.clear();
    state.marks = [];
    if (card?.state === state) closeCard();
    requestRender();
  }

  function checkable(state) {
    // Keep the existing no-request rule for raw text the server would normalize
    // differently. Snapshots normalize for coordinates, never for eligibility.
    return state.snapshot?.rawText === state.snapshot?.text && E.checkableText(state.text);
  }

  // --- Tracking fields ---------------------------------------------------

  function track(target) {
    const field = F.resolve(target);
    if (!field) return null;
    const { element, kind } = field;
    const existing = fields.get(element);
    if (existing) return validState(existing) ? existing : null;
    if (!element.isConnected) return null;
    const snapshot = F.snapshot(field);
    if (!snapshot) return null;
    if (fields.size >= MAX_FIELDS) untrack(fields.values().next().value);
    const state = {
      element,
      field,
      kind,
      fieldId: newFieldId(),
      snapshot,
      text: snapshot.text,
      checked: null,
      suggestions: [],
      suggestionContexts: new Map(),
      marks: [],
      dismissed: new Set(),
      timer: 0,
      lastCheckAt: 0,
      busy: false,
      retryText: null,
      retryCount: 0,
      retryExhaustedAt: 0,
    };
    fields.set(element, state);
    resizes?.observe(element);
    return state;
  }

  function untrack(state) {
    if (!state) return;
    const isCurrent = fields.get(state.element) === state;
    clearTimeout(state.timer);
    if (isCurrent) {
      resizes?.unobserve(state.element);
      ui.setLines(state, []);
      if (card?.state === state) closeCard();
      fields.delete(state.element);
    }
    state.fieldId = null;
    state.text = "";
    state.checked = null;
    state.suggestions = [];
    state.suggestionContexts.clear();
    state.marks = [];
    state.dismissed.clear();
    state.busy = false;
    state.retryText = null;
    state.retryCount = 0;
    state.retryExhaustedAt = 0;
  }

  // Moves suggestions along with whatever the learner (or the page) changed.
  function sync(state) {
    const snapshot = F.snapshot(state.field);
    if (!snapshot) return null;
    state.snapshot = snapshot;
    const next = snapshot.text;
    if (next === state.text) return false;
    const rebased = [];
    const contexts = new Map();
    for (const suggestion of state.suggestions) {
      const current = E.rebaseSuggestions([suggestion], state.text, next)[0];
      if (!current) continue;
      rebased.push(current);
      const context = state.suggestionContexts.get(suggestion);
      if (context) contexts.set(current, context);
    }
    state.suggestions = rebased;
    state.suggestionContexts = contexts;
    state.text = next;
    state.retryText = null;
    state.retryCount = 0;
    state.retryExhaustedAt = 0;
    if (card?.state === state && !state.suggestions.includes(card.suggestion)) closeCard();
    requestRender();
    return true;
  }

  function schedule(state, delay = PAUSE_MS, options = {}) {
    if (!enabled || !validState(state)) {
      clearTimeout(state.timer);
      state.timer = 0;
      return;
    }
    if (sync(state) === null) {
      clearTimeout(state.timer);
      state.timer = 0;
      return;
    }
    if (!checkable(state)) {
      clearTimeout(state.timer);
      state.timer = 0;
      if (state.suggestions.length) clearSuggestions(state);
      return;
    }
    if (state.text === state.checked) {
      clearTimeout(state.timer);
      state.timer = 0;
      return;
    }
    if (state.retryText === state.text && state.retryCount >= MAX_FAILURE_RETRIES && options.retry !== true) {
      if (state.timer && !state.retryExhaustedAt) return;
      if (!options.restart || !state.retryExhaustedAt || Date.now() - state.retryExhaustedAt < RETRY_COOLDOWN_MS) return;
      state.retryText = null;
      state.retryCount = 0;
      state.retryExhaustedAt = 0;
    }
    clearTimeout(state.timer);
    state.timer = 0;
    const wait = Math.max(delay, state.lastCheckAt + MIN_INTERVAL_MS - Date.now());
    state.timer = setTimeout(() => {
      state.timer = 0;
      if (!enabled || !validState(state)) return;
      if (sync(state) === null) return;
      void runCheck(state);
    }, wait);
  }

  async function runCheck(state) {
    if (!enabled || !validState(state) || sync(state) === null) return;
    const text = state.text;
    if (text === state.checked || !checkable(state)) return;
    if (state.busy) {
      schedule(state);
      return;
    }
    state.busy = true;
    state.lastCheckAt = Date.now();
    let result;
    try {
      result = await send({ type: "check", text, fieldId: state.fieldId });
    } catch {
      result = { ok: false, error: "unreachable" };
    } finally {
      state.busy = false;
    }
    if (!enabled || !validState(state) || sync(state) === null) return;
    if (result?.ok && (typeof result.contextToken !== "string" || !result.contextToken)) {
      result = { ok: false, error: "unavailable" };
    }

    if (!result?.ok) {
      if (state.text !== text) {
        schedule(state);
        return;
      }
      if (state.retryText !== text) {
        state.retryText = text;
        state.retryCount = 0;
      }
      const retrying = state.retryCount < MAX_FAILURE_RETRIES;
      const baseMessage = result?.notice || FAILURE_NOTICES[result?.error] || "Writing checks are temporarily unavailable.";
      if (state.retryCount === 0 || !retrying) {
        const suffix = retrying ? " We'll retry automatically." : " Focus this field again after a minute to retry.";
        const message = `${baseMessage}${suffix}`;
        ui.showToast({ tone: "info", text: message, action: NOTICE_ACTIONS[result?.error] }, handlers);
      }
      if (retrying) {
        const retryDelay = FAILURE_RETRY_MS[state.retryCount];
        state.retryCount += 1;
        schedule(state, retryDelay, { retry: true });
      } else {
        state.retryExhaustedAt = Date.now();
      }
      return;
    }

    state.retryText = null;
    state.retryCount = 0;
    state.retryExhaustedAt = 0;
    state.checked = text;
    const suggestions = Array.isArray(result.suggestions) ? result.suggestions : [];
    const current = E.rebaseSuggestions(suggestions, text, state.text);
    state.suggestions = E.visibleSuggestions(current, state.dismissed);
    state.suggestionContexts = new Map(state.suggestions.map((suggestion) => [suggestion, {
      fieldId: state.fieldId,
      contextToken: result.contextToken,
      textHash: result.textHash,
    }]));
    requestRender();
    if (state.text !== text) schedule(state);
  }

  function onInput(event) {
    const target = targetOf(event);
    if (!enabled || !target) return;
    const state = track(target);
    if (state) {
      if (sync(state) === null) return;
      schedule(state);
    }
  }

  function onFocus(event) {
    const target = targetOf(event);
    if (!enabled || !target) return;
    const editor = F.unsupportedEditorIn(target);
    const state = editor ? null : track(target);
    if (!state) {
      // Either the field is not checked (password, opt-out) or a whole editor
      // keeps its text out of the DOM. Only the second is worth saying.
      ui.setNotice(editor ? "writing" : null);
      return;
    }
    ui.setNotice(null);
    if (sync(state) === null) return;
    schedule(state, PAUSE_MS, { restart: true });
  }

  // --- Measuring and drawing --------------------------------------------

  function requestRender() {
    if (!frame) frame = requestAnimationFrame(render);
  }

  function render() {
    frame = 0;
    for (const state of [...fields.values()]) {
      if (!validState(state)) continue;
      state.marks = enabled ? measure(state) : [];
      if (!validState(state)) continue;
      ui.setLines(state, state.marks.flatMap((m) => m.rects.map((rect) => ({ rect, category: m.suggestion.category }))));
    }
    if (card && !card.state.marks.some((m) => m.suggestion === card.suggestion)) closeCard();
  }

  function measure(state) {
    if (!validState(state) || !state.suggestions.length) return [];
    const marks = [];
    for (const suggestion of state.suggestions) {
      const rects = G.measure(state.field, state.snapshot, suggestion);
      if (rects.length) marks.push({ suggestion, rects });
    }
    return marks;
  }

  // --- Suggestion card ----------------------------------------------------

  function hitTest(x, y) {
    for (const state of fields.values()) {
      for (const mark of state.marks) {
        for (const rect of mark.rects) {
          if (x >= rect.left - 2 && x <= rect.left + Math.max(rect.width, 6) + 2 && y >= rect.top - 2 && y <= rect.bottom + 3) {
            return { state, suggestion: mark.suggestion, rect };
          }
        }
      }
    }
    return null;
  }

  function openCard(state, suggestion, rect) {
    clearTimeout(hideTimer);
    if (card?.suggestion === suggestion) return;
    card = { state, suggestion, overCard: false };
    ui.showCard(rect, suggestion, {
      apply: () => apply(state, suggestion),
      dismiss: () => dismiss(state, suggestion),
      hover: (inside) => {
        if (!card) return;
        card.overCard = inside;
        if (inside) clearTimeout(hideTimer);
        else closeSoon();
      },
    });
  }

  function closeCard() {
    clearTimeout(hideTimer);
    card = null;
    ui.hideCard();
  }

  function closeSoon() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (card && !card.overCard) closeCard();
    }, HIDE_DELAY_MS);
  }

  function updateHover() {
    hoverFrame = 0;
    if (!pointer) return;
    const hit = hitTest(pointer.x, pointer.y);
    if (hit) openCard(hit.state, hit.suggestion, hit.rect);
    else if (card && !card.overCard) closeSoon();
  }

  function onPointerMove(event) {
    if (!fields.size) return;
    pointer = { x: event.clientX, y: event.clientY };
    if (!hoverFrame) hoverFrame = requestAnimationFrame(updateHover);
  }

  // Where the caret is in the field's text, or null for a selection.
  function caretOffset(state) {
    if (!validState(state)) return null;
    return F.selectionOffset(state.field, state.snapshot);
  }

  // A click that puts the caret inside an underlined fragment opens its card.
  function onPointerUp(event) {
    const target = targetOf(event);
    const field = target && F.resolve(target);
    const state = field && fields.get(field.element);
    if (!state || !validState(state)) return;
    const offset = caretOffset(state);
    const suggestion = offset === null ? null : E.suggestionAt(state.suggestions, offset);
    const mark = suggestion && state.marks.find((m) => m.suggestion === suggestion);
    if (mark) openCard(state, suggestion, mark.rects[0]);
  }

  function onKeyDown(event) {
    if (event.key === "Escape" && card) closeCard();
  }

  // The card is placed once; after a scroll it would point at the wrong text.
  function onScroll() {
    if (card) closeCard();
    requestRender();
  }

  function sendDecision(state, suggestion, decision, context) {
    if (!enabled || !validState(state) || !context || context.fieldId !== state.fieldId
      || typeof context.contextToken !== "string" || !context.contextToken || !context.textHash) return;
    void Promise.resolve(send({
      type: "decide",
      id: suggestion.id,
      decision,
      textHash: context.textHash,
      fieldId: context.fieldId,
      contextToken: context.contextToken,
    })).catch(() => undefined);
  }

  async function apply(state, suggestion) {
    if (!enabled || !validState(state) || sync(state) === null) return;
    const before = state.text;
    const snapshot = state.snapshot;
    const expected = E.applySuggestion(before, suggestion);
    const context = state.suggestionContexts.get(suggestion);
    closeCard();
    if (expected === null || !state.suggestions.includes(suggestion)) {
      state.suggestions = state.suggestions.filter((s) => s !== suggestion);
      state.suggestionContexts.delete(suggestion);
      requestRender();
      return;
    }
    const result = await F.apply(state.field, snapshot, {
      start: suggestion.start,
      end: suggestion.end,
      original: suggestion.original,
      replacement: suggestion.replacement,
    });
    if (!enabled || !validState(state)) return;
    if (!result?.ok) {
      if (sync(state) === null) return;
      const text = result?.reason === "boundary"
        ? "This change cannot be safely applied here. You can make it by hand."
        : "This editor did not accept the change. You can make it by hand.";
      ui.showToast({ tone: "info", text }, handlers);
      return;
    }
    state.snapshot = result.snapshot;
    if (sync(state) === null || state.text !== expected) return;
    // The adapter confirmed the exact edit before the decision is sent.
    state.checked = expected;
    clearTimeout(state.timer);
    state.timer = 0;
    sendDecision(state, suggestion, "accepted", context);
  }

  function dismiss(state, suggestion) {
    if (!enabled || !validState(state) || !state.suggestions.includes(suggestion)) return;
    const context = state.suggestionContexts.get(suggestion);
    state.dismissed.add(E.dismissKey(suggestion));
    state.suggestions = state.suggestions.filter((s) => s !== suggestion);
    state.suggestionContexts.delete(suggestion);
    closeCard();
    requestRender();
    sendDecision(state, suggestion, "rejected", context);
  }

  // --- On and off -----------------------------------------------------------

  const listeners = [
    [document, "input", onInput, true],
    [document, "focusin", onFocus, true],
    [document, "scroll", onScroll, { capture: true, passive: true }],
    [document, "mousemove", onPointerMove, { capture: true, passive: true }],
    [document, "mouseup", onPointerUp, true],
    [document, "keydown", onKeyDown, true],
    [window, "resize", requestRender, { passive: true }],
  ];

  // `sendMessage` reaches the background; `toastHandlers` serve notices.
  function setEnabled(next, sendMessage, toastHandlers) {
    if (sendMessage) send = sendMessage;
    if (toastHandlers) handlers = toastHandlers;
    if (next === enabled) return;
    enabled = next;
    for (const [target, type, listener, options] of listeners) {
      if (enabled) target.addEventListener(type, listener, options);
      else target.removeEventListener(type, listener, options);
    }
    if (!enabled) {
      ui.setNotice(null);
      closeCard();
      for (const state of [...fields.values()]) untrack(state);
      return;
    }
    const active = document.activeElement;
    if (active instanceof HTMLElement) onFocus({ target: active });
    // Text typed while the page was still asking whether checks run here is
    // not lost: every field that held text gets its check now.
    for (const state of [...fields.values()]) {
      if (state.text !== state.checked) schedule(state, 0);
    }
  }

  globalThis.glossChecks = Object.freeze({ setEnabled, isEnabled: () => enabled, unsupportedEditorOnPage });
})();
