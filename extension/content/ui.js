// Everything gloss draws on a page lives in one closed shadow root: page
// styles cannot restyle it and page scripts cannot reach into it. Text from
// the server or the learner is only ever set with textContent.
(() => {
  // One finding as one line, shared by the card under a word and the panel
  // list: the words as written struck through, then the correction as the
  // only prominent control. Other suggestions, the reason and two quiet icons
  // are details: the card always shows them; the panel shows them for the line
  // under the pointer, with keyboard focus, or after a tap.
  const LINE_STYLE = `
    .sl { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 15px; line-height: 1.4; overflow-wrap: anywhere; }
    .sl p { margin: 0; }
    .sl-main { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex: 1 1 0; min-width: 0; }
    .sl del { color: #a03a26; text-decoration: line-through; }
    .sl .space { font-style: italic; }
    .sl-fix {
      max-width: 100%; font: inherit; font-weight: 600; line-height: inherit; text-align: start; overflow-wrap: anywhere;
      color: #0b5a43; background: #e3f5ec; border: 0; border-radius: 6px; padding: 2px 8px; cursor: pointer;
    }
    .sl-fix:hover { background: #d6efe8; }
    .sl-to { color: #0b5a43; font-weight: 600; }
    .sl-text { color: #203139; font-size: 14px; }
    .sl-icons { display: flex; align-items: center; gap: 8px; flex: none; }
    .sl-ic {
      position: relative; display: grid; place-items: center; width: 18px; height: 18px; flex: none;
      padding: 0; border: 0; border-radius: 4px; background: none; color: #51656e; cursor: pointer;
    }
    .sl-ic::after { content: ""; position: absolute; inset: -5px; }
    .sl-ic:hover { color: #203139; }
    .sl-ic svg { display: block; width: 18px; height: 18px; }
    .sl-more, .sl-why, .sl-warn { flex-basis: 100%; font-size: 12px; color: #51656e; }
    /* A long reason wraps at a word boundary onto the next line; it is never cut with an ellipsis. */
    .sl-why { min-width: 0; white-space: normal; overflow-wrap: break-word; word-break: normal; }
    .sl-alt, .sl-link {
      font: inherit; line-height: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer;
      text-decoration: underline; text-underline-offset: 2px;
    }
    .sl-alt:hover { color: #203139; }
    .sl-link { flex: none; color: #0a665f; font-size: 12px; font-weight: 600; text-underline-offset: 3px; }
    .sl-link:disabled { cursor: default; color: #51656e; text-decoration: none; }
    .sl-warn { color: #7a4708; background: #fbefd9; border-radius: 6px; padding: 2px 8px; }
    .sl-cat { flex-basis: 100%; font-size: 12px; font-weight: 600; color: #51656e; display: flex; align-items: center; gap: 4px; }
    .sl-cat-ic { width: 14px; height: 14px; flex: none; }
    .sl-cat-info { color: #8a9aa0; font-weight: 400; }
    .sl-sentfix { display: inline; }
    .sl-sentfix del { color: #a03a26; text-decoration: line-through; }
    .sl-sentfix ins { color: #0b5a43; font-weight: 700; text-decoration: none; }
    .sl-row { display: flex; gap: 8px; flex-basis: 100%; }
    .sl-dismiss-text { background: none; border: 0; color: #0a665f; font-size: 12px; font-weight: 600; text-decoration: underline; text-underline-offset: 3px; padding: 2px 4px; }
    .sl-seemore { background: none; border: 0; color: #0a665f; font-size: 12px; font-weight: 600; text-decoration: underline; text-underline-offset: 3px; padding: 2px 4px; }
    .sl button:focus-visible { outline: 2px solid #0d7a72; outline-offset: 2px; }
    @media (prefers-color-scheme: dark) {
      .sl del { color: #f0a493; }
      .sl-fix { color: #b6ead2; background: #173a2e; }
      .sl-fix:hover { background: #1e4a3b; }
      .sl-to { color: #b6ead2; }
      .sl-text { color: #e9efef; }
      .sl-ic, .sl-more, .sl-why { color: #9fb1b7; }
      .sl-ic:hover, .sl-alt:hover { color: #e9efef; }
      .sl-link { color: #8fd9cf; }
      .sl-link:disabled { color: #9fb1b7; }
      .sl-warn { color: #f5d29b; background: #3b2a10; }
      .sl button:focus-visible { outline-color: #8fd9cf; }
    }
  `;

  const STYLE = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .panel {
      position: fixed; pointer-events: auto; z-index: 1;
      font: 14px/1.45 "Avenir Next", "Segoe UI", "Helvetica Neue", system-ui, sans-serif;
      color: #203139; background: #fffdf9; border: 1px solid #d6cec1; border-radius: 14px;
      box-shadow: 0 18px 40px -22px rgb(32 49 57 / 0.45), 0 2px 8px rgb(32 49 57 / 0.12);
    }
    p { margin: 0; }
    button {
      font: inherit; font-weight: 650; border-radius: 999px; padding: 6px 12px; cursor: pointer;
      border: 1px solid #0a665f; background: #0a665f; color: #fff;
    }
    button.quiet { background: transparent; color: #0a665f; border-color: #d6cec1; }
    button.close { border: 0; background: transparent; color: #51656e; padding: 2px 6px; font-size: 18px; line-height: 1; }
    button:focus-visible, input:focus-visible { outline: 3px solid #0d7a72; outline-offset: 2px; }
    .toast { right: 16px; bottom: 16px; width: min(380px, calc(100vw - 32px)); padding: 12px 12px 12px 14px; display: grid; gap: 8px; }
    .toast .row { display: flex; gap: 10px; align-items: flex-start; }
    .toast .msg { flex: 1; padding-top: 2px; }
    .toast .dot { flex: none; width: 10px; height: 10px; margin-top: 7px; border-radius: 50%; background: #0a665f; }
    .toast.error .dot { background: #b8402a; }
    .toast.info .dot { background: #3b78b5; }
    .toast .actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .toast form { display: flex; gap: 8px; }
    .toast input {
      flex: 1; min-width: 0; font: inherit; color: inherit; background: #fff;
      border: 1px solid #7d8a8f; border-radius: 10px; padding: 6px 10px;
    }
    .tip { pointer-events: none; max-width: min(300px, calc(100vw - 16px)); padding: 8px 12px; }
    .tip .word { font-weight: 700; }
    .tip .label { color: #51656e; font-size: 12px; margin-top: 2px; }
    .today-tip { max-width: min(330px, calc(100vw - 16px)); padding: 9px 12px; }
    .today-tip .today-title { font-size: 11px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: #51656e; }
    .today-word-list { display: grid; gap: 4px; margin-top: 4px; }
    .today-word-row { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; font-size: 12px; }
    .today-word-name { min-width: 0; font-weight: 600; overflow-wrap: anywhere; }
    .today-word-status { flex: none; color: #51656e; font-size: 11px; }
    .today-word-status.used { color: #087a69; font-weight: 600; }
    .today-reminder {
      position: fixed; display: flex; align-items: center; gap: 6px; height: 30px; max-width: min(330px, calc(100vw - 16px));
      padding: 0 11px; border: 1px solid #d6cec1; border-radius: 999px; background: #fffdf9; color: #51656e;
      box-shadow: 0 2px 8px rgb(32 49 57 / .12); font: 12px/1.2 system-ui, sans-serif; white-space: nowrap; overflow: hidden;
    }
    .today-reminder .today-reminder-words { min-width: 0; color: #203139; font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
    .daily-word-highlight { position: fixed; pointer-events: none; z-index: 3; background: rgb(13 122 114 / .12); border-bottom: 2px solid #0d7a72; border-radius: 2px; }
    .daily-mark { position: fixed; pointer-events: none; z-index: 3; color: #0b5a43; font: 700 14px/1 system-ui, sans-serif; text-shadow: 0 0 2px #fffdf9; }
    .card { width: min(326px, calc(100vw - 16px)); padding: 10px 12px; font-family: system-ui, sans-serif; line-height: 1.4; }
    .card .sl { row-gap: 4px; }
    .line { position: fixed; height: 2px; border-radius: 1px; pointer-events: none; background: #b8402a; }
    .line.style { background: #3b78b5; }
    @media (prefers-color-scheme: dark) {
      .panel { color: #e9efef; background: #1f282b; border-color: #35444a; }
      button { background: #3fb8aa; border-color: #3fb8aa; color: #10201f; }
      button.quiet { background: transparent; color: #8fd9cf; border-color: #526462; }
      button.close, .tip .label { color: #9fb1b7; }
      .today-tip .today-title, .today-word-status { color: #9fb1b7; }
      .today-word-status.used { color: #69d7b4; }
      .today-reminder { color: #9fb1b7; background: #1f282b; border-color: #35444a; }
      .today-reminder .today-reminder-words { color: #e9efef; }
      .daily-word-highlight { background: rgb(63 184 170 / .18); border-bottom-color: #69d7b4; }
      .daily-mark { color: #69d7b4; text-shadow: 0 0 2px #1f282b; }
      .toast input { background: #14191b; border-color: #7f9298; }
    }
  ` + LINE_STYLE;

  let host = null;
  let shadow = null;

  // Fixed children use viewport coordinates. A stacking layer keeps solid
  // underlines above page surfaces without intercepting the page's input.
  function root() {
    if (host?.isConnected) return shadow;
    if (!host) {
      host = document.createElement("gloss-ui");
      host.setAttribute("style", "all: initial !important; display: block !important; position: fixed !important; top: 0 !important; left: 0 !important; pointer-events: none !important; width: 0 !important; height: 0 !important; overflow: visible !important; z-index: 2147483646 !important;");
      shadow = host.attachShadow({ mode: "closed" });
      const style = document.createElement("style");
      style.textContent = STYLE;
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
      // otherwise the card stays under the hovered word.
      if (overlaps({ left, top })) {
        const fits = (candidate) => candidate.left >= margin && candidate.top >= margin
          && candidate.left + box.width <= window.innerWidth - margin
          && candidate.top + box.height <= window.innerHeight - margin;
        const candidates = [
          { left: avoidRect.right + margin, top },
          { left: avoidRect.left - box.width - margin, top },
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

  const ACTION_LABELS = { options: "Open settings", app: "Open gloss" };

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
    scheduleHide(5000);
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
  let dailyTip = null;
  let dailyReminder = null;
  let dailyReminderAnchor = null;
  let dailyReminderTimer = 0;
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

  function hideDailyTip() {
    dailyTip?.remove();
    dailyTip = null;
  }

  function hideTodayReminder() {
    clearTimeout(dailyReminderTimer);
    dailyReminderTimer = 0;
    window.removeEventListener("resize", positionTodayReminder);
    window.removeEventListener("scroll", positionTodayReminder, true);
    dailyReminder?.remove();
    dailyReminder = null;
    dailyReminderAnchor = null;
  }

  function positionTodayReminder() {
    if (!dailyReminder?.isConnected || !dailyReminderAnchor?.isConnected) return;
    const anchorBox = dailyReminderAnchor.getBoundingClientRect();
    const reminderBox = dailyReminder.getBoundingClientRect();
    const left = Math.max(8, Math.min(anchorBox.left - 8 - reminderBox.width, window.innerWidth - reminderBox.width - 8));
    const top = Math.max(8, Math.min(anchorBox.bottom - 8 - reminderBox.height, window.innerHeight - reminderBox.height - 8));
    dailyReminder.style.left = `${left}px`;
    dailyReminder.style.top = `${top}px`;
  }

  function showTodayWords(anchor, words) {
    hideDailyTip();
    hideTodayReminder();
    if (!anchor?.isConnected || anchor.hidden || !Array.isArray(words) || words.length === 0) return;
    const entries = words.map((word) => ({ word, text: String(word?.text ?? "") })).filter((item) => item.text);
    if (!entries.length) return;
    const list = el("div", { className: "today-word-list", role: "list", "aria-label": "Today’s words" });
    for (const { word, text } of entries) {
      const used = word?.usedToday === true;
      const item = el("div", {
        className: "today-word-row",
        role: "listitem",
        "aria-label": `${text}, ${used ? "used today" : "not yet"}`,
      }, [
        el("span", { className: "today-word-name", text }),
        el("span", { className: `today-word-status${used ? " used" : ""}`, text: used ? "used today" : "not yet" }),
      ]);
      list.append(item);
    }
    dailyTip = el("div", { className: "panel tip today-tip", role: "tooltip", "aria-label": "Today’s words" }, [
      el("p", { className: "today-title", text: "Today’s words" }),
      list,
    ]);
    root().append(dailyTip);
    place(dailyTip, anchor.getBoundingClientRect());
  }

  function showTodayReminder(anchor, words) {
    hideDailyTip();
    hideTodayReminder();
    if (!anchor?.isConnected || anchor.hidden || !Array.isArray(words) || words.length === 0) return false;
    const names = words.map((word) => String(word?.text ?? "")).filter(Boolean);
    if (!names.length) return false;
    dailyReminder = el("div", { className: "today-reminder", role: "status", "aria-label": "Today’s words reminder" }, [
      el("span", { text: "Today:" }),
      el("span", { className: "today-reminder-words", text: names.join(" · ") }),
    ]);
    root().append(dailyReminder);
    dailyReminderAnchor = anchor;
    positionTodayReminder();
    window.addEventListener("resize", positionTodayReminder);
    window.addEventListener("scroll", positionTodayReminder, true);
    dailyReminderTimer = window.setTimeout(hideTodayReminder, 5000);
    return true;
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

  // --- Suggestion line ---------------------------------------------------

  const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
  const ICONS = {
    dictionary: { width: "1.8", paths: ["M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z", "M5 17a3 3 0 0 1 3-3h11", "M12 7v4M10 9h4"] },
    dismiss: { width: "2", paths: ["M6 6l12 12M18 6L6 18"] },
    shield: { width: "1.8", paths: ["M12 3l7 3v5c0 5-3.5 8-7 10-3.5-2-7-5-7-10V6z", "M9.5 12l2 2 3.5-4"] },
  };
  const KIND_LABELS = {
    spelling: "Spelling",
    grammar: "Grammar",
    punctuation: "Punctuation",
    style: "Style",
    correction: "Corrections",
    learning: "From My words",
  };
  // Longer struck fragments are shortened in the middle so the correction
  // stays next to them; the full text stays in the tooltip.
  const MAX_FRAGMENT = 40;

  function icon(name) {
    const spec = ICONS[name];
    const svg = document.createElementNS(SVG_NAMESPACE, "svg");
    for (const [key, value] of Object.entries({
      viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": spec.width,
      "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false",
    })) svg.setAttribute(key, value);
    for (const d of spec.paths) {
      const path = document.createElementNS(SVG_NAMESPACE, "path");
      path.setAttribute("d", d);
      svg.append(path);
    }
    return svg;
  }

  function shorten(text, max = MAX_FRAGMENT) {
    const chars = [...String(text ?? "")];
    if (chars.length <= max) return chars.join("");
    const keep = Math.floor((max - 1) / 2);
    return `${chars.slice(0, keep).join("").trimEnd()}…${chars.slice(-keep).join("").trimStart()}`;
  }

  // What a fragment reads as inside a sentence; a space alone would be invisible.
  function spoken(text) {
    if (!text) return "";
    return text.trim() ? text : text.length === 1 ? "a space" : "spaces";
  }

  // The kind a finding is listed under. Device-local spelling findings carry
  // ranked candidates; other local errors that only change punctuation or
  // spacing read as punctuation; AI findings keep their own two categories.
  function kindOf(suggestion) {
    if (suggestion.origin === "learning") return "learning";
    if (suggestion.source === "local" && Array.isArray(suggestion.candidates) && suggestion.candidates.length) return "spelling";
    if (suggestion.category === "style") return "style";
    if (suggestion.source !== "local") return "correction";
    const bare = (text) => String(text ?? "").replace(/[^\p{L}\p{N}]/gu, "");
    return bare(suggestion.original) === bare(suggestion.replacement) ? "punctuation" : "grammar";
  }

  function alternativesOf(suggestion) {
    if (suggestion.source !== "local" || !Array.isArray(suggestion.candidates)) return [];
    return [...new Set(suggestion.candidates)].filter((candidate) => candidate !== suggestion.replacement).slice(0, 2);
  }

  function replaceLabel(original, replacement) {
    if (!original) return `Insert ${spoken(replacement)}`;
    if (!replacement) return `Remove ${spoken(original)}`;
    return `Replace ${spoken(original)} with ${spoken(replacement)}`;
  }

  function fragment(tag, text, className = "") {
    const node = el(tag, className ? { className } : {});
    if (text && !text.trim()) {
      node.append(el("span", { className: "space", text: text.length === 1 ? "space" : "spaces" }));
    } else {
      node.textContent = shorten(text);
    }
    if ([...text].length > MAX_FRAGMENT) node.setAttribute("title", text);
    return node;
  }

  function quietButton(className, props, onClick, children = []) {
    return el("button", {
      className,
      type: "button",
      ...props,
      onMousedown: (event) => event.preventDefault(),
      onClick,
    }, children);
  }

  function mutedReason(text) {
    const reason = String(text ?? "");
    const node = el("p", { className: "sl-why", text: reason });
    if (reason) node.title = reason;
    return node;
  }

  // `handlers`: apply(replacement?) for the correction and the other
  // suggestions, dismiss(), and addToDictionary() for spelling findings.
  // Controls carry `data-focus` so a list that redraws can keep focus.
  function suggestionLine(suggestion, handlers = {}) {
    const original = String(suggestion.original ?? "");
    const hasReplacement = typeof suggestion.replacement === "string";
    const replacement = hasReplacement ? suggestion.replacement : "";
    const kind = kindOf(suggestion);
    if (!hasReplacement) {
      const line = adviceLine(String(suggestion.reason || "Review this text."), {
        dismiss: handlers.dismiss,
        dismissName: `Dismiss suggestion for ${original ? spoken(original) : "this text"}`,
      });
      line.setAttribute("data-kind", kind);
      return line;
    }
    const main = el("div", { className: "sl-main" });
    if (original) main.append(fragment("del", original));
    if (typeof handlers.apply === "function") {
      main.append(quietButton("sl-fix", { "aria-label": replaceLabel(original, replacement), "data-focus": "fix" },
        () => handlers.apply(), [replacement ? fragment("span", replacement) : el("span", { text: "Remove" })]));
    } else {
      main.append(fragment("span", replacement, "sl-to"));
    }
    const line = el("div", { className: "sl", "data-kind": kind }, [main]);
    const icons = el("span", { className: "sl-icons" });
    if (kind === "spelling" && typeof handlers.addToDictionary === "function") {
      icons.append(quietButton("sl-ic", {
        "aria-label": `Add ${original} to dictionary`, title: "Add to dictionary", "data-focus": "add",
      }, () => handlers.addToDictionary(), [icon("dictionary")]));
    }
    if (typeof handlers.dismiss === "function") {
      icons.append(quietButton("sl-ic", {
        "aria-label": `Dismiss suggestion for ${original ? spoken(original) : `inserting ${spoken(replacement)}`}`,
        title: "Dismiss", "data-focus": "dismiss",
      }, () => handlers.dismiss(), [icon("dismiss")]));
    }
    if (icons.childElementCount) line.append(icons);
    const alternatives = typeof handlers.apply === "function" ? alternativesOf(suggestion) : [];
    if (alternatives.length) {
      const more = el("p", { className: "sl-more" }, ["or "]);
      alternatives.forEach((candidate, index) => {
        if (index) more.append(", ");
        more.append(quietButton("sl-alt", {
          "aria-label": replaceLabel(original, candidate), "data-focus": `alt:${candidate}`, text: candidate,
        }, () => handlers.apply(candidate)));
      });
      line.append(more);
    } else if (kind !== "spelling" && kind !== "learning" && suggestion.reason) {
      line.append(mutedReason(suggestion.reason));
    }
    if (suggestion.meaningChange) {
      line.append(el("p", { className: "sl-warn", text: "This may change what you mean. Check it before applying." }));
    }
    return line;
  }

  // A finding without a replacement: one line of advice, an optional quiet
  // action and the dismiss icon. `action`: { label, name, run, disabled }.
  function adviceLine(text, { action = null, dismiss = null, dismissName = "Dismiss", reason = "" } = {}) {
    const main = el("div", { className: "sl-main" }, [el("span", { className: "sl-text", text: String(text ?? "") })]);
    const line = el("div", { className: "sl advice" }, [main]);
    if (action) {
      const button = quietButton("sl-link", { "aria-label": action.name, "data-focus": "action", text: action.label }, action.run);
      button.disabled = Boolean(action.disabled);
      main.append(button);
    }
    if (typeof dismiss === "function") {
      line.append(el("span", { className: "sl-icons" }, [quietButton("sl-ic", {
        "aria-label": dismissName, title: "Dismiss", "data-focus": "dismiss",
      }, dismiss, [icon("dismiss")])]));
    }
    if (reason) line.append(mutedReason(reason));
    return line;
  }

  // --- Suggestion card ---------------------------------------------------

  let card = null;
  let cardHandlers = null;
  let cardAnchor = null;
  let cardAvoid = null;
  let sentenceMark = null;

  function showSentenceHighlight(rect) {
    hideSentenceHighlight();
    if (!rect) return;
    sentenceMark = el("div", { className: "panel card", "aria-hidden": "true" });
    sentenceMark.style.left = `${rect.left}px`;
    sentenceMark.style.top = `${rect.top}px`;
    sentenceMark.style.width = `${Math.max(8, rect.width)}px`;
    sentenceMark.style.height = `${Math.max(4, rect.height)}px`;
    sentenceMark.style.padding = "0";
    sentenceMark.style.background = "rgb(184 32 24 / .10)";
    sentenceMark.style.border = "0";
    sentenceMark.style.boxShadow = "none";
    sentenceMark.style.pointerEvents = "none";
    root().append(sentenceMark);
  }

  function hideSentenceHighlight() {
    sentenceMark?.remove();
    sentenceMark = null;
  }

  // One sentence suggestion: category line, the sentence with the fix
  // (removed struck through, inserted bold), Dismiss and See more buttons.
  // Clicking the fixed sentence applies the whole-sentence fix.
  function sentenceLine(suggestion, handlers = {}) {
    const parts = Array.isArray(suggestion.sentenceParts) ? suggestion.sentenceParts : null;
    const line = el("div", { className: "sl", "data-kind": "correction" });
    const cat = el("p", { className: "sl-cat" });
    const shield = icon("shield");
    shield.setAttribute("class", "sl-cat-ic");
    cat.append(shield, document.createTextNode("Correctness · Correct the sentence "));
    const info = el("span", { className: "sl-cat-info", title: "One suggestion per sentence", "aria-hidden": "true", text: "ⓘ" });
    cat.append(info);
    line.append(cat);
    const fix = el("button", {
      className: "sl-fix sl-sentfix",
      type: "button",
      "aria-label": `Apply fix for sentence: ${String(suggestion.sentenceCorrected ?? suggestion.replacement ?? "")}`,
      "data-focus": "fix",
      onMousedown: (event) => event.preventDefault(),
      onClick: () => handlers.apply?.(),
    });
    if (parts) {
      for (const part of parts) {
        if (part.kind === "removed") fix.append(fragment("del", part.text));
        else if (part.kind === "inserted") {
          const ins = el("ins", {});
          ins.textContent = part.text;
          fix.append(ins);
        } else fix.append(document.createTextNode(part.text));
      }
    } else {
      fix.append(fragment("span", String(suggestion.sentenceCorrected ?? suggestion.replacement ?? "")));
    }
    line.append(fix);
    const row = el("div", { className: "sl-row" });
    if (typeof handlers.dismiss === "function") {
      row.append(quietButton("sl-dismiss-text", {
        "aria-label": "Dismiss", "data-focus": "dismiss", text: "Dismiss",
      }, () => handlers.dismiss()));
    }
    if (typeof handlers.seeMore === "function") {
      row.append(quietButton("sl-seemore", {
        "aria-label": "See more", "data-focus": "seemore", text: "See more",
      }, () => handlers.seeMore()));
    }
    if (row.childElementCount) line.append(row);
    return line;
  }

  // `handlers`: apply(replacement?), optional addToDictionary(), and
  // returnFocus() when the card closes while holding keyboard focus.
  function showCard(anchor, suggestion, handlers, { focus = false, avoid = null } = {}) {
    hideCard();
    cardHandlers = handlers;
    const line = suggestion.sentenceGroup
      ? sentenceLine(suggestion, {
        apply: () => handlers.apply(),
        ...(typeof handlers.dismiss === "function" ? { dismiss: () => handlers.dismiss() } : {}),
        ...(typeof handlers.seeMore === "function" ? { seeMore: () => handlers.seeMore() } : {}),
      })
      : suggestionLine(suggestion, {
        apply: (replacement) => handlers.apply(replacement),
        ...(typeof handlers.addToDictionary === "function" ? { addToDictionary: () => handlers.addToDictionary() } : {}),
        ...(typeof handlers.dismiss === "function" ? { dismiss: () => handlers.dismiss() } : {}),
      });
    card = el("div", {
      className: "panel card",
      role: "dialog",
      "aria-label": "Writing suggestion",
      onMouseenter: () => handlers.hover?.(true),
      onMouseleave: () => handlers.hover?.(false),
    }, [line]);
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
  }

  function focusCard() {
    card?.querySelector(".sl-fix, button")?.focus();
  }

  function onCardOutsidePointerDown(event) {
    if (!card) return;
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    if (host && path.includes(host)) return;
    if (typeof cardHandlers?.close === "function") cardHandlers.close({ restoreFocus: false });
    else hideCard({ restoreFocus: false });
  }
  function onCardKeyDown(event) {
    if (!card || event.key !== "Escape") return;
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

  // Draws underlines for one field: `marks` are [{ rect, category }] in
  // viewport coordinates, where rect is the line box of the marked text.
  function setLines(owner, marks) {
    const old = lines.get(owner) ?? [];
    const next = [];
    marks.forEach((mark, i) => {
      const line = old[i] ?? el("div");
      line.className = mark.category === "style" ? "line style" : "line";
      line.style.left = `${mark.rect.left}px`;
      line.style.top = `${mark.rect.bottom - 2}px`;
      line.style.width = `${Math.max(6, mark.rect.width)}px`;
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
      notice.style.setProperty("background", "#fffdf9", "important");
      notice.style.setProperty("color", "#203139", "important");
      notice.style.setProperty("border", "1px solid #d6cec1", "important");
      notice.style.setProperty("z-index", "2", "important");
    }
    if (notice.textContent !== text) notice.textContent = text;
    if (!notice.isConnected) root().append(notice);
  }

  // Shared suggestion renderers live in src/shared/suggestions/ui/ and are
  // exposed to content scripts through globalThis.GlossWriting. The local
  // implementations below stay as the fallback so the card renders the same
  // DOM even before the shared bundle loads.
  function shared() {
    return globalThis.GlossWriting ?? null;
  }

  globalThis.glossUi = Object.freeze({
    adviceLine,
    focusCard,
    hideCard,
    hideToast,
    hideSentenceHighlight,
    showSentenceHighlight,
    sentenceLine,
    icon,
    hideTip,
    isOwnNode: (node) => node === host || shadow?.contains(node),
    mirrorElement,
    setLines,
    setOwnUseMarks,
    showTodayReminder,
    showTodayWords,
    hideDailyTip,
    hideTodayReminder,
    showCard,
    setNotice,
    showTip,
    showToast,
    kindLabel: (kind) => shared()?.kindLabel?.(kind) ?? KIND_LABELS[kind] ?? "",
    kindOf: (...args) => shared()?.kindOf?.(...args) ?? kindOf(...args),
    lineStyle: LINE_STYLE,
    shorten: (...args) => shared()?.shorten?.(...args) ?? shorten(...args),
    suggestionLine,
    cardCss: () => shared()?.CARD_CSS ?? null,
    compactCss: () => shared()?.COMPACT_CSS ?? null,
    listCss: () => shared()?.LIST_CSS ?? null,
  });
})();
