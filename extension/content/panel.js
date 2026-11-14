// The field button and compact suggestion rail. The controller owns all data;
// this view renders that same document state in the panel and inline card.
(() => {
  const TABS = ["checks", "ai", "learning"];
  const LABELS = { checks: "Checks", ai: "AI", learning: "Learning" };
  const STYLE = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .widget, .rail {
      position: fixed; z-index: 2147483647; color: #203139;
      background: #fffdf9; border: 1px solid #d6cec1; border-radius: 14px;
      box-shadow: 0 18px 40px -22px rgb(32 49 57 / .45), 0 2px 8px rgb(32 49 57 / .12);
      font: 14px/1.45 system-ui, sans-serif;
    }
    .widget { width: 34px; height: 34px; padding: 0; border-radius: 50%; cursor: pointer; color: #fff; background: #0a665f; border-color: #0a665f; font-size: 18px; font-weight: 750; }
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
      .widget, .action { color: #10201f; background: #3fb8aa; border-color: #3fb8aa; }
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
    }, "¶");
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

    item.append(element("p", { class: `kind${suggestion.category === "style" ? " style" : ""}` }, suggestion.category === "style" ? "Style" : "Correction"));
    const change = element("p", { class: "change" });
    if (suggestion.original) change.append(element("del", {}, suggestion.original), document.createTextNode(" → "));
    change.append(element("ins", {}, suggestion.replacement || "(remove)"));
    item.append(change);
    if (suggestion.reason) item.append(element("p", { class: "reason" }, suggestion.reason));
    if (suggestion.meaningChange) item.append(element("p", { class: "warning" }, "This change may alter your meaning. Check it before applying."));
    const actions = element("div", { class: "actions" });
    const apply = element("button", { class: "action", type: "button" }, "Apply");
    apply.addEventListener("mousedown", (event) => event.preventDefault());
    apply.addEventListener("click", () => handlers.onApply?.(suggestion.id));
    const dismiss = element("button", { class: "action quiet", type: "button" }, "Dismiss");
    dismiss.addEventListener("mousedown", (event) => event.preventDefault());
    dismiss.addEventListener("click", () => handlers.onDismiss?.(suggestion.id));
    actions.append(apply, dismiss);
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
    if (model.status) body.append(element("p", { class: "status", role: "status" }, model.status));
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
