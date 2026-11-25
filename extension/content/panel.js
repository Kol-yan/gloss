// The field button and compact suggestion rail. The controller owns all data;
// this view renders that same document state in the panel and inline card.
(() => {
  const TABS = ["checks", "ai", "learning"];
  const LABELS = { checks: "Checks", ai: "AI", learning: "Learning" };
  const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
  const BRAND_MARK_PATH = "M35.5841 69.1198V48.6398H32.0001C28.501 48.64 24.875 48.17 21.12 47.232C17.451 46.208 13.995 44.714 10.752 42.752C7.595 40.704 4.992 38.144 2.944 35.072C0.981412 31.9144 0 28.2024 0 23.9358C0 19.4984 0.938745 15.7864 2.81608 12.7998C4.69341 9.72776 7.16808 7.2531 10.2401 5.37576C13.3974 3.49843 16.8534 2.13309 20.6081 1.27976C24.4481 0.42643 28.2454 0 32.0001 0H60.5441V4.47976H51.8401L50.9441 5.37576V64.3838L35.5841 69.1198ZM27.7761 87.0398C23.9361 87.0398 20.6507 86.3571 17.9201 84.9918C15.1894 83.5411 13.0987 81.7064 11.6481 79.4878C10.2827 77.2691 9.60008 74.9224 9.60008 72.4478C9.60008 69.5464 10.4534 67.2851 12.1601 65.6638C13.8667 63.9571 15.8721 63.1038 18.1761 63.1038C20.4801 63.1038 22.4001 63.9144 23.9361 65.5358C25.5574 67.0718 26.3681 68.9918 26.3681 71.2958C26.3681 73.5998 25.5574 75.5624 23.9361 77.1838C22.3147 78.7198 20.3947 79.4878 18.1761 79.4878C17.1521 79.4878 16.2561 79.1891 15.4881 78.5918C14.7201 77.9944 14.1227 77.3118 13.6961 76.5438C13.2694 75.6904 12.9707 74.9224 12.8001 74.2398H16.6401C16.9814 75.2638 17.4934 76.4158 18.1761 77.6958C18.9441 78.8904 19.9681 79.9571 21.2481 80.8958C22.5281 81.7491 24.1494 82.1758 26.1121 82.1758C28.5014 82.1758 30.6774 81.1944 32.6401 79.2318C34.6027 77.2691 35.5841 73.8984 35.5841 69.1198L50.9441 64.3838C50.944 68.821 50.219 72.533 48.768 75.52C47.403 78.421 45.568 80.725 43.264 82.432C40.96 84.138 38.443 85.333 35.712 86.016C33.067 86.698 30.421 87.04 27.776 87.04Z";
  // Order in which kinds of findings are listed; each kind gets one caption.
  const KIND_ORDER = ["spelling", "grammar", "punctuation", "correction", "style"];
  // "Fix all N" appears once a kind has at least this many findings that can
  // be applied without reading them one by one.
  const FIX_ALL_MIN = 2;
  const STYLE = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .widget, .rail {
      position: fixed; z-index: 2147483647; color: #203139;
      background: #fffdf9; border: 1px solid #d6cec1; border-radius: 14px;
      box-shadow: 0 18px 40px -22px rgb(32 49 57 / .45), 0 2px 8px rgb(32 49 57 / .12);
      font: 14px/1.4 system-ui, sans-serif;
    }
    .widget { display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border-radius: 50%; cursor: pointer; color: #0d7a72; background: #fffdf9; border: 2px solid #0d7a72; }
    .widget[hidden] { display: none; }
    .widget svg { display: block; width: 14px; height: 20px; }
    .widget .count { font-size: 13px; font-weight: 700; line-height: 1; color: #b42318; }
    .widget.has-count { border-color: #b42318; }
    .widget.scanning { border-color: #8a9aa0; animation: gloss-pulse 1.2s ease-in-out infinite; }
    @keyframes gloss-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }
    .compact { display: flex; flex-direction: column; gap: 10px; width: min(300px, calc(100vw - 16px)); padding: 12px 14px; }
    .compact .chead { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .compact .clogo { display: block; width: 24px; height: 24px; flex: none; }
    .compact .ctitlerow { display: flex; align-items: center; gap: 8px; }
    .compact .ctitle { font-size: 14px; font-weight: 700; }
    .compact .ccount { display: inline-grid; place-items: center; min-width: 20px; height: 20px; padding: 0 6px; border-radius: 999px; background: #e4e0d8; color: #51656e; font-size: 12px; font-weight: 700; }
    .compact .ctitlerow .lnk { margin-left: auto; }
    .compact .cicons { display: flex; align-items: center; gap: 4px; }
    .compact .cnav { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .compact .caccept { flex: 1; border: 1px solid #0a665f; border-radius: 999px; padding: 6px 12px; color: #fff; background: #0a665f; font-weight: 650; }
    .compact .cnavbtn { border: 0; background: none; font-size: 18px; padding: 2px 8px; color: #0a665f; }
    .rail { display: flex; flex-direction: column; width: min(342px, calc(100vw - 16px)); max-height: calc(100vh - 24px); overflow: hidden; pointer-events: auto; }
    .header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 14px 0; }
    .title { font-size: 14px; font-weight: 600; }
    button { font: inherit; color: inherit; cursor: pointer; }
    button:focus-visible { outline: 3px solid #0d7a72; outline-offset: 2px; }
    .close { position: relative; display: grid; place-items: center; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: #51656e; }
    .close::after { content: ""; position: absolute; inset: -6px; }
    .close:hover { color: #203139; }
    .close svg { display: block; width: 18px; height: 18px; }
    .tabs { display: grid; grid-template-columns: repeat(3, 1fr); margin-top: 8px; border-bottom: 1px solid #d6cec1; }
    .tab { padding: 7px 0; border: 0; border-bottom: 2px solid transparent; background: transparent; font-size: 13px; font-weight: 400; }
    .tab[aria-selected="true"] { color: #0a665f; border-bottom-color: #0a665f; font-weight: 600; }
    .count { margin-left: 4px; }
    .body { overflow: auto; overscroll-behavior: contain; padding: 0 14px 6px; }
    .status { margin: 0 0 10px; color: #51656e; font-size: 12px; }
    .body > .status:first-child { margin-top: 12px; }
    .body > .action { margin-bottom: 12px; }
    .gl { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 0 2px; color: #a03a26; font-size: 12px; font-weight: 600; }
    .gl.style { color: #2b5a8a; }
    .gl.flags { color: #51656e; }
    .gl h3 { margin: 0; font: inherit; }
    .lnk { flex: none; padding: 0; border: 0; background: none; color: #0a665f; font-size: 12px; font-weight: 600; text-decoration: underline; text-underline-offset: 3px; }
    .dismissed-toggle { display: block; margin: 8px 0; }
    .restore { flex: none; align-self: center; padding: 0 0 0 8px; border: 0; background: none; color: #0a665f; font-size: 12px; font-weight: 600; text-decoration: underline; text-underline-offset: 3px; }
    .done { display: flex; align-items: center; gap: 8px; margin: 10px 0 0; color: #51656e; font-size: 12px; }
    .list .sl { padding: 9px 0; border-bottom: 1px solid #e1dbd1; }
    .list .sl:last-child { border-bottom: 0; }
    .list .sl:not(.learning) .sl-icons, .list .sl:not(.learning) .sl-more { display: none; }
    .list .sl:is([data-kind="grammar"], [data-kind="punctuation"], [data-kind="style"]) .sl-why { display: block; }
    .list .sl:not(.learning):is(:hover, :focus-within, .open) .sl-icons { display: flex; }
    .list .sl:not(.learning):is(:hover, :focus-within, .open) .sl-more { display: block; }
    .list .sl.advice:focus-visible { outline: 2px solid #0d7a72; outline-offset: 2px; }
    .action { border: 1px solid #0a665f; border-radius: 999px; padding: 5px 11px; color: #fff; background: #0a665f; font-weight: 650; }
    .action:disabled { cursor: not-allowed; opacity: .6; }
    .empty { margin: 12px 0; color: #51656e; text-align: center; font-size: 13px; }
    .setup { padding: 22px 8px 16px; text-align: center; }
    .setup .spark { display: grid; place-items: center; width: 40px; height: 40px; margin: 0 auto 12px; border-radius: 12px; color: #0a665f; background: #d6efe8; }
    .setup .spark svg { width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
    .setup .line { margin: 0 0 4px; font-weight: 600; }
    .setup .note { display: block; margin: 0 0 16px; color: #51656e; font-size: 13px; }
    .learning { display: block; }
    .word { margin: 0; font-size: 15px; }
    .word strong { font-weight: 600; }
    .meaning, .meta { flex-basis: 100%; margin: 4px 0 0; color: #51656e; font-size: 12px; overflow-wrap: anywhere; }
    .sl:not(.learning) .meta { margin-top: 0; }
    .speaker { margin-left: 8px; padding: 0; border: 0; background: none; color: #0a665f; font-size: 12px; font-weight: 600; text-decoration: underline; text-underline-offset: 3px; }
    .speaker:disabled { cursor: default; color: #51656e; text-decoration: none; }
    .today-list { margin: 8px 0 4px; border-top: 1px solid #e1dbd1; }
    .today-row { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; padding: 8px 0; border-bottom: 1px solid #e1dbd1; }
    .today-word { min-width: 0; font-weight: 600; overflow-wrap: anywhere; }
    .today-state { flex: none; color: #51656e; font-size: 12px; }
    .today-state.used { color: #087a69; font-weight: 600; }
    @media (prefers-color-scheme: dark) {
      .widget, .rail { color: #e9efef; background: #1f282b; border-color: #526462; }
      .action { color: #10201f; background: #3fb8aa; border-color: #3fb8aa; }
      .widget { color: #0d7a72; background: #fffdf9; border-color: #0d7a72; }
      .widget .count { color: #b42318; }
      .tab[aria-selected="true"] { color: #8fd9cf; border-bottom-color: #8fd9cf; }
      .tabs, .list .sl { border-color: #35444a; }
      .today-list, .today-row { border-color: #35444a; }
      .close { color: #9fb1b7; }
      .close:hover { color: #e9efef; }
      .gl { color: #f0a493; }
      .gl.style { color: #9cc3ec; }
      .gl.flags, .meaning, .meta, .status, .empty, .done, .speaker:disabled, .setup .note { color: #9fb1b7; }
      .setup .spark { color: #8fd9cf; background: #1e4744; }
      .lnk, .restore, .speaker { color: #8fd9cf; }
      button:focus-visible { outline-color: #8fd9cf; }
      .list .sl.advice:focus-visible { outline-color: #8fd9cf; }
    }
  ` + (globalThis.glossUi?.lineStyle ?? "");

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
  let speech = null;
  let utterance = null;
  let panelPointerId = null;
  let panelPointerClickSeen = false;
  let panelRenderPending = false;
  // The finding whose details were opened by a tap; kept across redraws.
  let openRow = null;
  let compactView = true;
  let compactIndex = 0;
  // A late local or cloud reply can redraw the line under the pointer. Keep
  // that row's details open until the pointer moves to another row or leaves.
  let hoveredRow = null;
  // Where keyboard focus goes back to once an action started from the panel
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
    panelPointerId = null;
    panelPointerClickSeen = false;
    panelRenderPending = false;
  }

  function attachLayoutListeners() {
    if (!enabled || layoutListenersAttached) return;
    layoutListenersAttached = true;
    if (!resizeObserver && typeof ResizeObserver === "function") resizeObserver = new ResizeObserver(() => position());
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    window.addEventListener("orientationchange", position);
    speech?.addEventListener?.("voiceschanged", refreshVoiceControls);
  }

  function detachLayoutListeners() {
    if (!layoutListenersAttached) return;
    layoutListenersAttached = false;
    window.removeEventListener("resize", position);
    window.removeEventListener("scroll", position, true);
    window.removeEventListener("orientationchange", position);
    speech?.removeEventListener?.("voiceschanged", refreshVoiceControls);
    resizeObserver?.disconnect();
    resizeObserver = null;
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
      shadow = host.attachShadow({ mode: "closed" });
      const style = document.createElement("style");
      style.textContent = STYLE;
      shadow.append(style);
      resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => position()) : null;
      try {
        speech = window.speechSynthesis ?? null;
      } catch {
        speech = null;
      }
    }
    document.documentElement.append(host);
    attachLayoutListeners();
    return shadow;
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

  function localVoice() {
    try {
      if (!speech || typeof SpeechSynthesisUtterance !== "function") return null;
      const voices = speech.getVoices();
      const select = globalThis.GlossWriting?.selectLocalEnglishVoice;
      const candidate = typeof select === "function" ? select(voices) : null;
      return candidate?.localService === true && /^en(?:-|$)/i.test(candidate.lang) ? candidate : null;
    } catch {
      return null;
    }
  }

  function stopSpeech() {
    utterance = null;
    try { speech?.cancel(); } catch { /* The field view can still close. */ }
  }

  function pronounce(word, button) {
    const voice = localVoice();
    if (!voice || !speech) return;
    stopSpeech();
    try {
      const next = new SpeechSynthesisUtterance(word);
      next.voice = voice;
      next.lang = voice.lang;
      utterance = next;
      next.onend = () => { if (utterance === next) utterance = null; };
      next.onerror = () => { if (utterance === next) utterance = null; };
      speech.speak(next);
      button.textContent = "Stop";
      button.setAttribute("aria-label", `Stop pronunciation of ${word}`);
      next.onend = () => {
        if (utterance !== next) return;
        utterance = null;
        button.textContent = "Listen";
        button.setAttribute("aria-label", `Pronounce ${word}`);
      };
      next.onerror = next.onend;
    } catch {
      utterance = null;
      button.textContent = "Listen";
    }
  }

  function hasBadgeClass(node, name) {
    try {
      return node?.classList?.contains(name) === true;
    } catch {
      return false;
    }
  }

  function syncWidgetDot() {
    if (!widget) return;
    // The numbers and names come from the shared suggestion view model, so
    // the Mac badge shows the same count with the same announcement. The
    // shared bundle loads before the content scripts; without it the widget
    // falls back to the same local computation.
    const shared = globalThis.GlossWriting;
    const total = typeof shared?.openSuggestionCount === "function"
      ? shared.openSuggestionCount(model)
      : (Array.isArray(model?.compactItems)
        ? model.compactItems.length
        : ["checks", "ai", "learning"].reduce((sum, tab) => sum + Number((model?.counts ?? {})[tab] ?? 0), 0));
    const scanning = model?.scanning === true;
    const accessibleName = typeof shared?.badgeAccessibleName === "function"
      ? shared.badgeAccessibleName(total)
      : (total > 0 ? `Open gloss writing suggestions, ${total} open` : "Open gloss writing suggestions");
    if (total > 0) widget.classList.add("has-count");
    else widget.classList.remove("has-count");
    if (scanning) widget.classList.add("scanning");
    else widget.classList.remove("scanning");
    for (const child of [...widget.children]) {
      if (hasBadgeClass(child, "count") || hasBadgeClass(child, "brand-mark")) child.remove();
    }
    if (total > 0) {
      const count = element("span", { class: "count", "aria-hidden": "true" }, String(total));
      widget.append(count);
      widget.setAttribute("aria-label", accessibleName);
    } else {
      const fresh = document.createElementNS(SVG_NAMESPACE, "svg");
      fresh.setAttribute("class", "brand-mark");
      fresh.setAttribute("viewBox", "0 0 60.5441 87.04");
      fresh.setAttribute("aria-hidden", "true");
      fresh.setAttribute("focusable", "false");
      const glyph = document.createElementNS(SVG_NAMESPACE, "path");
      glyph.setAttribute("d", BRAND_MARK_PATH);
      glyph.setAttribute("fill", "#0d7a72");
      fresh.append(glyph);
      widget.append(fresh);
      widget.setAttribute("aria-label", accessibleName);
    }
  }
  function getWidget() {
    if (widget) return widget;
    widget = element("button", {
      type: "button", class: "widget", title: "Open gloss writing suggestions",
      "aria-label": "Open gloss writing suggestions", "aria-expanded": "false",
    });
    widget.hidden = widgetSuppressed || Boolean(rail);
    const mark = document.createElementNS(SVG_NAMESPACE, "svg");
    mark.setAttribute("class", "brand-mark");
    mark.setAttribute("viewBox", "0 0 60.5441 87.04");
    mark.setAttribute("aria-hidden", "true");
    mark.setAttribute("focusable", "false");
    const glyph = document.createElementNS(SVG_NAMESPACE, "path");
    glyph.setAttribute("d", BRAND_MARK_PATH);
    glyph.setAttribute("fill", "#0d7a72");
    mark.append(glyph);
    widget.append(mark);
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
    activeField = field?.isConnected ? field : null;
    if (!activeField) {
      widget?.remove();
      widget = null;
      if (rail) close(false);
      return;
    }
    getWidget();
    resizeObserver?.disconnect();
    resizeObserver?.observe(activeField);
    position();
  }

  function setWidgetSuppressed(value) {
    widgetSuppressed = value === true;
    if (widget) widget.hidden = widgetSuppressed || Boolean(rail);
  }

  function position() {
    if (!host?.isConnected || !activeField?.isConnected) return;
    if (widget?.isConnected) {
      const box = activeField.getBoundingClientRect();
      const margin = 8;
      const width = 28;
      let left = box.right - width;
      let top = box.height < 38 ? box.bottom + 4 : box.bottom - width;
      if (top + width > window.innerHeight - margin) top = box.top - width - 4;
      left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));
      top = Math.max(margin, Math.min(top, window.innerHeight - width - margin));
      widget.style.left = `${left}px`;
      widget.style.top = `${top}px`;
    }
    if (rail?.isConnected) {
      rail.style.maxHeight = "";
      const bounds = rail.getBoundingClientRect();
      const margin = 8;
      const fieldBox = activeField.getBoundingClientRect();
      const gap = 8;
      const roomRight = window.innerWidth - fieldBox.right;
      const roomLeft = fieldBox.left;
      const roomBelow = window.innerHeight - fieldBox.bottom;
      const roomAbove = fieldBox.top;
      const minHeight = Math.min(bounds.height, 160);
      let left;
      let top;
      let maxHeight = "";
      // Beside the field when there is room, so the text being corrected stays
      // visible; otherwise under or over it, whichever has more room.
      if (roomRight >= bounds.width + 12) {
        left = fieldBox.right + gap;
        top = fieldBox.top;
      } else if (roomLeft >= bounds.width + 12) {
        left = fieldBox.left - bounds.width - gap;
        top = fieldBox.top;
      } else if (Math.max(roomBelow, roomAbove) - gap * 2 >= minHeight) {
        const below = roomBelow >= roomAbove;
        const room = (below ? roomBelow : roomAbove) - gap * 2;
        left = fieldBox.left;
        if (bounds.height > room) maxHeight = `${Math.floor(room)}px`;
        top = below ? fieldBox.bottom + gap : fieldBox.top - gap - Math.min(bounds.height, room);
      } else {
        left = fieldBox.left - bounds.width - gap;
        top = fieldBox.top;
      }
      left = Math.max(margin, Math.min(left, window.innerWidth - bounds.width - margin));
      rail.style.maxHeight = maxHeight;
      top = Math.max(margin, Math.min(top, window.innerHeight - Math.min(bounds.height, maxHeight ? parseInt(maxHeight, 10) : bounds.height) - margin));
      rail.style.left = `${left}px`;
      rail.style.top = `${top}px`;
    }
  }

  function widgetBounds() {
    if (!widget?.isConnected || widget.hidden) return null;
    const { left, top, right, bottom } = widget.getBoundingClientRect();
    return { left, top, right, bottom };
  }

  // A fresh badge click always restarts the compact window from the first
  // item; showCompact reopens the rail on a specific item instead.
  function openRail(reset = true) {
    if (!enabled || !activeField) return;
    if (reset) {
      compactView = true;
      compactIndex = 0;
    }
    const tree = root();
    if (!rail) {
      rail = element("section", { class: "rail", role: "dialog", "aria-label": "Writing suggestions" });
      rail.addEventListener("pointerdown", beginPanelPointer, true);
      rail.addEventListener("pointermove", rememberHoveredRow);
      rail.addEventListener("pointerleave", () => { hoveredRow = null; });
      rail.addEventListener("click", finishPanelClick, true);
      tree.append(rail);
    }
    if (widget) widget.hidden = true;
    widget?.setAttribute("aria-expanded", "true");
    render();
    position();
    tree.querySelector('[role="tab"]')?.focus();
  }

  // Opens the compact window on one suggestion (e.g. from a card's See
  // more): the rail opens if closed, the compact list shows that item.
  function showCompact(id) {
    if (!enabled || !activeField) return;
    if (!rail) openRail(false);
    if (!rail || !model) return;
    compactView = true;
    const items = compactList();
    const index = items.findIndex((item) => item.id === id);
    compactIndex = index >= 0 ? index : 0;
    render();
  }

  function close(restoreFocus = false) {
    rail?.remove();
    rail = null;
    openRow = null;
    hoveredRow = null;
    pendingFocus = null;
    widget?.setAttribute("aria-expanded", "false");
    if (widget) widget.hidden = widgetSuppressed;
    stopSpeech();
    handlers.onClose?.();
    if (restoreFocus && activeField?.isConnected) {
      try { activeField.focus({ preventScroll: true }); } catch { activeField.focus(); }
    }
  }

  function tabButton(tab, count, active) {
    const button = element("button", {
      class: "tab", type: "button", role: "tab", "data-tab": tab,
      "aria-selected": String(active), tabindex: active ? "0" : "-1",
    });
    button.append(document.createTextNode(LABELS[tab]));
    if (count > 0) button.append(element("span", { class: "count", "aria-label": `${count} items` }, String(count)));
    button.addEventListener("click", () => {
      handlers.onTab?.(tab);
      model = { ...model, tab };
      render();
    });
    return button;
  }

  function lineHandlers(id) {
    return {
      apply: (replacement) => handlers.onApply?.(id, replacement),
      dismiss: () => handlers.onDismiss?.(id),
      ...(typeof handlers.onAddToDictionary === "function" ? { addToDictionary: () => handlers.onAddToDictionary?.(id) } : {}),
    };
  }

  function asListItem(line, id) {
    line.setAttribute("role", "listitem");
    line.setAttribute("data-id", id);
    // Advice rows have no visible correction button to reveal their dismiss
    // action. Make the row a keyboard stop so focus can reveal that action.
    if (line.classList.contains("advice") && !line.querySelector('[data-focus="action"]')) {
      line.tabIndex = 0;
    }
    if (openRow === id || hoveredRow === id) line.classList.add("open");
    return line;
  }

  function pronunciation(suggestion) {
    const ipa = typeof suggestion.ipa === "string" && suggestion.ipa.length > 0 && suggestion.ipa.length <= 100
      ? suggestion.ipa : "IPA unavailable";
    const meta = element("p", { class: "meta" }, ipa);
    const lexicalWord = /^(?:\p{Script=Latin}[\p{Script=Latin}\u0300-\u036f]*)(?:['’\-\u2010\u2011]\p{Script=Latin}[\p{Script=Latin}\u0300-\u036f]*)*$/u.test(suggestion.replacement || "");
    const voice = localVoice();
    const listen = element("button", {
      class: "speaker", type: "button", disabled: !voice || !lexicalWord, "data-focus": "listen",
      "aria-label": voice && lexicalWord ? `Pronounce ${suggestion.replacement}` : "No local English voice is available",
    }, "Listen");
    listen.addEventListener("click", () => pronounce(suggestion.replacement, listen));
    meta.append(listen);
    return meta;
  }

  // Learning items are never applied from here: a saved phrase that would
  // replace words stands in the same line as a correction, without a control.
  function learningLine(suggestion) {
    const ui = globalThis.glossUi;
    const phrase = suggestion.replacement || suggestion.original;
    let line;
    if (suggestion.original && suggestion.replacement && suggestion.original !== suggestion.replacement && ui?.suggestionLine) {
      line = ui.suggestionLine(suggestion, {});
    } else {
      line = element("div", { class: "sl" });
      const word = element("p", { class: "word" });
      word.append("You used one of your words: ", element("strong", {}, phrase));
      line.append(word);
    }
    line.classList.add("learning");
    line.append(pronunciation(suggestion));
    if (suggestion.meaning) line.append(element("p", { class: "meaning" }, suggestion.meaning));
    return asListItem(line, suggestion.id);
  }

  function findingLine(suggestion) {
    if (suggestion.origin === "learning") return learningLine(suggestion);
    return asListItem(globalThis.glossUi.suggestionLine(suggestion, lineHandlers(suggestion.id)), suggestion.id);
  }
  function dismissedLine(suggestion) {
    const line = globalThis.glossUi.suggestionLine(suggestion);
    const target = String(suggestion.original || suggestion.replacement || "this text").slice(0, 80);
    const restore = element("button", {
      class: "restore", type: "button", "data-focus": "restore",
      "aria-label": `Restore suggestion for ${target}`,
    }, "Restore");
    restore.addEventListener("click", () => handlers.onRestore?.(suggestion.id));
    line.append(restore);
    return asListItem(line, suggestion.id);
  }

  function flagLine(flag) {
    const ui = globalThis.glossUi;
    const label = flag.busy ? "Analyzing…" : flag.failed ? "Retry analysis" : "Analyze sentence";
    const short = ui.shorten(flag.text);
    const reason = flag.categories
      .map((category) => ({ correction: "Correction", clarity: "Clarity", word_choice: "Word choice" }[category]))
      .filter(Boolean)
      .join(" · ");
    const line = ui.adviceLine(flag.text, {
      action: {
        label,
        name: `${label.replace("…", "")}: ${short}`,
        disabled: Boolean(flag.busy),
        run: () => handlers.onAnalyze?.(flag),
      },
      dismiss: () => handlers.onDismissFlag?.(flag.id),
      dismissName: `Dismiss flag for ${short}`,
      reason,
    });
    return asListItem(line, `flag:${flag.id}`);
  }

  function caption(kind, label, fixable) {
    const row = element("div", { class: `gl ${kind}` });
    row.append(element("h3", {}, label));
    if (fixable.length >= FIX_ALL_MIN) {
      const fixAll = element("button", {
        class: "lnk", type: "button", "data-focus": `fixall:${kind}`,
        "aria-label": `Fix all ${fixable.length} ${label.toLowerCase()} suggestions`,
      }, `Fix all ${fixable.length}`);
      fixAll.addEventListener("mousedown", (event) => event.preventDefault());
      fixAll.addEventListener("click", () => handlers.onFixAll?.(fixable.map((suggestion) => suggestion.id)));
      row.append(fixAll);
    }
    return row;
  }

  function group(kind, label, lines, fixable = []) {
    const section = element("section", { class: "group", "aria-label": label });
    const list = element("div", { class: "list", role: "list", "aria-label": `${label} suggestions` });
    list.append(...lines);
    section.append(caption(kind, label, fixable), list);
    return section;
  }

  // Findings grouped by kind, in text order inside each group.
  function groupedFindings(suggestions, withFixAll) {
    const ui = globalThis.glossUi;
    const byKind = new Map();
    for (const suggestion of suggestions) {
      const kind = ui.kindOf(suggestion);
      if (!byKind.has(kind)) byKind.set(kind, []);
      byKind.get(kind).push(suggestion);
    }
    return KIND_ORDER.filter((kind) => byKind.has(kind)).map((kind) => {
      const items = byKind.get(kind);
      const fixable = withFixAll
        ? items.filter((suggestion) => suggestion.source === "local" && suggestion.origin !== "learning"
          && suggestion.category !== "expression" && typeof suggestion.replacement === "string" && !suggestion.meaningChange)
        : [];
      return group(kind, ui.kindLabel(kind), items.map(findingLine), fixable);
    });
  }

  function undoLine(undo) {
    const line = element("p", { class: "done", role: "status" }, `Fixed ${undo.count}.`);
    const button = element("button", { class: "lnk", type: "button", "data-focus": "undo", "aria-label": "Undo Fix all" }, "Undo");
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => handlers.onUndoFixAll?.());
    line.append(button);
    return line;
  }

  function focusDescriptor(node) {
    if (!node || node === rail || !rail?.contains(node)) return null;
    const row = node.closest?.("[data-id]");
    const rows = [...rail.querySelectorAll("[data-id]")];
    return {
      tab: node.getAttribute?.("role") === "tab" ? node.getAttribute("data-tab") : null,
      panel: node.getAttribute?.("role") === "tabpanel",
      id: row?.getAttribute("data-id") ?? null,
      focus: node.getAttribute?.("data-focus") ?? null,
      index: row ? rows.indexOf(row) : -1,
    };
  }

  function escapeValue(value) {
    return typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(value) : String(value).replace(/["\\]/g, "\\$&");
  }

  function focusFirstControl(row) {
    const target = row?.querySelector(".sl-fix, button:not(:disabled)");
    if (!target) return false;
    target.focus();
    return true;
  }

  // Puts focus back on the same control after a redraw, or on the line that
  // took the place of a line that was applied or dismissed.
  function refocus(descriptor) {
    if (!descriptor || !rail) return false;
    if (descriptor.tab) {
      const tab = rail.querySelector(`[data-tab="${escapeValue(descriptor.tab)}"]`);
      tab?.focus();
      return Boolean(tab);
    }
    if (descriptor.panel) {
      rail.querySelector('[role="tabpanel"]')?.focus();
      return true;
    }
    if (descriptor.id) {
      const row = rail.querySelector(`[data-id="${escapeValue(descriptor.id)}"]`);
      if (row) {
        const same = descriptor.focus ? row.querySelector(`[data-focus="${escapeValue(descriptor.focus)}"]`) : null;
        if (same && !same.disabled) { same.focus(); return true; }
        return focusFirstControl(row);
      }
    } else if (descriptor.focus) {
      const same = rail.querySelector(`[data-focus="${escapeValue(descriptor.focus)}"]`);
      if (same && !same.disabled) { same.focus(); return true; }
    }
    const rows = [...rail.querySelectorAll("[data-id]")];
    const index = descriptor.index >= 0 ? Math.min(descriptor.index, rows.length - 1) : 0;
    if (rows.length && focusFirstControl(rows[index])) return true;
    const undo = rail.querySelector('[data-focus="undo"]');
    if (undo) { undo.focus(); return true; }
    rail.querySelector('[role="tabpanel"]')?.focus();
    return true;
  }

  // A control used from the keyboard may move focus into the field while its
  // action runs; remember where focus should return once that line is gone.
  function rememberKeyboardAction(event) {
    if (event.detail !== 0) return;
    const descriptor = focusDescriptor(event.target?.closest?.("button"));
    if (descriptor) pendingFocus = { ...descriptor, until: Date.now() + 5000 };
  }

  function revealOnTap(event) {
    if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
    const row = event.target?.closest?.(".list .sl[data-id]");
    if (!row || event.target.closest("button")) return;
    const id = row.getAttribute("data-id");
    openRow = openRow === id ? null : id;
    for (const line of rail.querySelectorAll(".list .sl.open")) line.classList.remove("open");
    if (openRow) row.classList.add("open");
  }

  function rememberHoveredRow(event) {
    const row = event.target?.closest?.(".list .sl[data-id]");
    hoveredRow = row?.getAttribute("data-id") ?? null;
  }

  // One row per sentence: AI error hunks of the same sentence arrive as a
  // single group item, everything else as a single suggestion item.
  // Compact navigation lives in the shared view model so the Mac window
  // steps through rows exactly like the extension rail (wrap-around).
  function stepCompact(index, total, direction) {
    const shared = globalThis.GlossWriting;
    if (typeof shared?.compactStep === "function") return shared.compactStep(index, total, direction);
    if (total <= 0) return 0;
    const clamped = Math.max(0, Math.min(index, total - 1));
    return (clamped + direction + total) % total;
  }

  function compactList() {
    if (Array.isArray(model?.compactItems)) return model.compactItems;
    return (Array.isArray(model?.suggestions) ? model.suggestions : [])
      .map((suggestion) => ({ id: suggestion.id, tab: model?.tab, group: false, suggestion }));
  }

  // The compact window shows one row only: the row carries Apply, the nav
  // carries the single Dismiss, so Dismiss appears exactly once.
  function compactLine(item) {
    const ui = globalThis.glossUi;
    if (item.group && typeof ui?.sentenceLine === "function") {
      const line = ui.sentenceLine(item.suggestion, {
        apply: () => handlers.onApply?.(item.id),
      });
      line.setAttribute("role", "listitem");
      line.setAttribute("data-id", item.id);
      return line;
    }
    if (item.suggestion.origin === "learning") return learningLine(item.suggestion);
    return asListItem(ui.suggestionLine(item.suggestion, lineHandlers(item.id)), item.id);
  }

  // Round green gloss mark for the compact header, white glyph on green.
  function compactLogo() {
    const logo = document.createElementNS(SVG_NAMESPACE, "svg");
    logo.setAttribute("class", "clogo");
    logo.setAttribute("viewBox", "0 0 32 32");
    logo.setAttribute("aria-hidden", "true");
    logo.setAttribute("focusable", "false");
    const disc = document.createElementNS(SVG_NAMESPACE, "circle");
    disc.setAttribute("cx", "16");
    disc.setAttribute("cy", "16");
    disc.setAttribute("r", "16");
    disc.setAttribute("fill", "#0d7a72");
    const glyph = document.createElementNS(SVG_NAMESPACE, "path");
    glyph.setAttribute("d", BRAND_MARK_PATH);
    glyph.setAttribute("fill", "#fffdf9");
    glyph.setAttribute("transform", "translate(8.6, 4.8) scale(0.27)");
    logo.append(disc, glyph);
    return logo;
  }

  function renderCompact() {
    const ui = globalThis.glossUi;
    rail.replaceChildren();
    const header = element("header", { class: "chead" });
    header.append(compactLogo());
    const icons = element("div", { class: "cicons" });
    const gear = element("button", { class: "close", type: "button", "aria-label": "Open extension settings", title: "Settings" }, "⚙");
    gear.addEventListener("click", () => handlers.onSetup?.());
    const closeButton = element("button", { class: "close", type: "button", "aria-label": "Close writing suggestions", title: "Close" });
    if (ui?.icon) closeButton.append(ui.icon("dismiss"));
    else closeButton.textContent = "×";
    closeButton.addEventListener("click", () => close(true));
    icons.append(gear, closeButton);
    header.append(icons);
    rail.append(header);
    const visible = compactList();
    const titleRow = element("div", { class: "ctitlerow" });
    titleRow.append(element("span", { class: "ctitle" }, "Review suggestions"));
    if (visible.length) {
      titleRow.append(element("span", { class: "ccount", "aria-label": `${visible.length} suggestions` }, String(visible.length)));
    }
    const more = element("button", { class: "lnk", type: "button" }, "Show more");
    more.addEventListener("click", () => { compactView = false; render(); });
    titleRow.append(more);
    rail.append(titleRow);
    if (!visible.length) {
      rail.append(element("p", { class: "empty" }, model.empty || "No suggestions."));
    } else {
      compactIndex = Math.max(0, Math.min(compactIndex, visible.length - 1));
      const current = visible[compactIndex];
      rail.append(compactLine(current));
      handlers.onCompactPreview?.(current.id);
      const nav = element("div", { class: "cnav" });
      const prev = element("button", { class: "cnavbtn", type: "button", "aria-label": "Previous suggestion" }, "‹");
      prev.disabled = visible.length < 2;
      prev.addEventListener("click", () => { compactIndex = stepCompact(compactIndex, visible.length, -1); render(); });
      const accept = element("button", { class: "caccept", type: "button" }, "Accept");
      accept.addEventListener("click", () => handlers.onApply?.(current.id));
      const dismiss = element("button", { class: "caccept", type: "button", style: "background:transparent;color:#0a665f;" }, "Dismiss");
      dismiss.addEventListener("click", () => {
        handlers.onDismiss?.(current.id);
        compactIndex = 0;
      });
      const next = element("button", { class: "cnavbtn", type: "button", "aria-label": "Next suggestion" }, "›");
      next.disabled = visible.length < 2;
      next.addEventListener("click", () => { compactIndex = stepCompact(compactIndex, visible.length, 1); render(); });
      nav.append(prev, accept, dismiss, next);
      rail.append(nav);
    }
    rail.classList.add("compact");
    position();
  }

  function render() {
    if (!rail || !model) return;
    if (panelPointerId !== null) {
      panelRenderPending = true;
      return;
    }
    if (compactView && !model.setup && !model.statusAction) {
      rail.classList.add("compact");
      renderCompact();
      return;
    }
    rail.classList.remove("compact");
    const ui = globalThis.glossUi;
    const focused = focusDescriptor(shadow?.activeElement);
    rail.replaceChildren();
    const header = element("header", { class: "header" });
    header.append(element("span", { class: "title" }, "Writing suggestions"));
    const closeButton = element("button", { class: "close", type: "button", "aria-label": "Close writing suggestions", title: "Close" });
    if (ui?.icon) closeButton.append(ui.icon("dismiss"));
    else closeButton.textContent = "×";
    closeButton.addEventListener("click", () => close(true));
    header.append(closeButton);
    const tabs = element("div", { class: "tabs", role: "tablist", "aria-label": "Suggestion types" });
    for (const tab of TABS) tabs.append(tabButton(tab, model.counts?.[tab] ?? 0, tab === model.tab));
    tabs.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = globalThis.GlossWriting?.nextRailTab?.(model.tab, event.key)
        ?? (event.key === "Home" ? TABS[0] : event.key === "End" ? TABS[2] : TABS[(TABS.indexOf(model.tab) + (event.key === "ArrowRight" ? 1 : 2)) % TABS.length]);
      handlers.onTab?.(next);
      model = { ...model, tab: next };
      render();
      rail.querySelector(`[data-tab="${next}"]`)?.focus();
    });
    const body = element("div", { class: "body", role: "tabpanel", "aria-label": `${LABELS[model.tab]} suggestions`, tabindex: "0" });
    body.addEventListener("click", rememberKeyboardAction, true);
    body.addEventListener("pointerdown", revealOnTap);
    if (model.tab === "ai" && model.setup) {
      const box = element("div", { class: "setup" });
      const spark = element("div", { class: "spark", "aria-hidden": "true" });
      spark.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/></svg>';
      const getIt = element("a", { class: "note", href: model.setup.url, target: "_blank", rel: "noopener noreferrer" }, model.setup.link);
      const open = element("button", { class: "action", type: "button" }, model.setup.action);
      open.addEventListener("click", () => handlers.onSetup?.());
      box.append(spark, element("p", { class: "line", role: "status" }, model.setup.line),
        getIt, open);
      body.append(box);
    } else if (model.status) {
      body.append(element("p", { class: "status", role: "status" }, model.status));
      if (model.statusAction) {
        const action = element("button", { class: "action", type: "button" }, model.statusAction);
        action.addEventListener("click", () => handlers.onStatusAction?.());
        body.append(action);
      }
    }
    if (model.tab === "checks" && model.undoFixAll?.count > 0) body.append(undoLine(model.undoFixAll));
    const visible = Array.isArray(model.suggestions) ? model.suggestions : [];
    const dismissed = Array.isArray(model.dismissedSuggestions) ? model.dismissedSuggestions : [];
    const flags = model.tab === "ai" && Array.isArray(model.flags) ? model.flags : [];
    if (model.tab === "learning") {
      const todayWords = Array.isArray(model.todayWords) ? model.todayWords : [];
      if (todayWords.length) {
        const section = element("section", { "aria-label": "Today’s words" });
        const title = element("div", { class: "gl flags" });
        title.append(element("h3", {}, "Today’s words"));
        const list = element("div", { class: "today-list", role: "list", "aria-label": "Today’s words" });
        for (const word of todayWords) {
          const used = word.usedToday === true;
          const row = element("div", {
            class: "today-row", role: "listitem", title: String(word.reason ?? ""),
            "aria-label": `${word.text}, ${used ? "used today" : "not yet"}`,
          });
          row.append(
            element("span", { class: "today-word" }, String(word.text ?? "")),
            element("span", { class: `today-state${used ? " used" : ""}` }, used ? "✓ used today" : "not yet"),
          );
          list.append(row);
        }
        section.append(title, list);
        body.append(section);
      } else if (model.todayStatus === "ready") {
        body.append(element("p", { class: "status", role: "status" }, "No words to practise today yet."));
      }
      if (visible.length) {
        const list = element("div", { class: "list", role: "list", "aria-label": "From My words" });
        list.append(...visible.map(findingLine));
        body.append(list);
      }
    } else if (ui?.suggestionLine) {
      body.append(...groupedFindings(visible, model.tab === "checks"));
    }
    if (dismissed.length) {
      const toggle = element("button", {
        class: "lnk dismissed-toggle", type: "button", "aria-expanded": String(model.showDismissed === true),
      }, model.showDismissed ? "Hide dismissed" : "Show dismissed");
      toggle.addEventListener("click", () => handlers.onToggleDismissed?.());
      body.append(toggle);
      if (model.showDismissed === true) {
        const section = element("section", { class: "group", "aria-label": "Dismissed suggestions" });
        const title = element("div", { class: "gl flags" });
        title.append(element("h3", {}, "Dismissed suggestions"));
        const list = element("div", { class: "list", role: "list", "aria-label": "Dismissed suggestions" });
        list.append(...dismissed.map(dismissedLine));
        section.append(title, list);
        body.append(section);
      }
    }
    if (flags.length && ui?.adviceLine) {
      const list = element("div", { class: "list", role: "list" });
      list.append(...flags.map(flagLine));
      const section = element("section", { class: "group", "aria-label": "Sentences to check" });
      const title = element("div", { class: "gl flags" });
      title.append(element("h3", {}, "Sentences to check"));
      section.append(title, list);
      body.append(section);
    }
    if (!(model.tab === "ai" && model.setup) && !visible.length && !dismissed.length && !flags.length && model.empty) {
      body.append(element("p", { class: "empty" }, model.empty));
    }
    rail.append(header, tabs, body);
    if (focused) {
      pendingFocus = null;
      refocus(focused);
    } else if (pendingFocus && !model.applying) {
      if (Date.now() > pendingFocus.until) pendingFocus = null;
      else if (!pendingFocus.id || !rail.querySelector(`[data-id="${escapeValue(pendingFocus.id)}"]`)) {
        if (!pendingFocus.id && pendingFocus.focus && rail.querySelector(`[data-focus="${escapeValue(pendingFocus.focus)}"]`)) {
          // The action left its own control in place (nothing changed); stay in the field.
          pendingFocus = null;
        } else {
          const target = pendingFocus;
          pendingFocus = null;
          refocus(target);
        }
      }
    }
    position();
  }

  function refreshVoiceControls() {
    if (rail) render();
  }

  function finishPanelPointer(pointerId) {
    if (panelPointerId !== pointerId) return;
    panelPointerId = null;
    panelPointerClickSeen = false;
    if (panelRenderPending) {
      panelRenderPending = false;
      render();
    }
  }

  function beginPanelPointer(event) {
    if (event.button !== 0 || !event.isPrimary) return;
    panelPointerId = event.pointerId;
    panelPointerClickSeen = false;
  }

  function finishPanelClick() {
    if (panelPointerId === null) return;
    const pointerId = panelPointerId;
    panelPointerClickSeen = true;
    schedulePanelTimer(() => finishPanelPointer(pointerId), 0);
  }

  function onDocumentPointerUp(event) {
    if (panelPointerId !== event.pointerId) return;
    const pointerId = event.pointerId;
    schedulePanelFrame(() => schedulePanelFrame(() => {
      if (panelPointerId === pointerId && !panelPointerClickSeen) finishPanelPointer(pointerId);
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
    if (panelPointerId === event.pointerId) schedulePanelTimer(() => finishPanelPointer(event.pointerId), 0);
  }

  function onDocumentKeyDown(event) {
    const inside = (event.composedPath?.() ?? []).some((node) => node === host || node?.getRootNode?.() === shadow);
    // Typing elsewhere means the learner has moved on; do not pull focus back.
    if (!inside) pendingFocus = null;
    if (event.key === "Escape" && rail) {
      // Escape closes the compact window or the full list wherever focus is
      // (field, card or panel) without dismissing anything. Only key presses
      // inside the panel are stopped: a page that owns the focused element
      // still sees the key.
      if (inside) event.stopPropagation();
      close(true);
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
    showCompact,
  });
})();
