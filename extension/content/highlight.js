// "Highlight my words": marks the learner's saved words in the page's text
// with overlay boxes drawn inside a closed shadow root owned by the extension.
// The page's DOM text is never changed and nothing about the matches is
// registered anywhere the page can read (no CSS.highlights, no attributes).
// Hovering a marked word shows its saved meaning.
(() => {
  const { buildWordMatcher, findWordMatches, isSkippedTag } = globalThis.glossWords;
  const ui = globalThis.glossUi;
  const STYLE = `
    :host { all: initial; }
    .layer { position: fixed; top: 0; left: 0; width: 0; height: 0; pointer-events: none; }
    .box {
      position: fixed; box-sizing: border-box; pointer-events: none;
      background: rgb(13 122 114 / 0.18);
      border-bottom: 1px dotted rgb(13 122 114 / 0.9);
    }
  `;
  // Bounds for very long pages: highlighting stops growing, the page does not slow down.
  const MAX_RANGES = 5000;
  const MAX_NODE_LENGTH = 100_000;
  const SETTLE_MS = 500;
  const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DD|DIV|DL|DT|FIELDSET|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TBODY|TD|TH|TR|UL)$/;

  const supported = typeof document.createRange === "function" && typeof Element.prototype.attachShadow === "function";

  let on = false;
  let error = null;
  let matcher = null;
  let host = null;
  let layer = null;
  let drawFrame = 0;
  let count = 0;
  const marks = new Map();
  const matches = new Set();
  let observer = null;
  let settleTimer = 0;
  let frame = 0;
  let pointer = null;
  let shown = null;
  let operationGeneration = 0;
  let suspended = true;

  function skipElement(element) {
    if (isSkippedTag(element.tagName) || element.isContentEditable || element.getAttribute("contenteditable")?.toLowerCase() === "false"
      || element.hidden || element.getAttribute("aria-hidden") === "true" || ui.isOwnNode(element) || element === host) return true;
    const style = getComputedStyle(element);
    return style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse";
  }

  function insideSkipped(node) {
    for (let element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement; element; element = element.parentElement ?? element.getRootNode?.().host ?? null) {
      if (skipElement(element)) return true;
    }
    return false;
  }

  function clearMarks() {
    marks.clear();
    matches.clear();
    count = 0;
  }

  function locate(segments, offset, bias) {
    const candidates = [];
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      if (offset >= segment.start && offset <= segment.start + segment.length) candidates.push({ index, segment });
    }
    if (!candidates.length) return null;
    const atStart = candidates.filter(({ segment }) => segment.start === offset);
    const atEnd = candidates.filter(({ segment }) => segment.start + segment.length === offset);
    const selected = bias === "start" ? (atStart.at(-1) ?? candidates.at(-1)) : (atEnd[0] ?? candidates[0]);
    return { node: selected.segment.node, offset: offset - selected.segment.start };
  }

  function markRun(segments) {
    const text = segments.map((segment) => segment.node.data).join("");
    for (const match of findWordMatches(matcher, text, MAX_RANGES - count)) {
      const from = locate(segments, match.start, "start");
      const to = locate(segments, match.end, "end");
      if (!from || !to) continue;
      let range;
      try {
        range = document.createRange();
        range.setStart(from.node, from.offset);
        range.setEnd(to.node, to.offset);
      } catch {
        continue;
      }
      const touched = segments.filter((segment) => segment.start < match.end && segment.start + segment.length > match.start);
      const item = { ...match, range, segments, nodes: touched.map((segment) => segment.node) };
      matches.add(item);
      for (const node of item.nodes) {
        const list = marks.get(node) ?? [];
        list.push(item);
        marks.set(node, list);
      }
      count += 1;
      if (count >= MAX_RANGES) return;
    }
  }

  function scan(root) {
    if (!matcher || !root?.isConnected || root.nodeType !== Node.ELEMENT_NODE || insideSkipped(root)) return;
    let segments = [];
    let length = 0;
    const flush = () => {
      if (segments.length && length <= MAX_NODE_LENGTH) {
        let start = 0;
        segments = segments.map((segment) => {
          const item = { ...segment, start };
          start += segment.length;
          return item;
        });
        markRun(segments);
      }
      segments = [];
      length = 0;
    };
    const walk = (node, isRoot = false) => {
      if (count >= MAX_RANGES) return;
      if (node.nodeType === Node.TEXT_NODE) {
        if (insideSkipped(node) || !node.data) return;
        if (node.data.length > MAX_NODE_LENGTH || length + node.data.length > MAX_NODE_LENGTH) flush();
        if (node.data.length > MAX_NODE_LENGTH) return;
        segments.push({ node, start: length, length: node.data.length });
        length += node.data.length;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || (!isRoot && skipElement(node))) {
        if (!isRoot) flush();
        return;
      }
      if (!isRoot && node.tagName === "BR") {
        flush();
        return;
      }
      const blockRoot = !isRoot && BLOCK.test(node.tagName);
      if (blockRoot) flush();
      for (const child of node.childNodes) {
        if (child.nodeType === Node.ELEMENT_NODE && BLOCK.test(child.tagName)) flush();
        walk(child);
      }
      if (blockRoot) flush();
    };
    walk(root, true);
    flush();
  }

  function rebuild() {
    clearMarks();
    if (matcher && document.body) scan(document.body);
    scheduleDraw();
  }

  // Pages change dynamically. Attribute changes that hide text or create an
  // editor root trigger one debounced rescan; the extension's own surface is ignored.
  function settle() {
    settleTimer = 0;
    rebuild();
  }

  function observe(records) {
    let relevant = false;
    for (const record of records) {
      if (record.type === "attributes") {
        if (!ui.isOwnNode(record.target)) relevant = true;
        continue;
      }
      const nodes = record.type === "childList" ? [...record.addedNodes, ...record.removedNodes] : [];
      if (nodes.some((node) => node === host && !node.isConnected)) scheduleDraw();
      if (record.type === "characterData") {
        if (!insideSkipped(record.target)) relevant = true;
      } else if (nodes.some((node) => !(node.nodeType === Node.ELEMENT_NODE && (ui.isOwnNode(node) || node === host)))) {
        relevant = true;
      }
    }
    if (relevant && !settleTimer) settleTimer = setTimeout(settle, SETTLE_MS);
  }

  function caretAt(x, y) {
    if (document.caretPositionFromPoint) {
      const position = document.caretPositionFromPoint(x, y);
      return position ? { node: position.offsetNode, offset: position.offset } : null;
    }
    const range = document.caretRangeFromPoint?.(x, y);
    return range ? { node: range.startContainer, offset: range.startOffset } : null;
  }

  function hitTest(x, y) {
    const caret = caretAt(x, y);
    const list = caret && marks.get(caret.node);
    if (!list) return null;
    for (const item of list) {
      const segment = item.segments.find((part) => part.node === caret.node);
      if (!segment) continue;
      const offset = segment.start + caret.offset;
      if (offset < item.start || offset > item.end) continue;
      for (const rect of item.range.getClientRects()) {
        if (x >= rect.left - 1 && x <= rect.right + 1 && y >= rect.top - 1 && y <= rect.bottom + 1) return { item, rect };
      }
    }
    return null;
  }

  function ensureLayer() {
    if (!host) {
      host = document.createElement("gloss-marks");
      host.setAttribute("style", "all: initial !important; position: fixed !important; top: 0 !important; left: 0 !important; width: 0 !important; height: 0 !important; pointer-events: none !important; z-index: 2147483646 !important;");
      const shadow = host.attachShadow({ mode: "closed" });
      const style = document.createElement("style");
      style.textContent = STYLE;
      layer = document.createElement("div");
      layer.className = "layer";
      shadow.append(style, layer);
    }
    // A page that re-renders <html> may drop the host; put it back.
    if (!host.isConnected) document.documentElement.append(host);
  }

  function draw() {
    drawFrame = 0;
    if (!on || suspended || document.hidden || !layer) return;
    ensureLayer();
    const width = window.innerWidth;
    const height = window.innerHeight;
    const boxes = document.createDocumentFragment();
    for (const item of matches) {
      for (const rect of item.range.getClientRects()) {
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (rect.bottom < 0 || rect.top > height || rect.right < 0 || rect.left > width) continue;
        const box = document.createElement("div");
        box.className = "box";
        box.style.cssText = `left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px`;
        boxes.append(box);
      }
    }
    layer.replaceChildren(boxes);
  }

  function scheduleDraw() {
    if (on && !suspended && !document.hidden && !drawFrame) drawFrame = requestAnimationFrame(draw);
  }

  function updateTip() {
    frame = 0;
    if (suspended || document.hidden || !pointer) return;
    const hit = hitTest(pointer.x, pointer.y);
    if (hit?.item === shown) return;
    shown = hit?.item ?? null;
    if (hit) ui.showTip(hit.rect, hit.item.word);
    else ui.hideTip();
  }

  function onPointerMove(event) {
    if (!on || suspended || document.hidden) return;
    pointer = { x: event.clientX, y: event.clientY };
    if (!frame) frame = requestAnimationFrame(updateTip);
  }

  function onScroll() {
    shown = null;
    ui.hideTip();
    scheduleDraw();
  }

  function reset() {
    clearTimeout(settleTimer);
    settleTimer = 0;
    clearMarks();
    layer?.replaceChildren();
  }

  function disconnectRuntime() {
    suspended = true;
    observer?.disconnect();
    observer = null;
    document.removeEventListener("mousemove", onPointerMove, true);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", onScroll);
    clearTimeout(settleTimer);
    settleTimer = 0;
    cancelAnimationFrame(drawFrame);
    cancelAnimationFrame(frame);
    drawFrame = 0;
    frame = 0;
    pointer = null;
    shown = null;
    clearMarks();
    layer?.replaceChildren();
    ui.hideTip();
  }

  function connectRuntime() {
    if (!on || document.hidden) return;
    if (!suspended) {
      if (matcher && document.body) rebuild();
      return;
    }
    suspended = false;
    ensureLayer();
    observer = new MutationObserver(observe);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "contenteditable", "hidden", "style"],
      childList: true,
      subtree: true,
      characterData: true,
    });
    document.addEventListener("mousemove", onPointerMove, { capture: true, passive: true });
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("resize", onScroll, { passive: true });
    if (matcher && document.body) rebuild();
  }

  function onVisibilityChange() {
    if (!on) return;
    if (document.hidden) disconnectRuntime();
    else connectRuntime();
  }

  function stop() {
    operationGeneration++;
    on = false;
    matcher = null;
    observer?.disconnect();
    observer = null;
    document.removeEventListener("visibilitychange", onVisibilityChange);
    document.removeEventListener("mousemove", onPointerMove, true);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", onScroll);
    cancelAnimationFrame(drawFrame);
    cancelAnimationFrame(frame);
    drawFrame = 0;
    frame = 0;
    suspended = true;
    reset();
    host?.remove();
    host = null;
    layer = null;
    shown = null;
    ui.hideTip();
  }

  // `loadWords(force)` asks the background for the learner's word list.
  async function start(loadWords, force = false) {
    const generation = ++operationGeneration;
    error = null;
    if (!supported) {
      error = "unsupported";
      stop();
      return state();
    }
    let result;
    try {
      result = await loadWords(force);
    } catch (cause) {
      if (generation !== operationGeneration) return state();
      throw cause;
    }
    if (generation !== operationGeneration) return state();
    if (!result?.ok) {
      error = result?.error ?? "unavailable";
      stop();
      return state();
    }
    reset();
    matcher = buildWordMatcher(result.words);
    if (!on) {
      on = true;
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (document.hidden) disconnectRuntime();
    else connectRuntime();
    return state();
  }

  function state() {
    return { on, error, matches: count, words: matcher?.size ?? 0, supported };
  }

  globalThis.glossHighlight = Object.freeze({
    start,
    stop,
    state,
    // Picks up a word just added to My words.
    refresh: (loadWords) => (on ? start(loadWords, true) : Promise.resolve(state())),
  });
})();
