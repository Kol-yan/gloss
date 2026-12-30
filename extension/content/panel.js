// The field badge and the suggestion window. The controller owns all data;
// this view renders that same document state with the shared suggestion
// renderers (src/shared/suggestions/ui/), exposed through
// globalThis.GlossWriting: the round badge, the window with one suggestion at
// a time and kind counters, and the same window expanded into the list.
(() => {
  // "Fix all N" appears once at least this many device-local findings can be
  // applied without reading them one by one.
  const FIX_ALL_MIN = 2;
  // Space between the badge and the window opened from it.
  const WINDOW_GAP = 12;
  // Room for the header and one open suggestion with its buttons.
  const LIST_MIN_HEIGHT = 300;
  // Only placement lives here; the look of the badge and the window comes
  // from the one shared stylesheet appended below.
  const STYLE = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .widget { position: fixed; z-index: 2147483647; }
    .widget[hidden] { display: none; }
    .widget:focus-visible { outline: 3px solid var(--gs-brand); outline-offset: 2px; }
    /* A redraw replaces what is inside the badge. A press must begin on the
       button itself, or the browser drops the click when its target goes. */
    .widget > * { pointer-events: none; }
    .rail { position: fixed; z-index: 2147483647; max-height: calc(100vh - 24px); overflow: hidden auto; overscroll-behavior: contain; pointer-events: auto; }
  ` + (globalThis.GlossWriting?.SUGGESTION_UI_CSS ?? "");

  let host = null;
  let shadow = null;
  let widget = null;
  let rail = null;
  let widgetSuppressed = false;
  let activeField = null;
  let model = null;
  let handlers = {};
  let enabled = false;
  let resizeObserver = null;
  let layoutObserver = null;
  let positionFrame = 0;
  const activeLayoutMotions = new Map();
  let speech = null;
  let utterance = null;
  // The press on the window's controls that is under way. Each press is its
  // own object: the end of one never ends the next, although a mouse keeps
  // the same pointer id.
  let panelPress = null;
  let panelRenderPending = false;
  // What the open window shows, so an update that changes nothing leaves the
  // page alone. Null: the next render draws.
  let drawn = null;
  // One suggestion at a time ("one") or the expanded list ("list").
  let compactView = true;
  let compactIndex = 0;
  let compactId = null;
  // The suggestion See more was pressed on: the window keeps off its words.
  let askedId = null;
  // Where keyboard focus goes back to once an action started from the window
  // has finished and moved focus into the field on the way.
  let pendingFocus = null;
  let layoutListenersAttached = false;
  let documentListenersAttached = false;
  const panelTimers = new Set();
  const panelFrames = new Set();

  function schedulePanelTimer(callback, delay) {
    const timer = window.setTimeout(() => {
      panelTimers.delete(timer);
      callback();
    }, delay);
    panelTimers.add(timer);
    return timer;
  }

  function schedulePanelFrame(callback) {
    const frame = window.requestAnimationFrame(() => {
      panelFrames.delete(frame);
      callback();
    });
    panelFrames.add(frame);
    return frame;
  }

  function clearPanelWork() {
    for (const timer of panelTimers) window.clearTimeout(timer);
    for (const frame of panelFrames) window.cancelAnimationFrame(frame);
    panelTimers.clear();
    panelFrames.clear();
    positionFrame = 0;
    panelPress = null;
    panelRenderPending = false;
  }

  function schedulePosition() {
    if (!enabled || positionFrame) return;
    positionFrame = schedulePanelFrame(() => {
      positionFrame = 0;
      position();
      if (hasActiveLayoutMotion()) schedulePosition();
    });
  }

  function fieldIsWithin(target) {
    for (let ancestor = activeField; ancestor;) {
      if (ancestor === target) return true;
      ancestor = ancestor.parentElement ?? ancestor.getRootNode?.().host ?? null;
    }
    return false;
  }

  function hasActiveLayoutMotion() {
    return [...activeLayoutMotions].some(([target, count]) => count > 0 && fieldIsWithin(target));
  }

  function onLayoutMotionStart(event) {
    const target = event.target;
    if (!fieldIsWithin(target)) return;
    activeLayoutMotions.set(target, (activeLayoutMotions.get(target) ?? 0) + 1);
    schedulePosition();
  }

  function onLayoutMotionEnd(event) {
    const target = event.target;
    const count = activeLayoutMotions.get(target) ?? 0;
    if (count <= 0) return;
    if (count <= 1) activeLayoutMotions.delete(target);
    else activeLayoutMotions.set(target, count - 1);
    schedulePosition();
  }

  function attachLayoutListeners() {
    if (!enabled || layoutListenersAttached) return;
    layoutListenersAttached = true;
    if (!resizeObserver && typeof ResizeObserver === "function") resizeObserver = new ResizeObserver(schedulePosition);
    if (!layoutObserver && typeof MutationObserver === "function") {
      layoutObserver = new MutationObserver((records) => {
        const pageChanged = records.some((record) => {
          if (isOwnNode(record.target)) return false;
          if (record.type !== "childList") return true;
          return [...record.addedNodes, ...record.removedNodes].some((node) => !isOwnNode(node));
        });
        if (pageChanged) schedulePosition();
      });
      layoutObserver.observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["class", "style", "hidden"],
      });
    }
    window.addEventListener("resize", schedulePosition);
    window.addEventListener("scroll", schedulePosition, true);
    window.addEventListener("orientationchange", schedulePosition);
    window.addEventListener("transitionrun", onLayoutMotionStart, true);
    window.addEventListener("transitionend", onLayoutMotionEnd, true);
    window.addEventListener("transitioncancel", onLayoutMotionEnd, true);
    window.addEventListener("animationstart", onLayoutMotionStart, true);
    window.addEventListener("animationend", onLayoutMotionEnd, true);
    window.addEventListener("animationcancel", onLayoutMotionEnd, true);
    document.fonts?.addEventListener?.("loadingdone", schedulePosition);
    speech?.addEventListener?.("voiceschanged", refreshVoiceControls);
  }

  function detachLayoutListeners() {
    if (!layoutListenersAttached) return;
    layoutListenersAttached = false;
    window.removeEventListener("resize", schedulePosition);
    window.removeEventListener("scroll", schedulePosition, true);
    window.removeEventListener("orientationchange", schedulePosition);
    window.removeEventListener("transitionrun", onLayoutMotionStart, true);
    window.removeEventListener("transitionend", onLayoutMotionEnd, true);
    window.removeEventListener("transitioncancel", onLayoutMotionEnd, true);
    window.removeEventListener("animationstart", onLayoutMotionStart, true);
    window.removeEventListener("animationend", onLayoutMotionEnd, true);
    window.removeEventListener("animationcancel", onLayoutMotionEnd, true);
    document.fonts?.removeEventListener?.("loadingdone", schedulePosition);
    speech?.removeEventListener?.("voiceschanged", refreshVoiceControls);
    layoutObserver?.disconnect();
    layoutObserver = null;
    resizeObserver?.disconnect();
    resizeObserver = null;
    activeLayoutMotions.clear();
  }

  function attachDocumentListeners() {
    if (documentListenersAttached) return;
    documentListenersAttached = true;
    document.addEventListener("pointerup", onDocumentPointerUp, true);
    document.addEventListener("pointerdown", onDocumentPointerDown, true);
    document.addEventListener("pointercancel", onDocumentPointerCancel, true);
    document.addEventListener("keydown", onDocumentKeyDown, true);
  }

  function detachDocumentListeners() {
    if (!documentListenersAttached) return;
    documentListenersAttached = false;
    document.removeEventListener("pointerup", onDocumentPointerUp, true);
    document.removeEventListener("pointerdown", onDocumentPointerDown, true);
    document.removeEventListener("pointercancel", onDocumentPointerCancel, true);
    document.removeEventListener("keydown", onDocumentKeyDown, true);
    clearPanelWork();
  }

  function root() {
    if (host?.isConnected) return shadow;
    if (!host) {
      host = document.createElement("gloss-writing-panel");
      host.setAttribute("style", "all:initial !important;display:block !important;position:fixed !important;top:0 !important;left:0 !important;width:0 !important;height:0 !important;overflow:visible !important;z-index:2147483647 !important;");
      globalThis.glossUi?.themeHost?.(host);
      shadow = host.attachShadow({ mode: "closed" });
      const style = document.createElement("style");
      style.textContent = STYLE;
      shadow.append(style);
      resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => position()) : null;
      ensureSpeech();
    }
    document.documentElement.append(host);
    attachLayoutListeners();
    return shadow;
  }

  function ensureSpeech() {
    if (speech) return speech;
    try {
      speech = window.speechSynthesis ?? null;
    } catch {
      speech = null;
    }
    return speech;
  }

  function element(tag, attributes = {}, text = "") {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes)) {
      if (value === false || value === null || value === undefined) continue;
      node.setAttribute(key, value === true ? "" : String(value));
    }
    if (text) node.textContent = text;
    return node;
  }

  function link(text, onClick, attributes = {}) {
    const button = element("button", { class: "gs-link", type: "button", ...attributes }, text);
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", onClick);
    return button;
  }

  function localVoice() {
    try {
      if (!ensureSpeech() || typeof SpeechSynthesisUtterance !== "function") return null;
      const voices = speech.getVoices();
      const select = globalThis.GlossWriting?.selectLocalEnglishVoice;
      const candidate = typeof select === "function" ? select(voices) : null;
      return candidate?.localService === true && /^en(?:-|$)/i.test(candidate.lang) ? candidate : null;
    } catch {
      return null;
    }
  }

  function isLexicalWord(word) {
    return /^(?:\p{Script=Latin}[\p{Script=Latin}̀-ͯ]*)(?:['’\-‐‑]\p{Script=Latin}[\p{Script=Latin}̀-ͯ]*)*$/u.test(String(word ?? ""));
  }

  // A word can be spoken only with a local English voice: nothing leaves the
  // device for pronunciation.
  function canPronounce(word) {
    return isLexicalWord(word) && Boolean(localVoice());
  }

  function stopSpeech() {
    utterance = null;
    try { speech?.cancel(); } catch { /* The field view can still close. */ }
  }

  function pronounce(word, button) {
    const voice = localVoice();
    if (!voice || !speech || !isLexicalWord(word)) return;
    if (utterance) {
      stopSpeech();
      button?.setAttribute?.("aria-pressed", "false");
      return;
    }
    try {
      const next = new SpeechSynthesisUtterance(word);
      next.voice = voice;
      next.lang = voice.lang;
      utterance = next;
      const done = () => {
        if (utterance !== next) return;
        utterance = null;
        button?.setAttribute?.("aria-pressed", "false");
      };
      next.onend = done;
      next.onerror = done;
      speech.speak(next);
      button?.setAttribute?.("aria-pressed", "true");
    } catch {
      utterance = null;
    }
  }

  let badgeWait = null;

  function syncWidgetDot() {
    if (!widget) return;
    // The numbers and names come from the shared suggestion view model, so
    // the Mac badge shows the same count with the same announcement.
    const shared = globalThis.GlossWriting;
    const counts = shared?.openSuggestionCounts?.(model) ?? { mistakes: 0, hints: 0 };
    // Without the shared rule (an older bundle) the badge follows the check.
    badgeWait ??= shared?.BadgeWait && new shared.BadgeWait({
      set: (run, ms) => setTimeout(run, ms), clear: (timer) => clearTimeout(timer), now: () => Date.now(),
    }, syncWidgetDot);
    badgeWait?.update(model?.scanning === true);
    const checking = badgeWait ? badgeWait.spinning : model?.scanning === true;
    const problem = model?.problem === true ? model.problemLine ?? model.statusLine ?? null : null;
    const accessibleName = shared?.badgeAccessibleName?.(counts, problem) ?? "Open gloss writing suggestions";
    shared?.renderBadgeFace?.(widget, { ...counts, checking, problem: model?.problem === true });
    widget.setAttribute("title", shared?.badgeTitle?.(problem) ?? "Open gloss writing suggestions");
    widget.setAttribute("aria-label", checking ? `${accessibleName}, checking` : accessibleName);
  }

  function getWidget() {
    if (widget) return widget;
    widget = element("button", {
      type: "button", class: "widget", title: "Open gloss writing suggestions",
      "aria-label": "Open gloss writing suggestions", "aria-expanded": "false",
    });
    widget.hidden = widgetSuppressed;
    widget.addEventListener("mouseenter", () => handlers.onWidgetHover?.(widget));
    widget.addEventListener("focus", () => handlers.onWidgetHover?.(widget));
    widget.addEventListener("mouseleave", () => handlers.onWidgetLeave?.());
    widget.addEventListener("blur", () => handlers.onWidgetLeave?.());
    widget.addEventListener("click", () => {
      if (!enabled || !activeField) return;
      if (rail) close(true);
      else {
        handlers.onOpen?.();
        openRail();
      }
    });
    root().append(widget);
    syncWidgetDot();
    return widget;
  }

  function setField(field) {
    if (field !== activeField) badgeWait?.reset();
    activeField = field?.isConnected ? field : null;
    if (!activeField) {
      widget?.remove();
      widget = null;
      resizeObserver?.disconnect();
      if (rail) close(false);
      return;
    }
    getWidget();
    resizeObserver?.disconnect();
    for (let ancestor = activeField; ancestor;) {
      resizeObserver?.observe(ancestor);
      ancestor = ancestor.parentElement ?? ancestor.getRootNode?.().host ?? null;
    }
    position();
  }

  function setWidgetSuppressed(value) {
    widgetSuppressed = value === true;
    if (widget) widget.hidden = widgetSuppressed;
  }

  // Placing the window tries it at its full height first, and a list that has
  // room for more rows scrolls towards its top. The person stays where they were.
  function position() {
    const list = rail?.querySelector?.(".gs-list") ?? null;
    const top = list?.scrollTop ?? 0;
    place();
    if (list && list.scrollTop !== top) list.scrollTop = top;
  }

  function place() {
    if (!host?.isConnected || !activeField?.isConnected) return;
    if (widget?.isConnected) {
      const box = activeField.getBoundingClientRect();
      const margin = 8;
      const width = 28;
      // Centred on the field's bottom-right corner, half outside it, so it
      // covers as little text as possible; under a short field instead.
      const short = box.height < 38;
      let left = short ? box.right - width : box.right - width / 2;
      let top = short ? box.bottom + 4 : box.bottom - width / 2;
      if (top + width > window.innerHeight - margin) top = box.top - width - 4;
      left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));
      top = Math.max(margin, Math.min(top, window.innerHeight - width - margin));
      widget.style.left = `${left}px`;
      widget.style.top = `${top}px`;
    }
    if (rail?.isConnected) {
      const margin = 8;
      const viewportMaxHeight = Math.max(0, Math.floor(window.innerHeight - margin * 2));
      // The shared window's list rule inherits its maximum height. Set this
      // host-owned limit before measuring so the side-of-field placement is
      // bounded just like the above/below placements.
      rail.style.maxHeight = `${viewportMaxHeight}px`;
      const bounds = rail.getBoundingClientRect();
      const fieldBox = activeField.getBoundingClientRect();
      const gap = 8;
      // The badge stays visible while the window is open: the window keeps
      // clear of it on whichever side of the field the badge sits.
      const badge = widget?.isConnected && !widget.hidden ? widget.getBoundingClientRect() : null;
      const badgeBelow = badge && badge.bottom > fieldBox.bottom ? badge.bottom : fieldBox.bottom;
      const badgeAbove = badge && badge.top < fieldBox.top ? badge.top : fieldBox.top;
      const badgeRight = badge && badge.right > fieldBox.right ? badge.right - fieldBox.right : 0;
      const underTop = badgeBelow + WINDOW_GAP;
      const overBottom = badgeAbove - WINDOW_GAP;
      const roomBelow = window.innerHeight - margin - underTop;
      const roomAbove = overBottom - margin;
      const roomRight = window.innerWidth - fieldBox.right - badgeRight;
      const roomLeft = fieldBox.left;
      const minHeight = Math.min(bounds.height, 160);
      // As in the approved frames: under the badge with the window's right
      // edge on the field's right edge, so it opens where the person clicked
      // and the text above stays visible; over the field when only that side
      // has room; beside the field when neither does (a field as tall as the
      // screen).
      let left = fieldBox.right - bounds.width;
      let top;
      let maxHeight = `${viewportMaxHeight}px`;
      const fitsBelow = roomBelow >= bounds.height;
      const fitsAbove = roomAbove >= bounds.height;
      if (fitsBelow || (!fitsAbove && roomBelow >= roomAbove && roomBelow >= minHeight)) {
        top = underTop;
        if (!fitsBelow) maxHeight = `${Math.floor(roomBelow)}px`;
      } else if (fitsAbove || roomAbove >= minHeight) {
        if (!fitsAbove) maxHeight = `${Math.floor(roomAbove)}px`;
        top = overBottom - Math.min(bounds.height, roomAbove);
      } else if (roomRight >= bounds.width + 12) {
        left = fieldBox.right + badgeRight + gap;
        top = fieldBox.top;
      } else {
        left = Math.max(margin, roomLeft - bounds.width - gap);
        top = fieldBox.top;
      }
      left = Math.max(margin, Math.min(left, window.innerWidth - bounds.width - margin));
      let height = Math.min(bounds.height, parseInt(maxHeight, 10));
      top = Math.max(margin, Math.min(top, window.innerHeight - height - margin));
      const clear = offAskedWords({ left, top, width: bounds.width, height }, bounds.height);
      if (clear) {
        top = clear.top;
        height = clear.height;
        maxHeight = `${height}px`;
      }
      rail.style.maxHeight = maxHeight;
      rail.style.left = `${left}px`;
      rail.style.top = `${top}px`;
    }
  }

  // The words See more was pressed on stay readable: a window over them goes
  // under or above them, shorter if it must. The open suggestion with its
  // buttons matters more, so where neither side has room for it, it stays.
  function offAskedWords(box, wanted) {
    const words = askedId === null || askedId !== compactId ? null : handlers.wordsRect?.(askedId);
    if (!words) return null;
    const over = box.left < words.right && box.left + box.width > words.left
      && box.top < words.bottom && box.top + box.height > words.top;
    if (!over) return null;
    const margin = 8;
    const under = words.bottom + margin;
    const roomUnder = Math.floor(window.innerHeight - margin - under);
    const roomOver = Math.floor(words.top - margin * 2);
    const room = Math.max(roomUnder, roomOver);
    if (room < Math.min(wanted, LIST_MIN_HEIGHT)) return null;
    const height = Math.min(wanted, room);
    return { top: roomUnder >= height ? under : words.top - margin - height, height };
  }

  function widgetBounds() {
    if (!widget?.isConnected || widget.hidden) return null;
    const { left, top, right, bottom } = widget.getBoundingClientRect();
    return { left, top, right, bottom };
  }

  // A fresh badge click always restarts the window on its first suggestion,
  // one at a time; showInList opens it on a specific suggestion instead.
  function openRail(reset = true) {
    if (!enabled || !activeField) return;
    if (reset) {
      compactView = true;
      compactIndex = 0;
      compactId = null;
      askedId = null;
    }
    const tree = root();
    if (!rail) {
      rail = element("section", { class: "rail", role: "dialog", "aria-label": "Writing suggestions" });
      rail.addEventListener("pointerdown", beginPanelPointer, true);
      rail.addEventListener("click", finishPanelClick, true);
      rail.addEventListener("click", rememberKeyboardAction, true);
      tree.append(rail);
    }
    // The badge stays beside the open window with the same count; a second
    // click on it closes the window.
    widget?.setAttribute("aria-expanded", "true");
    render();
    position();
  }

  // See more on a card: the whole list, with the same suggestion open.
  function showInList(id) {
    if (!enabled || !activeField || !model) return;
    const items = windowItems();
    const index = items.findIndex((item) => item.id === id);
    compactView = false;
    compactIndex = index >= 0 ? index : 0;
    compactId = items[compactIndex]?.id ?? null;
    askedId = compactId;
    // Drawn anew, the list starts from the asked row.
    rail?.replaceChildren();
    drawn = null;
    openRail(false);
  }

  function close(restoreFocus = false) {
    rail?.remove();
    rail = null;
    drawn = null;
    pendingFocus = null;
    widget?.setAttribute("aria-expanded", "false");
    if (widget) widget.hidden = widgetSuppressed;
    stopSpeech();
    handlers.onClose?.();
    if (restoreFocus && activeField?.isConnected) {
      try { activeField.focus({ preventScroll: true }); } catch { activeField.focus(); }
    }
  }

  // One row per sentence (AI fixes of one sentence arrive as one group),
  // everything else one row per suggestion, in text order.
  function windowItems() {
    const items = Array.isArray(model?.compactItems) ? model.compactItems : [];
    return items.map((item) => ({ ...item.suggestion, id: item.id }));
  }

  function fixableIds() {
    // The controller passes the shared core's bulk selection when it is
    // available; the legacy local-only filter stays as the fallback.
    if (Array.isArray(model?.fixAllIds)) return model.fixAllIds.filter((id) => typeof id === "string");
    return (Array.isArray(model?.compactItems) ? model.compactItems : [])
      .map((item) => item.suggestion)
      .filter((suggestion) => suggestion && suggestion.source === "local" && suggestion.origin !== "learning"
        && suggestion.category !== "expression" && typeof suggestion.replacement === "string"
        && !suggestion.meaningChange && !suggestion.sentenceGroup)
      .map((suggestion) => suggestion.id);
  }

  function dismissedAll() {
    return Array.isArray(model?.dismissedAll) ? model.dismissedAll : [];
  }

  function aiTabNotice() {
    return model?.tab === "ai" && (model.setup || model.status);
  }

  // List-only sections exist: Show more stays reachable for them even with
  // fewer than two suggestions.
  function hasExtras() {
    return dismissedAll().length > 0 || Boolean(aiTabNotice())
      || (model?.todayWords?.length ?? 0) > 0 || (model?.tab === "learning" && Boolean(model.status));
  }

  function lastAction() {
    const action = model?.lastAction;
    return action && (action.kind === "fixed" || action.kind === "dismissed") ? action : null;
  }

  function section(title, label = title) {
    const box = element("section", { class: "gs-section", "aria-label": label });
    if (title) box.append(element("p", { class: "gs-section-title" }, title));
    return box;
  }

  // Progress is a plain line; a problem is the shared status line, drawn at
  // the bottom of the panel so it never pushes suggestions down.
  function statusBlock(box) {
    if (model.status) box.append(element("p", { role: "status" }, model.status));
  }

  function statusLineBlock(target) {
    const shared = globalThis.GlossWriting;
    if (!model.statusLine || typeof shared?.renderStatusLine !== "function") return;
    const line = shared.renderStatusLine(model.statusLine, { onAction: () => handlers.onStatusAction?.() });
    const action = line.querySelector?.(".st-action");
    action?.setAttribute("data-focus", "status-action");
    target.append(line);
  }

  // The empty window says that only changes were checked; one click checks the
  // text that was in the field before.
  function checkAllButton(target) {
    const note = target.querySelector(".gs-empty .gs-empty-note");
    if (!note || model.canCheckAll !== true) return;
    const button = element("button", { class: "gs-pill", type: "button", "data-focus": "check-all" }, "Check all text");
    button.style.alignSelf = "center";
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => handlers.onCheckAll?.());
    note.after(button);
  }

  // The list keeps every tool of the former tabs as quiet sections: Fix all,
  // the state of AI checks, My words and dismissed suggestions.
  function renderExtras(target) {
    const fixable = fixableIds();
    if (fixable.length >= FIX_ALL_MIN) {
      target.append(globalThis.GlossWriting.renderFixAllSection(fixable.length, () => handlers.onFixAll?.(fixable)));
    }
    if (model.checksNotice) {
      const box = section("");
      box.append(element("p", { role: "status" }, model.checksNotice));
      target.append(box);
    }
    if (model.tab === "ai") {
      const box = section("AI checks");
      if (model.setup) {
        box.append(element("p", { role: "status" }, model.setup.line));
        const getIt = element("a", { class: "gs-link", href: model.setup.url, target: "_blank", rel: "noopener noreferrer" }, model.setup.link);
        const open = element("button", { class: "gs-pill", type: "button", "data-focus": "setup" }, model.setup.action);
        open.addEventListener("click", () => handlers.onSetup?.());
        box.append(getIt, open);
      } else {
        statusBlock(box);
      }
      if (box.childElementCount > 1) target.append(box);
    }
    const words = section("My words");
    const todayWords = Array.isArray(model.todayWords) ? model.todayWords : [];
    for (const word of todayWords) {
      const used = word.usedToday === true;
      const row = element("div", {
        class: "gs-section-row", title: String(word.reason ?? ""),
        "aria-label": `${word.text}, ${used ? "used today" : "not yet"}`,
      });
      row.append(element("span", { class: "gs-section-text" }, String(word.text ?? "")));
      row.append(element("span", {}, used ? "used today" : "not yet"));
      words.append(row);
    }
    if (model.tab === "learning") statusBlock(words);
    target.append(words);
    const dismissed = dismissedAll();
    if (dismissed.length) {
      const box = section("");
      const toggle = link(model.showDismissed ? "Hide dismissed" : `Show dismissed (${dismissed.length})`,
        () => handlers.onToggleDismissed?.(), { "aria-expanded": String(model.showDismissed === true), "data-focus": "dismissed" });
      box.append(toggle);
      if (model.showDismissed === true) {
        for (const suggestion of dismissed) {
          const target = String(suggestion.original || suggestion.replacement || "this text").slice(0, 80);
          const row = element("div", { class: "gs-section-row", "data-id": `dismissed:${suggestion.id}` });
          row.append(element("span", { class: "gs-section-text" }, target));
          row.append(link("Restore", () => handlers.onRestore?.(suggestion.id), {
            "data-focus": "restore", "aria-label": `Restore suggestion for ${target}`,
          }));
          box.append(row);
        }
      }
      target.append(box);
    }
  }

  function focusDescriptor(node) {
    if (!node || node === rail || !rail?.contains(node)) return null;
    const row = node.closest?.("[data-id]");
    return { id: row?.getAttribute("data-id") ?? null, focus: node.getAttribute?.("data-focus") ?? null };
  }

  function escapeValue(value) {
    return typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(value) : String(value).replace(/["\\]/g, "\\$&");
  }

  // Puts focus back on the same control after a redraw, or on the first
  // control of the suggestion that took the place of the one decided.
  function refocus(descriptor) {
    if (!descriptor || !rail) return false;
    const scope = descriptor.id ? rail.querySelector(`[data-id="${escapeValue(descriptor.id)}"]`) : null;
    const pick = (where) => (descriptor.focus ? where?.querySelector(`[data-focus="${escapeValue(descriptor.focus)}"]`) : null);
    const same = pick(scope) ?? pick(rail);
    if (same && !same.disabled) {
      same.focus({ preventScroll: true });
      return true;
    }
    const first = rail.querySelector('[data-focus="accept"]:not(:disabled), [data-focus="fix"]:not(:disabled), [data-focus="undo"], button:not(:disabled)');
    first?.focus({ preventScroll: true });
    return Boolean(first);
  }

  // A control used from the keyboard may move focus into the field while its
  // action runs; remember where focus should return once it is done.
  function rememberKeyboardAction(event) {
    if (event.detail !== 0) return;
    const descriptor = focusDescriptor(event.target?.closest?.("button"));
    if (descriptor) pendingFocus = { ...descriptor, until: Date.now() + 5000 };
  }

  function render() {
    if (!rail || !model) return;
    if (panelPress) {
      panelRenderPending = true;
      return;
    }
    const shared = globalThis.GlossWriting;
    if (typeof shared?.renderSuggestionWindow !== "function") return;
    const focused = focusDescriptor(shadow?.activeElement);
    const items = windowItems();
    // Keep the same suggestion on screen across updates when it is still
    // there; otherwise the nearest position.
    compactIndex = typeof shared.compactIndexFor === "function"
      ? shared.compactIndexFor(items, compactId, compactIndex)
      : Math.max(0, Math.min(compactIndex, Math.max(0, items.length - 1)));
    compactId = items[compactIndex]?.id ?? null;
    const content = JSON.stringify([model, compactIndex, compactView]);
    if (content === drawn) {
      // Only the place on the page may differ.
      handlers.onCompactPreview?.(compactId);
      returnPendingFocus();
      position();
      return;
    }
    drawn = content;
    const voiceWord = (item) => item.replacement || item.original;
    shared.renderSuggestionWindow(rail, {
      items,
      index: compactIndex,
      view: compactView ? "one" : "list",
      status: lastAction(),
      checking: model.scanning === true || model.waiting === true,
      notChecked: model.notChecked || "",
      heldBack: model.heldBack === true,
      aiWaits: model.aiWaits === true,
      emptyText: model.checksNotice || "",
      hasExtras: hasExtras(),
    }, {
      onAccept: (id, replacement) => handlers.onApply?.(id, replacement),
      onDismiss: (id) => handlers.onDismiss?.(id),
      onUndo: () => handlers.onUndo?.(),
      onCheckAi: () => handlers.onCheckAi?.(),
      onIndex: (index) => {
        compactIndex = index;
        compactId = items[index]?.id ?? null;
        render();
      },
      onToggleView: (view) => {
        compactView = view !== "list";
        render();
      },
      onClose: () => close(true),
      onSettings: () => handlers.onSetup?.(),
      settingsLabel: "Open extension settings",
      closeLabel: "Close writing suggestions",
      ...(typeof handlers.onAddToDictionary === "function" ? { onAddToDictionary: (id) => handlers.onAddToDictionary?.(id) } : {}),
      ...(typeof handlers.onOpenWords === "function" ? { onOpenWords: (id) => handlers.onOpenWords?.(id) } : {}),
      onListen: (id, button) => {
        const item = items.find((entry) => entry.id === id);
        if (item) pronounce(voiceWord(item), button);
      },
      listenAvailable: (item) => canPronounce(voiceWord(item)),
      onPreview: (id) => handlers.onCompactPreview?.(id),
      renderExtras,
    });
    checkAllButton(rail);
    // At the bottom of the one-suggestion window and of the list alike.
    statusLineBlock(rail);
    if (focused) {
      pendingFocus = null;
      // A row of the list has its keyboard back already.
      if (!focusDescriptor(shadow?.activeElement)) refocus(focused);
    } else returnPendingFocus();
    position();
  }

  function returnPendingFocus() {
    if (!pendingFocus || model.applying) return;
    const target = pendingFocus;
    pendingFocus = null;
    if (Date.now() <= target.until) refocus(target);
  }

  function refreshVoiceControls() {
    drawn = null;
    if (rail) render();
  }

  function finishPanelPress(press) {
    if (!press || panelPress !== press) return;
    panelPress = null;
    if (panelRenderPending) {
      panelRenderPending = false;
      render();
    }
  }

  function beginPanelPointer(event) {
    if (event.button !== 0 || !event.isPrimary) return;
    panelPress = { pointerId: event.pointerId, clicked: false };
  }

  function finishPanelClick() {
    const press = panelPress;
    if (!press) return;
    press.clicked = true;
    schedulePanelTimer(() => finishPanelPress(press), 0);
  }

  function onDocumentPointerUp(event) {
    const press = panelPress;
    if (press?.pointerId !== event.pointerId) return;
    schedulePanelFrame(() => schedulePanelFrame(() => {
      if (!press.clicked) finishPanelPress(press);
    }));
  }

  function onDocumentPointerDown(event) {
    const path = event.composedPath?.() ?? [];
    if (!path.some((node) => node === host)) pendingFocus = null;
    // A click outside the compact window closes it without dismissing
    // anything (the full list stays open; the card has its own handler).
    if (rail && compactView && !path.some((node) => node === host || node?.getRootNode?.() === shadow)) {
      close(false);
    }
  }

  function onDocumentPointerCancel(event) {
    const press = panelPress;
    if (press?.pointerId === event.pointerId) schedulePanelTimer(() => finishPanelPress(press), 0);
  }

  function onDocumentKeyDown(event) {
    // A suggestion card lives in the other gloss shadow root. Let that top
    // surface handle Escape without closing the window underneath it.
    if (globalThis.glossUi?.isOwnNode?.(event.target) === true) return;
    const path = event.composedPath?.() ?? [];
    const inside = path.some((node) => node === host || node?.getRootNode?.() === shadow);
    // Typing elsewhere means the learner has moved on; do not pull focus back.
    if (!inside) pendingFocus = null;
    const plainEscape = event.key === "Escape" && event.defaultPrevented !== true && event.repeat !== true
      && event.isComposing !== true && event.keyCode !== 229
      && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    if (plainEscape && rail) {
      // A plain Escape closes the window without dismissing a suggestion.
      // Only focus inside this overlay is returned to the writing field; host
      // controls keep their focus and selection and still receive the key.
      if (inside) event.stopPropagation();
      close(inside);
    }
  }

  function isOwnNode(node) {
    return Boolean(host && (node === host || shadow?.contains(node)));
  }

  globalThis.glossPanel = Object.freeze({
    isOwnNode,
    setWidgetSuppressed,
    setEnabled(value) {
      enabled = value === true;
      if (!enabled) {
        detachDocumentListeners();
        detachLayoutListeners();
        close(false);
        setField(null);
      } else {
        attachDocumentListeners();
        attachLayoutListeners();
      }
    },
    suspend() {
      detachDocumentListeners();
      detachLayoutListeners();
      close(false);
      setField(null);
      host?.remove();
    },
    resume() {
      if (!enabled) return;
      attachDocumentListeners();
      attachLayoutListeners();
    },
    setField,
    widgetBounds,
    widgetElement: () => widget,
    render(nextModel, nextHandlers = {}) {
      model = nextModel;
      handlers = nextHandlers;
      syncWidgetDot();
      if (rail) render();
      if (widget) position();
    },
    close,
    isOpen: () => Boolean(rail),
    showInList,
    canPronounce,
    pronounce,
  });
})();
