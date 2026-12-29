// Everything gloss draws on a page lives in one closed shadow root: page
// styles cannot restyle it and page scripts cannot reach into it. Text from
// the server or the learner is only ever set with textContent.
(() => {
  // The card, the underlines and the sentence highlight use the one shared
  // suggestion stylesheet (src/shared/suggestions/ui/styles.ts), exposed to
  // content scripts through globalThis.GlossWriting. This file keeps only the
  // styles of its own surfaces: toasts, word tips and today's words.
  // The dark look, for the system theme and for the one chosen in gloss for Mac.
  const dark = (host) => `
      ${host} {
        /* gloss-tokens:begin extension-ui-dark */
        --g-ink: #e9efef;
        --g-card: #1f282b;
        --g-line: #35444a;
        --g-accent: #8fd9cf;
        --g-accent-strong: #8fd9cf;
        --g-ink-muted: #9fb1b7;
        --g-line-strong: #7f9298;
        --g-error-mark: #e2705a;
        --g-info-mark: #6aa5e6;
        --g-success: #7fd9b0;
        --g-white: #14191b;
        --g-quiet-line: #526462;
        --g-mark: #69d7b4;
        --g-on-accent: #10201f;
        /* gloss-tokens:end extension-ui-dark */
      }
      ${host} .panel { color: var(--g-ink); background: var(--g-card); border-color: var(--g-line); }
      /* Only the toasts: a wider rule would also repaint the shared card. */
      ${host} .panel button { background: var(--g-accent); border-color: var(--g-accent); color: var(--g-on-accent); }
      ${host} .panel button.quiet { background: transparent; color: var(--g-accent); border-color: var(--g-quiet-line); }
      ${host} .panel button.close, ${host} .tip .label { color: var(--g-ink-muted); }
      ${host} .daily-word-highlight { background: rgb(63 184 170 / .18); border-bottom-color: var(--g-mark); }
      ${host} .daily-mark { color: var(--g-mark); text-shadow: 0 0 2px var(--g-card); }
      ${host} .toast input { background: var(--g-white); border-color: var(--g-line-strong); }
  `;

  const STYLE = `
    :host { all: initial;
      /* gloss-tokens:begin extension-ui-light */
      --g-ink: #203139;
      --g-card: #fffdf8;
      --g-line: #d6cec1;
      --g-accent: #0d7a72;
      --g-accent-strong: #0a665f;
      --g-ink-muted: #51656e;
      --g-line-strong: #7d8a8f;
      --g-error-mark: #b8402a;
      --g-info-mark: #3b78b5;
      --g-success: #0b5a43;
      --g-white: #ffffff;
      --g-quiet-line: #d6cec1;
      --g-mark: #0b5a43;
      --g-on-accent: #ffffff;
      /* gloss-tokens:end extension-ui-light */
    }
    * { box-sizing: border-box; }
    .panel {
      position: fixed; pointer-events: auto; z-index: 1;
      font: 14px/1.45 "Avenir Next", "Segoe UI", "Helvetica Neue", system-ui, sans-serif;
      color: var(--g-ink); background: var(--g-card); border: 1px solid var(--g-line); border-radius: 14px;
      box-shadow: 0 18px 40px -22px rgb(32 49 57 / 0.45), 0 2px 8px rgb(32 49 57 / 0.12);
    }
    p { margin: 0; }
    button {
      font: inherit; font-weight: 650; border-radius: 999px; padding: 6px 12px; cursor: pointer;
      border: 1px solid var(--g-accent-strong); background: var(--g-accent-strong); color: var(--g-white);
    }
    button.quiet { background: transparent; color: var(--g-accent-strong); border-color: var(--g-quiet-line); }
    button.close { border: 0; background: transparent; color: var(--g-ink-muted); padding: 2px 6px; font-size: 18px; line-height: 1; }
    button:focus-visible, input:focus-visible { outline: 3px solid var(--g-accent); outline-offset: 2px; }
    .toast { right: 16px; bottom: 16px; width: min(380px, calc(100vw - 32px)); padding: 12px 12px 12px 14px; display: grid; gap: 8px; }
    .toast .row { display: flex; gap: 10px; align-items: flex-start; }
    .toast .msg { flex: 1; padding-top: 2px; }
    .toast .dot { flex: none; width: 10px; height: 10px; margin-top: 7px; border-radius: 50%; background: var(--g-accent-strong); }
    .toast.error .dot { background: var(--g-error-mark); }
    .toast.info .dot { background: var(--g-info-mark); }
    .toast .actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .toast form { display: flex; gap: 8px; }
    .toast input {
      flex: 1; min-width: 0; font: inherit; color: inherit; background: var(--g-white);
      border: 1px solid var(--g-line-strong); border-radius: 10px; padding: 6px 10px;
    }
    .tip { pointer-events: none; max-width: min(300px, calc(100vw - 16px)); padding: 8px 12px; }
    .tip .word { font-weight: 700; }
    .tip .label { color: var(--g-ink-muted); font-size: 12px; margin-top: 2px; }
    .daily-word-highlight { position: fixed; pointer-events: none; z-index: 3; background: rgb(13 122 114 / .12); border-bottom: 2px solid var(--g-accent); border-radius: 2px; }
    .daily-mark { position: fixed; pointer-events: none; z-index: 3; color: var(--g-mark); font: 700 14px/1 system-ui, sans-serif; text-shadow: 0 0 2px var(--g-card); }
    .gs-card.float { position: fixed; pointer-events: auto; z-index: 1; }
    @media (prefers-color-scheme: dark) { ${dark(':host(:not([data-theme="light"]))')} }
    ${dark(':host([data-theme="dark"])')}
  `;

  let host = null;
  let shadow = null;
  let theme = null;
  const themedHosts = new Set();

  // "light" and "dark" are the choice made in gloss for Mac; anything else
  // leaves the look to the system.
  function setTheme(value) {
    theme = value === "light" || value === "dark" ? value : null;
    for (const node of themedHosts) showTheme(node);
  }

  function showTheme(node) {
    if (theme) node.setAttribute("data-theme", theme);
    else node.removeAttribute("data-theme");
  }

  function themeHost(node) {
    themedHosts.add(node);
    showTheme(node);
  }

  // Fixed children use viewport coordinates. A stacking layer keeps solid
  // underlines above page surfaces without intercepting the page's input.
  function root() {
    if (host?.isConnected) return shadow;
    if (!host) {
      host = document.createElement("gloss-ui");
      host.setAttribute("style", "all: initial !important; display: block !important; position: fixed !important; top: 0 !important; left: 0 !important; pointer-events: none !important; width: 0 !important; height: 0 !important; overflow: visible !important; z-index: 2147483646 !important;");
      themeHost(host);
      shadow = host.attachShadow({ mode: "closed" });
      const style = document.createElement("style");
      style.textContent = STYLE + (shared()?.SUGGESTION_UI_CSS ?? "");
      shadow.append(style);
    }
    // A page that re-renders <html> may drop the host; put it back.
    document.documentElement.append(host);
    return shadow;
  }

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key === "text") node.textContent = value;
      else if (key === "className") node.className = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2).toLowerCase(), value);
      else node.setAttribute(key, value);
    }
    node.append(...children);
    return node;
  }

  // Keeps a panel next to its anchor (below when there is room) and inside the viewport.
  function place(panel, anchor, avoid = null) {
    const margin = 8;
    panel.style.removeProperty("max-height");
    panel.style.removeProperty("overflow-y");
    const availableHeight = Math.max(0, window.innerHeight - margin * 2);
    if (panel.scrollHeight > availableHeight) {
      panel.style.maxHeight = `${availableHeight}px`;
      panel.style.overflowY = "auto";
    }
    const box = panel.getBoundingClientRect();
    const below = anchor.bottom + 6;
    const above = anchor.top - box.height - 6;
    const fitsBelow = below + box.height + margin <= window.innerHeight;
    const fitsAbove = above >= margin && above + box.height + margin <= window.innerHeight;
    let top = fitsBelow ? below : fitsAbove ? above : margin;
    let left = fitsBelow || fitsAbove
      ? Math.min(Math.max(margin, anchor.left), Math.max(margin, window.innerWidth - box.width - margin))
      : margin;
    panel.style.top = `${top}px`;
    panel.style.left = `${left}px`;
    const avoidRect = typeof avoid === "function" ? avoid() : avoid;
    if (avoidRect) {
      const overlaps = (candidate) => candidate.left < avoidRect.right && candidate.left + box.width > avoidRect.left
        && candidate.top < avoidRect.bottom && candidate.top + box.height > avoidRect.top;
      // The badge is only a reason to move when the card would cover it;
      // otherwise the card stays under the hovered word. When it would, the
      // card first slides left on the same line, so it stays under the
      // sentence beside the badge; only then does it go past the badge.
      if (overlaps({ left, top })) {
        const fits = (candidate) => candidate.left >= margin && candidate.top >= margin
          && candidate.left + box.width <= window.innerWidth - margin
          && candidate.top + box.height <= window.innerHeight - margin;
        const candidates = [
          { left: avoidRect.left - box.width - margin, top },
          { left: avoidRect.right + margin, top },
          { left, top: avoidRect.bottom + margin },
          { left, top: avoidRect.top - box.height - margin },
        ];
        const clear = candidates.find((candidate) => fits(candidate) && !overlaps(candidate));
        if (clear) ({ left, top } = clear);
      }
    }
    panel.style.top = `${top}px`;
    panel.style.left = `${left}px`;
  }

  function repositionCard() {
    if (card && cardAnchor) place(card, cardAnchor, cardAvoid);
  }

  // --- Toast -------------------------------------------------------------

  let toast = null;
  let toastTimer = 0;

  function hideToast() {
    clearTimeout(toastTimer);
    toast?.remove();
    toast = null;
  }

  function scheduleHide(ms) {
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toast && !toast.matches(":hover") && !toast.contains(shadow.activeElement)) hideToast();
      else if (toast) scheduleHide(1500);
    }, ms);
  }

  const ACTION_LABELS = { options: "Open settings", app: "Open gloss", "get-mac": "Get gloss for Mac" };

  // `handlers.open(target)` opens a gloss page or the settings;
  // `handlers.saveMeaning(word, meaning)` resolves to true when saved.
  function showToast(data, handlers) {
    hideToast();
    const tone = ["success", "info", "error"].includes(data.tone) ? data.tone : "info";
    const message = el("p", { className: "msg", text: String(data.text ?? "") });
    const actions = el("div", { className: "actions" });
    toast = el("div", { className: `panel toast ${tone}`, role: tone === "error" ? "alert" : "status" }, [
      el("div", { className: "row" }, [
        el("span", { className: "dot", "aria-hidden": "true" }),
        message,
        el("button", { className: "close", type: "button", "aria-label": "Close", text: "×", onClick: hideToast }),
      ]),
      actions,
    ]);

    if (ACTION_LABELS[data.action]) {
      actions.append(el("button", {
        className: "quiet",
        type: "button",
        text: ACTION_LABELS[data.action],
        onClick: () => { handlers.open(data.action); hideToast(); },
      }));
    }
    if (data.canAddMeaning && typeof data.word === "string") {
      actions.append(el("button", {
        className: "quiet",
        type: "button",
        text: "Add a meaning",
        onClick: () => showMeaningForm(data.word, message, actions, handlers, toast),
      }));
    }
    if (!actions.childElementCount) actions.remove();
    root().append(toast);
    // Good news goes away by itself after 4 seconds.
    scheduleHide(tone === "success" ? 4000 : 5000);
  }

  function showMeaningForm(word, message, actions, handlers, toast) {
    const input = el("input", {
      type: "text",
      maxlength: "200",
      placeholder: "Short meaning, in your words",
      "aria-label": `Meaning of ${word}`,
    });
    const save = el("button", { type: "submit", text: "Save" });
    const form = el("form", {
      onSubmit: async (event) => {
        event.preventDefault();
        const meaning = input.value.replace(/\s+/gu, " ").trim();
        if (!meaning) {
          input.focus();
          return;
        }
        save.disabled = true;
        const saved = await handlers.saveMeaning(word, meaning);
        message.textContent = saved ? "Meaning saved." : "Could not save the meaning. Please try again.";
        toast.className = `panel toast ${saved ? "success" : "error"}`;
        toast.setAttribute("role", saved ? "status" : "alert");
        form.remove();
        scheduleHide(2500);
      },
    }, [input, save]);
    actions.replaceWith(form);
    input.focus();
  }

  // --- Word tip ----------------------------------------------------------

  let tip = null;
  const ownUseMarks = new Map();

  function showTip(anchor, word) {
    hideTip();
    tip = el("div", { className: "panel tip", role: "tooltip" }, [
      el("p", { className: "word", text: word.text }),
      el("p", { text: word.meaning || "No meaning saved yet." }),
      el("p", { className: "label", text: "In My words" }),
    ]);
    root().append(tip);
    place(tip, anchor);
  }

  function hideTip() {
    tip?.remove();
    tip = null;
  }

  function setOwnUseMarks(owner, marks) {
    for (const node of ownUseMarks.get(owner) ?? []) node.remove();
    const nodes = [];
    for (const mark of Array.isArray(marks) ? marks : []) {
      if (!mark?.rect || !Number.isFinite(mark.rect.left) || !Number.isFinite(mark.rect.top)
        || !Number.isFinite(mark.rect.right) || !Number.isFinite(mark.rect.width)
        || !Number.isFinite(mark.rect.height)) continue;
      const highlight = el("span", {
        className: "daily-word-highlight",
        "aria-hidden": "true",
      });
      highlight.style.left = `${mark.rect.left}px`;
      highlight.style.top = `${mark.rect.top}px`;
      highlight.style.width = `${mark.rect.width}px`;
      highlight.style.height = `${mark.rect.height}px`;
      root().append(highlight);
      nodes.push(highlight);
      const check = el("span", {
        className: "daily-mark",
        "aria-hidden": "true",
        title: mark.today ? "Word of the day · your own use" : "Your own use",
        text: "✓",
      });
      check.style.left = `${Math.max(0, Math.min(window.innerWidth - 18, mark.rect.right + 2))}px`;
      check.style.top = `${Math.max(0, mark.rect.top + (mark.rect.height - 14) / 2)}px`;
      root().append(check);
      const checkBox = check.getBoundingClientRect();
      const overlaps = (first, second) => first && second
        && first.left < second.right && first.right > second.left
        && first.top < second.bottom && first.bottom > second.top;
      if (overlaps(checkBox, mark.rect) || overlaps(checkBox, mark.nextRect)) {
        check.style.top = `${Math.max(0, mark.rect.top - checkBox.height - 2)}px`;
      }
      nodes.push(check);
    }
    if (nodes.length) ownUseMarks.set(owner, nodes);
    else ownUseMarks.delete(owner);
  }

  // --- Suggestion card ---------------------------------------------------

  let card = null;
  let cardHandlers = null;
  let cardAnchor = null;
  let cardAvoid = null;
  let sentenceMarks = [];
  const flashes = new Set();

  // The light background of the words whose card or window item is open, in the
  // colour of their line: one rectangle per line, so a sentence that wraps is
  // tinted on each line.
  function showSentenceHighlight(rects, kind = "correction") {
    hideSentenceHighlight();
    for (const rect of (Array.isArray(rects) ? rects : [rects]).filter(Boolean)) {
      const mark = el("div", { className: kind === "ai" || kind === "learning" ? `gs-active is-${kind}` : "gs-active", "aria-hidden": "true" });
      mark.style.left = `${rect.left}px`;
      mark.style.top = `${rect.top}px`;
      mark.style.width = `${Math.max(8, rect.width)}px`;
      mark.style.height = `${Math.max(4, rect.height)}px`;
      root().append(mark);
      sentenceMarks.push(mark);
    }
  }

  function hideSentenceHighlight() {
    for (const mark of sentenceMarks) mark.remove();
    sentenceMarks = [];
  }

  // A short green flash over the words a fix has just written.
  function flashRanges(rects) {
    for (const rect of Array.isArray(rects) ? rects : []) {
      if (!rect || !Number.isFinite(rect.left) || !Number.isFinite(rect.top)) continue;
      const flash = el("div", { className: "gs-flash", "aria-hidden": "true" });
      flash.style.left = `${rect.left}px`;
      flash.style.top = `${rect.top}px`;
      flash.style.width = `${Math.max(6, rect.width)}px`;
      flash.style.height = `${Math.max(4, rect.height)}px`;
      root().append(flash);
      flashes.add(flash);
      setTimeout(() => {
        flash.remove();
        flashes.delete(flash);
      }, 1700);
    }
  }

  // The card under an underlined word, drawn by the shared renderer: the
  // category line, the green sentence that accepts on click ("Click to
  // accept"), then quiet links. `handlers`: apply(replacement?), dismiss(),
  // seeMore(), addToDictionary(), openWords(), listen(button),
  // listenAvailable, status and statusAction() (why AI is not answering),
  // hover(inside), close(options) and returnFocus().
  function showCard(anchor, suggestion, handlers, { focus = false, avoid = null } = {}) {
    hideCard();
    const render = shared()?.renderSuggestionCard;
    if (typeof render !== "function") return;
    cardHandlers = handlers;
    card = el("div", {
      className: "gs-card float",
      role: "dialog",
      "aria-label": "Writing suggestion",
      onMouseenter: () => handlers.hover?.(true),
      onMouseleave: () => handlers.hover?.(false),
    });
    const actions = {};
    if (typeof handlers.apply === "function") actions.accept = (replacement) => handlers.apply(replacement);
    for (const name of ["dismiss", "seeMore", "addToDictionary", "openWords"]) {
      if (typeof handlers[name] === "function") actions[name] = () => handlers[name]();
    }
    if (typeof handlers.listen === "function") {
      actions.listen = (button) => handlers.listen(button);
      actions.listenAvailable = handlers.listenAvailable !== false;
    }
    render(card, suggestion, actions);
    if (handlers.status && typeof shared()?.renderStatusLine === "function") {
      card.append(shared().renderStatusLine(handlers.status, { onAction: () => handlers.statusAction?.() }));
    }
    card.classList.add("float");
    root().append(card);
    cardAnchor = { left: anchor.left, top: anchor.top, right: anchor.right, bottom: anchor.bottom };
    cardAvoid = avoid;
    place(card, cardAnchor, cardAvoid);
    document.addEventListener("pointerdown", onCardOutsidePointerDown, true);
    document.addEventListener("keydown", onCardKeyDown, true);
    // An iframe can shrink while the suggestion stays open; recalculate using
    // that frame's viewport so the card's width and position follow it.
    window.addEventListener("resize", repositionCard);
    window.visualViewport?.addEventListener("resize", repositionCard);
    if (focus) focusCard();
    if (typeof handlers.details === "function") {
      const opened = card;
      void handlers.details().then((details) => {
        if (details && card === opened) {
          shared()?.appendLocalSuggestionDetails?.(opened, details);
          repositionCard();
        }
      }).catch(() => undefined);
    }
  }

  function focusCard() {
    card?.querySelector("button:not(:disabled)")?.focus();
  }

  function onCardOutsidePointerDown(event) {
    if (!card) return;
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    if (host && path.includes(host)) return;
    if (typeof cardHandlers?.close === "function") cardHandlers.close({ restoreFocus: false });
    else hideCard({ restoreFocus: false });
  }
  function onCardKeyDown(event) {
    if (!card || event.key !== "Escape" || event.defaultPrevented === true || event.repeat === true
      || event.isComposing === true || event.keyCode === 229
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const focusedInCard = Boolean(shadow?.activeElement && card.contains(shadow.activeElement));
    if (!focusedInCard) {
      // The key belongs to the page: put the card away and leave focus alone.
      if (typeof cardHandlers?.close === "function") cardHandlers.close({ restoreFocus: false });
      else hideCard({ restoreFocus: false });
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (typeof cardHandlers?.close === "function") cardHandlers.close({ restoreFocus: true });
    else hideCard();
  }
  function hideCard({ restoreFocus = true } = {}) {
    const hadFocus = Boolean(card && shadow && card.contains(shadow.activeElement));
    const handlers = cardHandlers;
    document.removeEventListener("pointerdown", onCardOutsidePointerDown, true);
    document.removeEventListener("keydown", onCardKeyDown, true);
    window.removeEventListener("resize", repositionCard);
    window.visualViewport?.removeEventListener("resize", repositionCard);
    card?.remove();
    card = null;
    hideSentenceHighlight();
    cardHandlers = null;
    cardAnchor = null;
    cardAvoid = null;
    // Focus would otherwise fall to the page body.
    if (hadFocus && restoreFocus) handlers?.returnFocus?.();
  }

  // --- Underlines and measuring -----------------------------------------

  const lines = new Map();

  // Draws underlines for one field: `marks` are [{ rect, kind }] in
  // viewport coordinates, where rect is the line box of the marked text.
  function setLines(owner, marks) {
    const old = lines.get(owner) ?? [];
    const next = [];
    marks.forEach((mark, i) => {
      const line = old[i] ?? el("div");
      // Colour and style by kind: corrections red, AI blue, words to learn
      // dotted teal, a sentence still being checked dashed grey.
      line.className = mark.kind === "ai" ? "gs-line is-ai"
        : mark.kind === "learning" ? "gs-line is-learning"
          : mark.kind === "waiting" ? "gs-line is-waiting" : "gs-line";
      line.style.left = `${mark.rect.left}px`;
      line.style.top = `${mark.rect.bottom - 2}px`;
      // Exact positive widths: a clipped fragment must not re-expand into
      // blank padding. The 6px minimum is only for true collapsed (zero-width)
      // insertion markers.
      line.style.width = `${mark.rect.width > 0 ? mark.rect.width : 6}px`;
      if (!line.isConnected) root().append(line);
      next.push(line);
    });
    for (const line of old.slice(marks.length)) line.remove();
    if (next.length) lines.set(owner, next);
    else lines.delete(owner);
  }

  // Keep measurement text inside the isolated shadow tree so page CSS cannot
  // change its font or spans. Subtract its origin when mapping to the field.
  let mirror = null;

  function mirrorElement() {
    if (!mirror) {
      mirror = el("div", { className: "mirror", "aria-hidden": "true" });
      mirror.style.setProperty("all", "initial");
      mirror.style.setProperty("position", "fixed", "important");
      // Still inside the viewport: a placed box far to the left is not laid
      // out the same way as the field's lines.
      mirror.style.setProperty("top", "0", "important");
      mirror.style.setProperty("left", "0", "important");
      mirror.style.setProperty("visibility", "hidden", "important");
      mirror.style.setProperty("pointer-events", "none", "important");
      mirror.style.setProperty("border", "0", "important");
      mirror.style.setProperty("margin", "0", "important");
      mirror.style.setProperty("z-index", "-1", "important");
      mirror.style.setProperty("opacity", "0", "important");
    }
    // A page that re-renders <html> may drop it; put it back.
    if (!mirror.isConnected) root().append(mirror);
    return mirror;
  }

  // Explain skipped code editors when their keyboard sink gains focus.
  let notice = null;

  function setNotice(kind) {
    const text = kind === "writing"
      ? "This kind of editor is not supported yet"
      : null;
    if (!text) {
      notice?.remove();
      notice = null;
      return;
    }
    if (!notice) {
      notice = el("p", { className: "notice", role: "status" });
      notice.style.setProperty("position", "fixed", "important");
      notice.style.setProperty("left", "16px", "important");
      notice.style.setProperty("bottom", "16px", "important");
      notice.style.setProperty("max-width", "min(420px, calc(100vw - 32px))", "important");
      notice.style.setProperty("padding", "10px 12px", "important");
      notice.style.setProperty("border-radius", "10px", "important");
      notice.style.setProperty("font", "13px/1.45 system-ui, sans-serif", "important");
      notice.style.setProperty("background", "var(--g-card)", "important");
      notice.style.setProperty("color", "var(--g-ink)", "important");
      notice.style.setProperty("border", "1px solid var(--g-line)", "important");
      notice.style.setProperty("z-index", "2", "important");
    }
    if (notice.textContent !== text) notice.textContent = text;
    if (!notice.isConnected) root().append(notice);
  }

  // Shared suggestion renderers and the one suggestion stylesheet live in
  // src/shared/suggestions/ui/ and reach content scripts through
  // globalThis.GlossWriting, which the package loads before this file.
  function shared() {
    return globalThis.GlossWriting ?? null;
  }

  globalThis.glossUi = Object.freeze({
    setTheme,
    themeHost,
    flashRanges,
    focusCard,
    hideCard,
    hideToast,
    hideSentenceHighlight,
    showSentenceHighlight,
    hideTip,
    isOwnNode: (node) => node === host || shadow?.contains(node),
    mirrorElement,
    setLines,
    setOwnUseMarks,
    showCard,
    setNotice,
    showTip,
    showToast,
  });
})();
