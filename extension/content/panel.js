// The field button and compact suggestion rail. The controller owns all data;
// this view renders that same document state in the panel and inline card.
(() => {
  const TABS = ["checks", "ai", "learning"];
  const LABELS = { checks: "Checks", ai: "AI", learning: "Learning" };
  const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
  const BRAND_MARK_PATH = "M35.5841 69.1198V48.6398H32.0001C28.501 48.64 24.875 48.17 21.12 47.232C17.451 46.208 13.995 44.714 10.752 42.752C7.595 40.704 4.992 38.144 2.944 35.072C0.981412 31.9144 0 28.2024 0 23.9358C0 19.4984 0.938745 15.7864 2.81608 12.7998C4.69341 9.72776 7.16808 7.2531 10.2401 5.37576C13.3974 3.49843 16.8534 2.13309 20.6081 1.27976C24.4481 0.42643 28.2454 0 32.0001 0H60.5441V4.47976H51.8401L50.9441 5.37576V64.3838L35.5841 69.1198ZM27.7761 87.0398C23.9361 87.0398 20.6507 86.3571 17.9201 84.9918C15.1894 83.5411 13.0987 81.7064 11.6481 79.4878C10.2827 77.2691 9.60008 74.9224 9.60008 72.4478C9.60008 69.5464 10.4534 67.2851 12.1601 65.6638C13.8667 63.9571 15.8721 63.1038 18.1761 63.1038C20.4801 63.1038 22.4001 63.9144 23.9361 65.5358C25.5574 67.0718 26.3681 68.9918 26.3681 71.2958C26.3681 73.5998 25.5574 75.5624 23.9361 77.1838C22.3147 78.7198 20.3947 79.4878 18.1761 79.4878C17.1521 79.4878 16.2561 79.1891 15.4881 78.5918C14.7201 77.9944 14.1227 77.3118 13.6961 76.5438C13.2694 75.6904 12.9707 74.9224 12.8001 74.2398H16.6401C16.9814 75.2638 17.4934 76.4158 18.1761 77.6958C18.9441 78.8904 19.9681 79.9571 21.2481 80.8958C22.5281 81.7491 24.1494 82.1758 26.1121 82.1758C28.5014 82.1758 30.6774 81.1944 32.6401 79.2318C34.6027 77.2691 35.5841 73.8984 35.5841 69.1198L50.9441 64.3838C50.944 68.821 50.219 72.533 48.768 75.52C47.403 78.421 45.568 80.725 43.264 82.432C40.96 84.138 38.443 85.333 35.712 86.016C33.067 86.698 30.421 87.04 27.776 87.04Z";
  const STYLE = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .widget, .rail {
      position: fixed; z-index: 2147483647; color: #203139;
      background: #fffdf9; border: 1px solid #d6cec1; border-radius: 14px;
      box-shadow: 0 18px 40px -22px rgb(32 49 57 / .45), 0 2px 8px rgb(32 49 57 / .12);
      font: 14px/1.45 system-ui, sans-serif;
    }
    .widget { display: grid; place-items: center; width: 34px; height: 34px; padding: 0; border-radius: 10px; cursor: pointer; color: #fffdf8; background: #0d7a72; border-color: #0d7a72; }
    .widget svg { display: block; width: 16px; height: 23px; }
    .rail { display: flex; flex-direction: column; width: min(380px, calc(100vw - 16px)); max-height: calc(100vh - 24px); overflow: hidden; pointer-events: auto; }
    .header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 14px 8px; }
    .title { font-size: 15px; font-weight: 750; }
    button { font: inherit; color: inherit; cursor: pointer; }
    button:focus-visible { outline: 3px solid #0d7a72; outline-offset: 2px; }
    .close { border: 0; background: transparent; border-radius: 8px; padding: 2px 8px; font-size: 20px; line-height: 1.2; }
    .tabs { display: grid; grid-template-columns: repeat(3, 1fr); border-bottom: 1px solid #d6cec1; }
    .tab { min-height: 42px; border: 0; border-bottom: 2px solid transparent; background: transparent; font-weight: 650; }
    .tab[aria-selected="true"] { color: #0a665f; border-bottom-color: #0a665f; }
    .count { margin-left: 4px; font-size: 11px; font-weight: 500; }
    .body { overflow: auto; overscroll-behavior: contain; padding: 12px 14px 16px; }
    .status { margin: 0 0 10px; color: #51656e; font-size: 12px; }
    .item { border-bottom: 1px solid #e1dbd1; padding: 10px 0; }
    .item:first-child { padding-top: 0; }
    .kind { margin: 0 0 4px; color: #a03a26; font-size: 11px; font-weight: 750; letter-spacing: .02em; text-transform: uppercase; }
    .kind.style { color: #2b5a8a; }
    .change { overflow-wrap: anywhere; font-size: 14px; }
    del { color: #a03a26; text-decoration-thickness: 2px; }
    ins { color: #0b5a43; background: #e3f5ec; border-radius: 4px; padding: 0 3px; text-decoration: none; font-weight: 700; }
    .reason, .meaning, .meta { margin: 5px 0 0; color: #51656e; font-size: 12px; overflow-wrap: anywhere; }
    .warning { margin: 6px 0 0; padding: 5px 8px; border-radius: 8px; color: #7a4708; background: #fbefd9; font-size: 12px; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 9px; }
    .action { border: 1px solid #0a665f; border-radius: 999px; padding: 5px 11px; color: #fff; background: #0a665f; font-weight: 650; }
    .action.quiet { color: #0a665f; background: transparent; border-color: #d6cec1; }
    .action:disabled { cursor: not-allowed; opacity: .6; }
    .empty { margin: 12px 0; color: #51656e; text-align: center; font-size: 13px; }
    .word { font-size: 15px; }
    .word strong { font-weight: 750; }
    .speaker { margin-left: 8px; border: 1px solid #d6cec1; border-radius: 999px; padding: 2px 8px; background: transparent; font-size: 12px; }
    .speaker:disabled { cursor: not-allowed; opacity: .65; }
    @media (prefers-color-scheme: dark) {
      .widget, .rail { color: #e9efef; background: #1f282b; border-color: #526462; }
      .action { color: #10201f; background: #3fb8aa; border-color: #3fb8aa; }
      .widget { color: #fffdf8; background: #0d7a72; border-color: #0d7a72; }
      .tab[aria-selected="true"] { color: #8fd9cf; border-bottom-color: #8fd9cf; }
      .tabs, .item { border-color: #35444a; }
      .kind { color: #f0a493; }
      .kind.style { color: #9cc3ec; }
      del { color: #f0a493; }
      ins { color: #b6ead2; background: #173a2e; }
      .reason, .meaning, .meta, .status, .empty { color: #9fb1b7; }
      .warning { color: #f5d29b; background: #3b2a10; }
      .action.quiet, .speaker { color: #8fd9cf; background: transparent; border-color: #526462; }
    }
  `;

  let host = null;
  let shadow = null;
  let widget = null;
  let rail = null;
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
      window.addEventListener("resize", position);
      window.addEventListener("scroll", position, true);
      window.addEventListener("orientationchange", position);
      try {
        speech = window.speechSynthesis ?? null;
        speech?.addEventListener?.("voiceschanged", refreshVoiceControls);
      } catch {
        speech = null;
      }
    }
    document.documentElement.append(host);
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

  function getWidget() {
    if (widget) return widget;
    widget = element("button", {
      type: "button", class: "widget", title: "Open gloss writing suggestions",
      "aria-label": "Open gloss writing suggestions", "aria-expanded": "false",
    });
    const mark = document.createElementNS(SVG_NAMESPACE, "svg");
    mark.setAttribute("class", "brand-mark");
    mark.setAttribute("viewBox", "0 0 60.5441 87.04");
    mark.setAttribute("aria-hidden", "true");
    mark.setAttribute("focusable", "false");
    const glyph = document.createElementNS(SVG_NAMESPACE, "path");
    glyph.setAttribute("d", BRAND_MARK_PATH);
    glyph.setAttribute("fill", "#fffdf8");
    mark.append(glyph);
    widget.append(mark);
    widget.addEventListener("click", () => {
      if (!enabled || !activeField) return;
      if (rail) close(true);
      else {
        handlers.onOpen?.();
        openRail();
      }
    });
    root().append(widget);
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

  function position() {
    if (!host?.isConnected || !activeField?.isConnected) return;
    if (widget?.isConnected) {
      const box = activeField.getBoundingClientRect();
      const margin = 8;
      const width = 34;
      let left = box.right - width;
      let top = box.height < 38 ? box.bottom + 4 : box.bottom - width;
      if (top + width > window.innerHeight - margin) top = box.top - width - 4;
      left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));
      top = Math.max(margin, Math.min(top, window.innerHeight - width - margin));
      widget.style.left = `${left}px`;
      widget.style.top = `${top}px`;
    }
    if (rail?.isConnected) {
      const bounds = rail.getBoundingClientRect();
      const margin = 8;
      const fieldBox = activeField.getBoundingClientRect();
      const roomRight = window.innerWidth - fieldBox.right;
      let left = roomRight >= bounds.width + 12 ? fieldBox.right + 8 : fieldBox.left - bounds.width - 8;
      left = Math.max(margin, Math.min(left, window.innerWidth - bounds.width - margin));
      const top = Math.max(margin, Math.min(fieldBox.top, window.innerHeight - bounds.height - margin));
      rail.style.left = `${left}px`;
      rail.style.top = `${top}px`;
    }
  }

  function openRail() {
    if (!enabled || !activeField) return;
    const tree = root();
    if (!rail) {
      rail = element("section", { class: "rail", role: "dialog", "aria-label": "Writing suggestions" });
      rail.addEventListener("pointerdown", beginPanelPointer, true);
      rail.addEventListener("click", finishPanelClick, true);
      tree.append(rail);
    }
    widget?.setAttribute("aria-expanded", "true");
    render();
    position();
    tree.querySelector('[role="tab"]')?.focus();
  }

  function close(restoreFocus = false) {
    rail?.remove();
    rail = null;
    widget?.setAttribute("aria-expanded", "false");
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

  function suggestionCard(suggestion) {
    const item = element("article", { class: "item" });
    if (suggestion.origin === "learning") {
      const word = element("p", { class: "word" });
      word.append("You used one of your words: ", element("strong", {}, suggestion.replacement || suggestion.original));
      item.append(word);
      const ipa = typeof suggestion.ipa === "string" && suggestion.ipa.length > 0 && suggestion.ipa.length <= 100
        ? suggestion.ipa : "IPA unavailable";
      const meta = element("p", { class: "meta" }, ipa);
      const lexicalWord = /^(?:\p{Script=Latin}[\p{Script=Latin}\u0300-\u036f]*)(?:['’\-\u2010\u2011]\p{Script=Latin}[\p{Script=Latin}\u0300-\u036f]*)*$/u.test(suggestion.replacement || "");
      const voice = localVoice();
      const listen = element("button", {
        class: "speaker", type: "button", disabled: !voice || !lexicalWord,
        "aria-label": voice && lexicalWord ? `Pronounce ${suggestion.replacement}` : "No local English voice is available",
      }, "Listen");
      listen.addEventListener("click", () => pronounce(suggestion.replacement, listen));
      meta.append(listen);
      item.append(meta);
      if (suggestion.meaning) item.append(element("p", { class: "meaning" }, suggestion.meaning));
      return item;
    }

    const candidates = suggestion.source === "local" && Array.isArray(suggestion.candidates)
      ? [...new Set(suggestion.candidates)].slice(0, 3)
      : [];
    item.append(element("p", { class: `kind${suggestion.category === "style" ? " style" : ""}` }, candidates.length ? "Spelling" : suggestion.category === "style" ? "Style" : "Correction"));
    const change = element("p", { class: "change" });
    if (suggestion.original) change.append(element("del", {}, suggestion.original), document.createTextNode(" → "));
    change.append(element("ins", {}, suggestion.replacement || "(remove)"));
    item.append(change);
    if (suggestion.reason) item.append(element("p", { class: "reason" }, suggestion.reason));
    if (suggestion.meaningChange) item.append(element("p", { class: "warning" }, "This change may alter your meaning. Check it before applying."));
    const actions = element("div", { class: "actions" });
    const applyButtons = candidates.length
      ? candidates.map((candidate) => {
        const button = element("button", { class: "action", type: "button", "aria-label": `Apply ${candidate}` }, candidate);
        button.addEventListener("mousedown", (event) => event.preventDefault());
        button.addEventListener("click", () => handlers.onApply?.(suggestion.id, candidate));
        return button;
      })
      : [element("button", { class: "action", type: "button" }, "Apply")];
    if (!candidates.length) {
      applyButtons[0].addEventListener("mousedown", (event) => event.preventDefault());
      applyButtons[0].addEventListener("click", () => handlers.onApply?.(suggestion.id));
    }
    if (candidates.length && typeof handlers.onAddToDictionary === "function") {
      const add = element("button", { class: "action quiet", type: "button", "aria-label": `Add ${suggestion.original} to dictionary` }, "Add to dictionary");
      add.addEventListener("mousedown", (event) => event.preventDefault());
      add.addEventListener("click", () => handlers.onAddToDictionary?.(suggestion.id));
      actions.append(...applyButtons, add);
    } else {
      actions.append(...applyButtons);
    }
    const dismiss = element("button", { class: "action quiet", type: "button" }, "Dismiss");
    dismiss.addEventListener("mousedown", (event) => event.preventDefault());
    dismiss.addEventListener("click", () => handlers.onDismiss?.(suggestion.id));
    actions.append(dismiss);
    item.append(actions);
    return item;
  }

  function flagCard(flag) {
    const item = element("article", { class: "item" });
    item.append(element("p", { class: "kind" }, flag.categories.map((category) => ({ correction: "Correction", clarity: "Clarity", word_choice: "Word choice" }[category])).join(" · ")));
    item.append(element("p", { class: "change" }, flag.text));
    const actions = element("div", { class: "actions" });
    const analyze = element("button", { class: "action", type: "button" }, flag.busy ? "Analyzing…" : flag.failed ? "Retry analysis" : "Analyze sentence");
    analyze.disabled = Boolean(flag.busy);
    analyze.addEventListener("click", () => handlers.onAnalyze?.(flag));
    const dismiss = element("button", { class: "action quiet", type: "button" }, "Dismiss");
    dismiss.addEventListener("click", () => handlers.onDismissFlag?.(flag.id));
    actions.append(analyze, dismiss);
    item.append(actions);
    return item;
  }

  function render() {
    if (!rail || !model) return;
    if (panelPointerId !== null) {
      panelRenderPending = true;
      return;
    }
    const focusedTab = shadow?.activeElement;
    const focusedTabName = focusedTab?.getAttribute?.("role") === "tab"
      ? focusedTab.getAttribute("data-tab") : null;
    rail.replaceChildren();
    const header = element("header", { class: "header" });
    header.append(element("span", { class: "title" }, "Writing suggestions"));
    const closeButton = element("button", { class: "close", type: "button", "aria-label": "Close writing suggestions" }, "×");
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
    if (model.status) {
      body.append(element("p", { class: "status", role: "status" }, model.status));
      if (model.statusAction) {
        const action = element("button", { class: "action", type: "button" }, model.statusAction);
        action.addEventListener("click", () => handlers.onStatusAction?.());
        body.append(action);
      }
    }
    const visible = Array.isArray(model.suggestions) ? model.suggestions : [];
    const flags = model.tab === "ai" && Array.isArray(model.flags) ? model.flags : [];
    for (const suggestion of visible) body.append(suggestionCard(suggestion));
    for (const flag of flags) body.append(flagCard(flag));
    if (!visible.length && !flags.length && model.empty) body.append(element("p", { class: "empty" }, model.empty));
    rail.append(header, tabs, body);
    if (focusedTabName && TABS.includes(focusedTabName)) {
      rail.querySelector(`[data-tab="${focusedTabName}"]`)?.focus();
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
    setTimeout(() => finishPanelPointer(pointerId), 0);
  }

  document.addEventListener("pointerup", (event) => {
    if (panelPointerId !== event.pointerId) return;
    const pointerId = event.pointerId;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (panelPointerId === pointerId && !panelPointerClickSeen) finishPanelPointer(pointerId);
    }));
  }, true);
  document.addEventListener("pointercancel", (event) => {
    if (panelPointerId === event.pointerId) setTimeout(() => finishPanelPointer(event.pointerId), 0);
  }, true);

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && rail && (event.composedPath?.() ?? []).some((node) => node === host || node?.getRootNode?.() === shadow)) {
      event.stopPropagation();
      close(true);
    }
  }, true);

  function isOwnNode(node) {
    return Boolean(host && node === host);
  }

  globalThis.glossPanel = Object.freeze({
    isOwnNode,
    setEnabled(value) {
      enabled = value === true;
      if (!enabled) {
        close(false);
        setField(null);
      }
    },
    setField,
    render(nextModel, nextHandlers = {}) {
      model = nextModel;
      handlers = nextHandlers;
      if (rail) render();
      if (widget) position();
    },
    close,
    isOpen: () => Boolean(rail),
  });
})();
