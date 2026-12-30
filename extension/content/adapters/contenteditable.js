// Adapter for ordinary contenteditable roots. It records DOM text nodes and
// explicit barriers so a range that crosses hidden or synthetic text cannot
// be applied to a different DOM selection.
(() => {
  const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DD|DIV|DL|DT|FIELDSET|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TBODY|TD|TH|TR|UL)$/;
  const SKIP = /^(SCRIPT|STYLE|TEMPLATE)$/;

  function hiddenItself(element) {
    if (element.hidden || element.getAttribute("aria-hidden") === "true") return true;
    const style = getComputedStyle(element);
    return style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse";
  }

  // Only for an element whose parents were found visible on the way down: a
  // long text would otherwise ask about the same parents for every word.
  function isBarrier(element) {
    return SKIP.test(element.tagName)
      || element.getAttribute("contenteditable")?.toLowerCase() === "false"
      || hiddenItself(element)
      || globalThis.glossUi?.isOwnNode(element) === true;
  }

  // The gray text of an empty editor ("Type a message") is not the person's.
  // Most editors draw it in CSS, which is never read here. Some put it into the
  // field as an element of its own, marked by its class or attribute. The same
  // rule as in the Mac app (platform/field_hint.rs).
  const HINT_CLASS = /(?:^|[-_:])placeholder(?:[-_]+[a-z0-9]{5,8})?$/i;
  const NOT_A_HINT = /(?:^|[-_:])(?:no|not|without|hide|hidden)[-_]placeholder/i;

  function isHint(element) {
    if (element.getAttribute("data-slate-placeholder") === "true") return true;
    const classes = (element.getAttribute("class") ?? "").split(/\s+/);
    return classes.some((name) => HINT_CLASS.test(name) && !NOT_A_HINT.test(name));
  }

  // An editor drops its hint with the first letter. One that lets the person
  // type inside the marked element has their caret in it.
  function caretInside(element) {
    const selection = element.ownerDocument?.getSelection?.();
    return Boolean(selection?.focusNode) && selection.focusOffset > 0
      && selection.focusNode !== element && element.contains(selection.focusNode);
  }

  function hintAround(node, root) {
    for (let current = node.parentElement; current && current !== root; current = current.parentElement) {
      if (isHint(current)) return !caretInside(current);
    }
    return false;
  }

  function insideHidden(root) {
    for (let current = root.parentElement; current; current = current.parentElement) {
      if (hiddenItself(current)) return true;
    }
    return false;
  }

  function read(root) {
    let rawText = "";
    const segments = [];
    let barrierBefore = false;
    // Kept apart: looking at the end of a long text after each piece is slow.
    let lineOpen = false;

    function appendBoundary() {
      if (lineOpen) appendLineBreak();
    }

    function appendLineBreak() {
      rawText += "\n";
      lineOpen = false;
      barrierBefore = true;
    }

    function visit(node, barrier) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (!node.data) return;
        const start = rawText.length;
        rawText += node.data;
        lineOpen = !node.data.endsWith("\n");
        segments.push({ node, start, length: node.data.length, barrierBefore });
        barrierBefore = false;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const element = node;
      if (barrier) {
        barrierBefore = true;
        return;
      }
      if (element.tagName === "BR") {
        appendLineBreak();
        return;
      }
      const children = [...element.childNodes];
      let previousBlock = false;
      for (const child of children) {
        const childElement = child.nodeType === Node.ELEMENT_NODE ? child : null;
        const childBarrier = childElement !== null && isBarrier(childElement);
        const currentBlock = childElement
          ? BLOCK.test(childElement.tagName) || childElement.tagName === "BR" || childBarrier
          : false;
        // A BR contributes its own authored line break below. Do not also add
        // a synthetic block separator before it, which would duplicate lines.
        const explicitBreak = childElement?.tagName === "BR";
        if (!explicitBreak && (previousBlock || currentBlock)) appendBoundary();
        visit(child, childBarrier);
        previousBlock = currentBlock;
      }
    }

    visit(root, isBarrier(root) || insideHidden(root));
    // Only a field without any other text shows its hint.
    const written = segments.filter(({ node }) => node.data.trim());
    if (written.length > 0 && written.every(({ node }) => hintAround(node, root))) return { rawText: "", segments: [] };
    return { rawText, segments };
  }

  function position(segments, offset, bias) {
    // Segments stand in text order: find the first one that reaches the offset.
    let first = 0;
    let last = segments.length;
    while (first < last) {
      const middle = (first + last) >> 1;
      if (segments[middle].start + segments[middle].length < offset) first = middle + 1;
      else last = middle;
    }
    const matches = [];
    for (let index = first; index < segments.length && segments[index].start <= offset; index += 1) {
      matches.push({ index, segment: segments[index] });
    }
    if (!matches.length) return null;
    const exactStart = matches.filter(({ segment }) => segment.start === offset);
    const exactEnd = matches.filter(({ segment }) => segment.start + segment.length === offset);
    const selected = bias === "start"
      ? (exactStart.at(-1) ?? matches.at(-1))
      : (exactEnd[0] ?? matches[0]);
    return { node: selected.segment.node, offset: offset - selected.segment.start, index: selected.index };
  }

  function rangeFor(_element, snapshot, start, end, options = {}) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) return null;
    const segments = snapshot.segments;
    const from = position(segments, start, "start");
    const to = position(segments, end, "end");
    if (!from || !to || to.index < from.index) return null;
    if (!options.allowGaps) {
      let covered = segments[from.index].start + segments[from.index].length;
      for (let index = from.index + 1; index <= to.index; index += 1) {
        const segment = segments[index];
        if (segment.barrierBefore || segment.start !== covered) return null;
        covered = segment.start + segment.length;
      }
      if (start < segments[from.index].start || end > covered) return null;
    }
    try {
      const range = document.createRange();
      range.setStart(from.node, from.offset);
      range.setEnd(to.node, to.offset);
      return range;
    } catch {
      return null;
    }
  }

  function rawOffsetForPosition(snapshot, node, offset) {
    const segment = snapshot.segments.find((part) => part.node === node
      && offset >= 0 && offset <= part.length);
    return segment ? segment.start + offset : null;
  }

  globalThis.glossFieldRegistry.register({
    kind: "editable",
    matches: (element) => element.isContentEditable,
    read,
    rangeFor,
    rawOffsetForPosition,
  });
})();
