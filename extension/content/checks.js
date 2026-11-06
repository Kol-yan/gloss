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
  const ui = globalThis.glossUi;
  const PAUSE_MS = 2000;
  // Each check spends one of the learner's daily cloud checks.
  const MIN_INTERVAL_MS = 8000;
  const FAILURE_RETRY_MS = [10_000, 30_000, 60_000];
  const MAX_FAILURE_RETRIES = FAILURE_RETRY_MS.length;
  const RETRY_COOLDOWN_MS = 60_000;
  const APPLY_CONFIRM_MS = 60;
  const MAX_FIELDS = 20;
  const HIDE_DELAY_MS = 300;
  const NOTICE_ACTIONS = { signed_out: "app", not_allowed: "options", settings: "options" };
  const FAILURE_NOTICES = {
    settings: "Set your gloss server address in extension settings.",
    unreachable: "Could not reach your gloss server.",
    not_allowed: "Allow gloss to reach your server in extension settings.",
  };
  const COPIED_STYLES = [
    "direction", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "fontStyle", "fontVariant", "fontWeight", "fontStretch", "fontSize", "fontFamily",
    "fontFeatureSettings", "fontKerning", "fontVariantLigatures", "lineHeight", "letterSpacing",
    "wordSpacing", "textTransform", "textIndent", "textAlign", "tabSize", "wordBreak",
    "overflowWrap", "hyphens",
  ];
  const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DD|DIV|DL|DT|FIELDSET|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TBODY|TD|TH|TR|UL)$/;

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

  function targetOf(event) {
    // A field inside an open shadow root reaches the document retargeted to its host.
    const target = event.composedPath?.()[0] ?? event.target;
    return target instanceof Element ? target : target?.parentElement ?? null;
  }

  // These editors own a document model; editing their DOM or keyboard sink
  // can desynchronize that model. Keep them out of the generic field adapter.
  const SEPARATE_EDITORS = [
    [".ace_editor", "Ace"],
    [".monaco-editor", "Monaco"],
    [".cm-editor", "CodeMirror"],
    [".CodeMirror", "CodeMirror"],
  ];

  function separateEditorIn(node) {
    const element = node instanceof Element ? node : node?.parentElement ?? node?.host ?? null;
    for (const [selector, name] of SEPARATE_EDITORS) {
      if (element?.closest(selector)) return name;
    }
    return null;
  }

  // The popup reports unsupported editors even before the learner focuses one.
  function unsupportedEditorOnPage() {
    for (const [selector, name] of SEPARATE_EDITORS) {
      if (document.querySelector(selector)) return name;
    }
    return null;
  }

  // The element writing checks attach to: the field itself, or the root of
  // the rich text editor the target is in.
  function fieldOf(target) {
    if (!(target instanceof HTMLElement) || ui.isOwnNode(target)) return null;
    if (!target.isContentEditable || target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) return target;
    let root = target;
    while (root.parentElement?.isContentEditable && root !== document.body) root = root.parentElement;
    return root;
  }

  function describe(element) {
    const attributes = {};
    const separate = separateEditorIn(element) !== null;
    for (const name of ["spellcheck", "autocomplete", "data-gloss", "data-gramm", "data-enable-grammarly", "name", "id", "aria-label", "placeholder"]) {
      const value = element.getAttribute(name);
      if (value !== null) attributes[name] = value;
    }
    if (element.closest('[data-gloss="off"]')) attributes["data-gloss"] = "off";
    return {
      tag: element.tagName,
      type: element.getAttribute("type") ?? "text",
      readOnly: element.readOnly === true,
      disabled: element.disabled === true,
      isContentEditable: element.isContentEditable,
      inSeparateEditor: separate,
      attributes,
    };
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
        && E.fieldKind(describe(state.element)) === state.kind) return true;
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

  // --- Reading text ------------------------------------------------------

  // Text of a rich text editor, and where each text node starts in it.
  function readEditable(root) {
    let text = "";
    const segments = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => (node.nodeType === Node.ELEMENT_NODE && /^(SCRIPT|STYLE|TEMPLATE)$/.test(node.tagName)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT),
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType === Node.TEXT_NODE) {
        segments.push({ node, start: text.length, length: node.data.length });
        text += node.data;
      } else if (node.tagName === "BR") {
        text += "\n";
      } else if (BLOCK.test(node.tagName) && text && !text.endsWith("\n")) {
        text += "\n";
      }
    }
    return { text, segments };
  }

  function readText(state) {
    if (!validState(state)) return null;
    return state.kind === "editable" ? readEditable(state.element).text : state.element.value;
  }

  function rangeFor(segments, start, end) {
    const from = E.locateOffset(segments, start, "start");
    const to = E.locateOffset(segments, end, end === start ? "start" : "end");
    if (!from || !to) return null;
    const range = document.createRange();
    range.setStart(segments[from.index].node, from.offset);
    range.setEnd(segments[to.index].node, to.offset);
    return range;
  }

  // --- Tracking fields ---------------------------------------------------

  function track(target) {
    const element = fieldOf(target);
    if (!element) return null;
    const existing = fields.get(element);
    if (existing) return validState(existing) ? existing : null;
    if (!element.isConnected) return null;
    const kind = E.fieldKind(describe(element));
    if (!kind) return null;
    if (fields.size >= MAX_FIELDS) untrack(fields.values().next().value);
    const state = {
      element,
      kind,
      fieldId: newFieldId(),
      text: "",
      checked: null,
      suggestions: [],
      suggestionContexts: new Map(),
      marks: [],
      dismissed: new Set(),
      timer: 0,
      applyTimers: new Set(),
      lastCheckAt: 0,
      busy: false,
      retryText: null,
      retryCount: 0,
      retryExhaustedAt: 0,
    };
    fields.set(element, state);
    resizes?.observe(element);
    const text = readText(state);
    if (text === null) return null;
    state.text = text;
    return state;
  }

  function untrack(state) {
    if (!state) return;
    const isCurrent = fields.get(state.element) === state;
    clearTimeout(state.timer);
    for (const timer of state.applyTimers) clearTimeout(timer);
    state.applyTimers.clear();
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
    const next = readText(state);
    if (next === null) return null;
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
    if (!E.checkableText(state.text)) {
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
    if (text === state.checked || !E.checkableText(text)) return;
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
    const editor = separateEditorIn(target);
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

  // The field's visible inner box: underlines outside it would float over
  // other content.
  function visibleBox(element) {
    const box = element.getBoundingClientRect();
    if (box.width === 0 || box.height === 0 || box.bottom < 0 || box.top > window.innerHeight) return null;
    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none") return null;
    const left = box.left + element.clientLeft;
    const top = box.top + element.clientTop;
    return { box, style, left, top, right: left + element.clientWidth, bottom: top + element.clientHeight };
  }

  function clip(rect, area) {
    const left = Math.max(rect.left, area.left);
    const right = Math.min(rect.left + rect.width, area.right);
    if (rect.top + rect.height < area.top || rect.top > area.bottom || right < left) return null;
    return { left, top: rect.top, width: right - left, height: rect.height, right, bottom: rect.top + rect.height };
  }

  function measure(state) {
    if (!validState(state) || !state.suggestions.length) return [];
    const area = visibleBox(state.element);
    if (!area) return [];
    return state.kind === "editable" ? measureEditable(state, area) : measureField(state, area);
  }

  function measureField(state, area) {
    const { element } = state;
    if (element.value !== state.text) return [];
    const { style } = area;
    const mirror = ui.mirrorElement();
    // Only the text metrics and the padding come from the field. A field with
    // its own border is drawn inside it, so its border width is not copied.
    for (const name of COPIED_STYLES) mirror.style[name] = style[name];
    mirror.style.boxSizing = "content-box";
    mirror.style.width = `${element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)}px`;
    if (state.kind === "input") {
      // Inputs center their single line vertically and never wrap.
      const inner = element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      mirror.style.whiteSpace = "pre";
      mirror.style.lineHeight = `${Math.max(inner, 0)}px`;
    } else {
      // Long lines break in the field; the mirror must break them the same way.
      mirror.style.whiteSpace = element.wrap === "off" || style.whiteSpace === "pre" ? "pre" : "pre-wrap";
      mirror.style.overflowWrap = style.overflowWrap === "normal" ? "break-word" : style.overflowWrap;
      mirror.style.wordBreak = style.wordBreak === "normal" ? "break-word" : style.wordBreak;
    }

    const spans = [];
    let at = 0;
    for (const suggestion of state.suggestions) {
      if (suggestion.start > at) mirror.append(state.text.slice(at, suggestion.start));
      const span = document.createElement("span");
      // An insertion has no text of its own; a word joiner gives it a position.
      span.textContent = suggestion.end > suggestion.start ? state.text.slice(suggestion.start, suggestion.end) : "⁠";
      mirror.append(span);
      spans.push({ suggestion, span });
      at = suggestion.end;
    }
    mirror.append(state.text.slice(at));

    // Client rects already include any scroll in the reused mirror. Convert
    // back to text coordinates before applying the field's own scroll.
    const origin = mirror.getBoundingClientRect();
    const marks = [];
    for (const { suggestion, span } of spans) {
      const rects = [];
      for (const r of span.getClientRects()) {
        const rect = clip({
          left: area.left + r.left - origin.left + mirror.scrollLeft - element.scrollLeft,
          top: area.top + r.top - origin.top + mirror.scrollTop - element.scrollTop,
          width: r.width,
          height: r.height,
        }, area);
        if (rect) rects.push(rect);
      }
      if (rects.length) marks.push({ suggestion, rects });
    }
    // The mirror keeps no learner text between renders.
    mirror.replaceChildren();
    return marks;
  }

  function measureEditable(state, area) {
    const { text, segments } = readEditable(state.element);
    if (text !== state.text) return [];
    const viewport = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    const marks = [];
    for (const suggestion of state.suggestions) {
      const range = rangeFor(segments, suggestion.start, suggestion.end);
      if (!range) continue;
      const rects = [];
      const boxes = range.collapsed ? [range.getBoundingClientRect()] : range.getClientRects();
      for (const r of boxes) {
        const rect = clip({ left: r.left, top: r.top, width: r.width, height: r.height }, area);
        const shown = rect && clip(rect, viewport);
        if (shown && (shown.width > 0 || range.collapsed)) rects.push(shown);
      }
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
    if (state.kind !== "editable") {
      const { selectionStart, selectionEnd } = state.element;
      return selectionStart === selectionEnd ? selectionStart : null;
    }
    const selection = getSelection();
    if (!selection?.isCollapsed || !selection.anchorNode) return null;
    const segment = readEditable(state.element).segments.find((s) => s.node === selection.anchorNode);
    return segment ? segment.start + selection.anchorOffset : null;
  }

  // A click that puts the caret inside an underlined fragment opens its card.
  function onPointerUp(event) {
    const target = targetOf(event);
    const element = target && fieldOf(target);
    const state = element && fields.get(element);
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

  // insertText keeps the field's undo history and goes through the page's own
  // input handling, which rich text editors need to keep their state.
  function insert(replacement) {
    try {
      return replacement
        ? document.execCommand("insertText", false, replacement)
        : document.execCommand("delete", false);
    } catch {
      return false;
    }
  }

  function selectForApply(state, suggestion) {
    if (!validState(state)) return false;
    const { element } = state;
    element.focus({ preventScroll: true });
    if (!validState(state) || sync(state) !== false || !state.suggestions.includes(suggestion)) return false;
    if (state.kind !== "editable") {
      element.setSelectionRange(suggestion.start, suggestion.end);
      return true;
    }
    const range = rangeFor(readEditable(element).segments, suggestion.start, suggestion.end);
    if (!range) return false;
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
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

  function apply(state, suggestion) {
    if (!enabled || !validState(state) || sync(state) === null) return;
    const { element } = state;
    const before = state.text;
    const expected = E.applySuggestion(before, suggestion);
    const context = state.suggestionContexts.get(suggestion);
    closeCard();
    if (expected === null || !state.suggestions.includes(suggestion)) {
      state.suggestions = state.suggestions.filter((s) => s !== suggestion);
      state.suggestionContexts.delete(suggestion);
      requestRender();
      return;
    }
    if (!selectForApply(state, suggestion)) return;
    insert(suggestion.replacement);
    if (state.kind !== "editable") {
      const afterInsert = readText(state);
      if (afterInsert === null) return;
      if (afterInsert === before) {
        try {
          if (!validState(state)) return;
          element.setRangeText(suggestion.replacement, suggestion.start, suggestion.end, "end");
          if (!validState(state)) return;
          element.dispatchEvent(new InputEvent("input", {
            bubbles: true,
            inputType: "insertReplacementText",
            data: suggestion.replacement,
          }));
        } catch {
          // The delayed confirmation below reports a refused or rolled-back edit.
        }
      }
    }
    let timer = 0;
    timer = setTimeout(() => {
      state.applyTimers.delete(timer);
      if (!enabled || !validState(state) || sync(state) === null) return;
      if (state.text === expected) {
        // The fix came from this check, so the result is not sent for another one.
        state.checked = expected;
        clearTimeout(state.timer);
        state.timer = 0;
        sendDecision(state, suggestion, "accepted", context);
      } else if (state.text === before) {
        ui.showToast({ tone: "info", text: "This editor did not accept the change. You can make it by hand." }, handlers);
      }
    }, APPLY_CONFIRM_MS);
    state.applyTimers.add(timer);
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
